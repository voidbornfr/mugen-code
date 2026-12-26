/**
 * High and Max thinking for the bundled CLI. Each CLI model lists its own
 * levels, so a small plugin picks the best one it has while the run starts.
 * A model without levels, or a plugin that does not load, changes nothing.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EFFORT_ORDER } from './model-info.js'
import { addCliPlugin } from './cli-approval.js'

const PLUGIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli-plugin-thinking')

export function thinkingPlugin({ level, modelId }) {
  const [provider, ...rest] = String(modelId || '').split('/')
  if (!EFFORT_ORDER[level] || !rest.length) return null
  return { package: PLUGIN_DIR, options: { provider, model: rest.join('/'), levels: [...EFFORT_ORDER[level], 'thinking'] } }
}

export function applyCliThinking(env, choice) {
  const plugin = thinkingPlugin(choice)
  return plugin ? addCliPlugin(env, plugin) : env
}
