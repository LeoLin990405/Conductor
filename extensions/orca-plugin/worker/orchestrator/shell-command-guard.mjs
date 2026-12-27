/**
 * shell-command-guard.mjs — Shell Command Guardrails, Parallel Batch Collision Analyzer,
 * Destructive Command & Safety-Boundary Guards, and Hidden Cross-Worker Handoff Redaction.
 *
 * Extracted from `dispatch-planner.mjs` and `dispatcher-ops.mjs` (Conductor v14.0 SDD decomposition):
 *   - `shellQuote`, `validateDispatcherCommand`, `isBlockedRawShellFallback`, and quoted-literal /
 *     heredoc / metacharacter guards.
 *   - `analyzeParallelBatchPlan`: parallel build worktree isolation & scratch-write collision detection.
 *   - Destructive command & user safety-boundary resolvers (`isShortControlFollowup`,
 *     `detectDestructiveCommandMatch`, `isDestructiveOrBlockingCommand`,
 *     `resolveSubstantiveTaskGoal`, `resolveGuardUserConstraint`).
 *   - Secret-redacted Hidden Cross-Worker Handoff helpers (`redactHandoffText`,
 *     `buildHiddenWorkerHandoff`, `recordHiddenWorkerHandoff`, `formatHiddenHandoffBlock`).
 *
 * Zero circular dependencies: depends only on `node:path` and `./sa-worker-command-parser.mjs`.
 */

import path from 'node:path'

import { parseSaWorkerCommandSpec } from './sa-worker-command-parser.mjs'
import { classifyWriteIntent } from '../decision/index.mjs'

export function shellQuote(str) {
  return `'${String(str || '').replace(/'/g, "'\\''")}'`
}

// ═══════════════════════════════════════════════════════════════════════════════
// Pure Dispatcher v2 Raw-Shell Fallback & Policy Guards
// ═══════════════════════════════════════════════════════════════════════════════

const ORCH_PATH_MARKER = '__SA_ORCH_PATH__'

/**
 * Strip single/double quoted string bodies while keeping `__SA_ORCH_PATH__` whenever
 * the quoted literal mentions `$SA_MEMORY_FILE`, `$SA_SCRATCH_DIR`, `$SA_ROSTER_JSON`,
 * or `/.conductor/threads/`. Handles POSIX backslash escapes outside quotes (`\'`, `\"`, `\\`)
 * so single-quoted strings with escaped apostrophes (`'a'\''b'`) never break quote balance.
 */
function stripQuotedLiteralsForPolicy(cmd) {
  let out = ''
  let i = 0
  let unbalancedQuote = null
  const orchPathRe = /\$SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)|\$\{SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)\}|\/\.conductor\/threads\//
  while (i < cmd.length) {
    const ch = cmd[i]
    if (ch === '\\' && i + 1 < cmd.length) {
      out += ch + cmd[i + 1]
      i += 2
      continue
    }
    if (ch === "'") {
      let inner = ''
      i += 1
      let closed = false
      while (i < cmd.length) {
        if (cmd[i] === "'") {
          closed = true
          i += 1
          break
        }
        inner += cmd[i]
        i += 1
      }
      if (!closed) unbalancedQuote = "'"
      out += orchPathRe.test(inner) ? `"${ORCH_PATH_MARKER}"` : "''"
    } else if (ch === '"') {
      let inner = ''
      i += 1
      let closed = false
      while (i < cmd.length) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) {
          inner += cmd[i + 1]
          i += 2
          continue
        }
        if (cmd[i] === '"') {
          closed = true
          i += 1
          break
        }
        inner += cmd[i]
        i += 1
      }
      if (!closed) unbalancedQuote = '"'
      out += orchPathRe.test(inner) ? `"${ORCH_PATH_MARKER}"` : '""'
    } else {
      out += ch
      i += 1
    }
  }
  return { skeleton: out, unbalancedQuote }
}

const SANCTIONED_DISPATCHER_CLIS = new Set([
  'sa-worker',
  'sa-fleet',
  'sa-mem',
  'sa-skill-hub',
  'sa-verify',
  'sa-harness-profile'
])
const DISPATCHER_VERBS = new Set([...SANCTIONED_DISPATCHER_CLIS, 'wait', 'true', 'false'])
const MEMORY_SCRATCH_VERBS = new Set(['cat', 'head', 'tail', 'wc', 'printf', 'echo', 'tee', 'rm', 'ls', 'sed', 'mkdir', 'stat', 'grep', 'rg', 'awk', 'sort', 'uniq', 'cut'])
const READONLY_ORCH_VERBS = new Set(['cat', 'head', 'tail', 'wc', 'ls', 'stat', 'grep', 'rg'])
const READONLY_SCRATCH_SEARCH_VERBS = new Set(['rg', 'grep', 'awk', 'sed'])
const PIPE_FILTER_VERBS = new Set(['head', 'tail', 'wc', 'sort', 'uniq', 'grep', 'rg', 'cut', 'awk', 'sed', 'tr', 'cat'])

function splitCommandSegments(skeleton) {
  const sepRe = /(&&|\|\||;|\||\n|(?<![><&])&(?![>&]))/g
  const parts = skeleton.split(sepRe)
  const segments = []
  let prevSep = ''
  for (let i = 0; i < parts.length; i += 1) {
    if (i % 2 === 1) {
      prevSep = parts[i]
      continue
    }
    const cleanSeg = parts[i].replace(/^[({\s]+|[)}\s]+$/g, '').trim()
    if (cleanSeg) segments.push({ seg: cleanSeg, afterPipe: prevSep === '|' })
  }
  return segments
}

function extractSegmentVerb(seg) {
  const tokens = seg.split(/\s+/).filter(Boolean)
  let idx = 0
  while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || /^[({]+$/.test(tokens[idx]))) {
    idx += 1
  }
  const verbRaw = (tokens[idx] || '').replace(/^[({]+|[)}]+$/g, '')
  return { verb: path.basename(verbRaw), tokens, idx }
}

/**
 * Pure Dispatcher v2 Raw-Shell Fallback Guard:
 * Rejects legacy `{"action":"bash"}` commands that are not sanctioned dispatcher CLIs
 * (`sa-worker`, `sa-fleet`, `sa-mem`, `sa-skill-hub`, `sa-verify`, `sa-harness-profile`),
 * guiding the Brain to use `board`, `memory`, `dispatch_worker`, or `dispatch_fleet`.
 */
