import test from 'node:test'
import assert from 'node:assert/strict'

import { SUPER_AGENT_ROSTER } from '../worker/orchestrator/super-agent.mjs'
import {
  CLI_CAPABILITIES,
  SLASH_COMMAND_CATALOG,
  VENDOR_CAPABILITY_PROFILES,
  buildCapabilityMatrix,
  parseSlashInput,
  resolveVendorSlashDispatch,
  selectBestVendorForSlash
} from '../worker/runtime/index.mjs'

const REQUIRED_SLASH_COMMANDS = [
  '/review',
  '/plan',
  '/compact',
  '/status',
  '/test',
  '/security',
  '/explain',
  '/diff',
  '/fix'
]

test('v8.3 SLASH_COMMAND_CATALOG defines all 9 canonical engineering commands matching SPEC schema', () => {
  assert.deepEqual(Object.keys(SLASH_COMMAND_CATALOG).sort(), [...REQUIRED_SLASH_COMMANDS].sort())

  for (const cmd of REQUIRED_SLASH_COMMANDS) {
    const spec = SLASH_COMMAND_CATALOG[cmd]
    assert.ok(spec, `Missing catalog entry for ${cmd}`)
    assert.equal(spec.command, cmd)
    assert.equal(spec.name, cmd.slice(1))
    assert.equal(typeof spec.mutating, 'boolean')
    assert.equal(typeof spec.description, 'string')
    assert.ok(spec.description.length > 5)
    assert.ok(['research', 'architect', 'review', 'implement', 'debug'].includes(spec.recommendedRole))
    assert.ok(['plan', 'build'].includes(spec.recommendedExecMode))
    assert.equal(typeof spec.directiveHeader, 'string')
    assert.ok(spec.directiveHeader.length > 10)
  }

  for (const planCmd of ['/review', '/plan', '/explain', '/security', '/diff', '/status', '/compact']) {
    assert.equal(SLASH_COMMAND_CATALOG[planCmd].recommendedExecMode, 'plan', `${planCmd} must use plan mode`)
    assert.equal(SLASH_COMMAND_CATALOG[planCmd].mutating, false, `${planCmd} must be non-mutating`)
  }
  for (const buildCmd of ['/fix', '/test']) {
    assert.equal(SLASH_COMMAND_CATALOG[buildCmd].recommendedExecMode, 'build', `${buildCmd} must use build mode`)
    assert.equal(SLASH_COMMAND_CATALOG[buildCmd].mutating, true, `${buildCmd} must be mutating`)
  }
})

