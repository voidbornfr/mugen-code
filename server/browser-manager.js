import fs from 'node:fs'
import { chromium } from 'playwright-core'
import { saveArtifact } from './paths.js'
import { sleep, truncate } from './util.js'

const VIEWPORT = { width: 1280, height: 800 }

const WINDOWS_BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
]

/**
 * A single shared browser used by the agent's `browse` tool and by the
 * Browser panel in the UI. The page is rendered headlessly and streamed to the
 * interface as screenshots.
 */
export class BrowserManager {
  constructor({ getConfig }) {
    this.getConfig = getConfig
    this.browser = null
    this.context = null
    this.page = null
    this.launching = null
    this.onState = null
    this.state = { url: '', title: '', screenshot: null, updatedAt: 0, open: false, viewport: VIEWPORT }
    this.queue = Promise.resolve()
  }

  blankState() {
    return { url: '', title: '', screenshot: null, updatedAt: Date.now(), open: false, viewport: VIEWPORT }
  }

  /** Serialize all browser operations so agent + UI never race. */
  enqueue(fn) {
    const next = this.queue.then(fn, fn)
    this.queue = next.catch(() => {})
    return next
  }

  setOnState(fn) {
    this.onState = fn
  }

  getState() {
    return { ...this.state }
  }

  async launch() {
    if (this.browser?.isConnected()) return
    if (this.launching) return this.launching
    this.launching = (async () => {
      const cfg = this.getConfig()
      const headless = cfg.browserHeadless !== false
      const attempts = [{ channel: 'msedge', headless }, { channel: 'chrome', headless }]
      if (process.platform === 'win32') {
        for (const p of WINDOWS_BROWSERS) {
          if (fs.existsSync(p)) attempts.push({ executablePath: p, headless })
        }
      }
      attempts.push({ headless, args: ['--no-sandbox'] })
      let lastErr = null
      for (const opts of attempts) {
        try {
          this.browser = await chromium.launch({ ...opts, timeout: 20000 })
          this.browser.on('disconnected', () => {
            this.browser = null
            this.context = null
            this.page = null
            this.state = this.blankState()
          })
          break
        } catch (err) {
          lastErr = err
        }
      }
      if (!this.browser) {
        throw new Error(
          'Could not launch a browser. Install Microsoft Edge or Google Chrome, or run "npx playwright install chromium".\n' +
            (lastErr?.message || ''),
        )
      }
      this.context = await this.browser.newContext({
        viewport: VIEWPORT,
        deviceScaleFactor: 1,
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 MUGEN/2.0',
      })
      this.page = await this.context.newPage()
      this.page.setDefaultTimeout(10000)
      this.page.setDefaultNavigationTimeout(30000)
    })()
    try {
      await this.launching
    } finally {
      this.launching = null
    }
  }

  async ensurePage() {
    await this.launch()
    if (!this.page || this.page.isClosed()) {
      this.page = await this.context.newPage()
      this.page.setDefaultTimeout(10000)
      this.page.setDefaultNavigationTimeout(30000)
    }
  }

  async refreshState() {
    await this.ensurePage()
    let url = ''
    let title = ''
    try { url = this.page.url() } catch {}
    try { title = await this.page.title() } catch {}
    this.state = { ...this.state, url, title, open: Boolean(url), updatedAt: Date.now() }
    return this.state
  }

  async snapshot({ fullPage = false, announce = true } = {}) {
    await this.refreshState()
    let shot = null
    try {
      const buf = await this.page.screenshot({ fullPage, type: 'png' })
      shot = saveArtifact(buf, 'png', 'browser')
    } catch {
      // Screenshot can fail during navigation; state is still useful.
    }
    this.state = {
      ...this.state,
      screenshot: shot ? shot.url : this.state.screenshot,
      updatedAt: Date.now(),
    }
    if (announce) this.onState?.(this.getState())
    return this.getState()
  }

  async close() {
    try { await this.context?.close() } catch {}
    try { await this.browser?.close() } catch {}
    this.browser = null
    this.context = null
    this.page = null
    this.state = this.blankState()
    this.onState?.(this.getState())
  }

