/**
 * worker/orchestrator/control-socket.mjs — Private 0o600 Unix Domain Control Socket (v8.9)
 *
 * Allows external CLI tools (`bin/sa-ctl`, Antigravity, scripts) to drive Orca Desktop's
 * LIVE `local.conductor` worker directly so new threads, dispatched workers, streaming
 * deltas, and attention cards appear in Orca's Super-Agent UI in real time.
 *
 * Wire protocol: line-delimited JSON (NDJSON) over a user-private (`0o600`) Unix socket.
 *   Request:  { "id": "...", "method": "send", "params": { ... } }\n
 *   Response: { "id": "...", "ok": true, "result": ... }\n
 *         or: { "id": "...", "ok": false, "error": { "code": "...", "message": "..." } }\n
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_CONTROL_SOCKET_PATH = path.join(os.homedir(), '.conductor', 'supervisor-control.sock')
export const DEFAULT_MAX_LINE_BYTES = 512 * 1024

export const ALLOWED_CONTROL_METHODS = Object.freeze([
  'ping',
  'listThreads',
  'snapshot',
  'newThread',
  'send',
  'confirmDispatch',
  'rejectDispatch',
  'answerAttention',
  'cancel',
  'cancelAllJobs',
  'confirmMemfwProposal',
  'dismissMemfwProposal',
  'listInterrupts',
  'resolveInterrupt',
  'setThreadPrefs',
  'renameThread'
])

const ALLOWED_METHOD_SET = new Set(ALLOWED_CONTROL_METHODS)

function sanitizeErrorMessage(err) {
  const raw = err instanceof Error ? err.message : String(err || 'Unknown error')
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(?:sk|api|token|key|secret)[-_a-z0-9]*\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{8,}['"]?/gi, '[REDACTED]')
    .slice(0, 400)
}

function probeLiveUnixSocket(socketPath, timeoutMs = 200) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (alive) => {
      if (settled) return
      settled = true
      resolve(alive)
    }
    const client = net.createConnection({ path: socketPath })
    const timer = setTimeout(() => {
      client.destroy()
      finish(false)
    }, timeoutMs)
    timer.unref?.()
    client.once('connect', () => {
      clearTimeout(timer)
      client.end()
      finish(true)
    })
    client.once('error', () => {
      clearTimeout(timer)
      finish(false)
    })
  })
}

async function prepareSocketPath(socketPath) {
  const dir = path.dirname(socketPath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  let st = null
  try {
    st = fs.lstatSync(socketPath)
  } catch {
    return { ready: true }
  }

  if (!st.isSocket()) {
    throw new Error(`Refusing to overwrite non-socket path: ${socketPath}`)
  }

  // Wait briefly if a previous worker is still shutting down during Orca hot-reload
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const alive = await probeLiveUnixSocket(socketPath, 150)
    if (!alive) {
      try {
        fs.unlinkSync(socketPath)
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err
      }
      return { ready: true, cleanedStale: true }
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  const busyErr = new Error(`Control socket already in use by a live process: ${socketPath}`)
  busyErr.code = 'EADDRINUSE'
  throw busyErr
}

/**
 * Start the user-private Unix domain control server.
 */
