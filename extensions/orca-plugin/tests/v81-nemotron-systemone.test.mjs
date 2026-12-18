import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildSystemOneDecisionRequest,
  DEFAULT_SYSTEMONE_MODEL,
  isSystemOneEndpoint,
  parseExternalDecisionResponse,
  probeDecisionEndpoint,
  runDecisionModel
} from '../worker/decision/index.mjs'

test('v8.1: isSystemOneEndpoint & buildSystemOneDecisionRequest match strict NVIDIA SystemOne schema', () => {
  assert.equal(isSystemOneEndpoint('http://127.0.0.1:8094/v1/systemone'), true)
  assert.equal(isSystemOneEndpoint('https://integrate.api.nvidia.com/v1/systemone'), true)
  assert.equal(isSystemOneEndpoint('http://127.0.0.1:8094/v1/decide'), false)

  const usable = [
    { id: 'codex', label: 'Codex', vendor: 'openai', remainingPct: 68, roles: ['implement', 'debug'] },
    { id: 'glm-53', label: '智谱 GLM', vendor: 'zhipu', remainingPct: 92, roles: ['implement', 'research'] }
  ]
  const req = buildSystemOneDecisionRequest({
    model: 'nvidia/nemotron-3.5-decision-8b',
    role: 'implement',
    repo: 'DemoRepo',
    features: { taskKind: 'backend', scopeSize: 'medium', languages: ['js'], needsCrossFile: false, riskLevel: 'low' },
    usable,
    memfwHints: [{ title: 'Prefer glm-53 for small backend scripts' }],
    bandit: { probabilities: [{ agentId: 'codex', probability: 0.55 }, { agentId: 'glm-53', probability: 0.45 }] }
  })

  // SystemOneRequest enforces Pydantic `extra="forbid"` — only model, state, questions allowed!
  assert.deepEqual(Object.keys(req).sort(), ['model', 'questions', 'state'])
  assert.equal(req.model, DEFAULT_SYSTEMONE_MODEL)
  assert.equal(req.questions.agent.type, 'choice')
  assert.deepEqual(Object.keys(req.questions.agent.criteria), ['codex', 'glm-53'])
  assert.equal(req.questions.effort.type, 'choice')
  assert.equal(req.questions.context.type, 'choice')
  assert.equal(req.questions.needs_confirm.type, 'noul')
})

test('v8.1: parseExternalDecisionResponse & runDecisionModel handle native SystemOne answers, excludeVendors, and noul confirmation', async () => {
  const allowed = new Set(['codex', 'glm-53'])
  const parsed = parseExternalDecisionResponse(
    {
      model: DEFAULT_SYSTEMONE_MODEL,
      answers: {
        agent: {
          type: 'choice',
          choice: 'glm-53',
          confidence: 0.82,
          probabilities: { 'glm-53': 0.86, codex: 0.14, hallucinated: 0.99 }
        },
        effort: { type: 'choice', choice: 'medium', confidence: 0.75, probabilities: { low: 0.1, medium: 0.8, high: 0.1 } },
        context: { type: 'choice', choice: 'standard', confidence: 0.71, probabilities: { compact: 0.1, standard: 0.8, large: 0.1 } },
        needs_confirm: { type: 'noul', noul: 0.74 }
      },
      usage: { input_tokens: 280, output_tokens: 0 }
    },
    allowed
  )
  assert.equal(parsed.protocol, 'systemone')
  assert.equal(parsed.effort, 'medium')
  assert.equal(parsed.context, 'standard')
  assert.equal(parsed.needsConfirmProb, 0.74)
  assert.equal(parsed.probabilities.some((p) => p.agentId === 'hallucinated'), false)

  const roster = [
    { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 90, roles: ['review', 'implement'] },
    { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 70, roles: ['implement', 'debug'] },
    { id: 'glm-53', label: '智谱 GLM', vendor: 'zhipu', available: true, depleted: false, remainingPct: 95, roles: ['implement', 'review'] }
  ]

  let capturedBody = null
  const decision = await runDecisionModel({
    backend: 'local-http',
    endpoint: 'http://127.0.0.1:8094/v1/systemone',
    model: DEFAULT_SYSTEMONE_MODEL,
    role: 'review',
    repo: 'DemoRepo',
    features: { taskKind: 'backend', scopeSize: 'small', riskLevel: 'low' },
    roster,
    excludeVendors: ['anthropic'],
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body)
      return {
        ok: true,
        json: async () => ({
          model: DEFAULT_SYSTEMONE_MODEL,
          answers: {
            agent: {
              type: 'choice',
              choice: 'glm-53',
              confidence: 0.85,
              probabilities: { 'glm-53': 0.88, codex: 0.12 }
            },
            effort: { type: 'choice', choice: 'low', confidence: 0.8, probabilities: { low: 0.85, medium: 0.1, high: 0.05 } },
            context: { type: 'choice', choice: 'compact', confidence: 0.7, probabilities: { compact: 0.8, standard: 0.15, large: 0.05 } },
            needs_confirm: { type: 'noul', noul: 0.72 }
          }
        })
      }
    }
  })

  assert.equal(capturedBody.questions.agent.criteria.claude, undefined, 'excluded vendor must not appear in SystemOne criteria')
  assert.equal(decision.protocol, 'systemone')
  assert.equal(decision.chosen.agentId, 'glm-53')
  assert.equal(decision.chosen.effort, 'low')
  assert.equal(decision.chosen.context, 'compact')
  assert.equal(decision.needsConfirmProb, 0.72)
  assert.equal(decision.shouldAskConfirm, true, 'high noul needs_confirm probability should trigger confirmation')
  assert.equal(decision.fallbackReason, null)

  // probeDecisionEndpoint succeeds cleanly against SystemOne
  const probe = await probeDecisionEndpoint({
    backend: 'local-http',
    endpoint: 'http://127.0.0.1:8094/v1/systemone',
    model: DEFAULT_SYSTEMONE_MODEL,
    roster,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        model: DEFAULT_SYSTEMONE_MODEL,
        answers: {
          agent: { type: 'choice', choice: 'codex', confidence: 0.8, probabilities: { codex: 0.82, 'glm-53': 0.18 } },
          effort: { type: 'choice', choice: 'medium', confidence: 0.7, probabilities: { low: 0.1, medium: 0.8, high: 0.1 } },
          context: { type: 'choice', choice: 'standard', confidence: 0.7, probabilities: { compact: 0.1, standard: 0.8, large: 0.1 } },
          needs_confirm: { type: 'noul', noul: 0.15 }
        }
      })
    })
  })
  assert.equal(probe.ok, true)
  assert.equal(probe.chosenAgentId, 'codex')
  assert.equal(probe.fallbackReason, null)
})