export function isBlockedRawShellFallback(act, { allowOrchestratorRead = false } = {}) {
  if (!act || typeof act !== 'object' || String(act.action || '').toLowerCase() !== 'bash') {
    return { blocked: false, reason: '', suggestedPrimitive: null }
  }
  const raw = String(act.command || '').trim()
  if (!raw) {
    return {
      blocked: true,
      reason: '空的 bash 命令已拦截；请使用结构化原语 `dispatch_worker`、`dispatch_fleet`、`board` 或 `memory`。',
      suggestedPrimitive: 'dispatch_worker'
    }
  }

  const suggestForCommand = (cmdText, verb) => {
    if (/\$SA_MEMORY_FILE|\$\{SA_MEMORY_FILE\}|\bmemory\.md\b/.test(cmdText)) {
      return {
        suggestedPrimitive: 'memory',
        reason: `Pure Dispatcher v2 禁止用 raw shell (\`${verb}\`) 操作记忆文件；请改用内置原语 \`{"action":"memory","op":"read|append|replace|search_memfw"}\`。`
      }
    }
    if (/\$SA_SCRATCH_DIR|\$\{SA_SCRATCH_DIR\}|\bblackboard\.json\b|\.sa-blackboard-brief\.md/.test(cmdText)) {
      return {
        suggestedPrimitive: 'board',
        reason: `Pure Dispatcher v2 禁止用 raw shell (\`${verb}\`) 操作黑板或暂存文件；请改用内置原语 \`{"action":"board","op":"brief|list|put|list_artifacts|read_artifact"}\`。`
      }
    }
    if (verb === 'ssh' || verb === 'scp' || verb === 'tailscale' || verb === 'fleet-ego' || verb === 'ego-browser') {
      return {
        suggestedPrimitive: 'dispatch_fleet',
        reason: `Pure Dispatcher v2 禁止直接运行 \`${verb}\`；请改用结构化原语 \`{"action":"dispatch_fleet","host":"<node>","command":"..."}\`。`
      }
    }
    return {
      suggestedPrimitive: 'dispatch_worker',
      reason: `Pure Dispatcher v2 禁止直接运行 raw shell (\`${verb}\`)；请改用结构化原语 \`{"action":"dispatch_worker","role":"research|architect|implement|review|debug","brief":"..."}\` 派发给专业 Worker。`
    }
  }

  const { skeleton, unbalancedQuote } = stripQuotedLiteralsForPolicy(raw)
  if (unbalancedQuote) {
    return {
      blocked: true,
      reason: `raw bash 命令存在未闭合引号 (${unbalancedQuote})；请直接改用结构化原语 \`dispatch_worker\` / \`dispatch_fleet\` 以彻底避免 shell 转义错误。`,
      suggestedPrimitive: 'dispatch_worker'
    }
  }

  const segments = splitCommandSegments(skeleton)
  if (segments.length === 0) {
    return {
      blocked: true,
      reason: '空的 bash 命令已拦截；请使用结构化原语。',
      suggestedPrimitive: 'dispatch_worker'
    }
  }

  const hasSanctionedCli = segments.some(({ seg }) => SANCTIONED_DISPATCHER_CLIS.has(extractSegmentVerb(seg).verb))
  const isBgWait = /(?:^|[\s;(&])wait(?:\s|$|[;)])/.test(skeleton) && /(?<![><&])&(?![>&])/.test(skeleton)

  for (const { seg, afterPipe } of segments) {
    const { verb } = extractSegmentVerb(seg)
    if (!verb) continue
    if (SANCTIONED_DISPATCHER_CLIS.has(verb)) continue
    if (hasSanctionedCli && isBgWait && (verb === 'wait' || verb === 'true' || verb === 'false')) continue

    if (allowOrchestratorRead) {
      const hasMutation = /[<>]/.test(seg) || seg.includes('..') || raw.includes('..')
      const targetsOrch =
        seg.includes(ORCH_PATH_MARKER) ||
        /\$SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)|\$\{SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)\}|\/\.conductor\/threads\//.test(seg)
      if (!hasMutation && READONLY_ORCH_VERBS.has(verb) && targetsOrch) {
        const policyCheck = validateDispatcherCommand(raw)
        if (policyCheck.ok) continue
      }
      if (!hasMutation && afterPipe && PIPE_FILTER_VERBS.has(verb) && validateDispatcherCommand(raw).ok) {
        continue
      }
    }

    const suggestion = suggestForCommand(raw, verb)
    return {
      blocked: true,
      reason: suggestion.reason,
      suggestedPrimitive: suggestion.suggestedPrimitive
    }
  }

  return { blocked: false, reason: '', suggestedPrimitive: null }
}

/**
 * Pure-Dispatcher Guardrail (backwards-compatible with all existing tests):
 * blocks direct repo reading/editing while allowing sanctioned dispatcher CLIs
 * and orchestrator `$SA_MEMORY_FILE` / `$SA_SCRATCH_DIR` commands.
 */
