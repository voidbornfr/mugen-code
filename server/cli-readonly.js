/**
 * Read-only mode for the bundled CLI. Its "plan" agent only discourages
 * changes, so a plugin refuses everything that is not reading or searching,
 * sub-agents included. The rules also take the changing tools away from the
 * model, and still hold if the plugin does not load.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { addCliPlugin } from './cli-approval.js'

const PLUGIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli-plugin-readonly')

// "execute" runs code that can call the tools after it. Without it the CLI
// offers those directly, and several act without asking for permission.
const CHANGING = ['shell', 'edit', 'execute', 'automation_*', 'opencode_*', 'generate_*', 'classify']

export function applyCliReadOnly(env) {
  return addCliPlugin(env, { package: PLUGIN_DIR }, (existing) => ({
    // Last, because the last matching rule counts.
    permissions: [
      ...(Array.isArray(existing.permissions) ? existing.permissions : []),
      ...CHANGING.map((action) => ({ action, resource: '*', effect: 'deny' })),
    ],
  }))
}
