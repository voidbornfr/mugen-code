// Loaded inside the bundled CLI for High and Max thinking. See server/cli-thinking.js.
export default {
  id: 'mugen.thinking',
  async setup(ctx) {
    const { provider, model, levels } = ctx.options
    await ctx.model.transform((editor) => {
      const variants = editor.get(provider, model)?.variants || []
      const chosen = levels.map((id) => variants.find((v) => v.id === id)).find(Boolean)
      // A model without such a level is left exactly as it is.
      if (chosen) editor.update(provider, model, (m) => { m.settings = { ...m.settings, ...chosen.settings } })
    })
  },
}
