import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_PIPELINE_DECISION_ENDPOINT,
  DEFAULT_PIPELINE_LOCAL_MODELS,
  describeModelPipeline,
  readSecretFromEnvFile,
  resolveModelPipeline,
  runPipelineTextJson
} from '../worker/decision/index.mjs'
import { DEFAULT_SYSTEMONE_ENDPOINT } from '../worker/knowledge/index.mjs'
import { distillThreadExperience } from '../worker/orchestrator/index.mjs'
import {
  DEFAULT_LOCAL_OLLAMA_MODEL,
  DEFAULT_LOCAL_QWEN_35B_URL
} from '../worker/decision/experience-ledger.mjs'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sa-v201-pipeline-'))
}

test('v20.1 defaults retire dead :8091 and qwen3.5:9b and align decision port to :8095', () => {
  const p = resolveModelPipeline({ configPath: '/nonexistent/model-pipeline.json', env: {} })
  assert.equal(p.source, 'defaults')
  assert.equal(p.decision.endpoint, DEFAULT_PIPELINE_DECISION_ENDPOINT)
  assert.equal(DEFAULT_SYSTEMONE_ENDPOINT, 'http://127.0.0.1:8095/v1/systemone')
  assert.equal(DEFAULT_LOCAL_QWEN_35B_URL, '')
  assert.equal(DEFAULT_LOCAL_OLLAMA_MODEL, 'gemma4:26b')
  assert.deepEqual(p.local.models, ['gemma4:26b', 'qwen4:35b-a3b'])
  assert.deepEqual([...DEFAULT_PIPELINE_LOCAL_MODELS], ['gemma4:26b', 'qwen4:35b-a3b'])
  assert.equal(p.local.models.includes('qwen3.5:9b'), false)
  assert.equal(p.local.think, false)
})