test('v8.3 VENDOR_CAPABILITY_PROFILES aligns with SUPER_AGENT_ROSTER & CLI_CAPABILITIES and satisfies INV-CLI-1', () => {
  const requiredProfileIds = [
    'claude',
    'codex',
    'glm-53',
    'minimax-m3',
    'doubao-21',
    'qwen-code',
    'step-5',
    'dsh',
    'local-qwen',
    'cursor'
  ]
  for (const id of requiredProfileIds) {
    assert.ok(VENDOR_CAPABILITY_PROFILES[id], `Missing profile for ${id}`)
  }

  const catalogKeys = Object.keys(SLASH_COMMAND_CATALOG).sort()
  for (const [id, profile] of Object.entries(VENDOR_CAPABILITY_PROFILES)) {
    assert.equal(profile.id, id)
    assert.equal(typeof profile.vendor, 'string')
    assert.ok(Array.isArray(profile.aliases))
    assert.ok(profile.cliBin === null || typeof profile.cliBin === 'string')
    assert.equal(typeof profile.supportsHeadless, 'boolean', `${id}.supportsHeadless`)
    assert.equal(typeof profile.supportsSubagents, 'boolean', `${id}.supportsSubagents`)
    assert.equal(typeof profile.maxParallelSubagents, 'number', `${id}.maxParallelSubagents`)
    assert.ok(profile.maxParallelSubagents >= 0, `${id}.maxParallelSubagents >= 0`)
    assert.ok(Array.isArray(profile.nativeSlashCommands), `${id}.nativeSlashCommands`)
    assert.ok(Array.isArray(profile.promptEmulatedSlashCommands), `${id}.promptEmulatedSlashCommands`)
    assert.ok(Array.isArray(profile.unsupportedSlashCommands), `${id}.unsupportedSlashCommands`)
    assert.equal(typeof profile.notes, 'string', `${id}.notes`)

    // INV-CLI-1: pairwise disjoint & covers catalog
    const combined = [
      ...profile.nativeSlashCommands,
      ...profile.promptEmulatedSlashCommands,
      ...profile.unsupportedSlashCommands
    ]
    const unique = new Set(combined)
    assert.equal(unique.size, combined.length, `${id} has overlapping slash command buckets`)
    assert.deepEqual([...unique].sort(), catalogKeys, `${id} buckets must partition SLASH_COMMAND_CATALOG`)
  }

  // Every CLI in headless-runner CLI_CAPABILITIES resolves headless /review cleanly
  for (const cliKey of Object.keys(CLI_CAPABILITIES)) {
    const res = resolveVendorSlashDispatch({
      vendor: cliKey,
      slashCommand: '/review',
      args: 'worker/main.mjs',
      headless: true
    })
    assert.equal(res.ok, true, `CLI_CAPABILITIES entry ${cliKey} must resolve headless /review`)
  }

  // Non-headless roster entries fail-closed in headless mode
  assert.equal(VENDOR_CAPABILITY_PROFILES.cursor.supportsHeadless, false)
  assert.equal(VENDOR_CAPABILITY_PROFILES.cursor.maxParallelSubagents, 0)
  assert.equal(VENDOR_CAPABILITY_PROFILES['manus-research'].supportsHeadless, false)
})

test('v8.3 every SUPER_AGENT_ROSTER entry maps cleanly to a known capability profile', () => {
  for (const agent of SUPER_AGENT_ROSTER) {
    assert.ok(
      VENDOR_CAPABILITY_PROFILES[agent.id],
      `SUPER_AGENT_ROSTER entry ${agent.id} should have a matching profile`
    )
    const res = resolveVendorSlashDispatch({
      agentId: agent.id,
      vendor: agent.vendor,
      slashCommand: '/review',
      args: 'worker/main.mjs',
      headless: true
    })
    assert.ok(
      !String(res.reason || '').toLowerCase().includes('unknown vendor'),
      `SUPER_AGENT_ROSTER agent ${agent.id} should never hit unknown vendor, got: ${res.reason}`
    )
  }
})

test('v8.3 parseSlashInput enforces INV-CLI-2 fail-closed command syntax and strips control chars in args', () => {
  const basic = parseSlashInput('/review src/auth.mjs --strict')
  assert.equal(basic.isSlash, true)
  assert.equal(basic.command, '/review')
  assert.equal(basic.args, 'src/auth.mjs --strict')
  assert.equal(basic.raw, '/review src/auth.mjs --strict')
  assert.equal(basic.rejectedReason, undefined)

  const upper = parseSlashInput('   /PLAN   split chat module cleanly   ')
  assert.equal(upper.isSlash, true)
  assert.equal(upper.command, '/plan')
  assert.equal(upper.args, 'split chat module cleanly')

  const noArgs = parseSlashInput('/status')
  assert.equal(noArgs.isSlash, true)
  assert.equal(noArgs.command, '/status')
  assert.equal(noArgs.args, '')

  for (const nonSlash of ['', '   ', 'fix the login bug', null, undefined]) {
    const out = parseSlashInput(nonSlash)
    assert.equal(out.isSlash, false)
    assert.equal(out.command, null)
    assert.equal(out.args, '')
    assert.equal(out.rejectedReason, undefined)
  }

  // INV-CLI-2: shell metacharacters, path traversal, and newlines in command token rejected fail-closed
  const malicious = [
    '/review;rm -rf /',
    '/plan$(whoami)',
    '/fix`id`',
    '/status|cat /etc/passwd',
    '/test&&echo pwned',
    '/diff>out.txt',
    '/explain<in.txt',
    "/review'quote'",
    '/plan"quote"',
    '/review*glob',
    '/plan?wild',
    '/etc/passwd',
    '/../secret',
    '/',
    '/review\nwhoami',
    '/review\x00evil',
    '/plan\\evil'
  ]
  for (const payload of malicious) {
    const parsed = parseSlashInput(payload)
    assert.equal(parsed.isSlash, false, `Must reject malicious command: ${JSON.stringify(payload)}`)
    assert.equal(parsed.command, null, `Command must be null for: ${JSON.stringify(payload)}`)
    assert.equal(parsed.rejectedReason, 'invalid_command_syntax', `Expected rejectedReason for ${JSON.stringify(payload)}`)
  }

  // Control chars / NUL bytes in args are stripped while preserving newlines and tabs
  const withCtrl = parseSlashInput('/fix file.mjs\x00\x07\t--flag\nline2')
  assert.equal(withCtrl.isSlash, true)
  assert.equal(withCtrl.command, '/fix')
  assert.equal(withCtrl.args, 'file.mjs\t--flag\nline2')
})

