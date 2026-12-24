/**
 * Sidebar media: music (unofficial JioSaavn API), movies/series (TMDB) and
 * anime (AniList) search plus stream/iframe URL helpers.
 *
 * The frontend never opens external links from the player; video plays inside
 * a sandboxed iframe and audio is proxied through this server so the browser
 * only talks to the local MUGEN origin.
 */
import { Readable } from 'node:stream'
import dns from 'node:dns'
import http2 from 'node:http2'

// Some media CDNs reset IPv6 connections from desktop networks; prefer IPv4
// for these outbound metadata calls.
try { dns.setDefaultResultOrder('ipv4first') } catch { /* older Node */ }

const TMDB_KEY = process.env.MUGEN_TMDB_KEY || '8265bd1679663a7ea12ac168da84d2e8'
const TMDB_BASE = 'https://api.themoviedb.org/3'
const TMDB_IMG = 'https://image.tmdb.org/t/p/'
const SAAVN_APIS = [
  process.env.MUGEN_SAAVN_API || 'https://jiosaavn-api-privatecvc2.vercel.app',
  'https://saavn.dev/api',
].filter(Boolean)
const SAAVN_RECO = 'https://www.jiosaavn.com/api.php'
const ANILIST_URL = 'https://graphql.anilist.co'
const VIDRIFT_ORIGIN = 'https://embed.vidrift.net'
const VIDRIFT_EMBED = `${VIDRIFT_ORIGIN}/embed`
const VIDRIFT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
// vidrift serves first-party embeds ad-free and skips its popup gate when the
// request looks like it comes from its own site.
const VIDRIFT_FIRST_PARTY = 'https://vidrift.in/'

const cache = new Map()
const CACHE_TTL_MS = 30 * 60_000

function cacheGet(key) {
  const hit = cache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL_MS) { cache.delete(key); return null }
  return hit.value
}

function cacheSet(key, value) {
  if (cache.size > 600) cache.clear()
  cache.set(key, { value, at: Date.now() })
  return value
}