  /**
   * Direct UI actions (no agent): all funnel through the same queue.
   * Returns { output, state }.
   */
  async act(action, args = {}) {
    return this.enqueue(() => this.perform(action, args))
  }

  async perform(action, args = {}) {
    const act = String(action || '').toLowerCase()
    if (act === 'close') {
      await this.close()
      return { output: 'Browser closed.', state: this.getState() }
    }
    if (act === 'state') {
      await this.ensurePage()
      const state = await this.refreshState()
      return { output: 'Browser state loaded.', state }
    }
    if (act === 'open') {
      await this.ensurePage()
      const raw = String(args.url || '').trim()
      if (!raw) throw new Error('browse open requires a url')
      const url = normalizeUrl(raw)
      let note = ''
      try {
        await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
      } catch (err) {
        if (/Timeout/i.test(err?.message || '')) note = ' (page load timed out; showing what loaded)'
        else throw new Error(cleanBrowserError(err))
      }
      await sleep(400)
      const state = await this.snapshot()
      const text = await safeBodyText(this.page)
      return {
        output: `Opened ${state.url}\nTitle: ${state.title || '(untitled)'}${note}\n\n${truncate(text, 3500)}`,
        state,
      }
    }

    // Everything else needs an existing page.
    if (!this.page || this.page.isClosed()) {
      throw new Error('No page is open. Use action "open" with a url first.')
    }

    if (act === 'tap') {
      // Click at viewport coordinates — used by the UI so people can click the page screenshot.
      const vx = Math.max(0, Math.min(VIEWPORT.width - 1, Number(args.x) || 0))
      const vy = Math.max(0, Math.min(VIEWPORT.height - 1, Number(args.y) || 0))
      await this.page.mouse.click(vx, vy)
      await settle(this.page)
      const state = await this.snapshot()
      return { output: `Clicked at ${Math.round(vx)},${Math.round(vy)}.\nNow at: ${state.url}\nTitle: ${state.title || '(untitled)'}`, state }
    }

    if (act === 'click') {
      let locator
      if (args.selector) locator = this.page.locator(String(args.selector)).first()
      else if (args.text) locator = this.page.getByText(String(args.text), { exact: false }).first()
      else throw new Error('browse click requires "selector" or "text"')
      await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {})
      await locator.click({ timeout: 8000 })
      await settle(this.page)
      const state = await this.snapshot()
      return { output: `Clicked ${args.selector || `text "${args.text}"`}.\nNow at: ${state.url}\nTitle: ${state.title || '(untitled)'}\n\n${truncate(await safeBodyText(this.page), 2500)}`, state }
    }

    if (act === 'type') {
      const text = String(args.text ?? '')
      if (args.selector) {
        const loc = this.page.locator(String(args.selector)).first()
        await loc.click({ timeout: 8000 })
        await loc.fill('', { timeout: 5000 }).catch(() => {})
        await loc.pressSequentially(text, { delay: 5 }).catch(async () => { await loc.fill(text) })
      } else {
        await this.page.keyboard.type(text, { delay: 5 })
      }
      if (args.submit) {
        await this.page.keyboard.press('Enter')
        await settle(this.page)
      }
      const state = await this.snapshot()
      return { output: `Typed ${text.length} characters${args.selector ? ` into ${args.selector}` : ''}${args.submit ? ' and pressed Enter' : ''}.\nNow at: ${state.url}`, state }
    }

    if (act === 'press') {
      if (!args.key) throw new Error('browse press requires "key"')
      await this.page.keyboard.press(String(args.key))
      await settle(this.page)
      const state = await this.snapshot()
      return { output: `Pressed ${args.key}.\nNow at: ${state.url}`, state }
    }

    if (act === 'scroll') {
      const dir = String(args.direction || 'down').toLowerCase()
      const amount = Math.min(20000, Math.max(50, Number(args.amount) || 650))
      if (dir === 'top') await this.page.evaluate(() => window.scrollTo(0, 0))
      else if (dir === 'bottom') await this.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
      else await this.page.mouse.wheel(0, dir === 'up' ? -amount : amount)
      await sleep(350)
      const state = await this.snapshot()
      return { output: `Scrolled ${dir}.\nNow at: ${state.url}`, state }
    }