export async function startSupervisorControlSocket({
  socketPath = DEFAULT_CONTROL_SOCKET_PATH,
  handlers = {},
  maxLineBytes = DEFAULT_MAX_LINE_BYTES
} = {}) {
  if (!socketPath || typeof socketPath !== 'string') {
    throw new Error('socketPath must be a non-empty string')
  }
  await prepareSocketPath(socketPath)

  const startedAt = Date.now()
  const activeSockets = new Set()
  let closed = false

  const writeResponse = (conn, payload) => {
    if (conn.destroyed || !conn.writable) return
    try {
      conn.write(`${JSON.stringify(payload)}\n`)
    } catch {
      // ignore broken pipe on client disconnect
    }
  }

  const handleLine = async (conn, line) => {
    const trimmed = line.trim()
    if (!trimmed) return

    let req = null
    try {
      req = JSON.parse(trimmed)
    } catch {
      writeResponse(conn, {
        id: null,
        ok: false,
        error: { code: 'INVALID_JSON', message: 'Request must be a single valid JSON object per line.' }
      })
      return
    }

    const reqId = req && (typeof req.id === 'string' || typeof req.id === 'number') ? req.id : null
    const method = typeof req?.method === 'string' ? req.method.trim() : ''
    const params = req && req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : {}

    if (!method || !ALLOWED_METHOD_SET.has(method)) {
      writeResponse(conn, {
        id: reqId,
        ok: false,
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: `Method "${method || '(empty)'}" is not in the allowlist.`
        }
      })
      return
    }

    const fn = handlers[method]
    if (typeof fn !== 'function') {
      writeResponse(conn, {
        id: reqId,
        ok: false,
        error: {
          code: 'METHOD_UNIMPLEMENTED',
          message: `Handler for "${method}" is not registered.`
        }
      })
      return
    }

    try {
      const result = await fn(params)
      writeResponse(conn, { id: reqId, ok: true, result })
    } catch (err) {
      writeResponse(conn, {
        id: reqId,
        ok: false,
        error: {
          code: typeof err?.code === 'string' ? err.code : 'HANDLER_ERROR',
          message: sanitizeErrorMessage(err)
        }
      })
    }
  }

  const server = net.createServer((conn) => {
    activeSockets.add(conn)
    conn.setEncoding('utf8')
    let buf = ''
    let queue = Promise.resolve()

    conn.on('data', (chunk) => {
      buf += chunk
      if (Buffer.byteLength(buf, 'utf8') > maxLineBytes) {
        writeResponse(conn, {
          id: null,
          ok: false,
          error: { code: 'PAYLOAD_TOO_LARGE', message: `Request exceeds ${maxLineBytes} byte limit.` }
        })
        buf = ''
        conn.destroy()
        return
      }
      let idx
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        queue = queue.then(() => handleLine(conn, line)).catch(() => {})
      }
    })

    conn.on('error', () => {
      // ignore EPIPE / ECONNRESET from short-lived CLI clients
    })
    conn.on('close', () => {
      activeSockets.delete(conn)
    })
  })

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      try {
        fs.chmodSync(socketPath, 0o600)
      } catch (err) {
        server.close()
        reject(err)
        return
      }
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })
  server.unref?.()

  let boundIno = null
  try {
    boundIno = fs.lstatSync(socketPath).ino
  } catch {
    boundIno = null
  }

  const close = async () => {
    if (closed) return
    closed = true
    for (const sock of activeSockets) {
      try {
        sock.destroy()
      } catch {
        // ignore
      }
    }
    activeSockets.clear()
    await new Promise((resolve) => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
    try {
      const st = fs.lstatSync(socketPath)
      if (st.isSocket() && (boundIno === null || st.ino === boundIno)) {
        fs.unlinkSync(socketPath)
      }
    } catch {
      // already removed
    }
  }

  return {
    socketPath,
    startedAt,
    close
  }
}

/**
 * Send one NDJSON RPC request to the running Orca `local.conductor` worker.
 */
export function callSupervisorControlSocket({
  socketPath = DEFAULT_CONTROL_SOCKET_PATH,
  method,
  params = {},
  timeoutMs = 15000
} = {}) {
  return new Promise((resolve) => {
    const reqId = `ctl_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`
    let settled = false
    let buf = ''

    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        client.destroy()
      } catch {
        // ignore
      }
      resolve(payload)
    }

    const client = net.createConnection({ path: socketPath })
    client.setEncoding('utf8')

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: {
          code: 'TIMEOUT',
          message: `Control socket request "${method}" timed out after ${timeoutMs}ms`
        }
      })
    }, timeoutMs)
    timer.unref?.()

    client.once('connect', () => {
      client.write(`${JSON.stringify({ id: reqId, method, params })}\n`)
    })

    client.on('data', (chunk) => {
      buf += chunk
      const idx = buf.indexOf('\n')
      if (idx === -1) return
      const line = buf.slice(0, idx).trim()
      try {
        const parsed = JSON.parse(line)
        if (parsed && typeof parsed === 'object') {
          finish(parsed)
          return
        }
      } catch {
        // fall through
      }
      finish({
        ok: false,
        error: { code: 'INVALID_RESPONSE', message: 'Malformed response from control socket.' }
      })
    })

    client.once('error', (err) => {
      const code = err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED' ? 'ORCA_NOT_RUNNING' : err?.code || 'SOCKET_ERROR'
      const message =
        code === 'ORCA_NOT_RUNNING'
          ? `Orca local.conductor control socket unavailable at ${socketPath} (is Orca running with local.conductor enabled?)`
          : sanitizeErrorMessage(err)
      finish({ ok: false, error: { code, message } })
    })

    client.once('close', () => {
      if (!settled) {
        finish({
          ok: false,
          error: { code: 'CONNECTION_CLOSED', message: 'Control socket closed before returning a response.' }
        })
      }
    })
  })
}
