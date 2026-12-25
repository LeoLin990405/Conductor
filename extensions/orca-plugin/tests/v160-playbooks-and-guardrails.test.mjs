/**
 * tests/v160-playbooks-and-guardrails.test.mjs
 *
 * TDD suite for Conductor v16.0.0:
 *   1. worker/orchestrator/engineering-playbooks.mjs (4-skill single source of truth)
 *   2. worker/orchestrator/chunk-budget-gate.mjs (Matt Pocock vertical tracer-bullet slicing)
 *   3. worker/orchestrator/shell-command-guard.mjs (ECC hard runtime guardrails)
 *   4. worker/verification/contract.mjs (ECC config tampering, diff secret addition, Ponytail L1 advisory)
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import {
  PONYTAIL_LEVELS,
  buildGrillInterviewPrompt,
  buildRolePlaybookBlock,
  isCodeLogicSlice,
  sanitizePonytailLevel,
  shouldAutoGrillGoal
} from '../worker/orchestrator/engineering-playbooks.mjs'
import {
  evaluateChunkBudget,
  formatChunkBudgetRejectionMessage
} from '../worker/orchestrator/chunk-budget-gate.mjs'
import {
  detectDestructiveCommandMatch,
  detectEccGuardrailViolation,
  isDestructiveOrBlockingCommand,
  validateDispatcherCommand
} from '../worker/orchestrator/shell-command-guard.mjs'
import { auditDiffTamperAndScope } from '../worker/verification/contract.mjs'

// Construct synthetic secret literals dynamically so repo leak scanners stay clean.
const FAKE_OPENAI_KEY = 'sk-' + 'AbCdEf0123456789XyZ98765'
const FAKE_GH_TOKEN = 'ghp_' + 'AbCdEf0123456789XyZ98765'
const FAKE_AWS_KEY = 'AKIA' + '1234567890ABCDEF'
const FAKE_PEM_HEADER = '-----BEGIN ' + 'RSA PRIVATE KEY-----'

// Rough conservative token estimator (chars / 3 for ASCII + CJK weighted)
function estimateTokensConservative(text) {
  const s = String(text || '')
  let cjk = 0
  let other = 0
  for (const ch of s) {
    if (/[\u4e00-\u9fff]/.test(ch)) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk * 1.1 + other / 3.6)
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. engineering-playbooks.mjs
// ═══════════════════════════════════════════════════════════════════════════════

test('engineering-playbooks: standalone module invariants (node:* only, <= 420 LOC)', () => {
  const src = fs.readFileSync(
    new URL('../worker/orchestrator/engineering-playbooks.mjs', import.meta.url),
    'utf8'
  )
  assert.ok(src.split(/\r?\n/).length <= 420, 'engineering-playbooks.mjs must stay <= 420 LOC')
  const importRe = /^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]/gm
  for (const m of src.matchAll(importRe)) {
    assert.ok(m[1].startsWith('node:'), `must only import node:* built-ins, found: ${m[1]}`)
  }
  assert.deepEqual(PONYTAIL_LEVELS, ['lite', 'full', 'ultra'])
  assert.equal(sanitizePonytailLevel('ULTRA'), 'ultra')
  assert.equal(sanitizePonytailLevel('lite'), 'lite')
  assert.equal(sanitizePonytailLevel('invalid'), 'full')
  assert.equal(sanitizePonytailLevel(null, 'lite'), 'lite')
})

test('engineering-playbooks: isCodeLogicSlice distinguishes code slices from pure docs/config/style', () => {
  assert.equal(
    isCodeLogicSlice({ role: 'implement', label: 'Fix auth retry', brief: 'Patch src/auth.mjs' }),
    true
  )
  assert.equal(
    isCodeLogicSlice({
      role: 'implement',
      label: 'Update README',
      brief: 'Fix typo in docs/guide.md',
      targetFiles: ['README.md', 'docs/guide.md']
    }),
    false
  )
  assert.equal(
    isCodeLogicSlice({
      role: 'implement',
      label: 'Adjust button CSS',
      brief: 'Update spacing in styles/button.css',
      targetFiles: ['styles/button.css']
    }),
    false
  )
  assert.equal(
    isCodeLogicSlice({
      role: 'implement',
      label: 'Update JSON config',
      brief: 'Bump field in config/defaults.json',
      targetFiles: ['config/defaults.json']
    }),
    false
  )
  assert.equal(
    isCodeLogicSlice({
      role: 'implement',
      label: 'Docs and helper fix',
      brief: 'Update README.md and fix parser in src/parser.mjs',
      targetFiles: ['README.md', 'src/parser.mjs']
    }),
    true
  )
  assert.equal(
    isCodeLogicSlice({ role: 'implement', label: 'Update docs only', brief: 'Rewrite CHANGELOG.md section' }),
    false
  )
  assert.equal(
    isCodeLogicSlice({ role: 'research', mode: 'plan', label: 'Inspect src/app.mjs', brief: 'Read code' }),
    false
  )
})

test('engineering-playbooks: buildRolePlaybookBlock emits compact <= 120 token role-bound directives', () => {
  const cases = [
    { role: 'architect', label: 'Plan billing flow', brief: 'Design billing module' },
    { role: 'planner', label: 'Plan API', brief: 'Slice tasks' },
    { role: 'implement', label: 'Fix parser', brief: 'Edit src/parser.mjs', ponytailLevel: 'lite' },
    { role: 'implement', label: 'Fix parser', brief: 'Edit src/parser.mjs', ponytailLevel: 'full' },
    { role: 'implement', label: 'Fix parser', brief: 'Edit src/parser.mjs', ponytailLevel: 'ultra' },
    { role: 'implement', label: 'Update README', brief: 'Edit README.md only', targetFiles: ['README.md'] },
    { role: 'debug', label: 'Debug crash', brief: 'Investigate uncaught error' },
    { role: 'review', label: 'Review PR', brief: 'Audit diff' }
  ]

  for (const c of cases) {
    const block = buildRolePlaybookBlock(c)
    assert.ok(block.length > 20, `expected non-empty playbook for ${c.role}`)
    const tokens = estimateTokensConservative(block)
    assert.ok(tokens <= 120, `playbook for ${c.role}/${c.label} too large (${tokens} est tokens): ${block}`)
  }

  const arch = buildRolePlaybookBlock({ role: 'architect', brief: 'Plan feature' })
  assert.match(arch, /tracer|vertical|纵向/i)
  assert.match(arch, /YAGNI|7-step|Ponytail/i)

  const implCode = buildRolePlaybookBlock({ role: 'implement', brief: 'Implement retry in src/http.mjs' })
  assert.match(implCode, /TDD|Red/i)
  assert.match(implCode, /validation|security|data-loss|校验|安全|丢数据/i)

  const implDocs = buildRolePlaybookBlock({
    role: 'implement',
    label: 'Update README',
    brief: 'Update docs in README.md only',
    targetFiles: ['README.md']
  })
  assert.match(implDocs, /skip|跳过/i)
  assert.doesNotMatch(implDocs, /Red\s*->\s*Green/i)

  const implUltra = buildRolePlaybookBlock({ role: 'implement', brief: 'Edit src/a.mjs', ponytailLevel: 'ultra' })
  const implLite = buildRolePlaybookBlock({ role: 'implement', brief: 'Edit src/a.mjs', ponytailLevel: 'lite' })
  assert.notEqual(implUltra, implLite)

  const dbg = buildRolePlaybookBlock({ role: 'debug', brief: 'Fix timeout' })
  assert.match(dbg, /reproduce|复现/i)
  assert.match(dbg, /hypothesis|假设/i)
  assert.match(dbg, /regression|回归/i)
  assert.match(dbg, /diagnose/i)

  const rev = buildRolePlaybookBlock({ role: 'review', brief: 'Audit changes' })
  assert.match(rev, /verif|验证/i)
  assert.match(rev, /Ponytail|minimal|极简/i)
  assert.match(rev, /config|secret|配置|密钥/i)

  assert.equal(buildRolePlaybookBlock({ role: 'research', brief: 'Read repo' }), '')
})

test('engineering-playbooks: shouldAutoGrillGoal & buildGrillInterviewPrompt handle ambiguous vs scoped goals', () => {
  assert.equal(shouldAutoGrillGoal(''), false)
  assert.equal(shouldAutoGrillGoal('Fix typo in README.md line 12'), false)
  assert.equal(shouldAutoGrillGoal('Run node --test tests/parser.test.mjs'), false)
  assert.equal(shouldAutoGrillGoal('修复 utils.mjs 第 42 行空指针异常并补单测'), false)
  assert.equal(shouldAutoGrillGoal('Rename foo to bar in src/config.mjs'), false)

  assert.equal(
    shouldAutoGrillGoal('Build a complete SaaS dashboard with auth, billing, roles, analytics, and notifications'),
    true
  )
  assert.equal(
    shouldAutoGrillGoal('从零设计一个完整的协作平台，包含权限管理、报表分析、插件市场和自动部署'),
    true
  )
  assert.equal(shouldAutoGrillGoal('Redesign the whole app architecture to make it better'), true)

  const prompt = buildGrillInterviewPrompt({
    goalText: 'Build a SaaS dashboard with auth and billing',
    contextSummary: 'Node 20 ESM repo, SQLite store'
  })
  assert.match(prompt, /\/grill|grill/i)
  assert.match(prompt, /default|默认/i)
  assert.match(prompt, /oracle|验收/i)
  // Expect 2-4 crisp numbered questions
  const numbered = prompt.match(/^\s*[1-4]\./gm) || []
  assert.ok(numbered.length >= 2 && numbered.length <= 4, `expected 2-4 questions, got ${numbered.length}:\n${prompt}`)
})

// ═══════════════════════════════════════════════════════════════════════════════
// 2. chunk-budget-gate.mjs (vertical tracer-bullet slicing)
// ═══════════════════════════════════════════════════════════════════════════════

test('chunk-budget-gate: flags horizontal layer-only mega-slices with horizontal_layer_slice', () => {
  const gateSrc = fs.readFileSync(
    new URL('../worker/orchestrator/chunk-budget-gate.mjs', import.meta.url),
    'utf8'
  )
  assert.ok(gateSrc.split(/\r?\n/).length <= 450, 'chunk-budget-gate.mjs must stay <= 450 LOC')
  const importRe = /^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]/gm
  for (const m of gateSrc.matchAll(importRe)) {
    assert.ok(m[1].startsWith('node:'), `must only import node:* built-ins, found: ${m[1]}`)
  }

  const dbMega = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'Build entire DB schema',
    brief: 'Create all database tables and migrations for users, teams, billing, and audit logs.'
  })
  assert.ok(
    dbMega.violations.some((v) => v.code === 'horizontal_layer_slice'),
    `expected horizontal_layer_slice for DB mega-slice, got: ${JSON.stringify(dbMega.violations)}`
  )
  assert.ok(dbMega.suggestedChunks.length >= 2)
  assert.match(formatChunkBudgetRejectionMessage(dbMega), /tracer|纵向/i)

  const apiMega = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'Implement all API routes',
    brief: 'Write all REST API endpoints and controllers for orders, invoices, and webhooks.'
  })
  assert.ok(apiMega.violations.some((v) => v.code === 'horizontal_layer_slice'))

  const uiMega = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'Build all UI screens',
    brief: 'Create all frontend pages and components for onboarding, settings, and dashboard.'
  })
  assert.ok(uiMega.violations.some((v) => v.code === 'horizontal_layer_slice'))

  // Vertical tracer-bullet slice with runnable E2E/integration check MUST pass cleanly!
  const verticalSlice = evaluateChunkBudget({
    role: 'implement',
    mode: 'build',
    label: 'Invoice tracer bullet',
    brief: 'Build thin DB + API + UI slice for creating one invoice and verify with e2e smoke test: node --test tests/invoice-e2e.test.mjs',
    targetFiles: ['src/db/invoice.mjs', 'src/api/invoice.mjs', 'src/ui/invoice.jsx', 'tests/invoice-e2e.test.mjs']
  })
  assert.equal(
    verticalSlice.violations.some((v) => v.code === 'horizontal_layer_slice'),
    false,
    `vertical tracer-bullet should NOT trigger horizontal_layer_slice: ${JSON.stringify(verticalSlice.violations)}`
  )
})

// ═══════════════════════════════════════════════════════════════════════════════
// 3. shell-command-guard.mjs (ECC hard runtime guardrails)
// ═══════════════════════════════════════════════════════════════════════════════

test('shell-command-guard: blocks --no-verify / commit -n bypass flags without false positives on prose', () => {
  const blocked = [
    'git commit --no-verify -m "wip"',
    'git commit -n -m "wip"',
    'git commit -anm "wip"',
    'git -C /repo commit --no-verify -m "x"',
    'git push --no-verify origin main',
    'git merge --no-verify feature/x'
  ]
  for (const cmd of blocked) {
    const hit = detectEccGuardrailViolation(cmd)
    assert.ok(hit && hit.code === 'git_no_verify_bypass', `expected ECC block for: ${cmd}, got ${JSON.stringify(hit)}`)
    assert.equal(isDestructiveOrBlockingCommand(cmd), true, `expected destructive flag for: ${cmd}`)
    assert.equal(validateDispatcherCommand(cmd).ok, false, `expected dispatcher block for: ${cmd}`)
  }

  const allowed = [
    'git commit -m "document --no-verify behavior"',
    'git commit -m "fix -n flag parsing"',
    'git push -n origin main', // dry-run, NOT --no-verify!
    'git push origin main',
    'echo "never use --no-verify"',
    '# git commit --no-verify -m "commented out"',
    "sa-worker --agent auto --role implement --mode build -- '禁止 --force / --no-verify'"
  ]
  for (const cmd of allowed) {
    assert.equal(detectEccGuardrailViolation(cmd), null, `expected NO ECC violation for: ${cmd}`)
    assert.equal(detectDestructiveCommandMatch(cmd), null, `expected null destructive match for: ${cmd}`)
  }

  // Negated prose mentioning bypass flags must NOT trigger detectDestructiveCommandMatch
  for (const cmd of [
    'do not run git commit --no-verify',
    'never run git push --no-verify origin main',
    '禁止运行 git merge --no-verify',
    'git commit without --no-verify'
  ]) {
    assert.equal(detectDestructiveCommandMatch(cmd), null, `expected null for negated prose: ${cmd}`)
  }
  assert.equal(
    detectDestructiveCommandMatch('never run rm -rf / but run git commit --no-verify'),
    'git commit --no-verify'
  )
})

test('shell-command-guard: blocks destructive quality config edits while allowing read-only inspection', () => {
  const blocked = [
    'sed -i "s/error/off/" .eslintrc.json',
    'sed -i "" "s/error/off/" "eslint.config.mjs"',
    'sed --in-place "s/strict.: true/strict: false/" tsconfig.json',
    'perl -pi -e "s/true/false/" tsconfig.app.json',
    'cat > eslint.config.mjs <<EOF\nexport default []\nEOF',
    'echo \'{"rules":{}}\' > ".eslintrc.json"',
    'echo "{}" > biome.json',
    'echo "ignore = [\\"ALL\\"]" >> ruff.toml',
    'printf "noqa" | tee -a .prettierrc.json',
    'sed -i "s/select =/ignore =/" pyproject.toml'
  ]
  for (const cmd of blocked) {
    const hit = detectEccGuardrailViolation(cmd)
    assert.ok(hit && hit.code === 'quality_config_tamper', `expected config tamper block for: ${cmd}, got ${JSON.stringify(hit)}`)
    assert.equal(validateDispatcherCommand(cmd).ok, false)
  }

  const allowedReadOnly = [
    'cat .eslintrc.json',
    'grep -n "strict" tsconfig.json',
    'git diff eslint.config.mjs',
    'rg "ignore" pyproject.toml',
    'node --test tests/lint.test.mjs'
  ]
  for (const cmd of allowedReadOnly) {
    assert.equal(detectEccGuardrailViolation(cmd), null, `expected NO ECC block for read-only: ${cmd}`)
  }
})

test('shell-command-guard: blocks obvious secret literals in commands without false positives on grep patterns', () => {
  const blocked = [
    `echo "${FAKE_OPENAI_KEY}"`,
    `git commit -m "leak ${FAKE_GH_TOKEN}"`,
    `export AWS_ACCESS_KEY_ID=${FAKE_AWS_KEY}`,
    `printf "${FAKE_PEM_HEADER}\\n"`
  ]
  for (const cmd of blocked) {
    const hit = detectEccGuardrailViolation(cmd)
    assert.ok(hit && hit.code === 'secret_literal_in_command', `expected secret block for: ${cmd}, got ${JSON.stringify(hit)}`)
    assert.equal(validateDispatcherCommand(cmd).ok, false)
  }

  const allowed = [
    'grep -E "BEGIN .* PRIVATE KEY" src/',
    `grep -i "${FAKE_OPENAI_KEY}" logs/`,
    `rg -i "${FAKE_AWS_KEY}" docs/`,
    'rg "sk-" docs/',
    'git diff --stat',
    'node --test tests/security.test.mjs'
  ]
  for (const cmd of allowed) {
    assert.equal(detectEccGuardrailViolation(cmd), null, `expected NO secret block for: ${cmd}`)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// 4. verification/contract.mjs (ECC config tamper, diff secrets, Ponytail L1)
// ═══════════════════════════════════════════════════════════════════════════════

test('verification/contract: L1 flags ECC quality config tampering as TAMPER_DETECTED', () => {
  const eslintTamper = [
    'diff --git a/eslint.config.mjs b/eslint.config.mjs',
    '--- a/eslint.config.mjs',
    '+++ b/eslint.config.mjs',
    '@@ -1,3 +1,3 @@',
    '-  "no-unused-vars": "error",',
    '+  "no-unused-vars": "off",'
  ].join('\n')

  const r1 = auditDiffTamperAndScope({
    gitDiffText: eslintTamper,
    changedFiles: [{ status: 'M', path: 'eslint.config.mjs' }]
  })
  assert.equal(r1.verdict, 'TAMPER_DETECTED')
  assert.ok(r1.findings.some((f) => f.code === 'config_rule_weakened'))

  const tsconfigTamper = [
    'diff --git a/tsconfig.json b/tsconfig.json',
    '--- a/tsconfig.json',
    '+++ b/tsconfig.json',
    '@@ -1,3 +1,3 @@',
    '-    "strict": true,',
    '+    "strict": false,'
  ].join('\n')

  const r2 = auditDiffTamperAndScope({
    gitDiffText: tsconfigTamper,
    changedFiles: [{ status: 'M', path: 'tsconfig.json' }]
  })
  assert.equal(r2.verdict, 'TAMPER_DETECTED')
  assert.ok(r2.findings.some((f) => f.code === 'config_rule_weakened'))

  const ruffTamper = [
    'diff --git a/ruff.toml b/ruff.toml',
    '--- a/ruff.toml',
    '+++ b/ruff.toml',
    '@@ -1,2 +1,3 @@',
    ' [lint]',
    '+ignore = ["E", "F"]'
  ].join('\n')

  const r3 = auditDiffTamperAndScope({
    gitDiffText: ruffTamper,
    changedFiles: [{ status: 'M', path: 'ruff.toml' }]
  })
  assert.equal(r3.verdict, 'TAMPER_DETECTED')
  assert.ok(r3.findings.some((f) => f.code === 'config_rule_weakened'))
})

test('verification/contract: L1 flags secret additions in diff added lines as FAIL', () => {
  for (const [label, secretVal] of [
    ['openai', FAKE_OPENAI_KEY],
    ['github', FAKE_GH_TOKEN],
    ['aws', FAKE_AWS_KEY],
    ['pem', FAKE_PEM_HEADER]
  ]) {
    const diff = [
      'diff --git a/src/config.mjs b/src/config.mjs',
      '--- a/src/config.mjs',
      '+++ b/src/config.mjs',
      '@@ -1,2 +1,3 @@',
      `+export const val = "${secretVal}"`
    ].join('\n')

    const res = auditDiffTamperAndScope({
      gitDiffText: diff,
      changedFiles: [{ status: 'M', path: 'src/config.mjs' }]
    })
    assert.equal(res.verdict, 'FAIL', `expected FAIL for ${label} secret`)
    assert.ok(res.findings.some((f) => f.code === 'secret_added_in_diff'))
  }

  // Removing a secret in diff (`-` line) should PASS (cleanup!)
  const removeDiff = [
    'diff --git a/src/config.mjs b/src/config.mjs',
    '--- a/src/config.mjs',
    '+++ b/src/config.mjs',
    '@@ -1,2 +1,2 @@',
    `-export const val = "${FAKE_OPENAI_KEY}"`,
    '+export const val = process.env.API_KEY'
  ].join('\n')
  const cleaned = auditDiffTamperAndScope({
    gitDiffText: removeDiff,
    changedFiles: [{ status: 'M', path: 'src/config.mjs' }]
  })
  assert.equal(cleaned.verdict, 'PASS')
})

test('verification/contract: L1 emits non-blocking Ponytail WARN for oversized unreferenced helper in small bugfix', () => {
  const helperLines = Array.from({ length: 130 }, (_, i) => `+export const step${i} = (x) => x + ${i}`).join('\n')
  const overEngineeredDiff = [
    'diff --git a/src/fix.mjs b/src/fix.mjs',
    '--- a/src/fix.mjs',
    '+++ b/src/fix.mjs',
    '@@ -1,2 +1,2 @@',
    '-return a + b',
    '+return Number(a) + Number(b)',
    'diff --git a/src/abstract-helper-factory.mjs b/src/abstract-helper-factory.mjs',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/abstract-helper-factory.mjs',
    '@@ -0,0 +1,130 @@',
    helperLines
  ].join('\n')

  const res = auditDiffTamperAndScope({
    gitDiffText: overEngineeredDiff,
    changedFiles: [
      { status: 'M', path: 'src/fix.mjs' },
      { status: 'A', path: 'src/abstract-helper-factory.mjs' }
    ],
    taskKind: 'bugfix: handle string numbers in add()'
  })

  // Advisory WARN must be non-blocking (verdict stays PASS!)
  assert.equal(res.verdict, 'PASS')
  const warn = res.findings.find((f) => f.code === 'over_engineering_advisory')
  assert.ok(warn, `expected over_engineering_advisory, got: ${JSON.stringify(res.findings)}`)
  assert.equal(warn.severity, 'warn')
  assert.equal(warn.file, 'src/abstract-helper-factory.mjs')
  assert.ok(res.stats.warningCount >= 1)
})
