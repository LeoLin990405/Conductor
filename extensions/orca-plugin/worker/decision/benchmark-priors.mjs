/**
 * worker/decision/benchmark-priors.mjs — Tier 3 External Benchmark Weak-Beta Priors (v12.7.0)
 *
 * Layer 1 (`decision -> []`, pure Node.js ESM, zero runtime dependencies):
 *   - Replaces cold-start agent-only guesses with versioned, role-mapped external benchmark priors
 *     derived from public engineering evaluations:
 *       * implement / debug  <- SWE-bench Verified/Pro, Aider Polyglot, Terminal-Bench
 *       * architect          <- LiveCodeBench, multi-step planning / reasoning benchmarks
 *       * review             <- Code defect detection, BFCL tool-calling, IFEval strict schema
 *       * research           <- Long-context retrieval & factual grounding (SimpleQA / BrowseComp)
 *   - Modeled strictly as a WEAK Beta prior (`pseudoCount = 3.5`, `evidenceTier = 'external_prior'`,
 *     weight `0.25x`) so 5–10 verified local runs cleanly dominate once real evidence accumulates.
 *   - Supports atomic `0600` user overrides at `~/.conductor/benchmark-priors.json` (symlink-refused).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { EVIDENCE_TIER_WEIGHTS, writeFileAtomic0600 } from './experience-ledger.mjs'

export const EXTERNAL_BENCHMARK_PRIORS_VERSION = '2026.12-v2-auto-family'
export const DEFAULT_BENCHMARK_PRIORS_PATH = path.join(os.homedir(), '.conductor', 'benchmark-priors.json')
export const EXTERNAL_PRIOR_DEFAULT_PSEUDO_COUNT = 3.5

const VALID_ROLES = Object.freeze(['architect', 'implement', 'review', 'research', 'debug'])

/**
 * Curated Tier 3 version-agnostic model-family benchmark priors (normalized [0, 1] per Conductor role).
 * Ordered most-specific first; matched case-insensitively against `modelId` and `agentId`.
 * Patterns intentionally avoid pinning minor/major version numbers (e.g. `opus` matches 4.6, 5.5, 5.6, 6.x+)
 * so newly released vendor models inherit the right tier prior automatically without code edits.
 */
