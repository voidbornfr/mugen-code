// Loaded inside the bundled CLI in Ask mode only. See server/cli-approval.js.
import http from 'node:http'

function post(url, secret, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'x-mugen-approval': secret },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { text += c })
      res.on('end', () => { try { resolve(JSON.parse(text)) } catch (err) { reject(err) } })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(data)
  })
}

async function askMugen({ url, secret }, request) {
  try {
    let answer = await post(url, secret, request)
    while (answer.pending) answer = await post(url, secret, { id: answer.id })
    return answer
  } catch {
    return { allowed: false, reason: 'MUGEN could not be reached to approve this, so it was not run.' }
  }
}

export default {
  id: 'mugen.approval',
  async setup(ctx) {
    const inputs = new Map()
    // The permission event only has the parsed parts of a command. Keep the
    // original input so the popup shows exactly what will run.
    await ctx.tool.hook('execute.before', async (event) => {
      if (event.id && event.input && typeof event.input === 'object') inputs.set(event.id, event.input)
      if (inputs.size > 200) inputs.delete(inputs.keys().next().value)
    })
    await ctx.permission.hook('evaluate', async (event) => {
      if (event.effect === 'deny') return
      const isShell = event.action === 'shell'
      // MCP calls are the only requests that carry their input as metadata.
      const isMcp = !isShell && Boolean(event.metadata && 'input' in event.metadata)
      if (!isShell && !isMcp) return
      const args = isMcp
        ? event.metadata.input || {}
        : inputs.get(event.source?.id) || { command: (event.resources || []).join('\n') }
      const answer = await askMugen(ctx.options, { name: isShell ? 'run_command' : event.action, args })
      event.effect = answer.allowed === true ? 'allow' : 'deny'
      if (event.effect === 'deny') event.message = answer.reason || 'The user denied this action.'
    })
  },
}
