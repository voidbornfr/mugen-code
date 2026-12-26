// Loaded inside the bundled CLI in Read-only mode only. See server/cli-readonly.js.
const READING = new Set([
  'read', 'grep', 'glob', 'webfetch', 'websearch', 'skill', 'question', 'todowrite', 'subagent', 'external_directory',
])

export default {
  id: 'mugen.readonly',
  async setup(ctx) {
    await ctx.permission.hook('evaluate', async (event) => {
      // MCP calls are the only requests that carry their input as metadata.
      const isMcp = Boolean(event.metadata && 'input' in event.metadata)
      if (READING.has(event.action) && !isMcp) return
      event.effect = 'deny'
      event.message = 'This is disabled in Read-only mode. Finish what you can without it and tell the user what you would do with more access.'
    })
  },
}
