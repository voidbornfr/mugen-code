import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { ARTIFACTS_DIR, ensureHome } from '../paths.js'
import { resolveInWorkspace, relPath } from './fs.js'
import { truncate } from '../util.js'

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[@-_]/g
const MAX_CAPTURE = 400_000

function stripAnsi(s) {
  return s.replace(ANSI_RE, '')
}

export function shellSpec(command, platform = process.platform) {
  if (platform === 'win32') {
    // Wrap so the exit code of native commands and PowerShell cmdlets is propagated.
    const script =
      `$global:LASTEXITCODE = 0; & {\n${command}\n}; ` +
      `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } elseif (-not $?) { exit 1 } else { exit 0 }`
    return {
      file: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    }
  }
  return { file: '/bin/bash', args: ['-lc', command] }
}

/**
 * Environment for user commands. MUGEN's own listening address (PORT/HOST)
 * must not leak into child processes: a dev server started by the agent that
 * honours PORT would otherwise collide with MUGEN itself.
 */
export function childEnv() {
  const env = {
    ...process.env,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    PYTHONIOENCODING: 'utf-8',
  }
  delete env.PORT
  delete env.HOST
  return env
}

export function killTree(child) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} }
  }
}

export const shellTools = [
  {
    name: 'run_command',
    risk: 'exec',
    description:
      'Run a shell command in the workspace (PowerShell on Windows, bash on Unix). Use it to install dependencies, build, run tests, start servers and inspect the system. Returns exit code and combined stdout/stderr. Commands that never exit should use background: true.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command to run.' },
        cwd: { type: 'string', description: 'Working directory relative to the workspace (default ".").' },
        timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (default from settings, 120000).' },
        background: { type: 'boolean', description: 'Start the command detached in the background and return its PID and log URL immediately. For dev servers, watchers, apps.' },
        description: { type: 'string', description: 'Short human-readable description of what this command does (shown in the UI).' },
      },
      required: ['command'],
    },
    async execute(args, ctx) {
      const command = String(args.command ?? '').trim()
      if (!command) throw new Error('run_command requires a non-empty "command".')
      // Guard against blanket `node` process kills (e.g. `Get-Process node | Stop-Process`),
      // which would terminate MUGEN's own server process mid-run.
      if (/\b(?:get-process\s+['"]?node\b[^|]*\|\s*stop-process|stop-process\b[^;\n]*-name\s+['"]?node\b|taskkill\b[^;\n]*\/im\s+['"]?node(?:\.exe)?\b|(?:killall|pkill)\b[^;\n]*\bnode\b)/i.test(command)) {
        throw new Error('Blocked: killing all "node" processes would terminate MUGEN itself. Stop only a specific PID (e.g. Stop-Process -Id <pid> or taskkill /PID <pid> /F) or target the app port instead.')
      }
      const cwdAbs = resolveInWorkspace(ctx.workspace, args.cwd || '.', { mustExist: true })
      if (!fs.statSync(cwdAbs).isDirectory()) throw new Error(`cwd "${args.cwd}" is not a directory.`)
      const cwdRel = relPath(ctx.workspace, cwdAbs)
      const spec = shellSpec(command)
      const env = childEnv()

      if (args.background) {
        ensureHome()
        const logName = `command-${Date.now()}.log`
        const logPath = path.join(ARTIFACTS_DIR, logName)
        const fd = fs.openSync(logPath, 'a')
        const child = spawn(spec.file, spec.args, {
          cwd: cwdAbs,
          env,
          // On Windows, DETACHED_PROCESS combined with a hidden window makes
          // console children (PowerShell) exit immediately without running.
          // Un-referenced children still outlive the server process there.
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', fd, fd],
        })
        child.unref()
        fs.closeSync(fd)
        const url = `/api/artifacts/${logName}`
        return {
          output: `Started in background.\nPID: ${child.pid}\nCommand: ${command}\nWorking directory: ${cwdRel}\nLog: ${url}\n\nUse run_command to check or stop the process when needed (e.g. "Stop-Process -Id ${child.pid}" on Windows or "kill ${child.pid}" on Unix).`,
          meta: { background: true, pid: child.pid, logUrl: url, command, exitCode: 0, durationMs: 0 },
        }
      }

      const timeoutMs = Math.min(1_800_000, Math.max(1000, Number(args.timeout_ms) || Number(ctx.config?.commandTimeoutMs) || 120_000))
      const started = Date.now()

      const result = await new Promise((resolve) => {
        let output = ''
        let timedOut = false
        let aborted = false
        let settled = false
        let killTimer = null

        const child = spawn(spec.file, spec.args, {
          cwd: cwdAbs,
          env,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        })

        const append = (chunk) => {
          if (output.length >= MAX_CAPTURE) return
          const text = stripAnsi(chunk.toString('utf8').replace(/\r\n/g, '\n'))
          output += text.slice(0, MAX_CAPTURE - output.length)
          if (ctx.emitEvent && ctx.toolCallId) {
            ctx.emitEvent({ type: 'tool_output', id: ctx.toolCallId, chunk: text.slice(0, 8000) })
          }
        }

        child.stdout.on('data', append)
        child.stderr.on('data', append)

        const finish = (exitCode, signal) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (killTimer) clearTimeout(killTimer)
          if (ctx.signal && onAbort) ctx.signal.removeEventListener('abort', onAbort)
          resolve({ exitCode, signal, output, timedOut, aborted, durationMs: Date.now() - started, pid: child.pid })
        }

        const timer = setTimeout(() => {
          timedOut = true
          killTree(child)
          killTimer = setTimeout(() => finish(null, 'SIGKILL'), 3000)
        }, timeoutMs)

        const onAbort = () => {
          aborted = true
          killTree(child)
          killTimer = setTimeout(() => finish(null, 'SIGKILL'), 3000)
        }
        if (ctx.signal) {
          if (ctx.signal.aborted) onAbort()
          else ctx.signal.addEventListener('abort', onAbort, { once: true })
        }

        child.on('error', (err) => {
          output += `\nFailed to start shell: ${err.message}`
          finish(1, null)
        })
        child.on('close', (code, signal) => finish(code, signal))
      })

      const clean = stripAnsi(result.output).trim()
      const body = clean || '(no output)'
      const headerBits = [`Exit code: ${result.exitCode ?? 'none'}${result.signal ? ` (signal ${result.signal})` : ''}`, `Duration: ${(result.durationMs / 1000).toFixed(2)}s`, `Directory: ${cwdRel}`]
      let notes = ''
      if (result.timedOut) notes += `\n\n⏱ Timed out after ${timeoutMs} ms. The process was stopped. For long-running processes use background: true or raise timeout_ms.`
      if (result.aborted) notes += '\n\n⏹ Aborted by user.'
      const output = `$ ${command}\n${headerBits.join(' · ')}\n\n${truncate(body, 30000)}${notes}`
      return {
        output,
        meta: {
          command,
          cwd: cwdRel,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          timedOut: result.timedOut,
          aborted: result.aborted,
        },
      }
    },
  },
]