    if (act === 'extract') {
      const state = await this.snapshot({ announce: true })
      let text
      if (args.selector) {
        const loc = this.page.locator(String(args.selector)).first()
        text = await loc.innerText({ timeout: 8000 })
      } else {
        text = await safeBodyText(this.page, true)
      }
      return { output: `URL: ${state.url}\nTitle: ${state.title || '(untitled)'}\n\n${truncate(text, 20000)}`, state }
    }

    if (act === 'links') {
      const state = await this.snapshot({ announce: true })
      const links = await this.page.evaluate(() => {
        const seen = new Set()
        const out = []
        for (const a of document.querySelectorAll('a[href]')) {
          const href = a.href
          const label = (a.innerText || a.getAttribute('aria-label') || a.title || '').replace(/\s+/g, ' ').trim()
          if (!href || href.startsWith('javascript:') || seen.has(href)) continue
          seen.add(href)
          out.push({ label: label.slice(0, 120), href })
          if (out.length >= 120) break
        }
        return out
      })
      const lines = links.map((l, i) => `${i + 1}. ${l.label || '(no text)'} — ${l.href}`)
      return { output: `Links on ${state.url} (${links.length}):\n${lines.join('\n') || '(none)'}`, state }
    }

    if (act === 'screenshot') {
      const state = await this.snapshot({ fullPage: Boolean(args.full_page || args.fullPage) })
      return { output: `Screenshot saved: ${state.screenshot}\nURL: ${state.url}\nTitle: ${state.title || '(untitled)'}`, state }
    }

    if (act === 'wait') {
      if (args.selector) await this.page.locator(String(args.selector)).first().waitFor({ timeout: Math.min(30000, Number(args.timeout_ms) || 15000) })
      else await sleep(Math.min(30000, Math.max(50, Number(args.ms) || 1000)))
      const state = await this.snapshot()
      return { output: `Waited${args.selector ? ` for ${args.selector}` : ''}.\nNow at: ${state.url}`, state }
    }

    if (act === 'back' || act === 'forward' || act === 'reload') {
      const fn = act === 'back' ? () => this.page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 })
        : act === 'forward' ? () => this.page.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 })
          : () => this.page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 })
      await fn().catch(() => {})
      await settle(this.page)
      const state = await this.snapshot()
      return { output: `${act} → ${state.url} (${state.title || 'untitled'})`, state }
    }

    if (act === 'eval') {
      if (!args.expression) throw new Error('browse eval requires "expression"')
      const result = await this.page.evaluate(String(args.expression))
      let text
      try { text = typeof result === 'string' ? result : JSON.stringify(result, null, 2) } catch { text = String(result) }
      const state = await this.refreshState()
      return { output: truncate(text ?? 'undefined', 20000), state }
    }

    throw new Error(`Unknown browse action "${action}". Use open, click, type, press, scroll, extract, links, screenshot, wait, back, forward, reload, eval, state or close.`)
  }
}

function normalizeUrl(raw) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw
  if (/^localhost(:\d+)?(\/|$)/i.test(raw) || /^127\.0\.0\.1(:\d+)?(\/|$)/i.test(raw)) return `http://${raw}`
  return `https://${raw}`
}

async function settle(page) {
  try { await page.waitForLoadState('domcontentloaded', { timeout: 5000 }) } catch {}
  await sleep(350)
}

async function safeBodyText(page, expand = false) {
  try {
    return await page.evaluate((full) => {
      const el = full ? document.body : (document.querySelector('main, article, [role="main"]') || document.body)
      const text = (el?.innerText || document.body?.innerText || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
      return text
    }, expand)
  } catch {
    return ''
  }
}

function cleanBrowserError(err) {
  const msg = err?.message || String(err)
  if (/net::ERR_NAME_NOT_RESOLVED/.test(msg)) return 'Could not resolve that hostname. Check the URL.'
  if (/net::ERR_CONNECTION_REFUSED/.test(msg)) return 'Connection refused. Is the server running at that URL?'
  if (/net::ERR_INTERNET_DISCONNECTED/.test(msg)) return 'No internet connection.'
  return msg.split('\n')[0]
}