async function fetchJson(url, opts = {}, timeoutMs = 7000) {
  let lastErr = null
  // Fast bounded retries so live search and tab switching never stall.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        ...opts,
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) MUGEN/1.0',
          accept: 'application/json, text/plain, */*',
          // Avoid reusing keep-alive sockets that media CDNs sometimes reset.
          connection: 'close',
          ...(opts.headers || {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`)
      return await res.json()
    } catch (err) {
      lastErr = err
      if (attempt < 2) await new Promise((r) => setTimeout(r, 180 * (attempt + 1)))
    }
  }
  throw lastErr
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

/* --------------------------------- Music ---------------------------------- */

function pickImage(images) {
  if (!Array.isArray(images) || !images.length) return ''
  const sorted = [...images]
  sorted.sort((a, b) => parseInt(b.quality || '0', 10) - parseInt(a.quality || '0', 10))
  return sorted[0]?.link || sorted[0]?.url || ''
}

function pickAudio(downloadUrls) {
  if (!Array.isArray(downloadUrls) || !downloadUrls.length) return ''
  const sorted = [...downloadUrls]
  sorted.sort((a, b) => parseInt(b.quality || '0', 10) - parseInt(a.quality || '0', 10))
  return sorted[0]?.link || sorted[0]?.url || ''
}

function normalizeSaavnSong(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  if (!id) return null
  let artists = ''
  if (typeof raw.primaryArtists === 'string') artists = raw.primaryArtists
  else if (Array.isArray(raw.primaryArtists)) artists = raw.primaryArtists.map((a) => (typeof a === 'string' ? a : a?.name)).filter(Boolean).join(', ')
  else if (Array.isArray(raw.artists?.primary)) artists = raw.artists.primary.map((a) => a?.name).filter(Boolean).join(', ')
  else if (typeof raw.artists === 'string') artists = raw.artists
  else if (raw.primaryArtists && typeof raw.primaryArtists === 'object') artists = raw.primaryArtists.name || ''
  return {
    id,
    name: decodeEntities(raw.name || raw.song || raw.title || 'Unknown track'),
    artists: decodeEntities(artists || 'Unknown artist'),
    album: decodeEntities(typeof raw.album === 'string' ? raw.album : String(raw.album?.name || '')),
    year: String(raw.year || ''),
    duration: Number(raw.duration) || 0,
    language: String(raw.language || ''),
    image: pickImage(raw.image),
    url: pickAudio(raw.downloadUrl),
    permaUrl: String(raw.url || raw.perma_url || ''),
  }
}

async function saavnGet(path) {
  let lastErr = null
  for (const base of SAAVN_APIS) {
    try {
      const root = String(base).replace(/\/+$/, '')
      return await fetchJson(root + path)
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr || new Error('JioSaavn API unreachable')
}

async function resolveSaavnAudioUrl(encryptedUrl) {
  const enc = String(encryptedUrl || '').trim()
  if (!enc) return ''
  const cacheKey = `music:auth:${enc}`
  const hit = cacheGet(cacheKey)
  if (hit) return hit
  try {
    const u = `${SAAVN_RECO}?__call=song.generateAuthToken&url=${encodeURIComponent(enc)}&bitrate=128&api_version=4&_format=json&ctx=web6dot0&_marker=0`
    const json = await fetchJson(u, { headers: { referer: 'https://www.jiosaavn.com/' } }, 8000)
    const authUrl = String(json?.auth_url || '').trim()
    if (!authUrl) return ''
    // Convert signed web.saavncdn.com URL to direct aac.saavncdn.com MP4 so
    // links stay playable after cache reuse and stream cleanly with range requests.
    let playable = authUrl
    try {
      const parsed = new URL(authUrl)
      if (parsed.hostname === 'web.saavncdn.com') {
        parsed.hostname = 'aac.saavncdn.com'
        parsed.search = ''
        playable = parsed.toString()
      }
    } catch { /* keep authUrl */ }
    return cacheSet(cacheKey, playable)
  } catch {
    return ''
  }
}

function normalizeSaavnDirectSong(raw, url) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || raw.songid || '').trim()
  if (!id || !url) return null
  const more = raw.more_info && typeof raw.more_info === 'object' ? raw.more_info : {}
  const artistList = Array.isArray(more.artistMap?.primary_artists)
    ? more.artistMap.primary_artists.map((a) => a?.name).filter(Boolean).join(', ')
    : ''
  const artists = artistList || String(more.music || raw.subtitle || raw.primary_artists || raw.singers || 'Unknown artist')
  const rawImg = String(raw.image || '')
  const image = rawImg.replace(/-(50x50|150x150)\./, '-500x500.')
  return {
    id,
    name: decodeEntities(raw.title || raw.song || raw.name || 'Unknown track'),
    artists: decodeEntities(artists),
    album: decodeEntities(String(more.album || raw.album || '')),
    year: String(raw.year || ''),
    duration: Number(more.duration || raw.duration) || 0,
    language: String(raw.language || ''),
    image,
    url,
    permaUrl: String(raw.perma_url || ''),
  }
}

async function resolveSaavnDirectRows(rows) {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && (r.id || r.songid) && (r.more_info?.encrypted_media_url || r.encrypted_media_url))
    .slice(0, 20)
  const resolved = await Promise.all(
    list.map(async (r) => {
      const enc = r.more_info?.encrypted_media_url || r.encrypted_media_url
      const url = await resolveSaavnAudioUrl(enc)
      return normalizeSaavnDirectSong(r, url)
    }),
  )
  return dedupeSongs(resolved.filter(Boolean))
}

async function saavnDirectSearch(query, limit = 16) {
  const url = `${SAAVN_RECO}?__call=search.getResults&q=${encodeURIComponent(query)}&n=${limit}&_format=json&_marker=0&api_version=4&ctx=web6dot0`
  const json = await fetchJson(url, { headers: { referer: 'https://www.jiosaavn.com/' } }, 10000)
  const rows = Array.isArray(json?.results) ? json.results : []
  return resolveSaavnDirectRows(rows)
}

async function saavnDirectSongsByIds(ids) {
  if (!ids.length) return []
  const url = `${SAAVN_RECO}?__call=song.getDetails&pids=${encodeURIComponent(ids.join(','))}&_format=json&_marker=0&api_version=4&ctx=web6dot0`
  const json = await fetchJson(url, { headers: { referer: 'https://www.jiosaavn.com/' } }, 10000)
  const rows = Array.isArray(json?.songs)
    ? json.songs
    : Object.values(json || {}).filter((v) => v && typeof v === 'object' && v.id)
  return resolveSaavnDirectRows(rows)
}

export async function searchMusic(query) {
  const q = String(query || '').trim().slice(0, 120)
  if (!q) return []
  const key = `music:search:${q.toLowerCase()}`
  const hit = cacheGet(key)
  if (hit) return hit
  try {
    const direct = await saavnDirectSearch(q, 18)
    if (direct.length) return cacheSet(key, direct)
  } catch { /* fall through to legacy wrappers */ }
  const json = await saavnGet(`/search/songs?query=${encodeURIComponent(q)}&limit=24`)
  const rows = Array.isArray(json?.data?.results) ? json.data.results : Array.isArray(json?.data) ? json.data : []
  const songs = dedupeSongs(rows.map(normalizeSaavnSong).filter((s) => s && s.url))
  return cacheSet(key, songs)
}

async function saavnSongsByIds(ids) {
  if (!ids.length) return []
  try {
    const direct = await saavnDirectSongsByIds(ids)
    if (direct.length) return direct
  } catch { /* fall through to legacy wrappers */ }
  const json = await saavnGet(`/songs?id=${encodeURIComponent(ids.join(','))}`)
  const rows = Array.isArray(json?.data) ? json.data : json?.data ? [json.data] : []
  return rows.map(normalizeSaavnSong).filter((s) => s && s.url)
}

function dedupeSongs(songs) {
  const seenIds = new Set()
  const seenSigs = new Set()
  return songs.filter((s) => {
    if (!s || !s.url || !s.id) return false
    if (seenIds.has(s.id)) return false
    const sig = songSignature(s)
    if (seenSigs.has(sig)) return false
    seenIds.add(s.id)
    seenSigs.add(sig)
    return true
  })
}

function songSignature(song) {
  const name = String(song?.name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const artist = String(song?.artists || '').split(',')[0].trim().toLowerCase()
  return `${name}|${artist}`
}

/** Default music suggestions shown before the user types anything. */
export async function musicTrending() {
  const key = 'music:trending'
  const hit = cacheGet(key)
  if (hit) return hit
  let songs = []
  try {
    songs = await saavnDirectSearch('top hits 2025', 16)
  } catch { /* fall through */ }
  if (!songs.length) {
    try {
      const mod = await saavnGet('/modules?language=english,hindi')
      const trending = Array.isArray(mod?.data?.trending?.songs) ? mod.data.trending.songs : []
      const ids = trending.map((s) => String(s?.id || '')).filter(Boolean).slice(0, 16)
      if (ids.length) {
        try { songs = await saavnSongsByIds(ids) } catch { songs = [] }
      }
      if (!songs.length) {
        const chart = Array.isArray(mod?.data?.charts) ? mod.data.charts[0] : null
        if (chart?.id) {
          try {
            const playlist = await saavnGet(`/playlists?id=${encodeURIComponent(String(chart.id))}`)
            const rows = Array.isArray(playlist?.data?.songs) ? playlist.data.songs : []
            songs = rows.map(normalizeSaavnSong).filter((s) => s && s.url)
          } catch { songs = [] }
        }
      }
    } catch { /* fall through to search-based suggestion */ }
  }
  if (!songs.length) {
    try { songs = await searchMusic('popular songs') } catch { songs = [] }
  }
  const out = dedupeSongs(songs).slice(0, 24)
  return out.length ? cacheSet(key, out) : out
}

export async function musicSuggestions(id) {
  const songId = String(id || '').trim()
  if (!songId) return []
  const key = `music:reco:${songId}`
  const hit = cacheGet(key)
  if (hit) return hit

  let base = null
  try {
    const info = await saavnSongsByIds([songId])
    base = info[0] || null
  } catch { /* resolved later from search fallback */ }

  let songs = []
  try {
    const language = encodeURIComponent(base?.language || 'english')
    const url = `${SAAVN_RECO}?__call=reco.getreco&pid=${encodeURIComponent(songId)}&language=${language}&limit=16&_format=json&_marker=0`
    const json = await fetchJson(url)
    const list = Array.isArray(json?.[songId])
      ? json[songId]
      : Object.values(json || {}).find((v) => Array.isArray(v)) || []
    const ids = list.map((it) => String(it?.id || it?.songid || '')).filter(Boolean).slice(0, 12)
    if (ids.length) songs = await saavnSongsByIds(ids)
  } catch { /* fall through to artist search */ }

  if (!songs.length) {
    const seed = base?.name || songId
    const artist = String(base?.artists || '').split(',')[0].trim()
    const query = artist || seed
    try {
      songs = await searchMusic(query)
    } catch { songs = [] }
  }
  songs = songs.filter((s) => s && s.url && s.id !== songId)
  // Dedupe versions of the same track and never recommend the seed itself.
  const seenIds = new Set()
  const seenSigs = new Set()
  if (base) seenSigs.add(songSignature(base))
  songs = songs.filter((s) => {
    const sig = songSignature(s)
    if (seenIds.has(s.id) || seenSigs.has(sig)) return false
    seenIds.add(s.id)
    seenSigs.add(sig)
    return true
  })
  return cacheSet(key, songs)
}

export function audioUrlAllowed(raw) {
  try {
    const u = new URL(String(raw || ''))
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
    const host = u.hostname.toLowerCase()
    return host === 'saavncdn.com' || host.endsWith('.saavncdn.com')
      || host === 'saavn.com' || host.endsWith('.saavn.com')
      || host === 'jiosaavn.com' || host.endsWith('.jiosaavn.com')
      || host === 'jio.com' || host.endsWith('.jio.com')
  } catch {
    return false
  }
}

/** Same-origin audio proxy: keeps the audio element on the MUGEN origin. */
export async function proxyAudio(rawUrl, req, res) {
  if (!audioUrlAllowed(rawUrl)) {
    res.status(400).json({ error: 'That audio host is not allowed.' })
    return
  }
  const headers = {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    referer: 'https://www.jiosaavn.com/',
    origin: 'https://www.jiosaavn.com',
  }
  if (req.headers.range) headers.range = String(req.headers.range)
  const ac = new AbortController()
  const onClose = () => { try { ac.abort() } catch {} }
  req.on('close', onClose)
  try {
    const up = await fetch(rawUrl, { headers, signal: ac.signal, redirect: 'follow' })
    if (!up.ok) {
      res.status(up.status === 416 ? 416 : 502).json({ error: `Audio source answered ${up.status}.` })
      return
    }
    const passthrough = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'etag', 'last-modified']
    res.status(up.status === 206 ? 206 : 200)
    for (const name of passthrough) {
      const value = up.headers.get(name)
      if (value) res.setHeader(name, value)
    }
    if (!up.headers.get('content-type')) res.setHeader('content-type', 'audio/mp4')
    if (!up.body) { res.end(); return }
    const stream = Readable.fromWeb(up.body)
    stream.on('error', () => { try { res.end() } catch {} })
    res.on('close', () => { try { stream.destroy() } catch {} })
    stream.pipe(res)
  } catch (err) {
    if (ac.signal.aborted) return
    try { res.status(502).json({ error: `Could not stream audio: ${err?.message || err}` }) } catch {}
  }
}

/* ----------------------------- TMDB movie & TV ---------------------------- */

function tmdbUrl(path, params = {}) {
  const u = new URL(TMDB_BASE + path)
  u.searchParams.set('api_key', TMDB_KEY)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v))
  }
  return u.toString()
}

function imgUrl(path, size = 'w342') {
  return path ? `${TMDB_IMG}${size}${path}` : ''
}

function normalizeTmdbItem(r, forcedType) {
  if (!r) return null
  const mediaType = forcedType || r.media_type
  if (mediaType !== 'movie' && mediaType !== 'tv') return null
  return {
    id: r.id,
    mediaType,
    title: mediaType === 'tv' ? (r.name || r.original_name || 'Untitled') : (r.title || r.original_title || 'Untitled'),
    overview: r.overview || '',
    poster: imgUrl(r.poster_path),
    backdrop: imgUrl(r.backdrop_path, 'w780'),
    year: String((r.release_date || r.first_air_date || '').slice(0, 4)),
    rating: Number(r.vote_average) || 0,
    popularity: Number(r.popularity) || 0,
  }
}

export async function searchTmdb(query) {
  const q = String(query || '').trim().slice(0, 120)
  if (!q) return []
  const key = `tmdb:search:${q.toLowerCase()}`
  const hit = cacheGet(key)
  if (hit) return hit
  const json = await fetchJson(tmdbUrl('/search/multi', { query: q, include_adult: 'false', page: 1 }))
  const rows = Array.isArray(json?.results) ? json.results : []
  const items = rows
    .map((r) => normalizeTmdbItem(r))
    .filter(Boolean)
    .sort((a, b) => b.popularity - a.popularity)
  return cacheSet(key, items)
}

/**
 * Default suggestions for the Movies & TV tab before typing:
 * `all` (weekly trending), `movie`, `tv` or `anime` (Japanese animation via
 * TMDB discover — still played through vidrift's movie/tv routes).
 */
export async function tmdbSuggestions(filter) {
  const f = ['movie', 'tv', 'anime'].includes(String(filter || '')) ? String(filter) : 'all'
  const key = `tmdb:suggestions:${f}`
  const hit = cacheGet(key)
  if (hit) return hit
  const listOf = (json, forcedType) => (Array.isArray(json?.results) ? json.results : [])
    .map((r) => normalizeTmdbItem(r, forcedType))
    .filter(Boolean)
  let items = []
  if (f === 'all') {
    try {
      items = listOf(await fetchJson(tmdbUrl('/trending/all/week', { page: 1 }))).slice(0, 24)
    } catch {
      // Fall back to the per-type trending lists if /trending/all resets.
      const [movies, tv] = await Promise.allSettled([
        fetchJson(tmdbUrl('/trending/movie/week', { page: 1 })),
        fetchJson(tmdbUrl('/trending/tv/week', { page: 1 })),
      ])
      const a = movies.status === 'fulfilled' ? listOf(movies.value, 'movie') : []
      const b = tv.status === 'fulfilled' ? listOf(tv.value, 'tv') : []
      const mixed = []
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (a[i]) mixed.push(a[i])
        if (b[i]) mixed.push(b[i])
      }
      items = mixed.slice(0, 24)
    }
  } else if (f === 'movie' || f === 'tv') {
    const json = await fetchJson(tmdbUrl(`/trending/${f}/week`, { page: 1 }))
    items = listOf(json, f).slice(0, 24)
  } else {
    // Modern anime: Japanese animation tagged with TMDB's anime keyword.
    const base = {
      with_genres: '16',
      with_original_language: 'ja',
      with_keywords: '210024',
      sort_by: 'popularity.desc',
      'vote_count.gte': '50',
      include_adult: 'false',
      page: 1,
    }
    const [tvRes, movieRes] = await Promise.allSettled([
      fetchJson(tmdbUrl('/discover/tv', { ...base, 'first_air_date.gte': '2012-01-01' })),
      fetchJson(tmdbUrl('/discover/movie', { ...base, 'primary_release_date.gte': '2012-01-01' })),
    ])
    if (tvRes.status === 'rejected' && movieRes.status === 'rejected') throw tvRes.reason
    const tv = tvRes.status === 'fulfilled' ? listOf(tvRes.value, 'tv') : []
    const movie = movieRes.status === 'fulfilled' ? listOf(movieRes.value, 'movie') : []
    items = [...tv, ...movie]
      .sort((a, b) => b.popularity - a.popularity)
      .slice(0, 24)
  }
  return cacheSet(key, items)
}

export async function tmdbTvDetails(id) {
  const tvId = Number(id)
  if (!Number.isFinite(tvId) || tvId <= 0) throw new Error('Invalid TMDB id')
  const key = `tmdb:tv:${tvId}`
  const hit = cacheGet(key)
  if (hit) return hit
  const json = await fetchJson(tmdbUrl(`/tv/${tvId}`))
  const seasons = (Array.isArray(json?.seasons) ? json.seasons : [])
    .filter((s) => Number(s.season_number) > 0 && Number(s.episode_count) > 0)
    .map((s) => ({
      season: Number(s.season_number),
      name: String(s.name || `Season ${s.season_number}`),
      episodes: Number(s.episode_count) || 0,
      poster: imgUrl(s.poster_path),
      airDate: s.air_date || '',
      overview: s.overview || '',
    }))
    .sort((a, b) => a.season - b.season)
  const value = {
    id: tvId,
    title: String(json?.name || json?.original_name || 'Untitled series'),
    overview: json?.overview || '',
    poster: imgUrl(json?.poster_path),
    year: String((json?.first_air_date || '').slice(0, 4)),
    seasons,
    numberOfSeasons: Number(json?.number_of_seasons) || seasons.length,
  }
  return cacheSet(key, value)
}

export async function tmdbTvSeason(id, season, episodeHint) {
  const tvId = Number(id)
  const seasonNo = Number(season) || 1
  if (!Number.isFinite(tvId) || tvId <= 0) throw new Error('Invalid TMDB id')
  const key = `tmdb:season:${tvId}:${seasonNo}`
  const hit = cacheGet(key)
  if (hit) return hit
  const json = await fetchJson(tmdbUrl(`/tv/${tvId}/season/${seasonNo}`))
  const episodes = (Array.isArray(json?.episodes) ? json.episodes : []).map((ep) => ({
    episode: Number(ep.episode_number) || 0,
    name: String(ep.name || `Episode ${ep.episode_number || ''}`),
    overview: ep.overview || '',
    still: imgUrl(ep.still_path, 'w300'),
    airDate: ep.air_date || '',
    runtime: Number(ep.runtime) || 0,
  }))
  const value = {
    id: tvId,
    season: seasonNo,
    name: String(json?.name || `Season ${seasonNo}`),
    overview: json?.overview || '',
    poster: imgUrl(json?.poster_path),
    airDate: json?.air_date || '',
    episodes,
  }
  if (episodeHint !== undefined) value.episodeHint = Number(episodeHint) || 1
  return cacheSet(key, value)
}

/* ---------------------------------- Anime --------------------------------- */

export async function searchAnime(query) {
  const q = String(query || '').trim().slice(0, 120)
  if (!q) return []
  const key = `anilist:search:${q.toLowerCase()}`
  const hit = cacheGet(key)
  if (hit) return hit
  const body = {
    query: `query ($search: String) {
      Page(perPage: 24) {
        media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
          id
          title { romaji english native }
          episodes
          format
          seasonYear
          averageScore
          description(asHtml: false)
          coverImage { large medium }
        }
      }
    }`,
    variables: { search: q },
  }
  const json = await fetchJson(ANILIST_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const rows = Array.isArray(json?.data?.Page?.media) ? json.data.Page.media : []
  const items = rows.map((m) => ({
    id: m.id,
    title: m.title?.english || m.title?.romaji || m.title?.native || 'Untitled anime',
    romaji: m.title?.romaji || '',
    episodes: Number(m.episodes) || 0,
    format: m.format || '',
    year: m.seasonYear ? String(m.seasonYear) : '',
    score: Number(m.averageScore) || 0,
    description: String(m.description || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 300),
    image: m.coverImage?.large || m.coverImage?.medium || '',
  }))
  return cacheSet(key, items)
}

/* ----------------------------- Embed URL helpers -------------------------- */

export function vidriftEmbedUrl({ kind, tmdbId, anilistId, season = 1, episode = 1 } = {}) {
  const ep = Math.max(1, Math.floor(Number(episode) || 1))
  if (kind === 'movie') return `${VIDRIFT_EMBED}/movie/${encodeURIComponent(String(tmdbId || ''))}`
  if (kind === 'tv') return `${VIDRIFT_EMBED}/tv/${encodeURIComponent(String(tmdbId || ''))}/${Math.max(1, Math.floor(Number(season) || 1))}/${ep}`
  if (kind === 'anime') return `${VIDRIFT_EMBED}/anilist/${encodeURIComponent(String(anilistId || ''))}/${ep}`
  return ''
}

/* --------------------- Vidrift first-party embed proxy -------------------- */

const VIDRIFT_PATH_RE = /^(embed2?)\/(?:movie\/\d+|tv\/\d+\/\d+\/\d+|anilist\/\d+\/\d+)$/
const VIDRIFT_SCRIPT_HOSTS = new Set([
  'embed.vidrift.net', 'www.gstatic.com', 'gstatic.com',
])
// Hosts that vidrift itself pointed us at (stream playlists, segments, subtitle
// files...) plus the public skip-intro metadata APIs its player calls. Anything
// else is blocked, which also keeps ad networks out.
const vidriftHosts = new Set([
  'embed.vidrift.net', 'api.theintrodb.org', 'api.aniskip.com',
])

/** Validate an embed sub-path (`embed/tv/259909/1/1`). Returns '' if invalid. */
export function vidriftProxyPath(input) {
  const clean = String(input || '').replace(/^\/+/, '').replace(/\/+$/, '')
  return VIDRIFT_PATH_RE.test(clean) ? clean : ''
}

function vidriftAllowHostsIn(text) {
  const re = /https?:\/\/[^\s"'<>\\]+/g
  let m
  while ((m = re.exec(String(text || '')))) {
    try {
      const u = new URL(m[0])
      if (u.protocol === 'https:' && u.hostname) vidriftHosts.add(u.hostname.toLowerCase())
    } catch { /* ignore malformed URLs */ }
  }
}

function vidriftHostAllowed(host) {
  const h = String(host || '').toLowerCase()
  if (!h) return false
  if (h === 'vidrift.net' || h.endsWith('.vidrift.net')) return true
  return vidriftHosts.has(h)
}

function vidriftPrivateHost(host) {
  const h = String(host || '').toLowerCase()
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (/^(127\.|10\.|192\.168\.|0\.|169\.254\.)/.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  if (h === '[::1]' || h === '::1') return true
  return false
}

// Injected into the proxied player document: route the player's cross-origin
// fetch/XHR calls through our local media proxy so vidrift's CDNs see their
// expected Origin/Referer (they reject unknown origins) and any request to an
// unapproved host is refused server-side.
function vidriftFetchPatch() {
  // Absolute URL: the player document has a <base> pointing at vidrift, so a
  // root-relative path would resolve to embed.vidrift.net instead of us.
  var PROXY = location.origin + '/api/media/vidrift/fetch?url='
  var selfOrigin = location.origin
  function toProxy(raw) {
    if (!raw || typeof raw !== 'string') return null
    if (/^(data:|blob:|about:|javascript:)/i.test(raw)) return null
    var u
    try { u = new URL(raw, document.baseURI || location.href) } catch (e) { return null }
    if (u.origin === selfOrigin) return null
    if (u.protocol !== 'https:') return null
    return PROXY + encodeURIComponent(u.href)
  }
  function isTelemetry(raw) {
    try {
      var u = new URL(raw, document.baseURI || location.href)
      return u.hostname === 'embed.vidrift.net' &&
        (u.pathname === '/api/source/report' || u.pathname === '/api/gate' || u.pathname === '/api/telemetry' || u.pathname.indexOf('/api/telemetry/') === 0)
    } catch (e) { return false }
  }
  var nativeFetch = window.fetch
  if (nativeFetch) {
    window.fetch = function (input, init) {
      var raw = typeof input === 'string' ? input : (input && input.url)
      if (raw && isTelemetry(raw)) {
        return Promise.resolve(new Response('', { status: 204, statusText: 'No Content' }))
      }
      var proxied = toProxy(raw)
      if (!proxied) return nativeFetch.call(window, input, init)
      var opts = {}
      if (input && typeof input === 'object') {
        if (input.method) opts.method = input.method
        if (input.headers) opts.headers = input.headers
        if (input.body) opts.body = input.body
        if (input.signal) opts.signal = input.signal
      }
      if (init) {
        for (var k in init) opts[k] = init[k]
      }
      opts.mode = 'same-origin'
      opts.credentials = 'omit'
      if (opts.method === 'GET') delete opts.body
      return nativeFetch.call(window, proxied, opts)
    }
  }
  var XHR = window.XMLHttpRequest
  if (XHR && XHR.prototype) {
    var nativeOpen = XHR.prototype.open
    XHR.prototype.open = function (method, url) {
      var raw = typeof url === 'string' ? url : null
      if (raw && isTelemetry(raw)) arguments[1] = 'data:text/plain,'
      else {
        var proxied = toProxy(raw)
        if (proxied) arguments[1] = proxied
      }
      return nativeOpen.apply(this, arguments)
    }
  }
  if (navigator.sendBeacon) navigator.sendBeacon = function () { return true }
}

// HLS playlists reference sibling variants/segments with relative URIs. Once
// the playlist is fetched through our proxy those would resolve against the
// local proxy instead of the upstream CDN, so rewrite them to absolute URLs.
function absolutizePlaylist(text, baseUrl) {
  return String(text || '').split(/\r?\n/).map((line) => {
    const trimmed = line.trim()
    if (!trimmed) return line
    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (whole, uri) => {
        try { return `URI="${new URL(uri, baseUrl).href}"` } catch { return whole }
      })
    }
    try { return new URL(trimmed, baseUrl).href } catch { return line }
  }).join('\n')
}

function sanitizeVidriftHtml(html) {
  // Drop any third-party scripts (ad tags) that are not part of the player.
  let out = String(html || '').replace(
    /<script\b[^>]*\bsrc=(?:"([^"]*)"|'([^']*)')[^>]*>\s*<\/script>/gi,
    (tag, doubleQuoted, singleQuoted) => {
      const src = doubleQuoted || singleQuoted || ''
      try {
        const u = new URL(src, `${VIDRIFT_ORIGIN}/`)
        if (/\/cdn-cgi\/|challenge-platform/i.test(u.pathname)) return ''
        return VIDRIFT_SCRIPT_HOSTS.has(u.hostname.toLowerCase()) ? tag : ''
      } catch { return '' }
    },
  )
  // Cloudflare's injected challenge loader would resolve against our origin
  // (serving the SPA HTML as a script) and throw — drop it.
  out = out.replace(/<script\b(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi, (tag) => (
    /\/cdn-cgi\/|challenge-platform|_cf_chl/i.test(tag) ? '' : tag
  ))
  // Prefer BigBang (baked into the page, no API round-trip and no Cloudflare
  // bot challenge on /api/source) when the title has it.
  const metaAt = out.indexOf('var embedMeta = ')
  if (metaAt !== -1) {
    const close = out.indexOf('</script>', metaAt)
    if (close !== -1) {
      out = out.slice(0, close) +
        "\nif(embedMeta.bigbangUrl && !embedMeta.provider){embedMeta.provider='bigbang';if(!embedMeta.bigbangCodec)embedMeta.bigbangCodec='h264';}\n" +
        out.slice(close)
    }
  }
  // Resolve the player's relative asset/API URLs against vidrift itself and
  // install the fetch proxy before any player script runs.
  const inject = `<base href="${VIDRIFT_ORIGIN}/"><script>(${vidriftFetchPatch.toString()})();</script>`
  if (/<head[^>]*>/i.test(out)) out = out.replace(/<head([^>]*)>/i, `<head$1>${inject}`)
  else out = inject + out
  return out
}

function vidriftHttp2Get(path, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let settled = false
    let client = null
    const finish = (err, value) => {
      if (settled) return
      settled = true
      try { client?.close() } catch { /* ignore */ }
      if (err) reject(err)
      else resolve(value)
    }
    try {
      client = http2.connect(VIDRIFT_ORIGIN, { ALPNProtocols: ['h2'] })
    } catch (err) { finish(err); return }
    client.on('error', (err) => finish(err))
    let req = null
    try {
      req = client.request({
        ':method': 'GET',
        ':path': path,
        'user-agent': VIDRIFT_UA,
        referer: VIDRIFT_FIRST_PARTY,
        'sec-fetch-dest': 'iframe',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'cross-site',
        'upgrade-insecure-requests': '1',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
      })
    } catch (err) { finish(err); return }
    const timer = setTimeout(() => {
      try { req.close() } catch { /* ignore */ }
      finish(new Error('vidrift embed timed out'))
    }, timeoutMs)
    let status = 0
    let data = ''
    req.on('response', (headers) => { status = Number(headers[':status']) || 0 })
    req.setEncoding('utf8')
    req.on('data', (chunk) => { data += chunk })
    req.on('end', () => {
      clearTimeout(timer)
      if (status !== 200) { finish(new Error(`vidrift embed HTTP ${status}`)); return }
      finish(null, data)
    })
    req.on('error', (err) => { clearTimeout(timer); finish(err) })
    req.end()
  })
}

/**
 * Fetch the vidrift player document as a first-party embed: ad-free HTML with
 * the popup gate trusted/disabled, rewritten to run from our own origin.
 */
export async function vidriftEmbedPage(input) {
  const subpath = vidriftProxyPath(input)
  if (!subpath) {
    const err = new Error('Invalid embed path')
    err.status = 400
    throw err
  }
  const key = `vidrift:page:${subpath}`
  const hit = cacheGet(key)
  if (hit) return hit
  let html = ''
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      html = await vidriftHttp2Get(`/${subpath}`)
      break
    } catch (err) {
      lastErr = err
      if (attempt < 2) await new Promise((r) => setTimeout(r, 350 * (attempt + 1)))
    }
  }
  if (!html) throw lastErr || new Error('Could not load vidrift embed')
  vidriftAllowHostsIn(html)
  const page = sanitizeVidriftHtml(html)
  return cacheSet(key, page)
}

/**
 * Proxy a vidrift media request (playlists, segments, subtitles, API calls)
 * with the headers its CDNs expect. Returns either `{ text }` or `{ body }`
 * (a web stream) plus response status/headers.
 */
export async function vidriftProxyFetch(rawUrl, range) {
  let target
  try {
    target = new URL(String(rawUrl || ''))
  } catch {
    const err = new Error('Invalid media URL')
    err.status = 400
    throw err
  }
  if (target.protocol !== 'https:') {
    const err = new Error('Only https media URLs are allowed')
    err.status = 400
    throw err
  }
  if (vidriftPrivateHost(target.hostname) || !vidriftHostAllowed(target.hostname)) {
    const err = new Error('Media host not allowed')
    err.status = 403
    throw err
  }
  const headers = {
    'user-agent': VIDRIFT_UA,
    referer: `${VIDRIFT_ORIGIN}/`,
    origin: VIDRIFT_ORIGIN,
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
  }
  if (range) headers.range = String(range)
  const res = await fetch(target.href, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
  })
  const contentType = res.headers.get('content-type') || ''
  const encoding = res.headers.get('content-encoding') || ''
  const isPlaylist = /mpegurl/i.test(contentType) || /\.m3u8$/i.test(target.pathname)
  const isApiText = target.hostname === 'embed.vidrift.net' && /json|javascript|text\//i.test(contentType)
  if (isPlaylist || isApiText) {
    let text = await res.text()
    if (isPlaylist && res.ok) text = absolutizePlaylist(text, target.href)
    vidriftAllowHostsIn(text)
    return {
      status: res.status,
      headers: {
        'content-type': isPlaylist
          ? (contentType || 'application/vnd.apple.mpegurl')
          : (contentType || 'text/plain; charset=utf-8'),
        'cache-control': 'no-store',
      },
      text,
    }
  }
  const outHeaders = {
    'content-type': contentType || 'application/octet-stream',
    'cache-control': 'no-store',
  }
  for (const name of ['content-length', 'content-range', 'accept-ranges']) {
    const value = res.headers.get(name)
    if (value && !encoding) outHeaders[name] = value
  }
  return { status: res.status, headers: outHeaders, body: res.body }
}
