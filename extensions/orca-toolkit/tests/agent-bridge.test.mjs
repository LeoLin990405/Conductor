import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import {
  extractLatestUserPrompt,
  loadCustomCliAgents,
  parseStepJsonlOutput,
  startAgentBridge
} from '../worker/agent-bridge.mjs'

test('extractLatestUserPrompt handles string and multimodal content', () => {
  assert.equal(
    extractLatestUserPrompt([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] }
    ]),
    'hello\nworld'
  )
})

test('parseStepJsonlOutput extracts final assistant text', () => {
  const sample = [
    '{"type":"session","id":"1"}',
    '{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"FINAL_ANSWER"}]}}',
    '{"type":"agent_settled"}'
  ].join('\n')
  assert.equal(parseStepJsonlOutput(sample), 'FINAL_ANSWER')
})

test('agent bridge serves health, models, and custom CLI completions (SSE + JSON)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-bridge-test-'))
  const cfgPath = path.join(tmpDir, 'agents.json')
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      agents: [
        {
          id: 'echo-agent',
          name: 'Echo Test CLI',
          command: '/bin/echo',
          args: ['ECHO:', '{prompt}'],
          timeoutSec: 15
        }
      ]
    }),
    'utf8'
  )

  // Pick a random free port via ephemeral server first
  const freePort = await new Promise((resolve) => {
    const s = http.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

  const bridge = await startAgentBridge({
    port: freePort,
    customConfigPath: cfgPath
  })

  try {
    // 1. /health
    const healthRes = await fetch(`http://127.0.0.1:${freePort}/health`)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.ok, true)
    assert.equal(health.customCli.agents.length, 1)
    assert.equal(health.customCli.agents[0].id, 'echo-agent')

    // 2. /stepfun/v1/models
    const sfModels = await (await fetch(`http://127.0.0.1:${freePort}/stepfun/v1/models`)).json()
    assert.ok(sfModels.data.some((m) => m.id === 'step-5'))
    assert.ok(sfModels.data.some((m) => m.id === 'step-ultracode'))

    // 3. /cli/v1/chat/completions (non-stream)
    const jsonRes = await fetch(`http://127.0.0.1:${freePort}/cli/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'echo-agent',
        stream: false,
        messages: [{ role: 'user', content: 'ping123' }]
      })
    })
    assert.equal(jsonRes.status, 200)
    const jsonBody = await jsonRes.json()
    assert.equal(jsonBody.choices[0].message.content, 'ECHO: ping123')

    // 4. /cli/v1/chat/completions (SSE stream)
    const sseRes = await fetch(`http://127.0.0.1:${freePort}/cli/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'echo-agent',
        stream: true,
        messages: [{ role: 'user', content: 'stream456' }]
      })
    })
    assert.equal(sseRes.status, 200)
    const sseText = await sseRes.text()
    assert.ok(sseText.includes('ECHO: stream456'))
    assert.ok(sseText.includes('data: [DONE]'))

    // 5. Unknown model returns 404 JSON
    const missing = await fetch(`http://127.0.0.1:${freePort}/cli/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'nonexistent',
        messages: [{ role: 'user', content: 'hi' }]
      })
    })
    assert.equal(missing.status, 404)
  } finally {
    await bridge.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('agent bridge /manus/v1 executes Manus API v2 task lifecycle and handles 401 cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-manus-test-'))
  const envPath = path.join(tmpDir, 'env')
  fs.writeFileSync(envPath, 'MANUS_API_KEY=test-manus-secret-key\n', { mode: 0o600 })
  fs.chmodSync(envPath, 0o600)

  let createBody = null
  const fakeManus = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const write = (code, obj) => {
      const b = JSON.stringify(obj)
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) })
      res.end(b)
    }
    if (req.headers['x-manus-api-key'] !== 'test-manus-secret-key') {
      return write(401, { ok: false, error: { code: 'unauthenticated', message: 'bad key' } })
    }
    if (url.pathname === '/v2/usage.availableCredits') {
      return write(200, { ok: true, data: { total_credits: 4200 } })
    }
    if (url.pathname === '/v2/task.create' && req.method === 'POST') {
      let buf = ''
      req.on('data', (c) => (buf += c))
      req.on('end', () => {
        createBody = JSON.parse(buf)
        write(200, { ok: true, task_id: 'task_m1', task_url: 'https://manus.im/app/task_m1' })
      })
      return
    }
    if (url.pathname === '/v2/task.listMessages') {
      return write(200, {
        ok: true,
        has_more: false,
        messages: [
          { type: 'status_update', status_update: { agent_status: 'stopped' } },
          { type: 'assistant_message', assistant_message: { text: 'MANUS_RESEARCH_FINDINGS' } }
        ]
      })
    }
    if (url.pathname === '/v2/task.detail') {
      return write(200, { ok: true, task: { status: 'stopped', has_running_background_jobs: false } })
    }
    write(404, { ok: false })
  })

  await new Promise((r) => fakeManus.listen(0, '127.0.0.1', r))
  const manusPort = fakeManus.address().port

  const bridgePort = await new Promise((resolve) => {
    const s = http.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

  const bridge = await startAgentBridge({
    port: bridgePort,
    manusApiBase: `http://127.0.0.1:${manusPort}`,
    manusEnvPath: envPath,
    manusPollIntervalMs: 20
  })

  try {
    const status = await bridge.getStatus({ refreshAuth: true })
    assert.equal(status.manus.auth.ready, true)
    assert.equal(status.manus.auth.credits, 4200)

    const chatRes = await fetch(`http://127.0.0.1:${bridgePort}/manus/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'manus/manus-research',
        stream: false,
        messages: [{ role: 'user', content: 'Compare ACP vs MCP' }]
      })
    })
    assert.equal(chatRes.status, 200)
    const chatJson = await chatRes.json()
    assert.ok(chatJson.choices[0].message.content.includes('MANUS_RESEARCH_FINDINGS'))
    assert.ok(chatJson.choices[0].message.content.includes('https://manus.im/app/task_m1'))
    assert.ok(createBody.message.content.startsWith('Research only:'))
  } finally {
    await bridge.close()
    await new Promise((r) => fakeManus.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('agent bridge /minimax/v1 proxies Anthropic messages with 401 auto-refresh and /kimi/v1 proxies OAuth', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mm-kimi-'))
  const mmAuthPath = path.join(tmpDir, 'minimax-auth.json')
  const kimiAuthPath = path.join(tmpDir, 'kimi-oauth')

  // Start with stale MiniMax token, refresh writes fresh token
  fs.writeFileSync(
    mmAuthPath,
    JSON.stringify({
      records: {
        rec1: { accessToken: 'stale-mm-token', expiresAtMs: Date.now() + 600_000 }
      }
    })
  )
  // Start with empty Kimi OAuth file
  fs.writeFileSync(kimiAuthPath, '')

  let mmCalls = 0
  let refreshCount = 0
  const fakeUpstream = http.createServer((req, res) => {
    if (req.url === '/messages' && req.method === 'POST') {
      mmCalls += 1
      if (req.headers.authorization !== 'Bearer fresh-mm-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'expired' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'MM_OK' }] }))
      return
    }
    if (req.url === '/chat/completions' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer fresh-kimi-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'bad kimi token' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'cmpl_k1', choices: [{ message: { role: 'assistant', content: 'KIMI_OK' } }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((r) => fakeUpstream.listen(0, '127.0.0.1', r))
  const upPort = fakeUpstream.address().port
  const bridgePort = await new Promise((resolve) => {
    const s = http.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

  const bridge = await startAgentBridge({
    port: bridgePort,
    minimaxUpstreamBase: `http://127.0.0.1:${upPort}`,
    minimaxAuthPath: mmAuthPath,
    minimaxRefreshFn: async () => {
      refreshCount += 1
      fs.writeFileSync(
        mmAuthPath,
        JSON.stringify({
          records: {
            rec1: { accessToken: 'fresh-mm-token', expiresAtMs: Date.now() + 3_600_000 }
          }
        })
      )
    },
    kimiUpstreamBase: `http://127.0.0.1:${upPort}`,
    kimiOAuthPath: kimiAuthPath
  })

  try {
    // 1. MiniMax /models & /messages (hits 401 once, triggers refresh, retries & succeeds)
    const mmModels = await (await fetch(`http://127.0.0.1:${bridgePort}/minimax/v1/models`)).json()
    assert.ok(mmModels.data.some((m) => m.id === 'MiniMax-M4'))

    const mmRes = await fetch(`http://127.0.0.1:${bridgePort}/minimax/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'dummy' },
      body: JSON.stringify({ model: 'MiniMax-M4', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })
    })
    assert.equal(mmRes.status, 200)
    const mmJson = await mmRes.json()
    assert.equal(mmJson.content[0].text, 'MM_OK')
    assert.equal(refreshCount, 1)
    assert.equal(mmCalls, 2)

    // 2. Kimi fails cleanly with 401 when OAuth file empty, succeeds once populated
    const kimiEmpty = await fetch(`http://127.0.0.1:${bridgePort}/kimi/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k3.1-pro', messages: [{ role: 'user', content: 'hi' }] })
    })
    assert.equal(kimiEmpty.status, 401)

    fs.writeFileSync(kimiAuthPath, JSON.stringify({ access_token: 'fresh-kimi-token', expires_at: Math.floor(Date.now() / 1000) + 900 }))
    const kimiOk = await fetch(`http://127.0.0.1:${bridgePort}/kimi/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'k3.1-pro', messages: [{ role: 'user', content: 'hi' }] })
    })
    assert.equal(kimiOk.status, 200)
    const kimiJson = await kimiOk.json()
    assert.equal(kimiJson.choices[0].message.content, 'KIMI_OK')
  } finally {
    await bridge.close()
    await new Promise((r) => fakeUpstream.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('agent-bridge proxies /deepseek/v1 (DeepSeek-V4.1-Flash-1214) using 0600 env file without leaking key', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-bridge-ds-'))
  const dsEnvPath = path.join(tmpDir, 'deepseek-env')
  fs.writeFileSync(dsEnvPath, 'DEEPSEEK_API_KEY=sk-test-deepseek-1214\n', { mode: 0o600 })
  fs.chmodSync(dsEnvPath, 0o600)

  let seenAuth = null
  let seenModel = null
  const fakeDeepSeek = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      seenAuth = req.headers.authorization || null
      try { seenModel = JSON.parse(raw).model } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-ds',
        object: 'chat.completion',
        model: seenModel,
        choices: [{ index: 0, message: { role: 'assistant', content: 'DS1214_OK' }, finish_reason: 'stop' }]
      }))
    })
  })
  await new Promise((r) => fakeDeepSeek.listen(0, '127.0.0.1', r))
  const dsPort = fakeDeepSeek.address().port

  const bridgePort = await new Promise((resolve) => {
    const s = http.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

  const bridge = await startAgentBridge({
    port: bridgePort,
    deepseekUpstreamBase: `http://127.0.0.1:${dsPort}/v1`,
    deepseekEnvPath: dsEnvPath
  })

  try {
    const health = await (await fetch(`http://127.0.0.1:${bridgePort}/health`)).json()
    assert.equal(health.deepseek.auth.ready, true)
    assert.doesNotMatch(JSON.stringify(health), /sk-test-deepseek-1214/)

    const models = await (await fetch(`http://127.0.0.1:${bridgePort}/deepseek/v1/models`)).json()
    assert.ok(models.data.some((m) => m.id === 'deepseek-flash'))
    assert.ok(models.data.some((m) => m.id === 'deepseek-v4-pro'))

    const chatRes = await fetch(`http://127.0.0.1:${bridgePort}/deepseek/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'ping' }] })
    })
    assert.equal(chatRes.status, 200)
    const chatJson = await chatRes.json()
    assert.equal(chatJson.choices[0].message.content, 'DS1214_OK')
    assert.equal(seenAuth, 'Bearer sk-test-deepseek-1214')
    assert.equal(seenModel, 'deepseek-flash')
  } finally {
    await bridge.close()
    await new Promise((r) => fakeDeepSeek.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
