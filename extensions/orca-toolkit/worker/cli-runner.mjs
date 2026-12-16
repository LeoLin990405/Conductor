import { spawn } from 'node:child_process'
import { DEFAULT_PATH } from './cli-catalog.mjs'

export function sanitizeLogLine(raw) {
  const str = String(raw || '')
  // If progress output overwrote the line with \r, keep only the final visible segment
  const segs = str.split('\r').map((s) => s.trim()).filter(Boolean)
  const last = segs.length > 0 ? segs[segs.length - 1] : ''
  const noAnsi = last
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
  const redacted = noAnsi
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/gi, '[REDACTED]')
    .trimEnd()
  return redacted.length > 280 ? `${redacted.slice(0, 280)}…` : redacted
}

function isNoisyProgressBar(line) {
  return /^[#=\-O\s]+\d+(?:\.\d+)?%$/.test(line) && !line.includes('100.0%')
}

export function runUpgradeCommand(
  cmd,
  { onLine, onHeartbeat, heartbeatMs = 10_000, timeoutMs = 300_000, signal, extraEnv = {} } = {}
) {
  return new Promise((resolve) => {
    if (!Array.isArray(cmd) || cmd.length === 0) {
      return resolve({ ok: false, code: -1, error: 'empty command', timedOut: false, cancelled: false })
    }
    if (signal?.aborted) {
      return resolve({ ok: false, code: -1, error: '已取消', timedOut: false, cancelled: true })
    }

    const startedAt = Date.now()
    let lastOutputAt = startedAt

    const [bin, ...args] = cmd
    const isBrewUpgrade = bin === 'brew' && args[0] === 'upgrade'
    const env = {
      ...process.env,
      PATH: DEFAULT_PATH,
      NONINTERACTIVE: '1',
      CI: '1',
      HOMEBREW_NO_ENV_HINTS: '1',
      ...(isBrewUpgrade ? { HOMEBREW_AUTO_UPDATE_SECS: '60' } : { HOMEBREW_NO_AUTO_UPDATE: '1' }),
      ...extraEnv
    }
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env
    })

    let settled = false
    let timedOut = false
    let cancelled = false
    const buffers = { stdout: '', stderr: '' }

    const killTree = (sig = 'SIGTERM') => {
      try {
        process.kill(-child.pid, sig)
      } catch {
        try {
          child.kill(sig)
        } catch {
          // ignore
        }
      }
    }

    const flushLines = (stream, chunk) => {
      lastOutputAt = Date.now()
      buffers[stream] += chunk.toString('utf8')
      const parts = buffers[stream].split('\n')
      buffers[stream] = parts.pop() || ''
      for (const p of parts) {
        const clean = sanitizeLogLine(p)
        if (clean && !isNoisyProgressBar(clean)) onLine?.(clean, stream)
      }
    }

    child.stdout?.on('data', (d) => flushLines('stdout', d))
    child.stderr?.on('data', (d) => flushLines('stderr', d))

    let heartbeatTimer = null
    if (heartbeatMs > 0) {
      const tickMs = Math.max(100, Math.min(heartbeatMs, 2000))
      heartbeatTimer = setInterval(() => {
        if (settled) return
        const now = Date.now()
        if (now - lastOutputAt >= heartbeatMs) {
          lastOutputAt = now
          const elapsedSec = Math.max(1, Math.round((now - startedAt) / 1000))
          if (typeof onHeartbeat === 'function') {
            onHeartbeat(elapsedSec)
          } else {
            onLine?.(`… 仍在运行（已耗时 ${elapsedSec}s，等待命令输出）`, 'stdout')
          }
        }
      }, tickMs)
      heartbeatTimer.unref?.()
    }

    const cleanupTimers = () => {
      clearTimeout(timer)
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
    }

    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true
        onLine?.(`[超时] 超过 ${Math.round(timeoutMs / 1000)}s，正在中止进程…`, 'stderr')
        killTree('SIGTERM')
        setTimeout(() => killTree('SIGKILL'), 2000).unref()
      }
    }, timeoutMs)

    const onAbort = () => {
      if (!settled) {
        cancelled = true
        onLine?.('[已取消] 正在终止当前升级进程…', 'stderr')
        killTree('SIGTERM')
        setTimeout(() => killTree('SIGKILL'), 2000).unref()
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanupTimers()
      signal?.removeEventListener('abort', onAbort)
      resolve({ ok: false, code: -1, error: String(err?.message || err), timedOut, cancelled })
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanupTimers()
      signal?.removeEventListener('abort', onAbort)
      for (const stream of ['stdout', 'stderr']) {
        const rest = sanitizeLogLine(buffers[stream])
        if (rest) onLine?.(rest, stream)
      }
      resolve({
        ok: code === 0 && !timedOut && !cancelled,
        code: typeof code === 'number' ? code : -1,
        error: timedOut ? '升级超时' : cancelled ? '用户已取消' : code === 0 ? null : `退出码 ${code}`,
        timedOut,
        cancelled
      })
    })
  })
}