test('v20.1 config file can swap local runner to OpenAI-compatible MLX/oMLX/vllm-mlx without code changes', () => {
  const tmp = makeTmpDir()
  const cfgPath = path.join(tmp, 'model-pipeline.json')
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      schema: 'model-pipeline/v1',
      local: {
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:8088',
        models: ['Muse-Glimmer-1.5-30B-MLX-4bit']
      },
      decision: {
        endpoint: 'https://evil.example.com/v1/systemone'
      }
    }),
    'utf8'
  )
  try {
    const p = resolveModelPipeline({ configPath: cfgPath, env: {} })
    assert.equal(p.source, 'file')
    assert.equal(p.local.protocol, 'openai')
    assert.equal(p.local.chatUrl, 'http://127.0.0.1:8088/v1/chat/completions')
    assert.equal(p.local.healthUrl, 'http://127.0.0.1:8088/v1/models')
    assert.deepEqual(p.local.models, ['Muse-Glimmer-1.5-30B-MLX-4bit'])
    // Non-loopback decision endpoint is rejected back to safe loopback default
    assert.equal(p.decision.endpoint, 'http://127.0.0.1:8095/v1/systemone')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v20.1 symlink config and symlink env files are refused, and describeModelPipeline never leaks secrets', () => {
  const tmp = makeTmpDir()
  const realCfg = path.join(tmp, 'real.json')
  const linkCfg = path.join(tmp, 'link.json')
  const realEnv = path.join(tmp, 'deepseek.env')
  const linkEnv = path.join(tmp, 'link.env')
  const fakeKey = ['sk', 'v201', 'testkey', '1234567890'].join('-')
  fs.writeFileSync(realCfg, JSON.stringify({ local: { models: ['gemma4:26b'] } }), 'utf8')
  fs.symlinkSync(realCfg, linkCfg)
  fs.writeFileSync(realEnv, `export DEEPSEEK_API_KEY="${fakeKey}"\n`, 'utf8')
  fs.symlinkSync(realEnv, linkEnv)
  try {
    const p = resolveModelPipeline({ configPath: linkCfg, env: {} })
    assert.equal(p.source, 'defaults')
    assert.equal(p.configLoadIssue, 'symlink_refused')
    assert.equal(readSecretFromEnvFile(linkEnv, 'DEEPSEEK_API_KEY'), '')
    assert.equal(readSecretFromEnvFile(realEnv, 'DEEPSEEK_API_KEY'), fakeKey)

    const pWithEnv = resolveModelPipeline({
      configPath: '/nonexistent/model-pipeline.json',
      env: {},
      overrides: { cloud: { keyFilePath: realEnv } }
    })
    const summary = describeModelPipeline(pWithEnv, { env: {} })
    assert.equal(summary.cloud.keyAvailable, true)
    assert.equal(summary.cloud.keySource, 'env_file')
    assert.equal(JSON.stringify(summary).includes(fakeKey), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v20.1 runPipelineTextJson escalates local -> redacted cloud (via env file) -> deterministic fallback', async () => {
  const tmp = makeTmpDir()
  const envFile = path.join(tmp, 'env')
  const fakeKey = ['sk', 'pipeline', 'secret', '9876543210'].join('-')
  const leakedToken = ['sk', 'userleak', 'abcdef', '1234567890'].join('-')
  fs.writeFileSync(envFile, `DEEPSEEK_API_KEY=${fakeKey}\n`, 'utf8')
  try {
    const pipeline = resolveModelPipeline({
      configPath: '/nonexistent/model-pipeline.json',
      env: {},
      overrides: { cloud: { keyFilePath: envFile } }
    })

    // 1. Both local models fail -> falls through to DeepSeek Cloud with redacted content
    let sentBody = ''
    let sentAuth = ''
    const cloudHit = await runPipelineTextJson({
      messages: [{ role: 'user', content: `token=${leakedToken}` }],
      pipeline,
      env: {},
      redactFn: (s) => s.replaceAll(leakedToken, '[REDACTED]'),
      fetchImpl: async (url, init) => {
        if (String(url).includes('127.0.0.1:11434')) {
          return { ok: false, status: 503, json: async () => ({}) }
        }
        sentBody = String(init?.body || '')
        sentAuth = String(init?.headers?.authorization || '')
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: '{"oneLiner":"ok"}' } }] })
        }
      }
    })
    assert.equal(cloudHit.ok, true)
    assert.equal(cloudHit.tier, 'cloud')
    assert.equal(cloudHit.engine, 'deepseek:deepseek-chat')
    assert.equal(sentAuth, `Bearer ${fakeKey}`)
    assert.equal(sentBody.includes(leakedToken), false)
    assert.equal(sentBody.includes('[REDACTED]'), true)

    // 2. localOnly=true blocks cloud escalation and returns honest deterministic fallback
    let cloudCalled = false
    const localOnlyHit = await runPipelineTextJson({
      messages: [{ role: 'user', content: 'hi' }],
      pipeline,
      env: {},
      localOnly: true,
      redactFn: (s) => s,
      fetchImpl: async (url) => {
        if (String(url).includes('deepseek.com')) cloudCalled = true
        return { ok: false, status: 500, json: async () => ({}) }
      }
    })
    assert.equal(localOnlyHit.ok, false)
    assert.equal(localOnlyHit.tier, 'fallback')
    assert.equal(localOnlyHit.engine, 'deterministic')
    assert.equal(cloudCalled, false)

    // 3. Missing redactFn blocks cloud call when requireRedaction=true
    let cloudCalledNoRedact = false
    const noRedactHit = await runPipelineTextJson({
      messages: [{ role: 'user', content: 'hi' }],
      pipeline,
      env: {},
      fetchImpl: async (url) => {
        if (String(url).includes('deepseek.com')) cloudCalledNoRedact = true
        return { ok: false, status: 500, json: async () => ({}) }
      }
    })
    assert.equal(noRedactHit.ok, false)
    assert.equal(cloudCalledNoRedact, false)
    assert.equal(noRedactHit.attempts.includes('cloud:redaction_required'), true)

    // 4. distillThreadExperience uses unified pipeline and loads env file automatically
    const digest = await distillThreadExperience(
      {
        id: 't_v201',
        title: '测试统一流水线',
        worktreeName: 'main',
        messages: [
          { role: 'user', content: '修复 config.mjs' },
          { role: 'assistant', content: '已修复 config.mjs 并通过 `node --test`' }
        ]
      },
      {
        pipeline,
        fetchImpl: async (url) => {
          if (String(url).includes('127.0.0.1:11434')) throw new Error('offline')
          return {
            ok: true,
            json: async () => ({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      oneLiner: '修复 config.mjs 并通过测试',
                      decisions: [],
                      pitfalls: [],
                      openRisks: [],
                      keyFiles: ['config.mjs'],
                      verifyCmds: [{ cmd: 'node --test', result: 'pass' }]
                    })
                  }
                }
              ]
            })
          }
        }
      }
    )
    assert.equal(digest.distiller, 'deepseek:deepseek-chat')
    assert.equal(digest.redacted, true)
    assert.deepEqual(digest.keyFiles, ['config.mjs'])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
