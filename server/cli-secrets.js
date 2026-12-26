/** Keeps .env and key files out of the bundled CLI's search results. */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { addCliPlugin } from './cli-approval.js'

const PLUGIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli-plugin-secrets')

export const applyCliSecrets = (env) => addCliPlugin(env, { package: PLUGIN_DIR })