test('v8.3 resolveVendorSlashDispatch returns safe native_slash argv for Claude native commands', () => {
  for (const cmd of ['/review', '/plan', '/compact', '/security', '/status']) {
    const res = resolveVendorSlashDispatch({
      agentId: 'claude',
      vendor: 'anthropic',
      slashCommand: cmd,
      args: 'worker/cli-slash-adapter.mjs',
      headless: true
    })
    assert.equal(res.ok, true, `claude should handle ${cmd} natively`)
    assert.equal(res.mode, 'native_slash')
    assert.equal(res.command, cmd)
    assert.equal(res.vendor, 'anthropic')
    assert.equal(res.agentId, 'claude')
    assert.equal(res.recommendedExecMode, 'plan')
    assert.equal(res.promptDirective, null)
    assert.ok(Array.isArray(res.cliArgs) && res.cliArgs.length > 0)
    assert.ok(res.cliArgs.includes('-p'))
    assert.ok(res.cliArgs.includes('--permission-mode'))
    assert.ok(res.cliArgs.includes('plan'))
    assert.ok(res.cliArgs.some((a) => a.startsWith(`${cmd} `)))
    assert.ok(!res.cliArgs.includes('sh') && !res.cliArgs.includes('-c'))
    assert.deepEqual(res.fallbackVendors, [])
  }
})