export const DEFAULT_EXTERNAL_BENCHMARK_PRIORS = Object.freeze([
  Object.freeze({
    family: 'claude-haiku',
    patterns: ['claude-haiku', 'haiku'],
    vendor: 'anthropic',
    costTier: 'economy',
    benchmarks: ['BFCL', 'IFEval', 'LiveCodeBench'],
    roleScores: Object.freeze({ architect: 0.74, implement: 0.79, review: 0.78, research: 0.78, debug: 0.78 })
  }),
  Object.freeze({
    family: 'claude-fable',
    patterns: ['claude-fable', 'fable'],
    vendor: 'anthropic',
    costTier: 'flagship',
    benchmarks: ['SWE-bench Verified', 'Aider Polyglot', 'Terminal-Bench', 'IFEval'],
    roleScores: Object.freeze({ architect: 0.94, implement: 0.93, review: 0.95, research: 0.9, debug: 0.92 })
  }),
  Object.freeze({
    family: 'claude-opus',
    patterns: ['claude-opus', 'opus'],
    vendor: 'anthropic',
    costTier: 'flagship',
    benchmarks: ['SWE-bench Verified', 'Aider Polyglot', 'Terminal-Bench', 'IFEval'],
    roleScores: Object.freeze({ architect: 0.93, implement: 0.92, review: 0.94, research: 0.89, debug: 0.91 })
  }),
  Object.freeze({
    family: 'claude-sonnet',
    patterns: ['claude-sonnet', 'sonnet', 'claude'],
    vendor: 'anthropic',
    costTier: 'standard',
    benchmarks: ['SWE-bench Verified', 'Aider Polyglot', 'BFCL'],
    roleScores: Object.freeze({ architect: 0.88, implement: 0.9, review: 0.9, research: 0.85, debug: 0.88 })
  }),
  Object.freeze({
    family: 'openai-economy',
    patterns: ['gpt-&mini', 'gpt-&nano', 'o4-mini', 'o3-mini', 'o5-mini'],
    vendor: 'openai',
    costTier: 'economy',
    benchmarks: ['LiveCodeBench', 'BFCL', 'IFEval'],
    roleScores: Object.freeze({ architect: 0.74, implement: 0.78, review: 0.76, research: 0.75, debug: 0.77 })
  }),
  Object.freeze({
    family: 'openai-codex-flagship',
    patterns: ['astra', 'codex', 'gpt-6', 'gpt-7', 'gpt-8', 'gpt-9', 'gpt-5.4', 'gpt-5.3'],
    vendor: 'openai',
    costTier: 'flagship',
    benchmarks: ['SWE-bench Pro', 'Terminal-Bench', 'LiveCodeBench', 'BFCL'],
    roleScores: Object.freeze({ architect: 0.91, implement: 0.94, review: 0.92, research: 0.84, debug: 0.93 })
  }),
  Object.freeze({
    family: 'openai-gpt',
    patterns: ['gpt-', 'o3', 'o4', 'o5', 'sol', 'terra', 'luna'],
    vendor: 'openai',
    costTier: 'flagship',
    benchmarks: ['SWE-bench Verified', 'LiveCodeBench', 'Terminal-Bench'],
    roleScores: Object.freeze({ architect: 0.9, implement: 0.91, review: 0.9, research: 0.86, debug: 0.9 })
  }),
  Object.freeze({
    family: 'google-gemini-pro',
    patterns: ['gemini&pro', 'gemini&ultra', 'gemini&neon', 'gemini&carbon', 'gemini&helium', 'gemini&orchestrator'],
    vendor: 'google',
    costTier: 'flagship',
    benchmarks: ['SWE-bench Verified', 'LiveCodeBench', 'LongBench'],
    roleScores: Object.freeze({ architect: 0.88, implement: 0.87, review: 0.88, research: 0.9, debug: 0.86 })
  }),
  Object.freeze({
    family: 'google-gemini-flash',
    patterns: ['gemini&flash', 'gemini&lite', 'gemini&hydrogen', 'gemini'],
    vendor: 'google',
    costTier: 'economy',
    benchmarks: ['LiveCodeBench', 'BFCL', 'LongBench'],
    roleScores: Object.freeze({ architect: 0.78, implement: 0.8, review: 0.79, research: 0.83, debug: 0.79 })
  }),
  Object.freeze({
    family: 'deepseek',
    patterns: ['deepseek', 'dsh'],
    vendor: 'deepseek',
    costTier: 'economy',
    benchmarks: ['LiveCodeBench', 'Aider Polyglot', 'SWE-bench Verified'],
    roleScores: Object.freeze({ architect: 0.84, implement: 0.86, review: 0.83, research: 0.81, debug: 0.86 })
  }),
  Object.freeze({
    family: 'stepfun',
    patterns: ['step-', 'stepfun'],
    vendor: 'stepfun',
    costTier: 'standard',
    benchmarks: ['LiveCodeBench', 'BFCL', 'IFEval'],
    roleScores: Object.freeze({ architect: 0.83, implement: 0.84, review: 0.85, research: 0.84, debug: 0.82 })
  }),
  Object.freeze({
    family: 'xai-grok',
    patterns: ['grok'],
    vendor: 'xai',
    costTier: 'standard',
    benchmarks: ['BrowseComp', 'LiveCodeBench', 'SimpleQA'],
    roleScores: Object.freeze({ architect: 0.81, implement: 0.8, review: 0.79, research: 0.9, debug: 0.79 })
  }),
  Object.freeze({
    family: 'zhipu-glm',
    patterns: ['glm-', 'zcode'],
    vendor: 'zhipu',
    costTier: 'economy',
    benchmarks: ['LiveCodeBench', 'BFCL', 'SWE-bench Verified'],
    roleScores: Object.freeze({ architect: 0.78, implement: 0.81, review: 0.78, research: 0.79, debug: 0.79 })
  }),
  Object.freeze({
    family: 'moonshot-kimi',
    patterns: ['kimi'],
    vendor: 'moonshot',
    costTier: 'economy',
    benchmarks: ['LongBench', 'LiveCodeBench', 'IFEval'],
    roleScores: Object.freeze({ architect: 0.8, implement: 0.79, review: 0.82, research: 0.86, debug: 0.77 })
  }),
  Object.freeze({
    family: 'minimax-m',
    patterns: ['minimax'],
    vendor: 'minimax',
    costTier: 'economy',
    benchmarks: ['SWE-bench Verified', 'BFCL'],
    roleScores: Object.freeze({ architect: 0.77, implement: 0.8, review: 0.76, research: 0.78, debug: 0.78 })
  }),
  Object.freeze({
    family: 'xiaomi-mimo',
    patterns: ['mimo'],
    vendor: 'xiaomi',
    costTier: 'economy',
    benchmarks: ['LiveCodeBench', 'BFCL'],
    roleScores: Object.freeze({ architect: 0.77, implement: 0.79, review: 0.78, research: 0.78, debug: 0.78 })
  }),
  Object.freeze({
    family: 'bytedance-doubao',
    patterns: ['doubao', 'seed-', 'omp'],
    vendor: 'bytedance',
    costTier: 'economy',
    benchmarks: ['LiveCodeBench', 'IFEval'],
    roleScores: Object.freeze({ architect: 0.75, implement: 0.78, review: 0.75, research: 0.81, debug: 0.76 })
  }),
  Object.freeze({
    family: 'qwen-local',
    patterns: ['local-qwen'],
    vendor: 'local',
    costTier: 'free',
    benchmarks: ['LiveCodeBench', 'IFEval'],
    roleScores: Object.freeze({ architect: 0.68, implement: 0.72, review: 0.7, research: 0.69, debug: 0.71 })
  }),
  Object.freeze({
    family: 'alibaba-qwen',
    patterns: ['qwen'],
    vendor: 'alibaba',
    costTier: 'economy',
    benchmarks: ['LiveCodeBench', 'SWE-bench Verified', 'IFEval'],
    roleScores: Object.freeze({ architect: 0.77, implement: 0.81, review: 0.78, research: 0.78, debug: 0.79 })
  })
])