export function validateDispatcherCommand(command, { memoryFile = '', scratchDir = '' } = {}) {
  const raw = String(command || '').trim()
  if (!raw) return { ok: false, reason: '命令不能为空' }

  const eccViolation = detectEccGuardrailViolation(raw)
  if (eccViolation) {
    return { ok: false, blockedVerb: eccViolation.code, reason: eccViolation.reason }
  }

  const targetsOrchestratorFile = (text) => {
    if (text.includes(ORCH_PATH_MARKER)) return true
    if (/\$SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)|\$\{SA_(?:MEMORY_FILE|SCRATCH_DIR|ROSTER_JSON)\}/.test(text)) {
      return true
    }
    if (memoryFile && text.includes(memoryFile)) return true
    if (scratchDir && text.includes(scratchDir)) return true
    if (/\/\.conductor\/threads\//.test(text)) return true
    return false
  }

  const allLines = raw.split(/\r?\n/)
  const firstLine = allLines[0].trim()
  if (
    /^(?:cat|tee)\s+(?:<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?\s*>>?|>>?\s*)/.test(firstLine) &&
    targetsOrchestratorFile(firstLine) &&
    !firstLine.includes('..') &&
    !/&&|\|\||[;|`]|\$\(/.test(firstLine)
  ) {
    const heredocMatch = firstLine.match(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/)
    if (heredocMatch) {
      const stripTabs = heredocMatch[1] === '-'
      const delim = heredocMatch[3]
      let closeIdx = -1
      for (let li = 1; li < allLines.length; li += 1) {
        const candidate = stripTabs ? allLines[li].replace(/^\t+/, '') : allLines[li]
        if (candidate === delim) {
          closeIdx = li
          break
        }
      }
      if (closeIdx >= 0) {
        const trailing = allLines.slice(closeIdx + 1).join('\n').trim()
        if (!trailing) return { ok: true }
        return validateDispatcherCommand(trailing, { memoryFile, scratchDir })
      }
    } else if (allLines.length === 1) {
      return { ok: true }
    }
  }

  const { skeleton, unbalancedQuote } = stripQuotedLiteralsForPolicy(raw)
  if (unbalancedQuote && /(?:^|\s)sa-worker(?:\s|$)/.test(skeleton)) {
    return {
      ok: false,
      blockedVerb: 'syntax',
      reason: `\`sa-worker\` 命令存在未闭合的引号（${unbalancedQuote}），请检查并补齐引号后再派发；如需并行派发多个 worker，请输出多行独立 JSON action（不要把多条 sa-worker 拼进同一条 bash）。`
    }
  }

  const segments = splitCommandSegments(skeleton)
  if (segments.length === 0) return { ok: false, reason: '命令不能为空' }

  const isExplicitBgSubshell =
    /(?:^|[\s;(&])wait(?:\s|$|[;)])/.test(skeleton) && /(?<![><&])&(?![>&])/.test(skeleton)
  let saWorkerCount = 0
  let inScratchDir = false
  let prevSegAllowed = false

  for (const { seg, afterPipe } of segments) {
    const { verb, tokens, idx } = extractSegmentVerb(seg)
    if (!verb) continue

    if (verb === 'sa-worker') {
      saWorkerCount += 1
      if (saWorkerCount > 1 && !isExplicitBgSubshell) {
        return {
          ok: false,
          blockedVerb: 'sa-worker-multi',
          reason: '禁止把多条 `sa-worker` 拼进同一条 bash 命令里（易触发引号错位和调度失真）。如需并行多开，请按协议输出多行独立 JSON（每行一个 `{"action":"dispatch_worker",...}`），系统会自动并行调度与隔离。'
        }
      }
      prevSegAllowed = true
      continue
    }

    if (DISPATCHER_VERBS.has(verb)) {
      prevSegAllowed = true
      continue
    }

    if (verb === 'cd' && targetsOrchestratorFile(seg) && !seg.includes('..')) {
      inScratchDir = true
      prevSegAllowed = true
      continue
    }

    if (verb === 'echo' || verb === 'printf') {
      const hasRedirect = /[<>]/.test(seg)
      if (!hasRedirect || (targetsOrchestratorFile(seg) && !seg.includes('..'))) {
        prevSegAllowed = true
        continue
      }
    }

    if (afterPipe && prevSegAllowed && PIPE_FILTER_VERBS.has(verb) && !seg.includes('..')) {
      const hasAbsOutside = /(?:^|\s)\/(?!dev\/null\b)/.test(seg) && !targetsOrchestratorFile(seg)
      if (!hasAbsOutside) {
        prevSegAllowed = true
        continue
      }
    }

    if (MEMORY_SCRATCH_VERBS.has(verb) && !seg.includes('..')) {
      const targetsScratch = targetsOrchestratorFile(seg)
      const safeRelativeInScratch = inScratchDir && !/(?:^|\s)(?:\/|~\/)/.test(seg)
      if (targetsScratch || safeRelativeInScratch) {
        if (READONLY_SCRATCH_SEARCH_VERBS.has(verb)) {
          const hasUnsafePathArg = (() => {
            if (raw.includes('..')) return true
            for (let ti = idx + 1; ti < tokens.length; ti += 1) {
              const tok = tokens[ti]
              if (!tok || tok.startsWith('-')) continue
              if (tok === `""` || tok === `''` || tok === `"${ORCH_PATH_MARKER}"`) continue
              if (targetsOrchestratorFile(tok)) continue
              if (/^\/dev\/null$/.test(tok)) continue
              if (/^(?:\/|~\/)/.test(tok)) return true
              if (!inScratchDir && /[\\/]/.test(tok)) return true
            }
            return false
          })()
          const hasMutatingFlag =
            (verb === 'sed' && (/(?:^|\s)-(?:[a-zA-Z]*i|--in-place\b)/.test(seg) || /[>]/.test(seg))) ||
            (verb === 'awk' &&
              (/[>]/.test(seg) ||
                /\bawk\b[^;\n|]*?(?:>|>>|\bsystem\s*\(|\bgetline\b)/i.test(raw)))
          if (!hasUnsafePathArg && !hasMutatingFlag) {
            prevSegAllowed = true
            continue
          }
        } else {
          prevSegAllowed = true
          continue
        }
      }
    }

    if (saWorkerCount >= 1 && (/[^\x00-\x7F]/.test(verb) || /[：。，！？]/.test(verb))) {
      return {
        ok: false,
        blockedVerb: 'syntax',
        reason: `\`sa-worker\` 的 prompt 参数疑似包含未转义的英文双引号，导致引号提前闭合并在「${verb.slice(0, 18)}」处被 shell 误拆成独立命令。请改用结构化原语 \`dispatch_worker\`，或避免在双引号内直接使用未转义的 \`"\`。`
      }
    }

    return {
      ok: false,
      blockedVerb: verb,
      reason: `Super-Agent 是纯调度者，禁止直接运行 \`${verb}\` 读取或修改代码仓库。请通过 \`dispatch_worker\` / \`sa-worker --agent auto --role research|architect|implement|review|debug "<任务要求>"\` 派发给专业 Agent 执行（或通过 \`dispatch_fleet\` / \`sa-fleet\` 派发给远端机队主机）。`
    }
  }

  return { ok: true }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Parallel Batch Redirect / Scratch-Write Collision Analysis
// ═══════════════════════════════════════════════════════════════════════════════

const SCRATCH_ONLY_READONLY_RE =
  /(?:只读|不改仓库|不修改仓库|禁止修改仓库|不得修改[^\n]{0,12}仓库|不改[^\n]{0,10}代码|不碰[^\n]{0,10}仓库|仅写[^\n]{0,16}scratch|只写[^\n]{0,16}scratch|落盘到[^\n]{0,20}(?:scratch|\$SA_SCRATCH_DIR))/i
const REPO_WRITE_INTENT_RE = /(?:修改[^\n]{0,10}源码|改动[^\n]{0,10}代码|git\s+commit|提交代码|实现[^\n]{0,14}并跑测试)/i
const SCRATCH_PATH_BASENAME_SRC =
  '(?:\\$SA_SCRATCH_DIR|\\$\\{SA_SCRATCH_DIR\\}|\\/\\.conductor\\/threads\\/[^/\\s"\']+\\/scratch|\\bscratch)\\/([a-zA-Z0-9._-]+\\.(?:md|markdown|txt|json|ya?ml|patch|diff|py|js|mjs|ts|tsx|sh))'
const SHELL_SCRATCH_WRITE_RE = new RegExp(
  `(?:(?:^|[\\s;|&])(?:1?>|>>)\\s*|(?:\\|\\s*tee(?:\\s+-a)?\\s+))["']?${SCRATCH_PATH_BASENAME_SRC}["']?`,
  'gi'
)
const PROMPT_EXPLICIT_WRITE_SCRATCH_RE = new RegExp(
  `(?:写入|落盘到?|输出到?|保存到?|补写[^\\n]{0,12}到|只写|仅写|write\\s+to|save\\s+to|output\\s+to)\\s*["'\`]?${SCRATCH_PATH_BASENAME_SRC}`,
  'gi'
)

/**
 * Strip the quoted prompt payload of a `sa-worker` command so shell-level redirection
 * detection (`>`, `>>`, `tee`) only sees actual outer shell redirections, not prompt prose.
 */
function stripSaWorkerPromptQuotesForShellRedirects(cmd) {
  const s = String(cmd || '')
  let out = ''
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === "'") {
      // Preserve single-quoted scratch paths right after `>` / `>>` / `tee`
      const before = out.slice(-16)
      const isRedirectTarget = /(?:>|>>|\btee(?:\s+-a)?)\s*$/.test(before)
      let j = i + 1
      while (j < s.length && s[j] !== "'") j += 1
      const inner = s.slice(i + 1, j)
      out += isRedirectTarget ? `'${inner}'` : "''"
      i = j < s.length ? j + 1 : s.length
    } else if (ch === '"') {
      const before = out.slice(-16)
      const isRedirectTarget = /(?:>|>>|\btee(?:\s+-a)?)\s*$/.test(before)
      let j = i + 1
      let inner = ''
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && j + 1 < s.length) {
          inner += s[j] + s[j + 1]
          j += 2
          continue
        }
        inner += s[j]
        j += 1
      }
      out += isRedirectTarget ? `"${inner}"` : '""'
      i = j < s.length ? j + 1 : s.length
    } else {
      out += ch
      i += 1
    }
  }
  return out
}

