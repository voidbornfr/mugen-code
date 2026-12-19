import fs from 'node:fs'
import crypto from 'node:crypto'
import { INTEGRATIONS_FILE, ensureHome } from './paths.js'

/**
 * Built-in integrations. Every entry below is a real HTTP client for a public
 * API: connect stores the credential locally, `testIntegration` calls the
 * provider's identity endpoint, and every action is executable from the UI,
 * the REST surface and the agent tool. Nothing here is a settings card that
 * only looks connected.
 *
 * Auth model:
 *   - none   keyless public endpoints (free model lanes, local engines)
 *   - token  personal token / bot token / API key pasted by the user
 *   - oauth  authorization-code flow; the user supplies their own OAuth app
 *            client id + secret, since MUGEN ships no third-party secrets.
 */

const REQUEST_TIMEOUT_MS = 20_000
const MAX_RESPONSE_BYTES = 250_000
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000
const TEST_ORIGIN = String(process.env.MUGEN_INTEGRATION_ORIGIN || '').trim().replace(/\/+$/, '')

const TEXT = {
  owner: { type: 'string', description: 'Repository owner (user or organisation).' },
  repo: { type: 'string', description: 'Repository name.' },
  title: { type: 'string', description: 'Title.' },
  body: { type: 'string', description: 'Body text (Markdown where the provider supports it).' },
  limit: { type: 'integer', description: 'Maximum items to return.', default: 20 },
  state: { type: 'string', description: 'Filter by state.', enum: ['open', 'closed', 'all'] },
}

const enc = (v) => encodeURIComponent(String(v ?? ''))
const textParam = (description, extra = {}) => ({ type: 'string', description, ...extra })
const intParam = (description, extra = {}) => ({ type: 'integer', description, ...extra })
const boolParam = (description, extra = {}) => ({ type: 'boolean', description, ...extra })
const jsonParam = (description, extra = {}) => ({ type: 'object', description, ...extra })

function rewriteOrigin(raw) {
  if (!TEST_ORIGIN) return raw
  try {
    const url = new URL(raw)
    const test = new URL(TEST_ORIGIN)
    url.protocol = test.protocol
    url.host = test.host
    return url.toString()
  } catch {
    return raw
  }
}

function httpError(status, message, extra = {}) {
  const err = new Error(message)
  err.status = status
  Object.assign(err, extra)
  return err
}

function mask(value) {
  const s = String(value || '')
  if (!s) return ''
  if (s.length <= 8) return '••••••••'
  return `${s.slice(0, 3)}••••••••${s.slice(-4)}`
}

function primaryToken(cred = {}) {
  return String(cred.token || cred.apiKey || cred.access_token || cred.accessToken || '').trim()
}

function assertOk(def, data) {
  if (!data || typeof data !== 'object') return
  if (def.id === 'slack' && data.ok === false) {
    throw httpError(400, `Slack API error: ${data.error || 'request rejected'}`)
  }
  if (data.errors && Array.isArray(data.errors) && data.errors.length && (def.graphql || def.id === 'linear')) {
    throw httpError(400, `Linear API error: ${data.errors.map((e) => e.message || e).join('; ')}`)
  }
  if (data.error && typeof data.error === 'object' && (data.error.message || data.error.code)) {
    throw httpError(400, `${def.name} API error: ${data.error.message || data.error.code}`)
  }
}

function extractError(data, text, res) {
  if (data && typeof data === 'object') {
    if (typeof data.error === 'string' && data.error) return data.error
    if (data.error?.message) return data.error.message
    if (Array.isArray(data.errors) && data.errors.length) {
      const first = data.errors[0]
      return typeof first === 'string' ? first : (first?.message || JSON.stringify(first).slice(0, 300))
    }
    if (data.message) return String(data.message)
  }
  return String(text || '').slice(0, 300) || `${res.status} ${res.statusText}`
}

function baseUrlFor(def, cred) {
  if (def.id === 'supabase') return String(cred.url || '').replace(/\/+$/, '')
  return String(def.baseUrl || '').replace(/\/+$/, '')
}

function headersFor(def, cred) {
  const token = primaryToken(cred)
  const headers = { Accept: 'application/json', 'User-Agent': 'MUGEN/1.0' }
  if (!token) return headers
  if (def.id === 'linear') headers.Authorization = token
  else if (def.id === 'supabase') {
    headers.apikey = token
    headers.Authorization = `Bearer ${token}`
  } else headers.Authorization = `Bearer ${token}`
  if (def.id === 'notion') headers['Notion-Version'] = '2022-06-28'
  return headers
}

function cleanQuery(query) {
  const out = new URLSearchParams()
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value)) {
      for (const item of value) out.append(key, String(item))
    } else out.set(key, String(value))
  }
  return out.toString()
}

function parseMaybeJson(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return null
  try { return JSON.parse(trimmed) } catch { return null }
}

async function rawFetch(def, spec) {
  // Actions address the provider with a path relative to its base URL; the
  // Google entries use absolute URLs because they span three different hosts.
  if (!spec.url && spec.path) {
    const base = baseUrlFor(def, spec.credentials).replace(/\/+$/, '')
    const suffix = String(spec.path).startsWith('/') ? spec.path : `/${spec.path}`
    spec = { ...spec, url: `${base}${suffix}` }
  }
  const query = cleanQuery(spec.query)
  const target = spec.url || ''
  const url = rewriteOrigin(query ? `${target}${target.includes('?') ? '&' : '?'}${query}` : target)
  const headers = { ...headersFor(def, spec.credentials), ...(spec.headers || {}) }
  let body
  if (spec.form && spec.form !== null) {
    const form = new URLSearchParams()
    for (const [key, value] of Object.entries(spec.form)) {
      if (value === undefined || value === null || value === '') continue
      form.set(key, String(value))
    }
    body = form.toString()
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
  } else if (spec.body !== undefined) {
    body = JSON.stringify(spec.body)
    headers['Content-Type'] = 'application/json'
  }
  let res
  try {
    res = await fetch(url, {
      method: spec.method || 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(spec.timeoutMs || REQUEST_TIMEOUT_MS),
    })
  } catch (err) {
    const reason = err?.name === 'TimeoutError' ? 'timed out' : (err?.cause?.code || err?.message || 'network error')
    throw httpError(502, `${def.name} request failed: ${reason}`)
  }
  const text = await res.text()
  const data = parseMaybeJson(text)
  if (!res.ok) {
    throw httpError(res.status >= 500 ? 502 : 400, `${def.name} API error (${res.status}): ${extractError(data, text, res)}`, { upstreamStatus: res.status })
  }
  assertOk(def, data)
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
    return { truncated: true, preview: text.slice(0, MAX_RESPONSE_BYTES) }
  }
  return data ?? (text ? { text } : null)
}

async function request(def, spec) {
  return rawFetch(def, spec)
}

function requireParams(action, raw) {
  const params = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
  const out = {}
  for (const [key, rule] of Object.entries(action.params || {})) {
    let value = params[key]
    if (value === undefined || value === null || value === '') {
      if (rule.default !== undefined) value = rule.default
      if (value === undefined || value === null || value === '') {
        if (action.required?.includes(key)) throw httpError(400, `"${key}" is required for ${action.name}.`)
        continue
      }
    }
    if (rule.type === 'integer' || rule.type === 'number') {
      const n = Number(value)
      if (!Number.isFinite(n)) throw httpError(400, `"${key}" must be a number.`)
      if (rule.type === 'integer' && !Number.isInteger(n)) throw httpError(400, `"${key}" must be an integer.`)
      if (rule.min !== undefined && n < rule.min) throw httpError(400, `"${key}" must be at least ${rule.min}.`)
      if (rule.max !== undefined && n > rule.max) throw httpError(400, `"${key}" must be at most ${rule.max}.`)
      out[key] = n
      continue
    }
    if (rule.type === 'boolean') {
      out[key] = typeof value === 'string' ? value === 'true' : Boolean(value)
      continue
    }
    if (rule.type === 'object' || rule.type === 'array') {
      let parsed = value
      if (typeof value === 'string') {
        try { parsed = JSON.parse(value) } catch { throw httpError(400, `"${key}" must be valid JSON.`) }
      }
      if (rule.type === 'object' && (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))) {
        throw httpError(400, `"${key}" must be a JSON object.`)
      }
      if (rule.type === 'array' && !Array.isArray(parsed)) throw httpError(400, `"${key}" must be a JSON array.`)
      out[key] = parsed
      continue
    }
    const s = String(value)
    if (rule.enum && !rule.enum.includes(s)) throw httpError(400, `"${key}" must be one of: ${rule.enum.join(', ')}.`)
    if (rule.maxLength && s.length > rule.maxLength) throw httpError(400, `"${key}" is too long (max ${rule.maxLength}).`)
    out[key] = s
  }
  return out
}

function action(id, name, description, params = {}, required = [], run, risk) {
  return { id, name, description, params, required, run, risk }
}

/* ------------------------------- Google MIME ------------------------------ */

