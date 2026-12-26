// Loaded inside the bundled CLI. Its search reads .env and key files too, so
// matches from those are removed before the model sees them.
import { isSecretFile } from '../secret-files.js'

/** Drop secret files from the text: "path:" lines, each followed by "  Line …". */
function withoutSecrets(text) {
  let hidden = false
  return text.split('\n').filter((line) => {
    if (/^\S.*:$/.test(line)) hidden = isSecretFile(line.slice(0, -1))
    else if (!line.startsWith('  Line ')) hidden = false
    return !hidden
  }).join('\n').replace(/\n{3,}/g, '\n\n')
}

export default {
  id: 'mugen.secrets',
  async setup(ctx) {
    await ctx.tool.hook('execute.after', async (event) => {
      if (event.tool !== 'grep' || event.status !== 'completed' || !Array.isArray(event.result?.output)) return
      const { output, content, metadata } = event.result
      const kept = output.filter((match) => !isSecretFile(match.entry.path))
      const removed = output.length - kept.length
      if (!removed) return
      const heading = kept.length ? `Found ${kept.length} matches` : 'No matches found'
      event.result = {
        output: kept,
        content: content.map((part) => (part.type === 'text' ? {
          ...part,
          text: `${withoutSecrets(part.text).replace(/^Found \d+ matches/, heading).trimEnd()}\n\n(${removed} matches in secret files such as .env are not shown.)`,
        } : part)),
        metadata: { ...metadata, matches: kept.length },
      }
    })
  },
}