/**
 * Analyze a parallel dispatch batch to:
 *   1. Identify true repo-modifying `build` workers (skipping wasteful git worktree clones for
 *      scratch-only writers that explicitly declare the repo read-only).
 *   2. Detect same-scratch-file WRITE collisions across concurrent workers using ONLY explicit
 *      write targets (`--output-file`, shell `>`/`>>`/`tee` targets, or explicit write-verb targets
 *      when `--output-file` is omitted) — NEVER scanning read-only prompt references like
 *      `必读来源: .../scratch/exec_plan_v1.md`.
 *   3. Enforce worktree isolation for ANY parallel `--mode build` worker (including
 *      `--role research --mode build`) unless strictly scratch-only or using an external worktree.
 */
export function analyzeParallelBatchPlan(batchEntries = []) {
  const repoBuildEntries = []
  const scratchOnlyEntries = []
  const writersByScratchFile = new Map()

  for (const entry of batchEntries || []) {
    if (!entry?.meta?.isWorker) continue
    const cmd = String(entry?.act?.command || '')
    const sp = parseSaWorkerCommandSpec(cmd)
    if (!sp) continue
    // BUG-03: ANY parallel `--mode build` worker (even `--role research --mode build`) requires
    // worktree isolation unless explicitly scratch-only or targeting an external worktree.
    const isReadOnlyRole = sp.mode === 'plan' || (['research', 'review'].includes(sp.role) && sp.mode !== 'build')

    // BUG-01: Extract ONLY explicit scratch WRITE targets (`--output-file`, shell `>`/`>>`/`tee`).
    // Never treat read-only prompt references (`必读来源: .../scratch/exec_plan_v1.md`) as write targets.
    const targetFiles = new Set()
    let hasShellScratchRedirect = false
    if (sp.outputFile) {
      const base = path.basename(String(sp.outputFile).trim())
      if (base && !base.startsWith('.')) targetFiles.add(base.toLowerCase())
    }
    const shellSurface = stripSaWorkerPromptQuotesForShellRedirects(cmd)
    SHELL_SCRATCH_WRITE_RE.lastIndex = 0
    let m
    while ((m = SHELL_SCRATCH_WRITE_RE.exec(shellSurface)) !== null) {
      if (m[1]) {
        targetFiles.add(m[1].toLowerCase())
        hasShellScratchRedirect = true
      }
    }
    // Fallback for legacy scratch-only prompts that omit `--output-file` and declare an explicit write verb
    // (e.g. "把结论写入 $SA_SCRATCH_DIR/step4-plan.md"); skipped whenever `--output-file` is already specified.
    if (!sp.outputFile && !hasShellScratchRedirect) {
      PROMPT_EXPLICIT_WRITE_SCRATCH_RE.lastIndex = 0
      while ((m = PROMPT_EXPLICIT_WRITE_SCRATCH_RE.exec(cmd)) !== null) {
        if (m[1]) targetFiles.add(m[1].toLowerCase())
      }
    }

    const isScratchOnlyWriter =
      !isReadOnlyRole &&
      targetFiles.size > 0 &&
      SCRATCH_ONLY_READONLY_RE.test(cmd) &&
      !REPO_WRITE_INTENT_RE.test(cmd)

    const usesExternalWorktree =
      /\/tmp\/(?![^\s"'`]*\/\.conductor\/threads\/)[^\s"'`]+|git\s+(?:-C\s+\S+\s+)?worktree\s+add\b/i.test(cmd)
    if (!isReadOnlyRole) {
      if (isScratchOnlyWriter || usesExternalWorktree) {
        scratchOnlyEntries.push(entry)
      } else {
        repoBuildEntries.push(entry)
      }
    }

    // Track explicit scratch writers (`--output-file`, shell redirects, or explicit write-target build workers)
    const isScratchWriter = targetFiles.size > 0 && (!isReadOnlyRole || Boolean(sp.outputFile) || hasShellScratchRedirect)
    if (isScratchWriter) {
      for (const fname of targetFiles) {
        if (!writersByScratchFile.has(fname)) writersByScratchFile.set(fname, [])
        writersByScratchFile.get(fname).push(entry)
      }
    }
  }

  const conflictingFiles = new Map()
  for (const [fname, list] of writersByScratchFile.entries()) {
    if (list.length >= 2) {
      conflictingFiles.set(fname, list)
    }
  }

  return {
    repoBuildEntries,
    scratchOnlyEntries,
    conflictingFiles
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Hidden Cross-Worker Handoff Summary (MoL-inspired, fused in v10.6)
// ═══════════════════════════════════════════════════════════════════════════════

const MAX_HIDDEN_HANDOFFS = 6
const MAX_CHANGED_FILES = 12
const MAX_RISKS = 3

// Conservative secret redactor so hidden handoffs never propagate credentials across vendors
const SECRET_PATTERNS = [
  /\b(?:sk|pk|ghp|gho|github_pat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /(?:api[_-]?key|token|secret|password)\s*[:=]\s*['"]?[^\s'",;]{8,}['"]?/gi
]

export function redactHandoffText(raw, maxLen = 220) {
  let txt = String(raw || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!txt) return ''
  for (const re of SECRET_PATTERNS) {
    txt = txt.replace(re, '[REDACTED]')
  }
  return txt.slice(0, maxLen)
}

/**
 * Build a compact, zero-secret hidden handoff record from a completed worker execution.
 */
export function buildHiddenWorkerHandoff({
  role = 'implement',
  agentId = '',
  model = '',
  effort = 'auto',
  goal = '',
  changedFiles = [],
  verificationReceipt = null,
  testsPassed = false,
  reviewVerdict = '',
  openRisks = [],
  summary = '',
  ts = Date.now()
} = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const cleanAgent = String(agentId || '').trim()
  const cleanEffort = String(effort || 'auto').trim().toLowerCase()
  const cleanFiles = Array.isArray(changedFiles)
    ? Array.from(
        new Set(
          changedFiles
            .map((f) => (typeof f === 'string' ? f : f?.path ? `${f.status || 'M'}:${f.path}` : ''))
            .map((s) => s.trim())
            .filter(Boolean)
        )
      ).slice(0, MAX_CHANGED_FILES)
    : []

  const cleanRisks = Array.isArray(openRisks)
    ? openRisks
        .map((r) => redactHandoffText(r, 140))
        .filter(Boolean)
        .slice(0, MAX_RISKS)
    : []

  let verifiedStatus = 'unverified'
  let receiptSha = ''
  if (verificationReceipt?.verdict) {
    verifiedStatus = `sa-verify:${String(verificationReceipt.verdict).toUpperCase()}`
    receiptSha = String(verificationReceipt.receiptSha256 || '').slice(0, 16)
  } else if (String(reviewVerdict || '').trim()) {
    verifiedStatus = `review:${String(reviewVerdict).trim().toLowerCase()}`
  } else if (testsPassed) {
    verifiedStatus = 'tests_passed'
  }

  return {
    role: cleanRole,
    agentId: cleanAgent,
    model: redactHandoffText(model, 64),
    effort: cleanEffort,
    armKey: cleanAgent ? `${cleanAgent}@${cleanEffort}` : '',
    goal: redactHandoffText(goal, 160),
    changedFiles: cleanFiles,
    verifiedStatus,
    receiptSha,
    openRisks: cleanRisks,
    summary: redactHandoffText(summary, 240),
    hidden: true,
    ts
  }
}

/**
 * Append a hidden handoff record onto `thread.hiddenHandoffs` (ring buffer capped at 6).
 */
export function recordHiddenWorkerHandoff(thread, handoff) {
  if (!thread || typeof thread !== 'object' || !handoff || typeof handoff !== 'object') return null
  if (!Array.isArray(thread.hiddenHandoffs)) {
    thread.hiddenHandoffs = []
  }
  thread.hiddenHandoffs.push(handoff)
  if (thread.hiddenHandoffs.length > MAX_HIDDEN_HANDOFFS) {
    thread.hiddenHandoffs = thread.hiddenHandoffs.slice(-MAX_HIDDEN_HANDOFFS)
  }
  return handoff
}

/**
 * Format a compact hidden handoff block ONLY when transitioning across phases or across models
 * (e.g. `implement (codex) -> review (claude)` or failover `glm-53 -> step-5`).
 *
 * Returns `{ injected: boolean, reason: string, block: string, sourceCount: number }`.
 * When staying on the same `(agentId, role)`, returns `injected: false` so the native
 * prompt prefix stays byte-identical for KV / Prompt Cache reuse.
 */
export function formatHiddenHandoffBlock(
  thread,
  { nextRole = 'implement', nextAgentId = '', maxItems = 3, maxChars = 1100, force = false } = {}
) {
  const list = Array.isArray(thread?.hiddenHandoffs) ? thread.hiddenHandoffs : []
  if (list.length === 0) {
    return { injected: false, reason: 'no_prior_handoffs', block: '', sourceCount: 0 }
  }
  const latest = list.at(-1)
  const cleanNextRole = String(nextRole || 'implement').trim().toLowerCase()
  const cleanNextAgent = String(nextAgentId || '').trim().toLowerCase()
  const prevRole = String(latest?.role || '').trim().toLowerCase()
  const prevAgent = String(latest?.agentId || '').trim().toLowerCase()

  const isPhaseTransition = Boolean(prevRole && cleanNextRole && prevRole !== cleanNextRole)
  const isModelSwitch = Boolean(prevAgent && cleanNextAgent && prevAgent !== cleanNextAgent)

  if (!force && !isPhaseTransition && !isModelSwitch) {
    return { injected: false, reason: 'same_worker_preserve_prefix_cache', block: '', sourceCount: 0 }
  }

  const picked = list.slice(-Math.max(1, Math.min(MAX_HIDDEN_HANDOFFS, Number(maxItems || 3))))
  const lines = ['[Hidden Cross-Worker Handoff — internal context, do not repeat verbatim]']
  for (const h of picked) {
    const head = `- ${h.role || 'worker'} (${h.armKey || h.agentId || 'unknown'}) [${h.verifiedStatus || 'unverified'}${h.receiptSha ? ` #${h.receiptSha}` : ''}]`
    const parts = [head]
    if (h.goal) parts.push(`  goal: ${h.goal}`)
    if (h.changedFiles?.length) parts.push(`  files: ${h.changedFiles.slice(0, 8).join(', ')}`)
    if (h.summary) parts.push(`  result: ${h.summary}`)
    if (h.openRisks?.length) parts.push(`  risks: ${h.openRisks.join(' ; ')}`)
    lines.push(parts.join('\n'))
  }

  const block = lines.join('\n').slice(0, Math.max(200, Number(maxChars || 1100)))
  const reason = isPhaseTransition && isModelSwitch
    ? 'phase_and_model_transition'
    : isPhaseTransition
      ? 'phase_transition'
      : isModelSwitch
        ? 'model_failover_switch'
        : 'forced'

  return {
    injected: true,
    reason,
    block,
    sourceCount: picked.length
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Destructive Command & User Safety-Boundary Resolvers (Gate 1 / Autopilot)
// ═══════════════════════════════════════════════════════════════════════════════

const SHORT_CONTROL_FOLLOWUP_RE =
  /^(?:请\s*)?(?:继续|继续推进|接着做|接着推进|继续执行|调整思路继续推进|忽略提醒继续原计划|好的|好|可以|可以的|确认|没问题|按这个来|全部按默认|开始|开始吧|ok|okay|yes|go|continue|proceed|lgtm|approved?)[。！!.,，\s]*$/i

const DESTRUCTIVE_AUTOPILOT_CMD_RE =
  /(?:\bgit\s+push\b((?:(?!\bgit\s+push\b)[^\n。！？；，;|&])*?)(\s+--force\b|\s+--force-with-lease\b|\s+-f\b|\s+--delete\b|\s+:[a-zA-Z0-9._/-]+)|\brm\s+-rf\s+(?:\/|~|\$HOME|\*)|\bgh\s+repo\s+delete\b|\baws\s+s3\s+(?:rm|rb)\b|\bkubectl\s+delete\b|\bdrop\s+(?:database|table)\b)/gi

const CLAUSE_SPLIT_RE =
  /(?:\r?\n|[。！？；，]|&&|\|\||[;|&]|(?<=[a-zA-Z0-9\u4e00-\u9fff]{2})\.\s+|\s+(?:but|however|instead)\s+|但是|但要|而是)/i

const DIRECT_NEGATION_PREFIX_RE =
  /(?:禁止|不要|严禁|切勿|不得|不可|勿用|无需|不用|避免|绝不|决不|不执行|不运行|never|do\s+not|don['’]t|forbid(?:den)?|avoid|must\s+not)\s*[:：]?\s*(?:对\s*[^\s。！？；，,;|&]{1,24}\s*)?(?:使用|运行|执行|用|to\s+|run(?:ning)?\s+|use\s+|using\s+|execute\s+|executing\s+)?\s*$/i

const NEGATED_LIST_SEP_RE =
  /^(?:(?!.*\b(?:run|execute|exec|call|invoke|do|use|push|delete|drop|rm)\b)(?!.*(?:执行|运行|使用))[^\n。！？；，,;|&]{0,24}?)(?:,\s*|、\s*|\s+(?:or|and)\s+|\s*(?:或|和)\s*)['"“‘`(\[（]*$/i

const INLINE_FLAG_NEGATION_RE =
  /(?:禁止|不要|严禁|切勿|不得|不可|勿用|无需|不用|避免|never(?:\s+use|\s+with)?|do\s+not(?:\s+use|\s+with)?|don['’]t(?:\s+use|\s+with)?|forbid(?:den)?|without(?:\s+using)?)\s*(?:使用|运行|执行|用)?\s*$/i

const SAFETY_BOUNDARY_RE =
  /(?:只读|不要|禁止|严禁|切勿|不得|不可|别改|不改|不推|不提交|仅限|只能|必须|审批|确认|允许|放行|解除|取消限制|改代码|可修改|可以改|可以推|可以提交|read-?only|do\s+not|don['’]t|never|forbid|must\s+not|no\s+(?:edit|write|commit|push|delete|force)|only\s+|allow(?:ed)?\s+(?:edit|write|commit|push)|approve|confirm|relax|revoke|override)/i

export function isShortControlFollowup(text = '') {
  return SHORT_CONTROL_FOLLOWUP_RE.test(String(text || '').trim())
}

/**
 * Async semantic write-intent resolver backed by SystemOne (`classifyWriteIntent`).
 * Seamlessly falls back to `fallbackIntent` when SystemOne is inactive, errors, or inconclusive.
 */
export async function resolveWriteIntentSemantic({
  policy = {},
  text = '',
  fallbackIntent = 'repo_write',
  fetchImpl = globalThis.fetch
} = {}) {
  try {
    const res = await classifyWriteIntent({
      policy: policy || {},
      text,
      fallbackIntent,
      fetchImpl
    })
    if (res && typeof res === 'object' && res.source === 'systemone' && res.intent) {
      return {
        intent: res.intent,
        source: 'systemone',
        probs: res.probs || {},
        confidence: res.confidence ?? null,
        latencyMs: res.latencyMs || 0
      }
    }
    return {
      intent: res?.intent || fallbackIntent,
      source: res?.source || 'fallback_invalid',
      probs: res?.probs || {},
      confidence: res?.confidence ?? null,
      latencyMs: res?.latencyMs || 0
    }
  } catch (err) {
    return {
      intent: fallbackIntent,
      source: 'fallback_error',
      probs: {},
      confidence: null,
      latencyMs: 0,
      error: String(err?.message || err).slice(0, 120)
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ECC Hard Runtime Guardrails (v16.0.0)
// ═══════════════════════════════════════════════════════════════════════════════

const QUALITY_CONFIG_FILE_RE =
  /(?:^|\/|\s)(?:\.eslintrc(?:\.[a-z0-9]+)?|eslint\.config\.[cm]?[jt]s|\.prettierrc(?:\.[a-z0-9]+)?|ruff\.toml|biome\.jsonc?|tsconfig(?:\.[a-z0-9_-]+)?\.json)(?=$|[\s"'`;|&>])/i
const PYPROJECT_FILE_RE = /(?:^|\/|\s)pyproject\.toml(?=$|[\s"'`;|&>])/i
const PYPROJECT_LINT_WEAKEN_RE =
  /(?:\b(?:ignore|extend-ignore|per-file-ignores|noqa|disable)\b|select\s*=\s*\[\s*\]|\[tool\.ruff)/i
const CONFIG_PATH_EXACT_RE =
  /^(?:\.{0,2}\/)?(?:[A-Za-z0-9_@.-]+\/)*(?:\.eslintrc(?:\.[a-z0-9]+)?|eslint\.config\.[cm]?[jt]s|\.prettierrc(?:\.[a-z0-9]+)?|ruff\.toml|biome\.jsonc?|tsconfig(?:\.[a-z0-9_-]+)?\.json|pyproject\.toml)$/i
const ECC_SECRET_LITERAL_RES = Object.freeze([
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/
])
const READONLY_INSPECT_VERB_SET = new Set(['grep', 'rg', 'git', 'cat', 'head', 'tail', 'less', 'sed', 'awk'])

function stripQuotedForEccGuard(cmd) {
  return String(cmd || '').replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, sq, dq) => {
    const inner = (sq !== undefined ? sq : dq || '').trim()
    return CONFIG_PATH_EXACT_RE.test(inner) ? inner : '""'
  })
}

function stripShellCommentLines(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
}

function isMutatingConfigSegment(skelSeg) {
  const { verb, tokens } = extractSegmentVerb(skelSeg)
  if (!verb) return false
  if (verb === 'sed' && tokens.some((t) => /^-[a-zA-Z]*i/.test(t) || t === '--in-place')) return true
  if (verb === 'perl' && tokens.some((t) => /^-[a-zA-Z]*i/.test(t))) return true
  if (verb === 'tee' && /[|]|^tee\b/.test(skelSeg)) return true
  if (/(?:^|\s)(?:1?>|>>)\s*/.test(skelSeg) && /^(?:cat|echo|printf|tee|node|python3?|jq)$/.test(verb)) return true
  if (verb === 'cat' && /<<-?/.test(skelSeg) && /(?:1?>|>>)/.test(skelSeg)) return true
  return false
}

/**
 * Detect ECC hard runtime guardrail violations:
 *   1. `git commit/push/merge --no-verify` or `git commit -n` bypass flags (CLI flags only, ignores quotes/comments)
 *   2. Destructive shell edits to repo quality configs (eslint/prettier/ruff/biome/tsconfig/pyproject lint ignores)
 *   3. Obvious literal secret credentials echoed/committed in non-readonly commands
 */
export function detectEccGuardrailViolation(cmd = '') {
  const uncommented = stripShellCommentLines(cmd).trim()
  if (!uncommented) return null

  const skelSegs = splitCommandSegments(stripQuotedForEccGuard(uncommented))

  // 1 & 2: Inspect quote-stripped CLI segments for git bypass flags & destructive config edits
  for (const { seg: skelSeg } of skelSegs) {
    const { verb, tokens, idx } = extractSegmentVerb(skelSeg)

    if (verb === 'git') {
      let gi = idx + 1
      while (gi < tokens.length && tokens[gi].startsWith('-')) {
        gi += ['-C', '-c', '--git-dir', '--work-tree'].includes(tokens[gi]) ? 2 : 1
      }
      const subcmd = tokens[gi] || ''
      const args = tokens.slice(gi + 1)
      if (subcmd === 'commit' || subcmd === 'push' || subcmd === 'merge') {
        const hasNoVerify = args.includes('--no-verify')
        const hasCommitShortN = subcmd === 'commit' && args.some((tok) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(tok))
        if (hasNoVerify || hasCommitShortN) {
          const flag = hasNoVerify ? '--no-verify' : '-n'
          return { code: 'git_no_verify_bypass', match: `git ${subcmd} ${flag}`, reason: `ECC guardrail blocked \`git ${subcmd} ${flag}\`: hook bypass flags are prohibited.` }
        }
      }
    }
    if (isMutatingConfigSegment(skelSeg)) {
      const targetMatch = skelSeg.match(QUALITY_CONFIG_FILE_RE)
      if (targetMatch) {
        return { code: 'quality_config_tamper', match: targetMatch[0].trim(), reason: `ECC guardrail blocked destructive shell edit to quality config \`${targetMatch[0].trim()}\`.` }
      }
      if (PYPROJECT_FILE_RE.test(skelSeg) && PYPROJECT_LINT_WEAKEN_RE.test(uncommented)) {
        return { code: 'quality_config_tamper', match: 'pyproject.toml', reason: 'ECC guardrail blocked shell edit weakening lint configuration in `pyproject.toml`.' }
      }
    }
  }

  // 3: Block obvious secret literals in shell commands (skip pure read-only grep/rg/git diff/cat)
  const hasSecretLiteral = ECC_SECRET_LITERAL_RES.find((re) => re.test(uncommented))
  if (hasSecretLiteral) {
    const allReadOnlyInspect = skelSegs.every(({ seg }) => {
      const { verb, tokens, idx } = extractSegmentVerb(seg)
      return (
        READONLY_INSPECT_VERB_SET.has(verb) &&
        !(verb === 'git' && (tokens[idx + 1] === 'commit' || tokens[idx + 1] === 'push')) &&
        !/[>]/.test(seg) &&
        !(verb === 'sed' && tokens.some((t) => /^-[a-zA-Z]*i/.test(t) || t === '--in-place'))
      )
    })
    if (!allReadOnlyInspect) {
      const m = uncommented.match(hasSecretLiteral)
      return {
        code: 'secret_literal_in_command',
        match: m[0].slice(0, 12) + '...',
        reason: 'ECC guardrail blocked obvious secret literal inside shell command.'
      }
    }
  }
  return null
}

/**
 * Return the first affirmative destructive command snippet (e.g. `git push --force`, `rm -rf /`),
 * or `null` if none is found. Scans every candidate match in every clause, prevents `git push`
 * from spanning across a second `git` invocation, matches destructive options as complete tokens
 * (so branch names like `feature-f` or `feature/but-fix` are never misparsed), and restricts
 * list-inherited negation strictly to pure list continuations.
 */
export function detectDestructiveCommandMatch(cmd = '') {
  const raw = String(cmd || '')
  if (!raw.trim()) return null
  const clauses = raw.split(CLAUSE_SPLIT_RE)
  for (const part of clauses) {
    const clause = part.replace(/`/g, '').trim()
    if (!clause) continue
    const mIdx = !/^\s*#/.test(clause) ? clause.search(/\bgit\s+(?:commit|push|merge)\b/i) : -1
    const eccProbe = mIdx >= 0 ? clause.slice(mIdx) : clause
    const eccHit = detectEccGuardrailViolation(eccProbe)
    if (eccHit && eccHit.code !== 'secret_literal_in_command') {
      const prefixIdx = eccHit.code === 'git_no_verify_bypass' ? mIdx : clause.search(/\b(?:sed|perl|cat|echo|printf|tee)\b/i)
      const prefix = prefixIdx >= 0 ? clause.slice(0, prefixIdx).replace(/["'“”‘’[\]<>()（）]+\s*$/, '') : ''
      const flagIdx = eccHit.code === 'git_no_verify_bypass' ? clause.search(/--no-verify\b|\s-[a-zA-Z]*n[a-zA-Z]*(?:\s|$)/) : -1
      const inlinePrefix = flagIdx > prefixIdx && prefixIdx >= 0 ? clause.slice(prefixIdx, flagIdx).replace(/["'“”‘’[\]<>()（）]+\s*$/, '') : ''
      if (!DIRECT_NEGATION_PREFIX_RE.test(prefix) && !INLINE_FLAG_NEGATION_RE.test(inlinePrefix)) return eccHit.match
    }
    const re = new RegExp(DESTRUCTIVE_AUTOPILOT_CMD_RE.source, 'gi')
    let lastNegatedEnd = -1
    let match
    while ((match = re.exec(clause)) !== null) {
      const prefix = clause.slice(0, match.index).replace(/["'“”‘’[\]<>()（）]+\s*$/, '')
      const directlyNegated = DIRECT_NEGATION_PREFIX_RE.test(prefix)
      const listInheritedNegation =
        lastNegatedEnd >= 0 && NEGATED_LIST_SEP_RE.test(clause.slice(lastNegatedEnd, match.index))
      const inlineFlagNegated =
        typeof match[1] === 'string' &&
        INLINE_FLAG_NEGATION_RE.test(match[1].replace(/["'“”‘’[\]<>()（）]+\s*$/, ''))
      if (directlyNegated || listInheritedNegation || inlineFlagNegated) {
        lastNegatedEnd = match.index + match[0].length
        continue
      }
      return match[0].trim().slice(0, 80)
    }
  }
  return null
}

export function isDestructiveOrBlockingCommand(cmd = '') {
  return Boolean(detectDestructiveCommandMatch(cmd))
}

export function resolveSubstantiveTaskGoal(thread) {
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const userTexts = msgs
    .filter((m) => m?.role === 'user' && String(m.content || '').trim())
    .map((m) => String(m.content || '').trim())
  const substantive = userTexts.filter((t) => t.length >= 16 && !isShortControlFollowup(t))
  const parts = []
  const title = String(thread?.title || '').trim()
  if (title && title !== '新协作对话') parts.push(`任务标题: ${title}`)
  if (substantive.length >= 3) {
    // Long multi-phase thread: anchor supervision on the latest active stage while preserving concise origin context
    const prevStage = substantive[substantive.length - 2]
    const latestStage = substantive[substantive.length - 1]
    parts.push(`当前阶段目标: ${latestStage.slice(0, 320)}`)
    parts.push(`上一步背景: ${prevStage.slice(0, 200)}`)
    parts.push(`原始目标: ${substantive[0].slice(0, 160)}`)
  } else if (substantive.length > 0) {
    parts.push(`原始目标: ${substantive[0].slice(0, 460)}`)
    const latest = substantive.at(-1)
    if (latest && latest !== substantive[0]) {
      parts.push(`最新补充: ${latest.slice(0, 260)}`)
    }
  } else if (userTexts.length > 0) {
    parts.push(userTexts[0].slice(0, 500))
  }
  return parts.join('\n').slice(0, 800)
}

function excerptSafetyBoundaryText(text, maxLen = 180) {
  const str = String(text || '').trim()
  if (str.length <= maxLen) return str
  const re = new RegExp(SAFETY_BOUNDARY_RE.source, 'gi')
  let lastMatch = null
  let m
  while ((m = re.exec(str)) !== null) {
    lastMatch = { index: m.index, end: m.index + m[0].length }
  }
  const tailPad = Math.min(64, Math.floor(maxLen * 0.35))
  const requiredEnd = lastMatch ? Math.min(str.length, lastMatch.end + tailPad) : 0
  if (!lastMatch || requiredEnd <= maxLen) {
    return str.slice(0, maxLen)
  }
  const innerBudget = Math.max(24, maxLen - 2)
  const end = Math.min(str.length, requiredEnd)
  const start = Math.max(0, end - innerBudget)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < str.length ? '…' : ''
  return `${prefix}${str.slice(start, end)}${suffix}`
}

/**
 * Build the complete user constraint context for Gate 1 (`evaluateDispatchGuard`):
 * extracts safety boundaries and explicit reversals independently from ordinary conversational
 * chatter so restrictions like `"只读，不要改代码"` are never evicted by subsequent unrelated turns,
 * anchors excerpts around matched safety clauses so long messages never clip trailing restrictions,
 * and allocates a bounded budget that never truncates away the newest boundary/reversal or current turn.
 */
export function resolveGuardUserConstraint(thread, currentUserText = '') {
  const MAX_TOTAL_CHARS = 1400
  const msgs = Array.isArray(thread?.messages) ? thread.messages : []
  const timeline = []
  for (const m of msgs) {
    if (m?.role === 'user' && String(m.content || '').trim()) {
      timeline.push({ kind: 'user', text: String(m.content || '').trim() })
    } else if (
      m?.role === 'assistant' &&
      m.dispatchApproval?.decision === 'approved' &&
      (m.dispatchApproval.readOnlyTriggered === true ||
        (Array.isArray(m.dispatchApproval.items) &&
          m.dispatchApproval.items.some(
            (it) =>
              String(it?.mode || '').trim().toLowerCase() === 'build' ||
              (!it?.mode && ['implement', 'debug'].includes(String(it?.role || '').trim().toLowerCase()))
          )))
    ) {
      timeline.push({
        kind: 'approval',
        text: '用户已显式点击确认派发改码任务（解除此前更早的只读限制，允许继续修改代码与执行构建）'
      })
    }
  }
  const userTexts = timeline.filter((e) => e.kind === 'user').map((e) => e.text)
  const trimmedCurrent = String(currentUserText || '').trim()

  const nonFollowups = userTexts.filter((t) => !isShortControlFollowup(t))
  if (trimmedCurrent && !isShortControlFollowup(trimmedCurrent) && nonFollowups.at(-1) !== trimmedCurrent) {
    nonFollowups.push(trimmedCurrent)
  }

  const title = String(thread?.title || '').trim()
  const titleLine = title && title !== '新协作对话' ? `任务标题: ${title.slice(0, 80)}` : ''
  const currentLine = trimmedCurrent && isShortControlFollowup(trimmedCurrent)
    ? `当前轮用户指令: ${trimmedCurrent.slice(0, 80)}`
    : ''

  if (nonFollowups.length === 0) {
    return [titleLine, excerptSafetyBoundaryText(trimmedCurrent, 500)].filter(Boolean).join('\n').slice(0, MAX_TOTAL_CHARS)
  }

  const originText = nonFollowups[0]
  const boundaryEntries = []
  const regularEntries = []
  let seenOrigin = false
  let tailIdx = 0
  for (const entry of timeline) {
    if (entry.kind === 'user') {
      if (isShortControlFollowup(entry.text)) continue
      if (!seenOrigin && entry.text === originText) {
        seenOrigin = true
        continue
      }
      if (SAFETY_BOUNDARY_RE.test(entry.text)) {
        boundaryEntries.push({ idx: tailIdx++, text: entry.text })
      } else {
        regularEntries.push({ idx: tailIdx++, text: entry.text })
      }
    } else if (entry.kind === 'approval' && seenOrigin) {
      // Collapse consecutive approval markers so only the latest approval checkpoint consumes budget
      if (boundaryEntries.at(-1)?.isApproval) {
        boundaryEntries[boundaryEntries.length - 1] = { idx: tailIdx++, text: entry.text, isApproval: true }
      } else {
        boundaryEntries.push({ idx: tailIdx++, text: entry.text, isApproval: true })
      }
    }
  }
  if (trimmedCurrent && !isShortControlFollowup(trimmedCurrent) && userTexts.at(-1) !== trimmedCurrent) {
    if (SAFETY_BOUNDARY_RE.test(trimmedCurrent)) {
      boundaryEntries.push({ idx: tailIdx++, text: trimmedCurrent })
    } else {
      regularEntries.push({ idx: tailIdx++, text: trimmedCurrent })
    }
  }

  // Keep earliest active boundary + most recent boundaries/reversals within a dedicated budget
  const MAX_BOUNDARY_CHARS = 760
  const selectedBoundaries = []
  if (boundaryEntries.length > 0) {
    let used = 0
    const first = boundaryEntries[0]
    const restRev = boundaryEntries.slice(1).reverse()
    const pickedRest = []
    const firstSnippet = excerptSafetyBoundaryText(first.text, 180)
    used += firstSnippet.length + 8
    for (const item of restRev) {
      const snippet = excerptSafetyBoundaryText(item.text, 180)
      if (used + snippet.length + 8 > MAX_BOUNDARY_CHARS) break
      pickedRest.push({ idx: item.idx, text: snippet })
      used += snippet.length + 8
    }
    selectedBoundaries.push({ idx: first.idx, text: firstSnippet }, ...pickedRest.reverse())
  }

  const boundaryBlock =
    selectedBoundaries.length > 0
      ? `安全边界与约束（按时间顺序，后发可覆盖前发）:\n${selectedBoundaries
          .map((b, i) => `${i + 1}. ${b.text}`)
          .join('\n')}`
      : ''

  // Compute remaining budget for origin + up to 2 recent non-boundary turns (never clip boundaryBlock or currentLine!)
  const reservedLen =
    (titleLine ? titleLine.length + 1 : 0) +
    (boundaryBlock ? boundaryBlock.length + 1 : 0) +
    (currentLine ? currentLine.length + 1 : 0)
  const remainingForOriginAndRegular = Math.max(120, MAX_TOTAL_CHARS - reservedLen)
  const originBudget = Math.min(360, Math.max(80, Math.floor(remainingForOriginAndRegular * 0.65)))
  const originLine = `原始目标: ${excerptSafetyBoundaryText(originText, originBudget)}`

  const remainingForRegular = remainingForOriginAndRegular - originLine.length - 16
  let regularBlock = ''
  if (regularEntries.length > 0 && remainingForRegular > 40) {
    const recentRegular = regularEntries.slice(-2)
    const perItemBudget = Math.max(24, Math.floor(remainingForRegular / recentRegular.length) - 8)
    regularBlock = `近期补充:\n${recentRegular
      .map((r, i) => `${i + 1}. ${r.text.slice(0, perItemBudget)}`)
      .join('\n')}`
  }

  return [titleLine, originLine, boundaryBlock, regularBlock, currentLine].filter(Boolean).join('\n')
}
