import { decodeEntities, htmlToText, truncate } from '../util.js'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 MUGEN/2.0'

function normalizeUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) throw new Error('A URL is required.')
  if (/^https?:\/\//i.test(s)) return s
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[a-z]:\\/i.test(s)) {
    throw new Error('Only http:// and https:// URLs are supported.')
  }
  return `https://${s}`
}

async function readBodyLimited(res, limitBytes = 3_000_000) {
  const len = Number(res.headers.get('content-length') || 0)
  if (len && len > limitBytes) throw new Error(`Response is too large (${Math.round(len / 1024)} KB).`)
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.length
    chunks.push(value)
    if (total > limitBytes) {
      try { await reader.cancel() } catch {}
      break
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
}

export const webTools = [
  {
    name: 'fetch_url',
    risk: 'read',
    description:
      'Fetch a URL server-side and return readable content. HTML is converted to clean text with the page title; JSON is pretty-printed. Use raw: true to get raw HTML for custom scraping. For JavaScript-rendered pages or interacting with a site, use browse instead.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The http(s) URL to fetch.' },
        raw: { type: 'boolean', description: 'Return raw HTML/body instead of extracted text (default false).' },
      },
      required: ['url'],
    },
    async execute(args) {
      const url = normalizeUrl(args.url)
      let res
      try {
        res = await fetch(url, {
          redirect: 'follow',
          signal: AbortSignal.timeout(25000),
          headers: {
            'User-Agent': UA,
            Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
            'Accept-Language': 'en-US,en;q=0.9',
          },
        })
      } catch (err) {
        const msg = err?.cause?.code || err?.message || String(err)
        throw new Error(`Could not fetch ${url}: ${msg}`)
      }
      const contentType = res.headers.get('content-type') || ''
      let body
      try {
        body = await readBodyLimited(res)
      } catch (err) {
        throw new Error(`Could not read ${url}: ${err.message}`)
      }
      const finalUrl = res.url || url
      const header = `URL: ${finalUrl}\nStatus: ${res.status} ${res.statusText || ''}\nContent-Type: ${contentType || 'unknown'}`

      if (/json/i.test(contentType)) {
        let pretty = body
        try { pretty = JSON.stringify(JSON.parse(body), null, 2) } catch {}
        return { output: `${header}\n\n${truncate(pretty, 24000)}` }
      }
      if (/html|xml/i.test(contentType) || /^\s*<!doctype html/i.test(body) || /^\s*<html/i.test(body)) {
        if (args.raw) return { output: `${header}\n\n${truncate(body, 40000)}` }
        const { title, text } = htmlToText(body)
        return { output: `${header}\nTitle: ${title || '(untitled)'}\n\n${truncate(text || '(no readable text — the page may be rendered by JavaScript; try browse)', 24000)}` }
      }
      if (/text\/|javascript|ecmascript|x-www-form-urlencoded|yaml/i.test(contentType) || !contentType) {
        return { output: `${header}\n\n${truncate(body, 24000)}` }
      }
      return { output: `${header}\n\n(binary content, ${body.length} bytes read — not shown)` }
    },
  },
  {
    name: 'web_search',
    risk: 'read',
    description: 'Search the web without an API key. Returns the top results with title, URL and snippet. Open promising results with fetch_url or browse.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query.' },
        max_results: { type: 'integer', description: 'Number of results, 1-10 (default 6).' },
      },
      required: ['query'],
    },
    async execute(args) {
      const query = String(args.query || '').trim()
      if (!query) throw new Error('web_search requires a query.')
      const max = Math.min(10, Math.max(1, Number(args.max_results) || 6))
      let results = []
      let engine = 'bing'
      try {
        results = await bingSearch(query, max)
      } catch {
        results = []
      }
      if (!results.length) {
        try {
          engine = 'duckduckgo'
          results = await ddgSearch(query, max)
        } catch {
          results = []
        }
      }
      if (!results.length) return { output: `No results found for "${query}". The search engines may be rate-limiting. Try browse to open a search page directly.` }
      const lines = results.slice(0, max).map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
      return { output: `Web results for "${query}" (${engine}):\n\n${lines.join('\n\n')}` }
    },
  },
]

async function bingSearch(query, max) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss&count=${max + 2}`
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml, */*' },
  })
  if (!res.ok) throw new Error(`Bing returned ${res.status}`)
  const xml = await res.text()
  const items = []
  const itemRe = /<item>([\s\S]*?)<\/item>/gi
  let m
  while ((m = itemRe.exec(xml)) && items.length < max) {
    const block = m[1]
    const pick = (tag) => {
      const mm = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'))
      if (!mm) return ''
      return decodeEntities(mm[1].replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim()
    }
    const title = pick('title').replace(/<[^>]+>/g, '')
    const link = pick('link')
    const snippet = htmlToText(pick('description')).text.replace(/\s+/g, ' ').slice(0, 300)
    if (link && title) items.push({ title, url: link, snippet })
  }
  return items
}

async function ddgSearch(query, max) {
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `q=${encodeURIComponent(query)}`,
  })
  if (!res.ok) throw new Error(`DuckDuckGo returned ${res.status}`)
  const html = await res.text()
  const out = []
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let m
  while ((m = re.exec(html)) && out.length < max) {
    let href = decodeEntities(m[1])
    const uddg = href.match(/[?&]uddg=([^&]+)/)
    if (uddg) { try { href = decodeURIComponent(uddg[1]) } catch {} }
    const title = htmlToText(m[2]).text
    out.push({ title, url: href, snippet: '' })
  }
  if (!out.length) throw new Error('No parsed results')
  return out
}