function clampScore(v, fallback = 0.65) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0.05, Math.min(0.99, Number(n.toFixed(4))))
}

function assertNotSymlink(filePath) {
  if (!filePath) return
  try {
    const st = fs.lstatSync(filePath)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to access symlink: ${filePath}`)
    }
  } catch (err) {
    if (err?.code === 'ENOENT') return
    throw err
  }
}

export function sanitizeExternalBenchmarkPriorEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const family = String(raw.family || '').trim().slice(0, 64)
  const patterns = Array.isArray(raw.patterns)
    ? raw.patterns.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean).slice(0, 12)
    : []
  if (!family || patterns.length === 0) return null
  const roleScores = {}
  const srcScores = raw.roleScores && typeof raw.roleScores === 'object' ? raw.roleScores : {}
  for (const r of VALID_ROLES) {
    roleScores[r] = clampScore(srcScores[r], 0.65)
  }
  const benchmarks = Array.isArray(raw.benchmarks)
    ? raw.benchmarks.map((b) => String(b || '').trim().slice(0, 48)).filter(Boolean).slice(0, 8)
    : []
  return {
    family,
    patterns,
    vendor: String(raw.vendor || 'unknown').trim().toLowerCase().slice(0, 32),
    costTier: String(raw.costTier || 'standard').trim().toLowerCase().slice(0, 24),
    benchmarks,
    roleScores
  }
}

export function loadExternalBenchmarkPriors(filePath = DEFAULT_BENCHMARK_PRIORS_PATH) {
  const builtIn = DEFAULT_EXTERNAL_BENCHMARK_PRIORS.map((e) => ({ ...e, roleScores: { ...e.roleScores }, patterns: [...e.patterns], benchmarks: [...e.benchmarks] }))
  if (!filePath) {
    return { ok: true, version: EXTERNAL_BENCHMARK_PRIORS_VERSION, source: 'builtin', entries: builtIn }
  }
  try {
    assertNotSymlink(filePath)
    if (!fs.existsSync(filePath)) {
      return { ok: true, version: EXTERNAL_BENCHMARK_PRIORS_VERSION, source: 'builtin', entries: builtIn }
    }
    const stat = fs.statSync(filePath)
    if (stat.size > 256 * 1024) {
      return { ok: false, version: EXTERNAL_BENCHMARK_PRIORS_VERSION, source: 'builtin', entries: builtIn, error: 'priors_file_too_large' }
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : []
    const custom = rawList.map(sanitizeExternalBenchmarkPriorEntry).filter(Boolean)
    const customFamilies = new Set(custom.map((c) => c.family.toLowerCase()))
    const merged = [...custom, ...builtIn.filter((b) => !customFamilies.has(b.family.toLowerCase()))]
    return {
      ok: true,
      version: String(parsed?.version || EXTERNAL_BENCHMARK_PRIORS_VERSION).slice(0, 48),
      source: custom.length > 0 ? 'merged' : 'builtin',
      entries: merged
    }
  } catch (err) {
    return {
      ok: false,
      version: EXTERNAL_BENCHMARK_PRIORS_VERSION,
      source: 'builtin',
      entries: builtIn,
      error: String(err?.message || 'priors_load_failed').slice(0, 140)
    }
  }
}

export function saveExternalBenchmarkPriors(entries = [], filePath = DEFAULT_BENCHMARK_PRIORS_PATH, { version = EXTERNAL_BENCHMARK_PRIORS_VERSION } = {}) {
  assertNotSymlink(filePath)
  const clean = (Array.isArray(entries) ? entries : []).map(sanitizeExternalBenchmarkPriorEntry).filter(Boolean)
  const payload = {
    schemaVersion: 1,
    version: String(version || EXTERNAL_BENCHMARK_PRIORS_VERSION).slice(0, 48),
    updatedAt: Date.now(),
    entries: clean
  }
  writeFileAtomic0600(filePath, `${JSON.stringify(payload, null, 2)}\n`)
  return { ok: true, path: filePath, count: clean.length, version: payload.version }
}

function matchesPriorPattern(haystack, pattern) {
  if (!haystack || !pattern) return false
  if (pattern.includes('&')) {
    const parts = pattern.split('&').map((s) => s.trim()).filter(Boolean)
    return parts.length > 0 && parts.every((part) => haystack.includes(part))
  }
  return haystack.includes(pattern)
}

/**
 * Resolve Tier 3 weak-Beta benchmark prior for a `(agentId, modelId, role)` tuple.
 * Matches `modelId` first (more specific), then falls back to `agentId`.
 */
export function lookupExternalBenchmarkPrior({
  agentId = '',
  modelId = '',
  role = 'implement',
  priors = DEFAULT_EXTERNAL_BENCHMARK_PRIORS,
  pseudoCount = EXTERNAL_PRIOR_DEFAULT_PSEUDO_COUNT
} = {}) {
  const cleanRole = VALID_ROLES.includes(String(role || '').toLowerCase())
    ? String(role).toLowerCase()
    : 'implement'
  const list = Array.isArray(priors) && priors.length > 0 ? priors : DEFAULT_EXTERNAL_BENCHMARK_PRIORS
  const mLow = String(modelId || '').trim().toLowerCase()
  const aLow = String(agentId || '').trim().toLowerCase()

  let matched = null
  if (mLow) {
    matched = list.find((e) => Array.isArray(e.patterns) && e.patterns.some((p) => matchesPriorPattern(mLow, p)))
  }
  if (!matched && aLow) {
    matched = list.find((e) => Array.isArray(e.patterns) && e.patterns.some((p) => matchesPriorPattern(aLow, p)))
  }

  const effectivePseudo = Math.max(0.5, Math.min(8, Number(pseudoCount) || EXTERNAL_PRIOR_DEFAULT_PSEUDO_COUNT))
  if (!matched) {
    const neutral = 0.65
    return {
      matched: false,
      family: 'unknown',
      role: cleanRole,
      roleScore: neutral,
      betaAlpha: Number((neutral * effectivePseudo).toFixed(3)),
      betaBeta: Number(((1 - neutral) * effectivePseudo).toFixed(3)),
      pseudoCount: effectivePseudo,
      effectiveWeight: Number((effectivePseudo * EVIDENCE_TIER_WEIGHTS.external_prior).toFixed(3)),
      evidenceTier: 'external_prior',
      benchmarks: [],
      version: EXTERNAL_BENCHMARK_PRIORS_VERSION
    }
  }

  const roleScore = clampScore(matched.roleScores?.[cleanRole], 0.65)
  return {
    matched: true,
    family: matched.family,
    vendor: matched.vendor || 'unknown',
    costTier: matched.costTier || 'standard',
    role: cleanRole,
    roleScore,
    betaAlpha: Number((roleScore * effectivePseudo).toFixed(3)),
    betaBeta: Number(((1 - roleScore) * effectivePseudo).toFixed(3)),
    pseudoCount: effectivePseudo,
    effectiveWeight: Number((effectivePseudo * EVIDENCE_TIER_WEIGHTS.external_prior).toFixed(3)),
    evidenceTier: 'external_prior',
    benchmarks: Array.isArray(matched.benchmarks) ? [...matched.benchmarks] : [],
    version: EXTERNAL_BENCHMARK_PRIORS_VERSION
  }
}

/**
 * Compute Tier 3 external benchmark priors across all 5 roles for a roster of models.
 */
export function buildExternalPriorMap(roster = [], { priors = DEFAULT_EXTERNAL_BENCHMARK_PRIORS } = {}) {
  const map = Object.create(null)
  for (const agent of Array.isArray(roster) ? roster : []) {
    if (!agent?.id) continue
    const modelId = agent.model || agent.defaultModel || ''
    const byRole = Object.create(null)
    for (const r of VALID_ROLES) {
      byRole[r] = lookupExternalBenchmarkPrior({ agentId: agent.id, modelId, role: r, priors })
    }
    map[agent.id] = byRole
  }
  return map
}