function base64url(value) {
  return Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function gmailRaw(p) {
  const to = Array.isArray(p.to) ? p.to.join(', ') : String(p.to || '')
  const lines = []
  if (p.from) lines.push(`From: ${p.from}`)
  lines.push(`To: ${to}`)
  if (p.cc) lines.push(`Cc: ${p.cc}`)
  lines.push(`Subject: ${p.subject}`)
  lines.push('MIME-Version: 1.0')
  lines.push(`Content-Type: ${p.html ? 'text/html' : 'text/plain'}; charset="UTF-8"`)
  lines.push('')
  lines.push(String(p.body || ''))
  return base64url(lines.join('\r\n'))
}

const gq = (query, variables) => ({ query, variables })

/* -------------------------------- Registry -------------------------------- */

const REGISTRY = [
  {
    id: 'github',
    name: 'GitHub',
    category: 'Code',
    blurb: 'Repositories, issues, pull requests, code search, releases and workflow runs.',
    docs: 'https://docs.github.com/rest',
    baseUrl: 'https://api.github.com',
    auth: {
      types: ['oauth', 'token'],
      fields: [
        {
          key: 'token', label: 'Personal access token', secret: true, required: true,
          placeholder: 'ghp_… or github_pat_…',
          help: 'Create a fine-grained token with repo, issues and actions read/write. Keys stay in %USERPROFILE%\\.mugen\\integrations.json.',
        },
      ],
    },
    oauth: {
      authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      scopes: 'read:user repo',
      tokenFormat: 'form',
      tokenAuth: 'body',
      tokenHeaders: { Accept: 'application/json' },
      help: 'Create an OAuth app at github.com/settings/developers. Callback URL: {callback}',
    },
    async validate(cred) {
      const me = await request(this, { method: 'GET', url: `${this.baseUrl}/user`, credentials: cred })
      return { id: me.id, name: me.name || me.login, login: me.login, avatar: me.avatar_url || '' }
    },
    actions: [
      action('get_user', 'Get authenticated user', 'Profile of the token owner.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/user' })),
      action('list_repos', 'List repositories', 'Repositories the token can access, newest first.', {
        limit: intParam('Page size.', { default: 30, min: 1, max: 100 }),
        sort: textParam('Sort order.', { enum: ['updated', 'pushed', 'full_name', 'created'], default: 'updated' }),
        visibility: textParam('Repository visibility.', { enum: ['all', 'public', 'private'], default: 'all' }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/user/repos', query: { per_page: p.limit, sort: p.sort, visibility: p.visibility } })),
      action('get_repo', 'Get repository', 'Metadata, default branch, stats and permissions.', { owner: TEXT.owner, repo: TEXT.repo }, ['owner', 'repo'], (p, ctx) => ctx.request({ method: 'GET', path: `/repos/${enc(p.owner)}/${enc(p.repo)}` })),
      action('list_issues', 'List issues', 'Issues and pull requests in a repository.', {
        owner: TEXT.owner, repo: TEXT.repo, state: TEXT.state,
        limit: intParam('Page size.', { default: 20, min: 1, max: 100 }),
        labels: textParam('Comma-separated labels.'),
      }, ['owner', 'repo'], (p, ctx) => ctx.request({
        method: 'GET', path: `/repos/${enc(p.owner)}/${enc(p.repo)}/issues`,
        query: { state: p.state || 'open', per_page: p.limit, labels: p.labels },
      })),
      action('create_issue', 'Create issue', 'Open a new issue.', {
        owner: TEXT.owner, repo: TEXT.repo, title: TEXT.title, body: TEXT.body,
        labels: { type: 'array', description: 'Label names.', items: { type: 'string' } },
        assignees: { type: 'array', description: 'GitHub logins to assign.', items: { type: 'string' } },
      }, ['owner', 'repo', 'title'], (p, ctx) => ctx.request({
        method: 'POST', path: `/repos/${enc(p.owner)}/${enc(p.repo)}/issues`,
        body: { title: p.title, body: p.body, labels: p.labels, assignees: p.assignees },
      })),
      action('comment_issue', 'Comment on issue', 'Add a comment to an issue or pull request.', {
        owner: TEXT.owner, repo: TEXT.repo, number: intParam('Issue or PR number.', { min: 1 }), body: TEXT.body,
      }, ['owner', 'repo', 'number', 'body'], (p, ctx) => ctx.request({
        method: 'POST', path: `/repos/${enc(p.owner)}/${enc(p.repo)}/issues/${p.number}/comments`, body: { body: p.body },
      })),
      action('list_pull_requests', 'List pull requests', 'Pull requests for a repository.', {
        owner: TEXT.owner, repo: TEXT.repo, state: TEXT.state,
        limit: intParam('Page size.', { default: 20, min: 1, max: 100 }),
      }, ['owner', 'repo'], (p, ctx) => ctx.request({
        method: 'GET', path: `/repos/${enc(p.owner)}/${enc(p.repo)}/pulls`, query: { state: p.state || 'open', per_page: p.limit },
      })),
      action('create_pull_request', 'Create pull request', 'Open a PR from head into base.', {
        owner: TEXT.owner, repo: TEXT.repo, title: TEXT.title, head: textParam('Source branch or owner:branch.'), base: textParam('Target branch.', { default: 'main' }), body: TEXT.body, draft: boolParam('Create as draft.'),
      }, ['owner', 'repo', 'title', 'head'], (p, ctx) => ctx.request({
        method: 'POST', path: `/repos/${enc(p.owner)}/${enc(p.repo)}/pulls`,
        body: { title: p.title, head: p.head, base: p.base || 'main', body: p.body, draft: Boolean(p.draft) },
      })),
      action('get_file', 'Read a file', 'File contents and sha at a ref.', {
        owner: TEXT.owner, repo: TEXT.repo, filePath: textParam('Path inside the repository.'), ref: textParam('Branch, tag or commit.'),
      }, ['owner', 'repo', 'filePath'], (p, ctx) => ctx.request({
        method: 'GET', path: `/repos/${enc(p.owner)}/${enc(p.repo)}/contents/${String(p.filePath).split('/').map(enc).join('/')}`, query: { ref: p.ref },
      })),
      action('search_repositories', 'Search repositories', 'GitHub repository search.', {
        query: textParam('Search query, e.g. "language:typescript agent".'), limit: intParam('Results per page.', { default: 20, min: 1, max: 100 }),
      }, ['query'], (p, ctx) => ctx.request({ method: 'GET', path: '/search/repositories', query: { q: p.query, per_page: p.limit } })),
      action('create_release', 'Create release', 'Tag and publish a release.', {
        owner: TEXT.owner, repo: TEXT.repo, tag: textParam('Tag name, e.g. v1.2.0.'), name: textParam('Release title.'), body: TEXT.body, draft: boolParam('Keep as draft.'), prerelease: boolParam('Mark as prerelease.'),
      }, ['owner', 'repo', 'tag'], (p, ctx) => ctx.request({
        method: 'POST', path: `/repos/${enc(p.owner)}/${enc(p.repo)}/releases`,
        body: { tag_name: p.tag, name: p.name || p.tag, body: p.body, draft: Boolean(p.draft), prerelease: Boolean(p.prerelease) },
      })),
      action('list_workflow_runs', 'List workflow runs', 'Recent GitHub Actions runs for a repository.', {
        owner: TEXT.owner, repo: TEXT.repo, limit: intParam('Page size.', { default: 20, min: 1, max: 100 }),
      }, ['owner', 'repo'], (p, ctx) => ctx.request({
        method: 'GET', path: `/repos/${enc(p.owner)}/${enc(p.repo)}/actions/runs`, query: { per_page: p.limit },
      })),
    ],
  },
  {
    id: 'linear',
    name: 'Linear',
    category: 'Planning',
    blurb: 'Teams, issues, projects and comments through Linear’s GraphQL API.',
    docs: 'https://developers.linear.app/docs/graphql/working-with-the-graphql-api',
    baseUrl: 'https://api.linear.app',
    graphql: true,
    auth: {
      types: ['oauth', 'token'],
      fields: [
        {
          key: 'token', label: 'Personal API key', secret: true, required: true, placeholder: 'lin_api_…',
          help: 'Settings → API → Personal API keys in Linear. Sent as the Authorization header without a Bearer prefix.',
        },
      ],
    },
    oauth: {
      authorizeUrl: 'https://linear.app/oauth/authorize',
      tokenUrl: 'https://api.linear.app/oauth/token',
      scopes: 'read,write',
      tokenFormat: 'form',
      tokenAuth: 'body',
      authorizeParams: { response_type: 'code' },
      help: 'Create an OAuth app in Linear settings → API. Callback URL: {callback}',
    },
    async validate(cred) {
      const data = await request(this, {
        method: 'POST', url: `${this.baseUrl}/graphql`, credentials: cred,
        body: gq('query { viewer { id name email } }'),
      })
      const viewer = data?.data?.viewer
      if (!viewer) throw httpError(400, 'Linear did not return a viewer for this key.')
      return { id: viewer.id, name: viewer.name, email: viewer.email }
    },
    actions: [
      action('viewer', 'Get viewer', 'The user behind this connection.', {}, [], (p, ctx) => ctx.request({ method: 'POST', path: '/graphql', body: gq('query { viewer { id name email } }') })),
      action('list_teams', 'List teams', 'All teams in the workspace.', {}, [], (p, ctx) => ctx.request({
        method: 'POST', path: '/graphql',
        body: gq('query { teams { nodes { id key name description } } }'),
      })),
      action('list_issues', 'List issues', 'Recent issues, optionally filtered by team.', {
        teamId: textParam('Team id (omit for every team).'), limit: intParam('Page size.', { default: 25, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({
        method: 'POST', path: '/graphql',
        body: gq(
          `query Issues($first: Int!, $teamId: ID) {
             issues(first: $first, filter: { team: { id: { eq: $teamId } } }) {
               nodes { id identifier title state { name } priority assignee { name } url createdAt }
             }
           }`,
          { first: p.limit, teamId: p.teamId || null },
        ),
      })),
      action('create_issue', 'Create issue', 'Create an issue in a team.', {
        teamId: textParam('Team id (required).'), title: TEXT.title, description: TEXT.body,
        priority: intParam('0 none, 1 urgent, 2 high, 3 normal, 4 low.', { min: 0, max: 4 }),
      }, ['teamId', 'title'], (p, ctx) => ctx.request({
        method: 'POST', path: '/graphql',
        body: gq(
          `mutation IssueCreate($input: IssueCreateInput!) {
             issueCreate(input: $input) { success issue { id identifier title url } }
           }`,
          { input: { teamId: p.teamId, title: p.title, description: p.description, priority: p.priority } },
        ),
      })),
      action('update_issue', 'Update issue', 'Move state, rename, reprioritise or reassign an issue.', {
        id: textParam('Issue id (UUID).'), title: TEXT.title, description: TEXT.body,
        stateId: textParam('Workflow state id.'), assigneeId: textParam('Assignee user id.'),
        priority: intParam('0–4.', { min: 0, max: 4 }),
      }, ['id'], (p, ctx) => ctx.request({
        method: 'POST', path: '/graphql',
        body: gq(
          `mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
             issueUpdate(id: $id, input: $input) { success issue { id identifier title state { name } } }
           }`,
          { id: p.id, input: { title: p.title, description: p.description, stateId: p.stateId, assigneeId: p.assigneeId, priority: p.priority } },
        ),
      })),
      action('add_comment', 'Comment on issue', 'Post a comment by issue id.', {
        issueId: textParam('Issue id (UUID).'), body: TEXT.body,
      }, ['issueId', 'body'], (p, ctx) => ctx.request({
        method: 'POST', path: '/graphql',
        body: gq(
          `mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id body url } } }`,
          { input: { issueId: p.issueId, body: p.body } },
        ),
      })),
      action('list_projects', 'List projects', 'Projects with progress and target date.', {
        limit: intParam('Page size.', { default: 25, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({
        method: 'POST', path: '/graphql',
        body: gq(
          'query Projects($first: Int!) { projects(first: $first) { nodes { id name state progress targetDate url } } }',
          { first: p.limit },
        ),
      })),
      action('list_states', 'List workflow states', 'States for a team, for use with update_issue.', {
        teamId: textParam('Team id.'),
      }, ['teamId'], (p, ctx) => ctx.request({
        method: 'POST', path: '/graphql',
        body: gq(
          'query States($teamId: ID!) { workflowStates(filter: { team: { id: { eq: $teamId } } }) { nodes { id name type } } }',
          { teamId: p.teamId },
        ),
      })),
    ],
  },
  {
    id: 'notion',
    name: 'Notion',
    category: 'Knowledge',
    blurb: 'Search pages, read blocks, query databases and create or update pages.',
    docs: 'https://developers.notion.com/reference/intro',
    baseUrl: 'https://api.notion.com',
    auth: {
      types: ['oauth', 'token'],
      fields: [
        {
          key: 'token', label: 'Internal integration token', secret: true, required: true, placeholder: 'ntn_… or secret_…',
          help: 'Create an internal integration at notion.so/my-integrations, then share the target pages or databases with it.',
        },
      ],
    },
    oauth: {
      authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
      tokenUrl: 'https://api.notion.com/v1/oauth/token',
      scopes: '',
      tokenFormat: 'json',
      tokenAuth: 'basic',
      authorizeParams: { owner: 'user', response_type: 'code' },
      help: 'Create a public integration at notion.so/my-integrations. Callback URL: {callback}',
    },
    async validate(cred) {
      const data = await request(this, { method: 'GET', url: `${this.baseUrl}/v1/users/me`, credentials: cred })
      const owner = data?.bot?.owner?.user || data?.bot?.owner?.workspace
      return { id: data.id, name: data.name || owner?.name || 'Notion workspace', type: data.type, workspace: owner?.name || '' }
    },
    actions: [
      action('search', 'Search', 'Search pages and databases shared with the integration.', {
        query: textParam('Search text. Leave empty for recent items.'),
        filter: textParam('Limit to pages or databases.', { enum: ['page', 'database'] }),
        limit: intParam('Results.', { default: 20, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({
        method: 'POST', path: '/v1/search',
        body: { query: p.query || '', page_size: p.limit, ...(p.filter ? { filter: { value: p.filter, property: 'object' } } : {}) },
      })),
      action('get_page', 'Get page', 'Page metadata and properties.', { pageId: textParam('Page id or URL slug.') }, ['pageId'], (p, ctx) => ctx.request({
        method: 'GET', path: `/v1/pages/${enc(p.pageId)}`,
      })),
      action('get_page_content', 'Read page content', 'Child blocks of a page or block.', {
        blockId: textParam('Page or block id.'), limit: intParam('Blocks to return.', { default: 100, min: 1, max: 100 }),
      }, ['blockId'], (p, ctx) => ctx.request({
        method: 'GET', path: `/v1/blocks/${enc(p.blockId)}/children`, query: { page_size: p.limit },
      })),
      action('create_page', 'Create page', 'Create a page under a parent page or database.', {
        parentType: textParam('Parent kind.', { enum: ['page_id', 'database_id'], default: 'page_id' }),
        parentId: textParam('Parent page or database id.'),
        properties: jsonParam('Notion properties object. For a page parent use { "title": { "title": [{ "text": { "content": "…" } }] } }.'),
        children: { type: 'array', description: 'Optional block objects.', items: { type: 'object' } },
      }, ['parentId', 'properties'], (p, ctx) => ctx.request({
        method: 'POST', path: '/v1/pages',
        body: { parent: { [p.parentType || 'page_id']: p.parentId }, properties: p.properties, children: p.children },
      })),
      action('update_page', 'Update page properties', 'Patch properties on an existing page.', {
        pageId: textParam('Page id.'), properties: jsonParam('Properties to change.'),
      }, ['pageId', 'properties'], (p, ctx) => ctx.request({
        method: 'PATCH', path: `/v1/pages/${enc(p.pageId)}`, body: { properties: p.properties },
      })),
      action('append_blocks', 'Append blocks', 'Append paragraph/heading/list blocks to a page.', {
        blockId: textParam('Page or block id.'), children: { type: 'array', description: 'Block objects.', items: { type: 'object' } },
      }, ['blockId', 'children'], (p, ctx) => ctx.request({
        method: 'PATCH', path: `/v1/blocks/${enc(p.blockId)}/children`, body: { children: p.children },
      })),
      action('query_database', 'Query database', 'Filter and sort a database.', {
        databaseId: textParam('Database id.'), filter: jsonParam('Notion filter object.'), sorts: { type: 'array', description: 'Sort objects.', items: { type: 'object' } },
        limit: intParam('Rows.', { default: 25, min: 1, max: 100 }),
      }, ['databaseId'], (p, ctx) => ctx.request({
        method: 'POST', path: `/v1/databases/${enc(p.databaseId)}/query`,
        body: { filter: p.filter, sorts: p.sorts, page_size: p.limit },
      })),
      action('create_database_entry', 'Create database entry', 'Create a row inside a database.', {
        databaseId: textParam('Database id.'), properties: jsonParam('Property values keyed by property name.'),
      }, ['databaseId', 'properties'], (p, ctx) => ctx.request({
        method: 'POST', path: '/v1/pages', body: { parent: { database_id: p.databaseId }, properties: p.properties },
      })),
      action('list_users', 'List users', 'People and bots in the workspace.', {
        limit: intParam('Users.', { default: 25, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/v1/users', query: { page_size: p.limit } })),
    ],
  },
  {
    id: 'slack',
    name: 'Slack',
    category: 'Communication',
    blurb: 'Read channels, post messages, reply in threads and add reactions.',
    docs: 'https://api.slack.com/methods',
    baseUrl: 'https://slack.com/api',
    auth: {
      types: ['oauth', 'token'],
      fields: [
        {
          key: 'token', label: 'Bot or user token', secret: true, required: true, placeholder: 'xoxb-…',
          help: 'Create a Slack app, add chat:write, channels:read, users:read and reactions:write, install it, then paste the bot token.',
        },
      ],
    },
    oauth: {
      authorizeUrl: 'https://slack.com/oauth/v2/authorize',
      tokenUrl: 'https://slack.com/api/oauth.v2.access',
      scopes: 'chat:write,channels:read,groups:read,users:read,reactions:write,channels:history',
      tokenFormat: 'form',
      tokenAuth: 'body',
      help: 'Create a Slack app at api.slack.com/apps. Callback URL: {callback}',
    },
    async validate(cred) {
      const data = await request(this, { method: 'POST', url: `${this.baseUrl}/auth.test`, credentials: cred })
      if (!data?.ok) throw httpError(400, `Slack rejected the token: ${data?.error || 'unknown error'}`)
      return { id: data.user_id, name: data.user, team: data.team, url: data.url || '' }
    },
    actions: [
      action('auth_test', 'Test token', 'Identify the workspace and user.', {}, [], (p, ctx) => ctx.request({ method: 'POST', path: '/auth.test' })),
      action('list_channels', 'List channels', 'Public and private channels the app can see.', {
        limit: intParam('Channels.', { default: 50, min: 1, max: 200 }),
        types: textParam('Channel types.', { default: 'public_channel,private_channel' }),
      }, [], (p, ctx) => ctx.request({
        method: 'GET', path: '/conversations.list', query: { limit: p.limit, types: p.types, exclude_archived: true },
      })),
      action('list_users', 'List users', 'Workspace members.', {
        limit: intParam('Users.', { default: 50, min: 1, max: 200 }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/users.list', query: { limit: p.limit } })),
      action('post_message', 'Post message', 'Send a message to a channel or thread.', {
        channel: textParam('Channel id or name (ids are safest).'), text: textParam('Message text. Slack mrkdwn supported.'),
        threadTs: textParam('Thread parent ts to reply in a thread.'),
      }, ['channel', 'text'], (p, ctx) => ctx.request({
        method: 'POST', path: '/chat.postMessage',
        body: { channel: p.channel, text: p.text, ...(p.threadTs ? { thread_ts: p.threadTs } : {}) },
      })),
      action('channel_history', 'Channel history', 'Recent messages in a channel.', {
        channel: textParam('Channel id.'), limit: intParam('Messages.', { default: 30, min: 1, max: 100 }),
      }, ['channel'], (p, ctx) => ctx.request({
        method: 'GET', path: '/conversations.history', query: { channel: p.channel, limit: p.limit },
      })),
      action('add_reaction', 'Add reaction', 'React to a message by channel and timestamp.', {
        channel: textParam('Channel id.'), timestamp: textParam('Message ts.'), name: textParam('Emoji name without colons, e.g. white_check_mark.'),
      }, ['channel', 'timestamp', 'name'], (p, ctx) => ctx.request({
        method: 'POST', path: '/reactions.add', body: { channel: p.channel, timestamp: p.timestamp, name: p.name },
      })),
      action('open_conversation', 'Open DM', 'Open a direct conversation with users.', {
        users: textParam('Comma-separated user ids.'),
      }, ['users'], (p, ctx) => ctx.request({
        method: 'POST', path: '/conversations.open', body: { users: p.users },
      })),
      action('set_topic', 'Set channel topic', 'Update a channel topic.', {
        channel: textParam('Channel id.'), topic: textParam('New topic.'),
      }, ['channel', 'topic'], (p, ctx) => ctx.request({
        method: 'POST', path: '/conversations.setTopic', body: { channel: p.channel, topic: p.topic },
      })),
    ],
  },
  {
    id: 'stripe',
    name: 'Stripe',
    category: 'Payments',
    blurb: 'Account, balance, customers, charges, invoices, products and prices.',
    docs: 'https://docs.stripe.com/api',
    baseUrl: 'https://api.stripe.com/v1',
    auth: {
      types: ['key'],
      fields: [
        {
          key: 'token', label: 'Secret key', secret: true, required: true, placeholder: 'sk_live_… or sk_test_…',
          help: 'Use a restricted key with read access (plus the write scopes you actually need). Never paste a publishable key.',
        },
      ],
    },
    async validate(cred) {
      const data = await request(this, { method: 'GET', url: `${this.baseUrl}/account`, credentials: cred })
      return { id: data.id, name: data.settings?.dashboard?.display_name || data.business_profile?.name || data.id, country: data.country, email: data.email }
    },
    actions: [
      action('get_account', 'Get account', 'Account identity and settings.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/account' })),
      action('get_balance', 'Get balance', 'Available and pending balances by currency.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/balance' })),
      action('list_customers', 'List customers', 'Customers, optionally by email.', {
        limit: intParam('Customers.', { default: 20, min: 1, max: 100 }), email: textParam('Exact email filter.'),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/customers', query: { limit: p.limit, email: p.email } })),
      action('create_customer', 'Create customer', 'Create a customer record.', {
        email: textParam('Customer email.'), name: textParam('Customer name.'), description: textParam('Internal description.'),
      }, [], (p, ctx) => ctx.request({
        method: 'POST', path: '/customers', form: { email: p.email, name: p.name, description: p.description },
      })),
      action('retrieve_customer', 'Retrieve customer', 'One customer by id.', { id: textParam('Customer id, e.g. cus_…') }, ['id'], (p, ctx) => ctx.request({
        method: 'GET', path: `/customers/${enc(p.id)}`,
      })),
      action('list_payment_intents', 'List payment intents', 'Recent PaymentIntents.', {
        limit: intParam('Intents.', { default: 20, min: 1, max: 100 }), customer: textParam('Filter by customer id.'),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/payment_intents', query: { limit: p.limit, customer: p.customer } })),
      action('list_charges', 'List charges', 'Recent charges.', {
        limit: intParam('Charges.', { default: 20, min: 1, max: 100 }), customer: textParam('Filter by customer id.'),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/charges', query: { limit: p.limit, customer: p.customer } })),
      action('list_invoices', 'List invoices', 'Recent invoices with status and amount.', {
        limit: intParam('Invoices.', { default: 20, min: 1, max: 100 }), customer: textParam('Filter by customer id.'), status: textParam('Invoice status.', { enum: ['draft', 'open', 'paid', 'uncollectible', 'void'] }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/invoices', query: { limit: p.limit, customer: p.customer, status: p.status } })),
      action('list_products', 'List products', 'Catalog products.', {
        limit: intParam('Products.', { default: 20, min: 1, max: 100 }), active: boolParam('Only active products.'),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/products', query: { limit: p.limit, active: p.active } })),
      action('list_prices', 'List prices', 'Prices for your products.', {
        limit: intParam('Prices.', { default: 20, min: 1, max: 100 }), product: textParam('Filter by product id.'),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/prices', query: { limit: p.limit, product: p.product } })),
    ],
  },
]

/* Sentry is registered with the rest of the token integrations below. */
REGISTRY.push(
  {
    id: 'sentry',
    name: 'Sentry',
    category: 'Monitoring',
    blurb: 'Organisations, projects, issues, events and releases.',
    docs: 'https://docs.sentry.io/api/',
    baseUrl: 'https://sentry.io/api/0',
    auth: {
      types: ['token'],
      fields: [
        {
          key: 'token', label: 'Auth token', secret: true, required: true, placeholder: 'sntrys_…',
          help: 'Create an internal integration or user auth token at sentry.io/settings/auth-tokens with project:read, event:read and issue:write.',
        },
      ],
    },
    async validate(cred) {
      const data = await request(this, { method: 'GET', url: `${this.baseUrl}/auth/`, credentials: cred })
      const user = data?.user || data
      return { id: user?.id, name: user?.name || user?.email || 'Sentry user', email: user?.email || '' }
    },
    actions: [
      action('get_user', 'Get user', 'Authenticated Sentry user.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/auth/' })),
      action('list_organizations', 'List organisations', 'Organisations visible to the token.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/organizations/' })),
      action('list_projects', 'List projects', 'Projects across organisations.', {
        org: textParam('Organisation slug (omit for all accessible projects).'),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: p.org ? `/organizations/${enc(p.org)}/projects/` : '/projects/' })),
      action('list_org_issues', 'List issues', 'Issues for an organisation, newest first.', {
        org: textParam('Organisation slug.'), query: textParam('Sentry search, e.g. is:unresolved.'),
        limit: intParam('Issues.', { default: 25, min: 1, max: 100 }),
      }, ['org'], (p, ctx) => ctx.request({
        method: 'GET', path: `/organizations/${enc(p.org)}/issues/`, query: { query: p.query || 'is:unresolved', limit: p.limit },
      })),
      action('get_issue', 'Get issue', 'Issue details and stats.', { issueId: textParam('Issue id.') }, ['issueId'], (p, ctx) => ctx.request({
        method: 'GET', path: `/issues/${enc(p.issueId)}/`,
      })),
      action('update_issue', 'Update issue', 'Resolve, ignore or reopen an issue.', {
        issueId: textParam('Issue id.'), status: textParam('New status.', { enum: ['resolved', 'unresolved', 'ignored'], default: 'resolved' }),
      }, ['issueId'], (p, ctx) => ctx.request({
        method: 'PUT', path: `/issues/${enc(p.issueId)}/`, body: { status: p.status },
      })),
      action('list_issue_events', 'List issue events', 'Occurrences for one issue.', {
        issueId: textParam('Issue id.'), limit: intParam('Events.', { default: 20, min: 1, max: 100 }),
      }, ['issueId'], (p, ctx) => ctx.request({
        method: 'GET', path: `/issues/${enc(p.issueId)}/events/`, query: { limit: p.limit },
      })),
      action('list_releases', 'List releases', 'Recent releases for an organisation.', {
        org: textParam('Organisation slug.'), limit: intParam('Releases.', { default: 20, min: 1, max: 100 }),
      }, ['org'], (p, ctx) => ctx.request({
        method: 'GET', path: `/organizations/${enc(p.org)}/releases/`, query: { per_page: p.limit },
      })),
    ],
  },
)

/* ------------------------- Remaining registry entries ---------------------- */

REGISTRY.push(
  {
    id: 'posthog',
    name: 'PostHog',
    category: 'Analytics',
    blurb: 'Projects, persons, events, insights, feature flags and HogQL queries.',
    docs: 'https://posthog.com/docs/api',
    baseUrl: 'https://us.posthog.com/api',
    auth: {
      types: ['key'],
      fields: [
        {
          key: 'token', label: 'Personal API key', secret: true, required: true, placeholder: 'phx_…',
          help: 'PostHog → Settings → Personal API keys. The key needs read access to projects, persons, events and insights.',
        },
      ],
    },
    async validate(cred) {
      const me = await request(this, { method: 'GET', url: `${this.baseUrl}/users/@me/`, credentials: cred })
      return { id: me.uuid || me.id, name: me.first_name ? `${me.first_name} ${me.last_name || ''}`.trim() : me.email, email: me.email || '' }
    },
    actions: [
      action('me', 'Get user', 'The user behind this key.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/users/@me/' })),
      action('list_projects', 'List projects', 'Projects in the organisation.', {
        limit: intParam('Projects.', { default: 25, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/projects/', query: { limit: p.limit } })),
      action('list_persons', 'List persons', 'People captured in a project.', {
        projectId: textParam('Project id (numeric).'), limit: intParam('Persons.', { default: 25, min: 1, max: 100 }),
      }, ['projectId'], (p, ctx) => ctx.request({
        method: 'GET', path: `/projects/${enc(p.projectId)}/persons/`, query: { limit: p.limit },
      })),
      action('list_events', 'List events', 'Recent captured events.', {
        projectId: textParam('Project id.'), limit: intParam('Events.', { default: 25, min: 1, max: 100 }),
      }, ['projectId'], (p, ctx) => ctx.request({
        method: 'GET', path: `/projects/${enc(p.projectId)}/events/`, query: { limit: p.limit },
      })),
      action('query', 'Run HogQL query', 'Execute a HogQL SELECT against the project.', {
        projectId: textParam('Project id.'), query: textParam('HogQL, e.g. SELECT event, count() FROM events GROUP BY event ORDER BY count() DESC LIMIT 10'),
      }, ['projectId', 'query'], (p, ctx) => ctx.request({
        method: 'POST', path: `/projects/${enc(p.projectId)}/query/`,
        body: { query: { kind: 'HogQLQuery', query: p.query } },
      })),
      action('list_insights', 'List insights', 'Saved insights and dashboards data.', {
        projectId: textParam('Project id.'), limit: intParam('Insights.', { default: 20, min: 1, max: 100 }),
      }, ['projectId'], (p, ctx) => ctx.request({
        method: 'GET', path: `/projects/${enc(p.projectId)}/insights/`, query: { limit: p.limit },
      })),
      action('list_feature_flags', 'List feature flags', 'Flags and rollout status.', {
        projectId: textParam('Project id.'), limit: intParam('Flags.', { default: 25, min: 1, max: 100 }),
      }, ['projectId'], (p, ctx) => ctx.request({
        method: 'GET', path: `/projects/${enc(p.projectId)}/feature_flags/`, query: { limit: p.limit },
      })),
      action('create_annotation', 'Create annotation', 'Mark a deploy or incident on charts.', {
        projectId: textParam('Project id.'), content: textParam('Annotation text.'), dateMarker: textParam('ISO timestamp (defaults to now).'), scope: textParam('Scope.', { enum: ['dashboard_item', 'project', 'organisation'], default: 'project' }),
      }, ['projectId', 'content'], (p, ctx) => ctx.request({
        method: 'POST', path: `/projects/${enc(p.projectId)}/annotations/`,
        body: { content: p.content, date_marker: p.dateMarker || new Date().toISOString(), scope: p.scope },
      })),
    ],
  },
  {
    id: 'resend',
    name: 'Resend',
    category: 'Email',
    blurb: 'Send transactional email, inspect messages, domains and audiences.',
    docs: 'https://resend.com/docs/api-reference/introduction',
    baseUrl: 'https://api.resend.com',
    auth: {
      types: ['key'],
      fields: [
        {
          key: 'token', label: 'API key', secret: true, required: true, placeholder: 're_…',
          help: 'Create a full-access or sending-access key in Resend → API Keys. Verify the sending domain before sending.',
        },
      ],
    },
    async validate(cred) {
      const data = await request(this, { method: 'GET', url: `${this.baseUrl}/domains`, credentials: cred })
      const rows = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : []
      return { id: 'resend', name: `${rows.length} domain${rows.length === 1 ? '' : 's'}`, domains: rows.length }
    },
    actions: [
      action('list_domains', 'List domains', 'Verified and pending sending domains.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/domains' })),
      action('send_email', 'Send email', 'Send a transactional email.', {
        from: textParam('Verified sender, e.g. MUGEN <you@yourdomain.com>.'),
        to: { type: 'array', description: 'Recipient addresses.', items: { type: 'string' } },
        subject: TEXT.title, html: textParam('HTML body.'), text: textParam('Plain-text body.'),
        cc: { type: 'array', description: 'Cc addresses.', items: { type: 'string' } },
        bcc: { type: 'array', description: 'Bcc addresses.', items: { type: 'string' } },
        replyTo: textParam('Reply-To address.'),
      }, ['from', 'to', 'subject'], (p, ctx) => ctx.request({
        method: 'POST', path: '/emails',
        body: { from: p.from, to: p.to, subject: p.subject, html: p.html, text: p.text, cc: p.cc, bcc: p.bcc, reply_to: p.replyTo },
      })),
      action('list_emails', 'List emails', 'Recently sent messages.', {
        limit: intParam('Emails.', { default: 20, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/emails', query: { limit: p.limit } })),
      action('get_email', 'Get email', 'Delivery status for one message.', { id: textParam('Email id.') }, ['id'], (p, ctx) => ctx.request({
        method: 'GET', path: `/emails/${enc(p.id)}`,
      })),
      action('list_audiences', 'List audiences', 'Audiences for contacts.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/audiences' })),
      action('create_contact', 'Create contact', 'Add a contact to an audience.', {
        audienceId: textParam('Audience id.'), email: textParam('Contact email.'), firstName: textParam('First name.'), lastName: textParam('Last name.'), unsubscribed: boolParam('Mark unsubscribed.'),
      }, ['audienceId', 'email'], (p, ctx) => ctx.request({
        method: 'POST', path: `/audiences/${enc(p.audienceId)}/contacts`,
        body: { email: p.email, first_name: p.firstName, last_name: p.lastName, unsubscribed: Boolean(p.unsubscribed) },
      })),
      action('list_contacts', 'List contacts', 'Contacts in an audience.', {
        audienceId: textParam('Audience id.'),
      }, ['audienceId'], (p, ctx) => ctx.request({ method: 'GET', path: `/audiences/${enc(p.audienceId)}/contacts` })),
    ],
  },
  {
    id: 'vercel',
    name: 'Vercel',
    category: 'Deploy',
    blurb: 'Projects, deployments, domains, environment variables and redeploys.',
    docs: 'https://vercel.com/docs/rest-api',
    baseUrl: 'https://api.vercel.com',
    auth: {
      types: ['token'],
      fields: [
        {
          key: 'token', label: 'Access token', secret: true, required: true, placeholder: 'vercel token',
          help: 'Vercel → Account Settings → Tokens. Scope the token to the team that owns the projects.',
        },
      ],
    },
    async validate(cred) {
      const user = await request(this, { method: 'GET', url: `${this.baseUrl}/v2/user`, credentials: cred })
      return { id: user.user?.id || user.id, name: user.user?.name || user.user?.username || user.user?.email, email: user.user?.email || '' }
    },
    actions: [
      action('get_user', 'Get user', 'Authenticated Vercel user.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/v2/user' })),
      action('list_projects', 'List projects', 'Projects visible to the token.', {
        limit: intParam('Projects.', { default: 20, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/v9/projects', query: { limit: p.limit } })),
      action('get_project', 'Get project', 'Project settings and latest deployment.', { id: textParam('Project id or name.') }, ['id'], (p, ctx) => ctx.request({
        method: 'GET', path: `/v9/projects/${enc(p.id)}`,
      })),
      action('list_deployments', 'List deployments', 'Deployments, optionally for one project.', {
        projectId: textParam('Project id or name.'), limit: intParam('Deployments.', { default: 20, min: 1, max: 100 }), target: textParam('Environment.', { enum: ['production', 'preview', 'development'] }),
      }, [], (p, ctx) => ctx.request({
        method: 'GET', path: '/v6/deployments', query: { projectId: p.projectId, limit: p.limit, target: p.target },
      })),
      action('get_deployment', 'Get deployment', 'State, URL and build info.', { id: textParam('Deployment id or URL.') }, ['id'], (p, ctx) => ctx.request({
        method: 'GET', path: `/v13/deployments/${enc(p.id)}`,
      })),
      action('cancel_deployment', 'Cancel deployment', 'Stop a running deployment.', { id: textParam('Deployment id.') }, ['id'], (p, ctx) => ctx.request({
        method: 'PATCH', path: `/v12/deployments/${enc(p.id)}/cancel`,
      })),
      action('redeploy', 'Redeploy', 'Create a fresh deployment from an existing one.', {
        deploymentId: textParam('Deployment id.'), name: textParam('Project name.'), target: textParam('Environment.', { enum: ['production', 'preview'], default: 'production' }),
      }, ['deploymentId', 'name'], (p, ctx) => ctx.request({
        method: 'POST', path: '/v13/deployments', body: { deploymentId: p.deploymentId, name: p.name, target: p.target || 'production' },
      })),
      action('list_domains', 'List domains', 'Domains on the account or team.', {
        limit: intParam('Domains.', { default: 20, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/v5/domains', query: { limit: p.limit } })),
      action('list_env_vars', 'List environment variables', 'Environment variables for a project (values decrypted where permitted).', {
        id: textParam('Project id or name.'),
      }, ['id'], (p, ctx) => ctx.request({ method: 'GET', path: `/v9/projects/${enc(p.id)}/env` })),
    ],
  },
  {
    id: 'supabase',
    name: 'Supabase',
    category: 'Data',
    blurb: 'REST rows, RPC functions, auth users and storage buckets in your project.',
    docs: 'https://supabase.com/docs/guides/api',
    baseUrl: '',
    auth: {
      types: ['key'],
      fields: [
        {
          key: 'url', label: 'Project URL', secret: false, required: true, placeholder: 'https://abcdefgh.supabase.co',
          help: 'Project Settings → API → Project URL.',
        },
        {
          key: 'apiKey', label: 'Service role key', secret: true, required: true, placeholder: 'service_role key',
          help: 'Service role bypasses row-level security. Prefer an anon key plus RLS for reads; use the service key only for admin work.',
        },
      ],
    },
    async validate(cred) {
      if (!/^https?:\/\//i.test(String(cred.url || ''))) throw httpError(400, 'Supabase needs a full https:// project URL.')
      const data = await request(this, { method: 'GET', url: `${String(cred.url).replace(/\/+$/, '')}/rest/v1/`, credentials: cred })
      return { id: cred.url, name: new URL(cred.url).hostname, tables: data?.definitions ? Object.keys(data.definitions).length : null }
    },
    actions: [
      action('list_tables', 'List tables', 'OpenAPI root for the project’s REST schema.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/rest/v1/' })),
      action('select_rows', 'Select rows', 'Read rows from a table with PostgREST syntax.', {
        table: textParam('Table name.'), select: textParam('Columns, e.g. id,name or * (default).'),
        filter: textParam('Raw PostgREST filters, e.g. status=eq.active&order=created_at.desc'),
        limit: intParam('Rows.', { default: 50, min: 1, max: 1000 }),
      }, ['table'], (p, ctx) => ctx.request({
        method: 'GET', path: `/rest/v1/${enc(p.table)}?${p.filter ? `${p.filter}&` : ''}select=${enc(p.select || '*')}&limit=${p.limit}`,
        headers: { Prefer: 'return=representation' },
      })),
      action('insert_rows', 'Insert rows', 'Insert one object or an array of rows.', {
        table: textParam('Table name.'), rows: { type: 'array', description: 'Row objects to insert.', items: { type: 'object' } },
      }, ['table', 'rows'], (p, ctx) => ctx.request({
        method: 'POST', path: `/rest/v1/${enc(p.table)}`,
        headers: { Prefer: 'return=representation' }, body: p.rows,
      })),
      action('update_rows', 'Update rows', 'Patch rows matching a raw filter.', {
        table: textParam('Table name.'), filter: textParam('PostgREST filter, e.g. id=eq.42'), patch: jsonParam('Columns to change.'),
      }, ['table', 'filter', 'patch'], (p, ctx) => ctx.request({
        method: 'PATCH', path: `/rest/v1/${enc(p.table)}?${p.filter}`,
        headers: { Prefer: 'return=representation' }, body: p.patch,
      })),
      action('delete_rows', 'Delete rows', 'Delete rows matching a raw filter.', {
        table: textParam('Table name.'), filter: textParam('PostgREST filter, e.g. id=eq.42'),
      }, ['table', 'filter'], (p, ctx) => ctx.request({
        method: 'DELETE', path: `/rest/v1/${enc(p.table)}?${p.filter}`, headers: { Prefer: 'return=representation' },
      })),
      action('rpc', 'Call RPC', 'Invoke a Postgres function exposed through PostgREST.', {
        fn: textParam('Function name.'), args: jsonParam('Function arguments.'),
      }, ['fn'], (p, ctx) => ctx.request({ method: 'POST', path: `/rest/v1/rpc/${enc(p.fn)}`, body: p.args || {} })),
      action('auth_users', 'List auth users', 'Auth users via the admin API (service role required).', {
        page: intParam('Page.', { default: 1, min: 1 }), perPage: intParam('Per page.', { default: 50, min: 1, max: 1000 }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/auth/v1/admin/users', query: { page: p.page, per_page: p.perPage } })),
      action('list_buckets', 'List storage buckets', 'Storage buckets in the project.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/storage/v1/bucket' })),
      action('create_signed_url', 'Create signed URL', 'Temporary download URL for a stored object.', {
        bucket: textParam('Bucket id.'), filePath: textParam('Object path inside the bucket.'), expiresIn: intParam('Seconds until expiry.', { default: 3600, min: 30, max: 604800 }),
      }, ['bucket', 'filePath'], (p, ctx) => ctx.request({
        method: 'POST', path: `/storage/v1/object/sign/${enc(p.bucket)}/${String(p.filePath).split('/').map(enc).join('/')}`,
        body: { expiresIn: p.expiresIn },
      })),
    ],
  },
  {
    id: 'google',
    name: 'Google Workspace',
    category: 'Productivity',
    blurb: 'Gmail, Calendar and Drive with your own OAuth client.',
    docs: 'https://developers.google.com/workspace',
    baseUrl: 'https://openidconnect.googleapis.com',
    auth: {
      types: ['oauth', 'token'],
      fields: [
        {
          key: 'accessToken', label: 'Access token', secret: true, required: true, placeholder: 'ya29.…',
          help: 'Short-lived OAuth access token. Prefer the OAuth connection so MUGEN can refresh it automatically.',
        },
        {
          key: 'refreshToken', label: 'Refresh token (optional)', secret: true, required: false, placeholder: '1//…',
          help: 'With a refresh token and client id/secret, MUGEN renews the access token when it expires.',
        },
        {
          key: 'clientId', label: 'OAuth client id (optional)', secret: false, required: false, placeholder: '….apps.googleusercontent.com',
        },
        {
          key: 'clientSecret', label: 'OAuth client secret (optional)', secret: true, required: false, placeholder: 'GOCSPX-…',
        },
      ],
    },
    oauth: {
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: 'openid email profile https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/drive',
      tokenFormat: 'form',
      tokenAuth: 'body',
      authorizeParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
      help: 'Create an OAuth 2.0 Client ID (Web application) in Google Cloud Console. Authorised redirect URI: {callback}',
    },
    async validate(cred) {
      const me = await request(this, { method: 'GET', url: 'https://openidconnect.googleapis.com/v1/userinfo', credentials: cred })
      return { id: me.sub, name: me.name || me.email, email: me.email || '', picture: me.picture || '' }
    },
    actions: [
      action('gmail_profile', 'Gmail profile', 'Address and mailbox counters.', {}, [], (p, ctx) => ctx.request({
        method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      })),
      action('gmail_list', 'List Gmail messages', 'Search the mailbox with Gmail query syntax.', {
        query: textParam('Gmail query, e.g. is:unread newer_than:2d'), limit: intParam('Messages.', { default: 20, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({
        method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages', query: { q: p.query, maxResults: p.limit },
      })),
      action('gmail_get', 'Get Gmail message', 'Full or metadata view of one message.', {
        id: textParam('Message id.'), format: textParam('Response format.', { enum: ['full', 'metadata', 'minimal', 'raw'], default: 'full' }),
      }, ['id'], (p, ctx) => ctx.request({
        method: 'GET', url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${enc(p.id)}`, query: { format: p.format },
      })),
      action('gmail_send', 'Send Gmail', 'Compose and send a plain-text or HTML email.', {
        to: textParam('Recipient(s), comma separated.'), subject: TEXT.title, body: textParam('Email body.'),
        cc: textParam('Cc, comma separated.'), html: boolParam('Send body as HTML.'), from: textParam('Optional From address for an alias.'),
      }, ['to', 'subject', 'body'], (p, ctx) => ctx.request({
        method: 'POST', url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
        body: { raw: gmailRaw(p) },
      })),
      action('gmail_modify', 'Modify Gmail labels', 'Add or remove labels on a message.', {
        id: textParam('Message id.'),
        add: { type: 'array', description: 'Label ids to add.', items: { type: 'string' } },
        remove: { type: 'array', description: 'Label ids to remove.', items: { type: 'string' } },
      }, ['id'], (p, ctx) => ctx.request({
        method: 'POST', url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${enc(p.id)}/modify`,
        body: { addLabelIds: p.add || [], removeLabelIds: p.remove || [] },
      })),
      action('calendar_list', 'List calendar events', 'Events in a time window.', {
        calendarId: textParam('Calendar id (default primary).'), timeMin: textParam('ISO start (default now).'), timeMax: textParam('ISO end.'),
        query: textParam('Free-text search.'), limit: intParam('Events.', { default: 25, min: 1, max: 250 }),
      }, [], (p, ctx) => ctx.request({
        method: 'GET', url: `https://www.googleapis.com/calendar/v3/calendars/${enc(p.calendarId || 'primary')}/events`,
        query: { timeMin: p.timeMin || new Date().toISOString(), timeMax: p.timeMax, q: p.query, maxResults: p.limit, singleEvents: true, orderBy: 'startTime' },
      })),
      action('calendar_create', 'Create calendar event', 'Add an event to a calendar.', {
        calendarId: textParam('Calendar id (default primary).'), summary: TEXT.title, description: TEXT.body, location: textParam('Location.'),
        start: textParam('ISO start, e.g. 2026-01-15T10:00:00-05:00'), end: textParam('ISO end.'),
        attendees: { type: 'array', description: 'Attendee email addresses.', items: { type: 'string' } },
      }, ['summary', 'start', 'end'], (p, ctx) => ctx.request({
        method: 'POST', url: `https://www.googleapis.com/calendar/v3/calendars/${enc(p.calendarId || 'primary')}/events`,
        body: {
          summary: p.summary, description: p.description, location: p.location,
          start: { dateTime: p.start }, end: { dateTime: p.end },
          ...(p.attendees?.length ? { attendees: p.attendees.map((email) => ({ email })) } : {}),
        },
      })),
      action('calendar_list_calendars', 'List calendars', 'Calendars in the account.', {}, [], (p, ctx) => ctx.request({
        method: 'GET', url: 'https://www.googleapis.com/calendar/v3/users/me/calendarList',
      })),
      action('drive_list', 'List Drive files', 'Search and list files.', {
        query: textParam('Drive query, e.g. name contains "roadmap" and trashed = false'),
        limit: intParam('Files.', { default: 25, min: 1, max: 100 }), folderId: textParam('Only files inside this folder id.'),
      }, [], (p, ctx) => ctx.request({
        method: 'GET', url: 'https://www.googleapis.com/drive/v3/files',
        query: {
          q: [p.query, p.folderId ? `'${p.folderId}' in parents` : ''].filter(Boolean).join(' and ') || undefined,
          pageSize: p.limit,
          fields: 'files(id,name,mimeType,modifiedTime,size,webViewLink),nextPageToken',
        },
      })),
      action('drive_get', 'Get Drive file', 'Metadata for one file.', {
        fileId: textParam('File id.'), fields: textParam('Partial fields.', { default: 'id,name,mimeType,modifiedTime,size,webViewLink,parents' }),
      }, ['fileId'], (p, ctx) => ctx.request({
        method: 'GET', url: `https://www.googleapis.com/drive/v3/files/${enc(p.fileId)}`, query: { fields: p.fields },
      })),
      action('drive_create_folder', 'Create Drive folder', 'Create a folder, optionally inside another.', {
        name: TEXT.title, parentId: textParam('Parent folder id (omit for My Drive).'),
      }, ['name'], (p, ctx) => ctx.request({
        method: 'POST', url: 'https://www.googleapis.com/drive/v3/files',
        body: { name: p.name, mimeType: 'application/vnd.google-apps.folder', parents: p.parentId ? [p.parentId] : undefined },
      })),
      action('drive_share', 'Share Drive file', 'Grant a user read or write access.', {
        fileId: textParam('File id.'), email: textParam('Recipient email.'), role: textParam('Role.', { enum: ['reader', 'commenter', 'writer'], default: 'reader' }),
      }, ['fileId', 'email'], (p, ctx) => ctx.request({
        method: 'POST', url: `https://www.googleapis.com/drive/v3/files/${enc(p.fileId)}/permissions`,
        query: { sendNotificationEmail: true },
        body: { type: 'user', role: p.role, emailAddress: p.email },
      })),
    ],
  },
  {
    id: 'hubspot',
    name: 'HubSpot',
    category: 'CRM',
    blurb: 'Contacts, companies, deals, notes and owner lookup.',
    docs: 'https://developers.hubspot.com/docs/api/overview',
    baseUrl: 'https://api.hubapi.com',
    auth: {
      types: ['oauth', 'token'],
      fields: [
        {
          key: 'token', label: 'Private app access token', secret: true, required: true, placeholder: 'pat-…',
          help: 'Settings → Integrations → Private Apps. Grant crm.objects.contacts/deals read+write scopes.',
        },
      ],
    },
    oauth: {
      authorizeUrl: 'https://app.hubspot.com/oauth/authorize',
      tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
      scopes: 'crm.objects.contacts.read crm.objects.contacts.write crm.objects.companies.read crm.objects.deals.read crm.objects.deals.write',
      tokenFormat: 'form',
      tokenAuth: 'body',
      help: 'Create a public app at developers.hubspot.com. Redirect URL: {callback}',
    },
    async validate(cred) {
      const data = await request(this, { method: 'GET', url: `${this.baseUrl}/crm/v3/objects/contacts`, query: { limit: 1 }, credentials: cred })
      return { id: 'hubspot', name: 'HubSpot portal', contacts: data?.total ?? data?.results?.length ?? 0 }
    },
    actions: [
      action('list_contacts', 'List contacts', 'Contacts with selected properties.', {
        limit: intParam('Contacts.', { default: 20, min: 1, max: 100 }), properties: textParam('Comma-separated properties.', { default: 'email,firstname,lastname,lifecyclestage' }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/crm/v3/objects/contacts', query: { limit: p.limit, properties: p.properties } })),
      action('get_contact', 'Get contact', 'One contact by id or email.', {
        id: textParam('Contact id.'), idProperty: textParam('Lookup property.', { enum: ['id', 'email'], default: 'id' }),
        properties: textParam('Comma-separated properties.'),
      }, ['id'], (p, ctx) => ctx.request({
        method: 'GET', path: `/crm/v3/objects/contacts/${enc(p.id)}`, query: { idProperty: p.idProperty, properties: p.properties },
      })),
      action('create_contact', 'Create contact', 'Create a contact from properties.', {
        properties: jsonParam('Contact properties, e.g. { "email": "a@b.com", "firstname": "Ada" }.'),
      }, ['properties'], (p, ctx) => ctx.request({ method: 'POST', path: '/crm/v3/objects/contacts', body: { properties: p.properties } })),
      action('update_contact', 'Update contact', 'Patch a contact’s properties.', {
        id: textParam('Contact id.'), properties: jsonParam('Properties to change.'),
      }, ['id', 'properties'], (p, ctx) => ctx.request({ method: 'PATCH', path: `/crm/v3/objects/contacts/${enc(p.id)}`, body: { properties: p.properties } })),
      action('search_contacts', 'Search contacts', 'Filter, sort and page contacts.', {
        filterGroups: { type: 'array', description: 'HubSpot filterGroups array.', items: { type: 'object' } },
        query: textParam('Free-text query.'), limit: intParam('Results.', { default: 20, min: 1, max: 100 }),
        properties: { type: 'array', description: 'Properties to return.', items: { type: 'string' } },
      }, [], (p, ctx) => ctx.request({
        method: 'POST', path: '/crm/v3/objects/contacts/search',
        body: { filterGroups: p.filterGroups, query: p.query, limit: p.limit, properties: p.properties },
      })),
      action('list_companies', 'List companies', 'Companies with selected properties.', {
        limit: intParam('Companies.', { default: 20, min: 1, max: 100 }), properties: textParam('Comma-separated properties.', { default: 'name,domain,industry' }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/crm/v3/objects/companies', query: { limit: p.limit, properties: p.properties } })),
      action('list_deals', 'List deals', 'Deals with selected properties.', {
        limit: intParam('Deals.', { default: 20, min: 1, max: 100 }), properties: textParam('Comma-separated properties.', { default: 'dealname,amount,dealstage,closedate' }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/crm/v3/objects/deals', query: { limit: p.limit, properties: p.properties } })),
      action('create_deal', 'Create deal', 'Create a deal from properties.', {
        properties: jsonParam('Deal properties, e.g. { "dealname": "Renewal", "amount": "5000" }.'),
      }, ['properties'], (p, ctx) => ctx.request({ method: 'POST', path: '/crm/v3/objects/deals', body: { properties: p.properties } })),
      action('create_note', 'Create note', 'Attach a note to a contact, company or deal.', {
        body: textParam('Note body.'), contactId: textParam('Contact id.'), companyId: textParam('Company id.'), dealId: textParam('Deal id.'),
      }, ['body'], (p, ctx) => {
        const body = { properties: { hs_timestamp: new Date().toISOString(), hs_note_body: p.body } }
        const associations = []
        if (p.contactId) associations.push({ to: { id: p.contactId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }] })
        if (p.companyId) associations.push({ to: { id: p.companyId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 190 }] })
        if (p.dealId) associations.push({ to: { id: p.dealId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 214 }] })
        return ctx.request({ method: 'POST', path: '/crm/v3/objects/notes', body: { ...body, associations } })
      }),
      action('list_owners', 'List owners', 'CRM owners for assignment.', {
        limit: intParam('Owners.', { default: 50, min: 1, max: 100 }),
      }, [], (p, ctx) => ctx.request({ method: 'GET', path: '/crm/v3/owners', query: { limit: p.limit } })),
    ],
  },
  {
    id: 'ollama',
    name: 'Ollama',
    category: 'Models',
    blurb: 'Local models on this machine. No key, no quota, no data leaving the host.',
    docs: 'https://github.com/ollama/ollama/blob/main/docs/api.md',
    baseUrl: 'http://127.0.0.1:11434/v1',
    auth: { types: ['none'], fields: [] },
    async validate() {
      const data = await request(this, { method: 'GET', url: `${this.baseUrl}/models`, credentials: {}, timeoutMs: 4000 })
      const rows = Array.isArray(data?.data) ? data.data : []
      return { id: 'ollama', name: `${rows.length} local models`, models: rows.length }
    },
    actions: [
      action('list_models', 'List local models', 'Models installed in Ollama.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/models', timeoutMs: 8000 })),
      action('chat', 'Chat completion', 'Run a local model.', {
        model: textParam('Installed model id, e.g. qwen2.5-coder:7b.'),
        messages: { type: 'array', description: 'OpenAI messages array.', items: { type: 'object' } },
        temperature: { type: 'number', description: 'Sampling temperature.', default: 0.2, min: 0, max: 2 },
      }, ['model', 'messages'], (p, ctx) => ctx.request({
        method: 'POST', path: '/chat/completions',
        body: { model: p.model, messages: p.messages, temperature: p.temperature, stream: false },
        timeoutMs: 300_000,
      })),
    ],
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    category: 'Models',
    blurb: 'The LM Studio local server on port 1234, keyless and private.',
    docs: 'https://lmstudio.ai/docs/local-server',
    baseUrl: 'http://127.0.0.1:1234/v1',
    auth: { types: ['none'], fields: [] },
    async validate() {
      const data = await request(this, { method: 'GET', url: `${this.baseUrl}/models`, credentials: {}, timeoutMs: 4000 })
      const rows = Array.isArray(data?.data) ? data.data : []
      return { id: 'lmstudio', name: `${rows.length} local models`, models: rows.length }
    },
    actions: [
      action('list_models', 'List local models', 'Models loaded in LM Studio.', {}, [], (p, ctx) => ctx.request({ method: 'GET', path: '/models', timeoutMs: 8000 })),
      action('chat', 'Chat completion', 'Run a local model.', {
        model: textParam('Loaded model id.'),
        messages: { type: 'array', description: 'OpenAI messages array.', items: { type: 'object' } },
        temperature: { type: 'number', description: 'Sampling temperature.', default: 0.2, min: 0, max: 2 },
      }, ['model', 'messages'], (p, ctx) => ctx.request({
        method: 'POST', path: '/chat/completions',
        body: { model: p.model, messages: p.messages, temperature: p.temperature, stream: false },
        timeoutMs: 300_000,
      })),
    ],
  },
)

/* ------------------------------- Definitions ------------------------------ */

const BY_ID = new Map(REGISTRY.map((def) => [def.id, def]))
const OAUTH_PENDING = new Map()

function inferredRisk(act) {
  if (act.risk) return act.risk
  const id = String(act.id || '')
  if (/^(delete|destroy|drop|cancel)/.test(id)) return 'destructive'
  if (/^(get|list|search|retrieve|select|viewer|me$|auth_test|query|channel_history|gmail_profile)/.test(id)) return 'read'
  return 'exec'
}

for (const def of REGISTRY) {
  for (const act of def.actions) {
    if (!act.id || typeof act.run !== 'function') throw new Error(`Integration ${def.id} has an invalid action.`)
    act.risk = inferredRisk(act)
  }
}

function customDefinition(item) {
  const authType = ['token', 'key', 'none'].includes(item.authType) ? item.authType : 'token'
  const headerName = String(item.headerName || 'Authorization').trim() || 'Authorization'
  const fields = authType === 'none' ? [] : [
    {
      key: 'token',
      label: authType === 'key' ? 'API key' : 'Access token',
      type: 'secret',
      required: true,
      placeholder: authType === 'key' ? 'Paste your API key' : 'Paste your token',
    },
  ]
  return {
    id: item.id,
    name: item.name,
    category: 'Custom',
    custom: true,
    blurb: item.blurb || `Custom REST integration (${item.baseUrl}).`,
    docs: item.docs || item.baseUrl,
    baseUrl: item.baseUrl,
    auth: {
      types: [authType],
      fields,
      headers: (creds) => {
        if (authType === 'none' || !creds?.token) return {}
        if (headerName.toLowerCase() === 'authorization') return { Authorization: `Bearer ${creds.token}` }
        return { [headerName]: creds.token }
      },
    },
    async validate(credentials) {
      await request(this, { method: 'GET', url: this.baseUrl, credentials, timeoutMs: 8000 }).catch(() => null)
      return { id: this.id, name: this.name }
    },
    actions: [
      action('request', 'HTTP request', 'Call any endpoint under this integration base URL.', {
        method: textParam('HTTP method (GET, POST, PUT, PATCH, DELETE).', { default: 'GET' }),
        path: textParam('Relative path (e.g. /v1/items).', { default: '/' }),
        body: { type: 'object', description: 'Optional JSON request body.' },
      }, [], (p, ctx) => ctx.request({
        method: String(p.method || 'GET').toUpperCase(),
        path: String(p.path || '/'),
        ...(p.body !== undefined ? { body: p.body } : {}),
      })),
    ],
  }
}

function allDefinitions(store = loadStore()) {
  const custom = Array.isArray(store.custom) ? store.custom.map(customDefinition) : []
  return [...REGISTRY, ...custom]
}

export function integrationDefinitions() {
  return allDefinitions()
}

export function getIntegrationDefinition(id) {
  const key = String(id || '')
  return BY_ID.get(key) || allDefinitions().find((d) => d.id === key) || null
}

function publicAction(act) {
  return {
    id: act.id,
    name: act.name,
    description: act.description,
    risk: act.risk,
    parameters: { type: 'object', properties: act.params, required: act.required || [] },
  }
}

function publicFields(def, connection) {
  return (def.auth.fields || []).map((field) => ({
    key: field.key,
    label: field.label,
    secret: field.secret !== false,
    required: Boolean(field.required),
    placeholder: field.placeholder || '',
    help: field.help || '',
    saved: connection?.credentials?.[field.key]
      ? (field.secret === false ? String(connection.credentials[field.key]) : mask(connection.credentials[field.key]))
      : '',
  }))
}

export function publicIntegration(def, connection) {
  const connected = Boolean(connection)
  return {
    id: def.id,
    name: def.name,
    category: def.category,
    blurb: def.blurb,
    docs: def.docs,
    authTypes: def.auth.types,
    fields: publicFields(def, connection),
    oauth: def.oauth
      ? {
          supported: true,
          callbackPath: `/api/integrations/${def.id}/oauth/callback`,
          help: def.oauth.help || '',
          clientId: connection?.oauthClient?.clientId ? `${String(connection.oauthClient.clientId).slice(0, 8)}…` : '',
          hasClient: Boolean(connection?.oauthClient?.clientId && connection?.oauthClient?.clientSecret),
        }
      : null,
    connected,
    authType: connection?.authType || null,
    account: connection?.account || null,
    connectedAt: connection?.connectedAt || null,
    lastTestAt: connection?.lastTestAt || null,
    lastError: connection?.lastError || '',
    custom: Boolean(def.custom),
    baseUrl: def.baseUrl || '',
    actions: def.actions.map(publicAction),
  }
}

/* --------------------------------- Storage -------------------------------- */

let storeCache = null

function emptyStore() {
  return { version: 1, connections: {}, custom: [] }
}

function loadStore({ fresh = false } = {}) {
  if (storeCache && !fresh) return storeCache
  let stored = null
  try { stored = JSON.parse(fs.readFileSync(INTEGRATIONS_FILE, 'utf8')) } catch { stored = null }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) stored = emptyStore()
  if (!stored.connections || typeof stored.connections !== 'object' || Array.isArray(stored.connections)) stored.connections = {}
  if (!Array.isArray(stored.custom)) stored.custom = []
  const customIds = new Set(stored.custom.map((c) => c?.id).filter(Boolean))
  for (const [id, conn] of Object.entries(stored.connections)) {
    if ((!BY_ID.has(id) && !customIds.has(id)) || !conn || typeof conn !== 'object' || !conn.credentials) delete stored.connections[id]
  }
  storeCache = stored
  return stored
}

function saveStore(store) {
  ensureHome()
  const tmp = `${INTEGRATIONS_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch {}
  fs.renameSync(tmp, INTEGRATIONS_FILE)
  storeCache = store
}

function connectionFor(id) {
  return loadStore().connections[id] || null
}

/** Plain-text summary the agent tool can read without exposing secrets. */
export function connectedIntegrationSummary() {
  const store = loadStore()
  return allDefinitions(store)
    .filter((def) => store.connections[def.id])
    .map((def) => ({
      id: def.id,
      name: def.name,
      account: store.connections[def.id].account || null,
      actions: def.actions.map((act) => ({ id: act.id, name: act.name, description: act.description, risk: act.risk })),
    }))
}

/* -------------------------------- OAuth ---------------------------------- */

function prunePending() {
  const now = Date.now()
  for (const [state, pending] of OAUTH_PENDING) {
    if (now - pending.createdAt > OAUTH_STATE_TTL_MS) OAUTH_PENDING.delete(state)
  }
  while (OAUTH_PENDING.size > 60) {
    const first = OAUTH_PENDING.keys().next().value
    OAUTH_PENDING.delete(first)
  }
}

function oauthCallbackUrl(id, origin) {
  return `${String(origin).replace(/\/+$/, '')}/api/integrations/${id}/oauth/callback`
}

export function beginOAuth(id, { clientId, clientSecret, origin } = {}) {
  const def = getIntegrationDefinition(id)
  if (!def?.oauth) throw httpError(404, 'That integration does not use OAuth.')
  const connection = connectionFor(id)
  const storedClient = connection?.oauthClient || {}
  const cid = String(clientId || storedClient.clientId || '').trim()
  const secret = String(clientSecret || storedClient.clientSecret || '').trim()
  if (!cid || !secret) {
    throw httpError(400, `${def.name} OAuth needs your own OAuth app client id and client secret. Create the app with the callback URL shown here, then paste both.`)
  }
  if (!/^https?:\/\/[^/\s]+/i.test(String(origin || ''))) throw httpError(400, 'A local origin is required to build the OAuth callback.')
  const redirectUri = oauthCallbackUrl(def.id, origin)
  const state = crypto.randomBytes(24).toString('hex')
  const params = new URLSearchParams({
    client_id: cid,
    redirect_uri: redirectUri,
    response_type: 'code',
    state,
    ...(def.oauth.scopes ? { scope: def.oauth.scopes } : {}),
    ...(def.oauth.authorizeParams || {}),
  })
  ensureHome()
  prunePending()
  OAUTH_PENDING.set(state, {
    integrationId: def.id,
    clientId: cid,
    clientSecret: secret,
    redirectUri,
    createdAt: Date.now(),
  })
  return { url: rewriteOrigin(`${def.oauth.authorizeUrl}?${params.toString()}`), redirectUri, state }
}

async function postTokenRequest(url, { form, json, headers, auth }) {
  const target = rewriteOrigin(url)
  const requestHeaders = { Accept: 'application/json', 'User-Agent': 'MUGEN/1.0', ...(headers || {}) }
  let body
  if (json !== undefined) {
    body = JSON.stringify(json)
    requestHeaders['Content-Type'] = 'application/json'
  } else {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(form || {})) {
      if (value === undefined || value === null || value === '') continue
      search.set(key, String(value))
    }
    body = search.toString()
    requestHeaders['Content-Type'] = 'application/x-www-form-urlencoded'
  }
  if (auth) requestHeaders.Authorization = `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString('base64')}`
  let res
  try {
    res = await fetch(target, { method: 'POST', headers: requestHeaders, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch (err) {
    throw httpError(502, `OAuth token request failed: ${err?.cause?.code || err?.message || 'network error'}`)
  }
  const text = await res.text()
  const data = parseMaybeJson(text)
  if (!res.ok || data?.error) {
    const detail = data?.error_description || data?.error?.message || data?.error || text.slice(0, 300) || `${res.status}`
    throw httpError(400, `OAuth token request failed: ${detail}`)
  }
  if (data?.ok === false) throw httpError(400, `OAuth token request failed: ${data.error || 'provider rejected the exchange'}`)
  return data || {}
}

async function exchangeCode(def, oauthClient, code, redirectUri) {
  const oauth = def.oauth
  const form = { grant_type: 'authorization_code', code, redirect_uri: redirectUri }
  const json = {}
  if (oauth.tokenAuth === 'basic') {
    json.grant_type = 'authorization_code'
    json.code = code
    json.redirect_uri = redirectUri
  } else {
    form.client_id = oauthClient.clientId
    form.client_secret = oauthClient.clientSecret
    json.client_id = oauthClient.clientId
    json.client_secret = oauthClient.clientSecret
  }
  if (oauth.tokenFormat === 'json') {
    json.grant_type = 'authorization_code'
    json.code = code
    json.redirect_uri = redirectUri
  }
  return postTokenRequest(oauth.tokenUrl, {
    form: oauth.tokenFormat === 'json' ? undefined : form,
    json: oauth.tokenFormat === 'json' ? json : undefined,
    headers: oauth.tokenHeaders || {},
    auth: oauth.tokenAuth === 'basic'
      ? { user: oauthClient.clientId, password: oauthClient.clientSecret }
      : undefined,
  })
}

function tokenFields(data) {
  const access = data.access_token || data.accessToken || data.authed_user?.access_token || ''
  if (!access) throw httpError(400, 'OAuth exchange returned no access token.')
  const expiresIn = Number(data.expires_in || data.expiresIn || 0)
  return {
    access_token: access,
    refresh_token: data.refresh_token || data.refreshToken || '',
    token_type: data.token_type || 'Bearer',
    scope: data.scope || '',
    expires_at: expiresIn ? Date.now() + expiresIn * 1000 : 0,
  }
}

export async function completeOAuth(id, { code, state, origin } = {}) {
  const def = getIntegrationDefinition(id)
  if (!def?.oauth) throw httpError(404, 'That integration does not use OAuth.')
  const pending = OAUTH_PENDING.get(String(state || ''))
  if (!pending || pending.integrationId !== def.id) throw httpError(400, 'This OAuth callback is unknown or expired. Start the connection again from MUGEN.')
  if (Date.now() - pending.createdAt > OAUTH_STATE_TTL_MS) {
    OAUTH_PENDING.delete(String(state))
    throw httpError(400, 'The OAuth request expired. Start again from MUGEN.')
  }
  if (!code) throw httpError(400, 'The provider did not return an authorization code.')
  OAUTH_PENDING.delete(String(state))
  const oauthClient = { clientId: pending.clientId, clientSecret: pending.clientSecret }
  const data = await exchangeCode(def, oauthClient, String(code), pending.redirectUri)
  const credentials = tokenFields(data)
  const store = loadStore({ fresh: true })
  const previous = store.connections[def.id] || {}
  const connection = {
    authType: 'oauth',
    credentials: { ...credentials, ...(previous.authType === 'oauth' ? { ...previous.credentials, ...credentials } : {}) },
    oauthClient,
    account: previous.account || null,
    connectedAt: Date.now(),
    lastTestAt: null,
    lastError: '',
    ...(origin ? { origin } : {}),
  }
  try {
    connection.account = await def.validate(connection.credentials)
    connection.lastTestAt = Date.now()
  } catch (err) {
    connection.lastError = err?.message || String(err)
  }
  store.connections[def.id] = connection
  saveStore(store)
  return { integration: publicIntegration(def, connection), warning: connection.lastError || '' }
}

async function ensureFreshToken(def, connection) {
  const cred = connection.credentials || {}
  if (connection.authType !== 'oauth') return cred
  const expiresAt = Number(cred.expires_at || 0)
  if (!expiresAt || expiresAt - Date.now() > 60_000) return cred
  if (!cred.refresh_token) return cred
  const oauth = def.oauth
  const client = connection.oauthClient
  if (!oauth || !client?.clientId || !client?.clientSecret) return cred
  const form = {
    grant_type: 'refresh_token',
    refresh_token: cred.refresh_token,
    client_id: client.clientId,
    client_secret: client.clientSecret,
  }
  const data = await postTokenRequest(oauth.tokenUrl, {
    form,
    headers: oauth.tokenHeaders || {},
    auth: oauth.tokenAuth === 'basic' ? { user: client.clientId, password: client.clientSecret } : undefined,
  })
  const next = tokenFields(data)
  connection.credentials = {
    ...cred,
    ...next,
    refresh_token: next.refresh_token || cred.refresh_token,
  }
  const store = loadStore({ fresh: true })
  if (store.connections[def.id]) {
    store.connections[def.id].credentials = connection.credentials
    saveStore(store)
  }
  return connection.credentials
}

/* ------------------------------- Connect/run ------------------------------- */

function credentialsFromFields(def, input, previous = {}) {
  const body = input && typeof input === 'object' ? input : {}
  const credentials = {}
  for (const field of def.auth.fields || []) {
    const provided = body[field.key]
    if (provided !== undefined && provided !== null && !(typeof provided === 'string' && provided.includes('••'))) {
      const value = String(provided).trim()
      if (value) credentials[field.key] = value
    } else if (previous[field.key] && !field.secret) {
      credentials[field.key] = previous[field.key]
    } else if (previous[field.key]) {
      // Masked secret sent back unchanged: keep the stored value.
      credentials[field.key] = previous[field.key]
    }
    if (field.required && !credentials[field.key]) {
      throw httpError(400, `${def.name}: "${field.label}" is required.`)
    }
  }
  return credentials
}

export async function connectIntegration(id, input = {}) {
  const def = getIntegrationDefinition(id)
  if (!def) throw httpError(404, 'Unknown integration.')
  const store = loadStore({ fresh: true })
  const previous = store.connections[def.id] || null
  const authType = String(input.authType || previous?.authType || def.auth.types[0])
  if (!def.auth.types.includes(authType)) throw httpError(400, `Unsupported auth type for ${def.name}: ${authType}.`)

  let credentials = {}
  let oauthClient = previous?.oauthClient || null
  if (authType === 'oauth') {
    const manual = input.credentials || {}
    if (manual.accessToken || manual.access_token) {
      credentials = {
        access_token: String(manual.accessToken || manual.access_token),
        refresh_token: String(manual.refreshToken || manual.refresh_token || ''),
        expires_at: 0,
      }
    } else if (previous?.authType === 'oauth' && previous.credentials?.access_token) {
      credentials = { ...previous.credentials }
    } else {
      throw httpError(400, `Connect ${def.name} with its OAuth button, or paste an access token under the token method.`)
    }
  } else if (authType === 'none') {
    credentials = {}
  } else {
    credentials = credentialsFromFields(def, input.credentials || input, previous?.credentials || {})
  }

  const connection = {
    authType,
    credentials,
    oauthClient,
    account: previous?.account || null,
    connectedAt: previous?.connectedAt || Date.now(),
    lastTestAt: null,
    lastError: '',
    ...(previous?.origin ? { origin: previous.origin } : {}),
  }
  let account
  try {
    account = await def.validate(await ensureFreshToken(def, connection))
  } catch (err) {
    throw httpError(err?.status === 502 ? 502 : 400, err?.message || `Could not verify ${def.name}.`)
  }
  connection.account = account
  connection.connectedAt = Date.now()
  connection.lastTestAt = Date.now()
  store.connections[def.id] = connection
  saveStore(store)
  return publicIntegration(def, connection)
}

export async function testIntegration(id) {
  const def = getIntegrationDefinition(id)
  if (!def) throw httpError(404, 'Unknown integration.')
  const store = loadStore({ fresh: true })
  const connection = store.connections[def.id]
  if (!connection) throw httpError(400, `${def.name} is not connected yet.`)
  const started = Date.now()
  try {
    const account = await def.validate(await ensureFreshToken(def, connection))
    connection.account = account
    connection.lastTestAt = Date.now()
    connection.lastError = ''
    saveStore(store)
    return { ok: true, integration: publicIntegration(def, connection), latencyMs: Date.now() - started }
  } catch (err) {
    connection.lastTestAt = Date.now()
    connection.lastError = err?.message || String(err)
    saveStore(store)
    throw httpError(err?.status === 502 ? 502 : 400, connection.lastError)
  }
}

export function disconnectIntegration(id) {
  const def = getIntegrationDefinition(id)
  if (!def) throw httpError(404, 'Unknown integration.')
  const store = loadStore({ fresh: true })
  const existed = Boolean(store.connections[def.id])
  delete store.connections[def.id]
  saveStore(store)
  return { ok: true, existed, integration: publicIntegration(def, null) }
}

export function listIntegrations({ connectedOnly = false } = {}) {
  const store = loadStore()
  const defs = allDefinitions(store)
  const rows = defs
    .map((def) => publicIntegration(def, store.connections[def.id] || null))
    .filter((row) => !connectedOnly || row.connected)
  return {
    integrations: rows,
    categories: [...new Set(defs.map((def) => def.category))],
    connected: rows.filter((row) => row.connected).length,
    total: rows.length,
  }
}

export function addCustomIntegration({ name, baseUrl, authType = 'token', headerName = 'Authorization', docs = '', blurb = '' } = {}) {
  const cleanName = String(name || '').trim()
  const cleanUrl = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!cleanName) throw httpError(400, 'Integration name is required.')
  let parsed
  try { parsed = new URL(cleanUrl) } catch { throw httpError(400, 'A valid http(s) Base URL is required.') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw httpError(400, 'Only http and https URLs are supported.')
  const store = loadStore({ fresh: true })
  const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'custom'
  let id = `custom-${slug}`
  let n = 2
  while (BY_ID.has(id) || store.custom.some((c) => c.id === id)) id = `custom-${slug}-${n++}`
  const item = {
    id,
    name: cleanName,
    baseUrl: cleanUrl,
    authType: ['token', 'key', 'none'].includes(authType) ? authType : 'token',
    headerName: String(headerName || 'Authorization').trim() || 'Authorization',
    docs: String(docs || '').trim(),
    blurb: String(blurb || '').trim(),
  }
  store.custom.push(item)
  saveStore(store)
  return { ok: true, integration: publicIntegration(customDefinition(item), null) }
}

export function deleteCustomIntegration(id) {
  const store = loadStore({ fresh: true })
  const idx = store.custom.findIndex((c) => c.id === id)
  if (idx < 0) throw httpError(404, 'Custom integration not found.')
  store.custom.splice(idx, 1)
  delete store.connections[id]
  saveStore(store)
  return { ok: true }
}

export function integrationActionRisk(id, actionId) {
  const def = getIntegrationDefinition(id)
  const act = def?.actions.find((a) => a.id === actionId)
  return act?.risk || 'exec'
}

export async function runIntegrationAction(id, actionId, rawParams = {}) {
  const def = getIntegrationDefinition(id)
  if (!def) throw httpError(404, 'Unknown integration.')
  const act = def.actions.find((a) => a.id === actionId)
  if (!act) throw httpError(404, `Unknown ${def.name} action: ${actionId}.`)
  const store = loadStore({ fresh: true })
  const connection = store.connections[def.id]
  if (!connection) throw httpError(400, `${def.name} is not connected. Connect it in Settings → Integrations.`)
  const params = requireParams(act, rawParams)
  const credentials = await ensureFreshToken(def, connection)
  const ctx = {
    credentials,
    request: (spec) => rawFetch(def, { ...spec, credentials }),
  }
  const started = Date.now()
  try {
    const data = await act.run(params, ctx)
    return {
      integration: { id: def.id, name: def.name },
      action: { id: act.id, name: act.name },
      ok: true,
      durationMs: Date.now() - started,
      data,
    }
  } catch (err) {
    if (err?.status) throw err
    throw httpError(502, err?.message || String(err))
  }
}

/** Human-readable summary for Settings → Integrations list refresh. */
export function integrationStatusLine(id) {
  const def = getIntegrationDefinition(id)
  const conn = connectionFor(id)
  if (!def) return ''
  if (!conn) return 'Not connected'
  return conn.account?.name ? `Connected as ${conn.account.name}` : 'Connected'
}