test('v8.3 resolveVendorSlashDispatch compiles deterministic delimited promptDirective across all vendor aliases', () => {
  const aliasPairs = [
    { agentId: 'codex', vendor: 'openai', expectedVendor: 'openai' },
    { agentId: 'glm-53', vendor: 'zcode', expectedVendor: 'zhipu' },
    { agentId: 'minimax-m3', vendor: 'minimax', expectedVendor: 'minimax' },
    { agentId: 'doubao-21', vendor: 'omp', expectedVendor: 'bytedance' },
    { agentId: 'qwen-code', vendor: 'qwen', expectedVendor: 'alibaba' },
    { agentId: 'step-5', vendor: 'pi', expectedVendor: 'stepfun' },
    { agentId: 'dsh', vendor: 'deepseek', expectedVendor: 'deepseek' },
    { agentId: 'local-qwen', vendor: 'opencode', expectedVendor: 'local' }
  ]

  for (const pair of aliasPairs) {
    const r1 = resolveVendorSlashDispatch({
      agentId: pair.agentId,
      vendor: pair.vendor,
      slashCommand: '/explain',
      args: 'check routing pipeline',
      headless: true
    })
    const r2 = resolveVendorSlashDispatch({
      agentId: null,
      vendor: pair.vendor,
      slashCommand: 'explain',
      args: 'check routing pipeline',
      headless: true
    })
    assert.equal(r1.ok, true, `${pair.agentId} should support /explain via prompt_emulated`)
    assert.equal(r1.mode, 'prompt_emulated')
    assert.equal(r1.vendor, pair.expectedVendor)
    assert.equal(r2.vendor, pair.expectedVendor)
    assert.equal(r1.recommendedRole, 'research')
    assert.equal(r1.recommendedExecMode, 'plan')
    assert.deepEqual(r1.cliArgs, [])
    assert.equal(typeof r1.promptDirective, 'string')
    assert.ok(r1.promptDirective.includes('/explain'))
    assert.ok(r1.promptDirective.includes('EXEC_MODE: plan'))
    assert.ok(r1.promptDirective.includes('<<<USER_ARGS'))
    assert.ok(r1.promptDirective.includes('check routing pipeline'))
    assert.ok(r1.promptDirective.includes('USER_ARGS>>>'))
    assert.equal(r1.promptDirective, r2.promptDirective, 'promptDirective must be deterministic across aliases')
  }

  // Build-mode commands (/fix, /test) set recommendedExecMode = 'build'
  const fixRes = resolveVendorSlashDispatch({
    agentId: 'claude',
    vendor: 'anthropic',
    slashCommand: '/fix',
    args: 'TypeError in parser',
    headless: true
  })
  assert.equal(fixRes.ok, true)
  assert.equal(fixRes.mode, 'prompt_emulated')
  assert.equal(fixRes.recommendedRole, 'debug')
  assert.equal(fixRes.recommendedExecMode, 'build')
  assert.ok(fixRes.promptDirective.includes('EXEC_MODE: build'))

  const testRes = resolveVendorSlashDispatch({
    vendor: 'zcode',
    slashCommand: '/test',
    args: 'tests/v83-cli-slash-adapter.test.mjs',
    headless: true
  })
  assert.equal(testRes.ok, true)
  assert.equal(testRes.mode, 'prompt_emulated')
  assert.equal(testRes.recommendedRole, 'implement')
  assert.equal(testRes.recommendedExecMode, 'build')
})

test('v8.3 resolveVendorSlashDispatch fails closed with fallbackVendors on non-headless, unsupported, unknown, or injected inputs', () => {
  // Non-headless native CLI (`cursor`) in headless mode
  const cursorHeadless = resolveVendorSlashDispatch({
    agentId: 'cursor',
    vendor: 'cursor',
    slashCommand: '/review',
    args: 'src/app.mjs',
    headless: true
  })
  assert.equal(cursorHeadless.ok, false)
  assert.equal(cursorHeadless.mode, 'unsupported')
  assert.deepEqual(cursorHeadless.cliArgs, [])
  assert.equal(cursorHeadless.promptDirective, null)
  assert.ok(cursorHeadless.reason.toLowerCase().includes('headless'))
  assert.ok(Array.isArray(cursorHeadless.fallbackVendors) && cursorHeadless.fallbackVendors.length > 0)
  assert.ok(
    ['antigravity', 'claude', 'qwen-code'].includes(cursorHeadless.fallbackVendors[0]),
    `native_slash vendor should be first fallback (got ${cursorHeadless.fallbackVendors[0]})`
  )
  assert.ok(cursorHeadless.fallbackVendors.includes('claude'))
  assert.ok(!cursorHeadless.fallbackVendors.includes('cursor'))

  // Interactive mode (`headless: false`) on cursor succeeds via prompt_emulated
  const cursorInteractive = resolveVendorSlashDispatch({
    agentId: 'cursor',
    vendor: 'cursor',
    slashCommand: '/review',
    args: 'src/app.mjs',
    headless: false
  })
  assert.equal(cursorInteractive.ok, true)
  assert.equal(cursorInteractive.mode, 'prompt_emulated')

  // Local unmetered CLI (`local-qwen`) does not support `/compact`
  const localCompact = resolveVendorSlashDispatch({
    agentId: 'local-qwen',
    vendor: 'local',
    slashCommand: '/compact',
    headless: true
  })
  assert.equal(localCompact.ok, false)
  assert.equal(localCompact.mode, 'unsupported')
  assert.equal(localCompact.fallbackVendors[0], 'claude')
  assert.ok(!localCompact.fallbackVendors.includes('local-qwen'))

  // Unknown vendor fails closed with fallbacks
  const unknownVendor = resolveVendorSlashDispatch({
    vendor: 'mystery-cli',
    slashCommand: '/plan',
    headless: true
  })
  assert.equal(unknownVendor.ok, false)
  assert.equal(unknownVendor.mode, 'unsupported')
  assert.ok(unknownVendor.fallbackVendors.includes('claude'))

  // Unknown command & shell-injected command fail closed
  const unknownCmd = resolveVendorSlashDispatch({
    vendor: 'claude',
    slashCommand: '/nonexistent',
    headless: true
  })
  assert.equal(unknownCmd.ok, false)
  assert.equal(unknownCmd.mode, 'unsupported')
  assert.deepEqual(unknownCmd.cliArgs, [])
  assert.equal(unknownCmd.promptDirective, null)

  const injectedCmd = resolveVendorSlashDispatch({
    vendor: 'claude',
    slashCommand: '/review;cat /etc/passwd',
    headless: true
  })
  assert.equal(injectedCmd.ok, false)
  assert.equal(injectedCmd.mode, 'unsupported')
  assert.ok(injectedCmd.reason.includes('invalid_slash_command'))
})

