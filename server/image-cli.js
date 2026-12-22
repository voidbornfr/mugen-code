#!/usr/bin/env node
/**
 * Free keyless image generation from the shell, for agents that cannot call
 * MUGEN's generate_image tool directly (the OpenCode CLI lane).
 *
 *   node server/image-cli.js --out public/hero.png "a misty forest at dawn"
 *
 * Saves the image (the extension is corrected to match the real bytes) and
 * prints the saved path. Exit code 1 with the error message on failure.
 */
import path from 'node:path'
import { generateImage } from './image-gen.js'

function parseArgs(argv) {
  const out = { prompt: [], file: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out' || a === '-o') out.file = argv[++i] || ''
    else if (a.startsWith('--out=')) out.file = a.slice(6)
    else out.prompt.push(a)
  }
  return { prompt: out.prompt.join(' ').trim(), file: out.file }
}

const { prompt, file } = parseArgs(process.argv.slice(2))
if (!prompt) {
  console.error('Usage: node server/image-cli.js --out <file.png> "<image description>"')
  process.exit(1)
}
const target = path.resolve(file || 'image.png')
try {
  const art = await generateImage({
    prompt,
    userId: process.env.MUGEN_IMAGE_USER || 'local',
    saveDir: path.dirname(target),
    fileName: path.basename(target),
    overwrite: true,
  })
  console.log(`Image saved to ${art.path} (${art.model})`)
} catch (err) {
  console.error(`Image generation failed: ${err?.message || err}`)
  process.exit(1)
}
