/**
 * Lets the model see the screenshots its own tools take. Tool results are
 * text only, so the newest pictures follow them in an extra message that is
 * built for each request and never saved in the thread.
 */
import fs from 'node:fs'
import path from 'node:path'
import { ARTIFACTS_DIR } from './paths.js'

const NEWEST = 2
const MAX_BYTES = 5 * 1024 * 1024
const PICTURES = Symbol('screenshots')

/** Screenshot addresses of one tool call. Browsing steps only count when asked for. */
function shotsOf(meta) {
  if (Array.isArray(meta?.images)) return meta.images
  return meta?.browser && meta.screenshot && meta.args?.action === 'screenshot' ? [meta.screenshot] : []
}

function toDataUrl(url) {
  const name = /^\/api\/artifacts\/([\w.-]+\.png)$/.exec(String(url || ''))?.[1]
  if (!name) return null
  try {
    const file = path.join(ARTIFACTS_DIR, name)
    if (fs.statSync(file).size > MAX_BYTES) return null
    return `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`
  } catch {
    return null
  }
}

/** Add the newest screenshots since the user's last message. */
export function withScreenshots(messages, meta = {}) {
  const lastUser = messages.findLastIndex((m) => m.role === 'user')
  const wanted = new Map()
  let left = NEWEST
  for (let i = messages.length - 1; i > lastUser && left > 0; i--) {
    if (messages[i].role !== 'tool') continue
    const urls = shotsOf(meta[messages[i].tool_call_id]).map(toDataUrl).filter(Boolean).slice(-left)
    if (!urls.length) continue
    left -= urls.length
    // Results of one step must stay together, so the pictures follow the last.
    let end = i
    while (messages[end + 1]?.role === 'tool') end++
    wanted.set(end, [...urls, ...(wanted.get(end) || [])])
  }
  if (!wanted.size) return messages
  return messages.flatMap((message, i) => (wanted.has(i) ? [message, {
    role: 'user',
    content: [
      { type: 'text', text: 'Screenshot from the tool call above, attached automatically.' },
      ...wanted.get(i).map((url) => ({ type: 'image_url', image_url: { url } })),
    ],
    [PICTURES]: true,
  }] : [message]))
}

export const hasScreenshots = (messages) => messages.some((m) => m[PICTURES])
export const withoutScreenshots = (messages) => messages.filter((m) => !m[PICTURES])