test('v8.3 selectBestVendorForSlash enforces native_slash priority, availability, depleted/quota filter, and exclusions', () => {
  const roster = [
    { id: 'cursor', vendor: 'cursor', orcaAgent: 'cursor', available: true, remainingPct: 100, roles: ['review'] },
    { id: 'codex', vendor: 'openai', orcaAgent: 'codex', available: true, remainingPct: 90, roles: ['implement', 'review'] },
    { id: 'claude', vendor: 'anthropic', orcaAgent: 'claude', available: true, remainingPct: 60, roles: ['architect', 'review'] },
    { id: 'glm-53', vendor: 'zhipu', orcaAgent: 'zcode', available: true, remainingPct: 95, roles: ['implement', 'review'] },
    { id: 'local-qwen', vendor: 'local', orcaAgent: 'opencode', available: true, remainingPct: null, roles: ['fast', 'research'] }
  ]

  // 1. Prefers native_slash (claude) even when codex/glm-53 have higher remainingPct
  const bestReview = selectBestVendorForSlash({ slashCommand: '/review', roster, headless: true })
  assert.equal(bestReview.ok, true)
  assert.ok(bestReview.selected)
  assert.equal(bestReview.selected.agentId, 'claude')
  assert.equal(bestReview.selected.vendor, 'anthropic')
  assert.equal(bestReview.selected.mode, 'native_slash')
  assert.ok(bestReview.selected.dispatch.cliArgs.length > 0)
  assert.ok(bestReview.candidates.length >= 4)

  // 2. Excludes claude -> role match + subagent tie-break selects codex over glm-53 for /review
  const noClaude = selectBestVendorForSlash({
    slashCommand: '/review',
    roster,
    headless: true,
    excludeVendors: ['claude']
  })
  assert.equal(noClaude.ok, true)
  assert.equal(noClaude.selected.agentId, 'codex')
  assert.equal(noClaude.selected.mode, 'prompt_emulated')

  // 3. Respects available: false, depleted: true, and remainingPct <= 0
  const constrainedRoster = [
    { id: 'claude', vendor: 'anthropic', orcaAgent: 'claude', available: false, remainingPct: 80, roles: ['review'] },
    { id: 'codex', vendor: 'openai', orcaAgent: 'codex', available: true, depleted: true, remainingPct: 50, roles: ['review'] },
    { id: 'glm-53', vendor: 'zhipu', orcaAgent: 'zcode', available: true, remainingPct: 0, roles: ['review'] },
    { id: 'minimax-m3', vendor: 'minimax', orcaAgent: 'minimax-code', available: true, remainingPct: -5, roles: ['review'] },
    { id: 'dsh', vendor: 'deepseek', orcaAgent: 'dsh', available: true, remainingPct: 40, roles: ['review'] }
  ]
  const pickConstrained = selectBestVendorForSlash({
    slashCommand: '/review',
    roster: constrainedRoster,
    headless: true
  })
  assert.equal(pickConstrained.ok, true)
  assert.equal(pickConstrained.selected.agentId, 'dsh')
  assert.equal(pickConstrained.selected.vendor, 'deepseek')

  // 4. Unmetered local-qwen (remainingPct: null) works for /explain but fails closed for /compact
  const localOnly = [
    { id: 'local-qwen', vendor: 'local', orcaAgent: 'opencode', available: true, remainingPct: null, roles: ['research'] }
  ]
  const localExplain = selectBestVendorForSlash({ slashCommand: '/explain', roster: localOnly, headless: true })
  assert.equal(localExplain.ok, true)
  assert.equal(localExplain.selected.agentId, 'local-qwen')

  const localCompact = selectBestVendorForSlash({ slashCommand: '/compact', roster: localOnly, headless: true })
  assert.equal(localCompact.ok, false)
  assert.equal(localCompact.selected, null)
  assert.deepEqual(localCompact.candidates, [])

  // 5. Empty roster fails closed cleanly
  const emptyPick = selectBestVendorForSlash({ slashCommand: '/plan', roster: [], headless: true })
  assert.equal(emptyPick.ok, false)
  assert.equal(emptyPick.selected, null)
  assert.deepEqual(emptyPick.candidates, [])
})

test('v8.3 buildCapabilityMatrix satisfies INV-CLI-3 JSON serializability and exact spec schema', () => {
  const defaultMatrix = buildCapabilityMatrix()
  assert.deepEqual(JSON.parse(JSON.stringify(defaultMatrix)), defaultMatrix)
  assert.deepEqual(defaultMatrix.commands, Object.keys(SLASH_COMMAND_CATALOG))
  assert.ok(Array.isArray(defaultMatrix.vendors) && defaultMatrix.vendors.length >= 10)

  for (const row of defaultMatrix.vendors) {
    assert.equal(row.available, null, 'default matrix without live roster must report available: null')
    assert.equal(row.remainingPct, null)
    for (const cmd of defaultMatrix.commands) {
      assert.ok(
        ['native_slash', 'prompt_emulated', 'unsupported'].includes(row.slashSupport[cmd]),
        `${row.id}.${cmd} must be one of the 3 valid modes`
      )
    }
  }

  const liveRoster = [
    { id: 'claude', vendor: 'anthropic', orcaAgent: 'claude', available: true, remainingPct: 75 },
    { id: 'cursor', vendor: 'cursor', orcaAgent: 'cursor', available: true, remainingPct: 100 },
    { id: 'glm-53', vendor: 'zhipu', orcaAgent: 'zcode', available: false, remainingPct: 0 }
  ]
  const liveMatrix = buildCapabilityMatrix(liveRoster)
  assert.deepEqual(JSON.parse(JSON.stringify(liveMatrix)), liveMatrix)
  assert.equal(liveMatrix.vendors.length, 3)

  const claudeRow = liveMatrix.vendors.find((v) => v.id === 'claude')
  assert.equal(claudeRow.vendor, 'anthropic')
  assert.equal(claudeRow.cliBin, 'claude')
  assert.equal(claudeRow.available, true)
  assert.equal(claudeRow.remainingPct, 75)
  assert.equal(claudeRow.supportsHeadless, true)
  assert.equal(claudeRow.slashSupport['/review'], 'native_slash')
  assert.equal(claudeRow.slashSupport['/fix'], 'prompt_emulated')

  const cursorRow = liveMatrix.vendors.find((v) => v.id === 'cursor')
  assert.equal(cursorRow.supportsHeadless, false)
  assert.equal(cursorRow.slashSupport['/review'], 'unsupported')

  const glmRow = liveMatrix.vendors.find((v) => v.id === 'glm-53')
  assert.equal(glmRow.vendor, 'zhipu')
  assert.equal(glmRow.cliBin, 'zcode')
  assert.equal(glmRow.available, false)
  assert.equal(glmRow.slashSupport['/review'], 'prompt_emulated')
})
