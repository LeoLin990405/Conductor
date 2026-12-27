/**
 * process-watchdog.mjs — Freehand Role-Adaptive Timeout Policy, OS Process-Group
 * Liveness Probing, and Subprocess Watchdog Runner (`runFreehandBash`).
 */

import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { extractProgressTail, getLocalHostId, stripAnsi } from '../runtime/index.mjs'
import { sanitizeFreehandShellCommand } from './dispatcher-ops.mjs'
import { MAX_ADAPTIVE_TIMEOUT_SEC, parseSaWorkerMetadata } from './freehand-protocol.mjs'
import { CODEXBAR_SNAPSHOT_PATH, ROUTING_POLICY_PATH } from './super-agent.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const PLUGIN_BIN_DIR = path.resolve(__dirname, '..', '..', 'bin')

const DEFAULT_SHELL_PATH = `${PLUGIN_BIN_DIR}:/opt/homebrew/bin:/usr/local/bin:${path.join(os.homedir(), '.local', 'bin')}:${path.join(os.homedir(), 'bin')}:/usr/bin:/bin:${process.env.PATH || ''}`
const MAX_INLINE_OUTPUT_CHARS = 7000
const ARCHIVE_LOG_THRESHOLD_CHARS = 2000

/**
 * Per-role auto-extension ceiling (`0` = no hard wall-clock limit while actively progressing).
 * Stuck/hung workers are stopped strictly by the liveness watchdog (`idleSec`),
 * `idlePollingDetected`, manual Stop/Cancel, or an explicit finite `autoExtendCapSec`.
 */
export const ROLE_WATCHDOG_CEILING_SEC = Object.freeze({
  research: 0,
  review: 0,
  architect: 0,
  debug: 0,
  implement: 0,
  fleet: 0,
  worker: 0,
  shell: 0
})

/**
 * Role-adaptive timeout policy:
 * replaces rigid wall-clock killing with an activity watchdog (`idleSec`) + safety ceiling (`maxSec`)
 * + per-role auto-extension hard cap (`autoExtendCapSec`).
 */
export function resolveAdaptiveTimeoutPolicy(command = '', explicitTimeoutSec = null, { roleHint = '' } = {}) {
  const cmd = String(command || '').trim()
  const isFleet = /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-fleet(?:\s|$)/.test(cmd)
  const isWorker = /(?:^|[\s({]|&&|\|\||;|(?<![><&])&(?![>&]))sa-worker(?:\s|$)/.test(cmd)
  const roleMatch = cmd.match(/--role\s+([a-zA-Z0-9_-]+)/)
  const role = String(roleHint || (roleMatch ? roleMatch[1] : '')).trim().toLowerCase()
  const effectiveRole = role || (isFleet ? 'fleet' : isWorker ? 'worker' : 'shell')

  let defaultIdleSec = 90
  let defaultMaxSec = 300
  if (isFleet) {
    defaultIdleSec = 180
    defaultMaxSec = 1800
  } else if (isWorker || role) {
    if (role === 'research' || role === 'review') {
      defaultIdleSec = 300
      defaultMaxSec = 1800
    } else if (role === 'architect') {
      defaultIdleSec = 360
      defaultMaxSec = 1800
    } else {
      defaultIdleSec = 420
      defaultMaxSec = 3600
    }
  }
  const roleCapSec = ROLE_WATCHDOG_CEILING_SEC[effectiveRole] ?? MAX_ADAPTIVE_TIMEOUT_SEC

  const rawExp =
    explicitTimeoutSec === null || explicitTimeoutSec === undefined || explicitTimeoutSec === '' || explicitTimeoutSec === 'auto'
      ? null
      : Number(explicitTimeoutSec)

  if (rawExp === null || !Number.isFinite(rawExp)) {
    return {
      idleSec: defaultIdleSec,
      maxSec: defaultMaxSec,
      autoExtendCapSec: roleCapSec > 0 ? Math.max(defaultMaxSec, roleCapSec) : 0,
      mode: 'adaptive',
      role: effectiveRole
    }
  }
  if (rawExp === 0) {
    return {
      idleSec: defaultIdleSec,
      maxSec: MAX_ADAPTIVE_TIMEOUT_SEC,
      autoExtendCapSec: 0,
      mode: 'watchdog-only',
      role: effectiveRole
    }
  }
  const clampedMax = Math.max(5, Math.min(MAX_ADAPTIVE_TIMEOUT_SEC, Math.round(rawExp)))
  let effectiveMax = clampedMax
  if (isWorker && clampedMax > 120) {
    if ((role === 'implement' || role === 'architect' || role === 'debug') && clampedMax < 1800) {
      effectiveMax = 1800
    } else if ((role === 'research' || role === 'review') && clampedMax < 900) {
      effectiveMax = 900
    }
  }
  const effectiveIdle = Math.min(defaultIdleSec, effectiveMax)
  return {
    idleSec: effectiveIdle,
    maxSec: effectiveMax,
    autoExtendCapSec: roleCapSec > 0 ? Math.max(effectiveMax, roleCapSec) : 0,
    mode: 'explicit',
    role: effectiveRole
  }
}

function parsePsCpuTimeSec(raw) {
  const s = String(raw || '').trim()
  if (!s) return 0
  let days = 0
  let rest = s
  const dashIdx = rest.indexOf('-')
  if (dashIdx > 0) {
    days = Number(rest.slice(0, dashIdx)) || 0
    rest = rest.slice(dashIdx + 1)
  }
  const parts = rest.split(':').map((p) => Number(p) || 0)
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1]
  return parts[0] || 0
}

const SHELL_BASENAME_RE = /^-?(?:sh|bash|zsh|dash|ash|ksh)$/i

const DIRECT_TEST_RUNNERS = new Set([
  'pytest', 'py.test', 'vitest', 'jest', 'mocha', 'ava', 'tap',
  'playwright', 'cypress', 'rspec', 'phpunit', 'ctest', 'unittest'
])

const WORKER_CLI_BASENAMES = new Set([
  'claude', 'codex', 'zcode', 'gemini', 'mcode', 'grok',
  'opencode', 'qwen', 'kimi', 'aider', 'sa-worker', 'sa-fleet'
])

const BUILD_OR_TOOL_BASENAMES = new Set([
  'git', 'rg', 'grep', 'egrep', 'fgrep', 'ag', 'fd', 'find', 'cat', 'head', 'tail', 'less', 'more',
  'sed', 'awk', 'ls', 'stat', 'wc', 'diff', 'patch', 'cp', 'mv', 'rm', 'mkdir', 'chmod', 'chown',
  'tar', 'gzip', 'unzip', 'zip', 'rsync', 'scp', 'ssh', 'curl', 'wget', 'rustc', 'gcc', 'g++',
  'clang', 'clang++', 'ld', 'ar', 'tsc', 'esbuild', 'vite', 'webpack', 'rollup', 'eslint',
  'prettier', 'biome', 'oxlint', 'ruff', 'mypy', 'flake8', 'black', 'isort', 'pylint'
])

const KNOWN_RESIDENT_MCP_RE =
  /\b(?:memfw-mcp|craft-anything-cli\s+mcp|rea\s+mcp|crossdesk-mcp|notebook-mcp|ocr-mcp|opencat-mcp|zcode-mcp|node-repl-mcp|wechat-download-mcp|mcp-server|mcp_server(?:\.py)?)\b/i
const CODEGRAPH_MCP_RE = /codegraph(?:\.[cm]?js)?\s+serve\b.*--mcp(?:\s|$)/i
const STANDALONE_MCP_FLAG_RE = /\s--mcp(?:\s|$)/i
const MCP_PATH_RE = /(?:\/mcp[_-]server\b|@modelcontextprotocol\/|\/mcp\/(?:server|index|stdio)\b)/i
const MCP_EXEC_BASENAME_RE = /(?:^mcp[-_]|[-_]mcp(?:[-_]server)?$)/i
const MCP_SCRIPT_ARG_RE = /(?:^|\/)(?:mcp[_-]server(?:\.[a-z0-9]+)?|[^/\s]+[-_]mcp\.(?:py|[cm]?[jt]s))$/i

function stripWrappingQuotes(raw) {
  const s = String(raw || '').trim()
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    return s.slice(1, -1).trim()
  }
  return s
}

function getTokenBasename(token) {
  const clean = stripWrappingQuotes(token)
  const idx = clean.lastIndexOf('/')
  return (idx >= 0 ? clean.slice(idx + 1) : clean).toLowerCase()
}

function tokenizeCommand(rawCmd) {
  const tokens = []
  const s = String(rawCmd || '')
  const len = s.length
  let i = 0
  while (i < len) {
    while (i < len && (s[i] === ' ' || s[i] === '\t')) i += 1
    if (i >= len) break
    let quote = ''
    let tok = ''
    while (i < len) {
      const ch = s[i]
      if (quote) {
        if (ch === quote) {
          quote = ''
          i += 1
          continue
        }
        if (ch === '\\' && quote === '"' && i + 1 < len) {
          tok += s[i + 1]
          i += 2
          continue
        }
        tok += ch
        i += 1
      } else if (ch === '"' || ch === "'") {
        quote = ch
        i += 1
      } else if (ch === ' ' || ch === '\t') {
        break
      } else {
        tok += ch
        i += 1
      }
    }
    if (tok) tokens.push(tok)
  }
  return tokens
}

function unwrapCommandTokens(rawTokens) {
  let idx = 0
  const len = rawTokens.length
  while (idx < len) {
    const tok = rawTokens[idx]
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1
      continue
    }
    const base = getTokenBasename(tok)
    if (base === 'env') {
      idx += 1
      while (idx < len) {
        const arg = rawTokens[idx]
        if (arg === '-u' || arg === '--unset') {
          idx += 2
          continue
        }
        if (arg.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          idx += 1
          continue
        }
        break
      }
      continue
    }
    if (base === 'nohup' || base === 'command' || base === 'exec') {
      idx += 1
      continue
    }
    if (base === 'nice') {
      idx += 1
      if (idx < len && rawTokens[idx] === '-n') idx += 2
      else if (idx < len && /^-\d+$/.test(rawTokens[idx])) idx += 1
      continue
    }
    if (base === 'time') {
      idx += 1
      while (idx < len && rawTokens[idx].startsWith('-')) idx += 1
      continue
    }
    if (base === 'caffeinate') {
      idx += 1
      while (idx < len && rawTokens[idx].startsWith('-')) {
        const f = rawTokens[idx]
        idx += f === '-t' || f === '-w' ? 2 : 1
      }
      continue
    }
    if (base === 'timeout') {
      idx += 1
      while (idx < len && rawTokens[idx].startsWith('-')) {
        const f = rawTokens[idx]
        idx += f === '-s' || f === '-k' || f === '--signal' || f === '--kill-after' ? 2 : 1
      }
      if (idx < len && /^\d+(?:\.\d+)?[smhd]?$/.test(rawTokens[idx])) idx += 1
      continue
    }
    break
  }
  return rawTokens.slice(idx)
}

function isShellExecutable(command) {
  const tokens = unwrapCommandTokens(tokenizeCommand(command))
  if (tokens.length === 0) return false
  return SHELL_BASENAME_RE.test(getTokenBasename(tokens[0]))
}

function extractShellDashCBody(command) {
  const m = String(command || '')
    .trim()
    .match(
      /^(?:(?:\/usr\/bin\/)?env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)?(?:\/[\w./-]+\/)?-?(?:sh|bash|zsh|dash|ash|ksh)\s+(?:(?:-[a-zA-Z0-9]+|--[a-zA-Z0-9-]+)\s+)*-[a-zA-Z]*c\s+([\s\S]+)$/
    )
  if (!m) return null
  return stripWrappingQuotes(m[1])
}

function isLauncherWrapperCommand(command) {
  const tokens = unwrapCommandTokens(tokenizeCommand(command))
  if (tokens.length === 0) return false
  const base = getTokenBasename(tokens[0])
  if (base === 'sa-worker' || base === 'sa-fleet') return true
  if ((base === 'node' || base === 'nodejs' || base === 'bun') && tokens.length > 1) {
    for (let i = 1; i < tokens.length; i += 1) {
      if (tokens[i].startsWith('-')) continue
      return /(?:^|\/)bin\/sa-(?:worker|fleet)$/.test(tokens[i])
    }
  }
  if (SHELL_BASENAME_RE.test(base) && extractShellDashCBody(command) !== null) {
    return true
  }
  return false
}

function isWorkerCliCommand(command) {
  const tokens = unwrapCommandTokens(tokenizeCommand(command))
  if (tokens.length === 0) return false
  const base = getTokenBasename(tokens[0])
  if (WORKER_CLI_BASENAMES.has(base)) return true
  if ((base === 'node' || base === 'nodejs' || base === 'bun') && tokens.length > 1) {
    for (let i = 1; i < tokens.length; i += 1) {
      const arg = tokens[i]
      if (arg.startsWith('-')) continue
      const argBase = getTokenBasename(arg).replace(/\.[cm]?js$/, '')
      return WORKER_CLI_BASENAMES.has(argBase) || /(?:^|\/)bin\/sa-(?:worker|fleet)$/.test(arg)
    }
  }
  return false
}

function isTestRunnerTokens(tokens) {
  if (tokens.length === 0) return false
  const base = getTokenBasename(tokens[0])
  const args = tokens.slice(1)

  if (DIRECT_TEST_RUNNERS.has(base)) return true

  if (base === 'node' || base === 'nodejs') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]
      if (a === '--') break
      if (a === '--test' || a.startsWith('--test-')) return true
      if (!a.startsWith('-')) {
        const scriptBase = getTokenBasename(a).replace(/\.[cm]?js$/, '')
        if (DIRECT_TEST_RUNNERS.has(scriptBase)) return true
        if (/\/(?:vitest|jest|mocha|playwright|cypress)\//.test(a)) return true
        break
      }
    }
    return false
  }

  if (/^python(?:\d+(?:\.\d+)*)?$/.test(base)) {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]
      if (a === '-m' && i + 1 < args.length) {
        const mod = args[i + 1].toLowerCase()
        if (mod === 'pytest' || mod === 'unittest' || mod.startsWith('pytest.')) return true
        return false
      }
      if (!a.startsWith('-')) {
        const scriptBase = getTokenBasename(a)
        if (scriptBase === 'pytest' || scriptBase === 'py.test') return true
        break
      }
    }
    return false
  }

  if (base === 'cargo') {
    const sub = args.find((a) => !a.startsWith('-')) || ''
    return ['test', 'nextest', 'build', 'check', 'clippy', 'bench', 'run'].includes(sub)
  }

  if (base === 'go') {
    const sub = args.find((a) => !a.startsWith('-')) || ''
    return ['test', 'build', 'vet', 'run'].includes(sub)
  }

  if (base === 'npm' || base === 'pnpm' || base === 'yarn' || base === 'bun' || base === 'deno') {
    const nonFlagArgs = args.filter((a) => !a.startsWith('-'))
    const sub = (nonFlagArgs[0] || '').toLowerCase()
    if (['test', 't', 'build', 'lint', 'typecheck', 'check', 'vitest', 'jest', 'mocha'].includes(sub)) return true
    if (sub === 'run' && nonFlagArgs[1]) {
      const script = nonFlagArgs[1].toLowerCase()
      if (/^(?:test|vitest|jest|mocha|build|lint|typecheck|check)(?:[:_-]|$)/.test(script)) return true
    }
    if (sub === 'exec' && nonFlagArgs.length > 1) {
      return isTestRunnerTokens(nonFlagArgs.slice(1))
    }
    return false
  }

  if (base === 'npx' || base === 'bunx' || base === 'pnpx') {
    let i = 0
    while (i < args.length && args[i].startsWith('-')) {
      i += args[i] === '-p' || args[i] === '--package' ? 2 : 1
    }
    if (i < args.length) {
      const innerBase = getTokenBasename(args[i])
      if (DIRECT_TEST_RUNNERS.has(innerBase)) return true
    }
    return false
  }

  if (base === 'uv' || base === 'poetry' || base === 'bundle') {
    const subIdx = args.findIndex((a) => !a.startsWith('-'))
    if (subIdx >= 0 && (args[subIdx] === 'run' || args[subIdx] === 'exec')) {
      let i = subIdx + 1
      while (i < args.length && args[i].startsWith('-')) {
        i += ['--with', '--python', '--directory', '--project', '--group', '--extra'].includes(args[i]) ? 2 : 1
      }
      if (i < args.length) {
        return isTestRunnerTokens(args.slice(i))
      }
    }
    return false
  }

  if (['make', 'cmake', 'gradle', 'gradlew', 'mvn', 'dotnet', 'swift', 'mix'].includes(base)) {
    return args.some((a) => /^(?:test|check|build)$/i.test(a))
  }

  return false
}

function isSleepPollingShellBody(body) {
  const b = stripWrappingQuotes(body).trim()
  if (!b) return false
  // 1. Direct single sleep command (optionally with redirections / trailing ; / &)
  if (
    /^(?:exec\s+)?(?:\/[\w./-]+\/)?(?:g?sleep|(?:coreutils|busybox)\s+sleep)\s+(?:\d+(?:\.\d+)?[smhd]?|infinity)(?:\s*(?:[;&|]{1,2}\s*(?:true|:)|[0-9]*>[>&]?[^\s;&|]+))*\s*[;&]?\s*$/i.test(
      b
    )
  ) {
    return true
  }
  const hasSleepCall = /\b(?:g?sleep)\s+(?:\d+(?:\.\d+)?[smhd]?|infinity)\b/i.test(b)
  if (!hasSleepCall) return false
  const hasRealWorkToken =
    /\b(?:sa-worker|sa-fleet|claude|codex|zcode|gemini|mcode|grok|pytest|vitest|jest|mocha|cargo|rustc|go\s+(?:build|test|run)|npm|pnpm|yarn|bun|deno|make|cmake|gradle|mvn|gcc|clang|tsc|eslint|ruff|mypy|python3?|node|ruby|perl|java|git\s+(?:clone|fetch|pull|push|commit|rebase|merge|checkout))\b/i.test(
      b
    )
  if (hasRealWorkToken) return false
  // 2. Shell polling loop (`while ...; do ... sleep <N> ...; done` / `until ...` / `for ...`)
  if (/\b(?:while|until|for)\b[\s\S]*\bdo\b[\s\S]*\b(?:g?sleep)\b/i.test(b)) {
    return true
  }
  // 3. `sleep <N>` chained strictly with trivial status/polling utilities
  if (/^(?:exec\s+)?(?:\/[\w./-]+\/)?(?:g?sleep|(?:coreutils|busybox)\s+sleep)\s+(?:\d+(?:\.\d+)?[smhd]?|infinity)\b/i.test(b)) {
    const segments = b
      .split(/(?:&&|\|\||;|\|)/)
      .map((s) => s.trim())
      .filter(Boolean)
    const trivialPollRe =
      /^(?:exec\s+)?(?:\/[\w./-]+\/)?(?:g?sleep|(?:coreutils|busybox)\s+sleep|echo|printf|date|true|:|ps|ls|stat|tail|head|cat|wc|test|\[|kill\s+-0)\b/i
    if (segments.length > 0 && segments.every((seg) => trivialPollRe.test(seg))) {
      return true
    }
  }
  return false
}

/**
 * Deterministically classify a single process command line into:
 *   - `'sleep'`        : `sleep <N>` / `coreutils sleep` or a shell `-c` sleep polling loop
 *   - `'resident_mcp'` : stdio MCP servers (`memfw-mcp`, `craft-anything-cli mcp`, `rea mcp`,
 *                        `codegraph.js serve --mcp`, `ocr-mcp`, `crossdesk-mcp`, `mcp_server.py`, etc.)
 *   - `'active_work'`  : compilers, git, test runners (`pytest`, `node --test`, `cargo test`, `go test`,
 *                        `vitest`, `jest`, `npm test`), worker CLIs, and real scripts doing work.
 */
export function classifyProcessCommand(command = '') {
  const raw = String(command || '').trim()
  if (!raw) return 'active_work'

  const tokens = unwrapCommandTokens(tokenizeCommand(raw))
  if (tokens.length === 0) return 'active_work'
  const base = getTokenBasename(tokens[0])

  // 1. Direct sleep binaries (`sleep`, `/bin/sleep`, `gsleep`, `coreutils sleep`, `busybox sleep`)
  if (base === 'sleep' || base === 'gsleep') return 'sleep'
  if ((base === 'coreutils' || base === 'busybox') && tokens.length > 1) {
    const sub = String(tokens[1] || '').toLowerCase()
    if (sub === 'sleep' || sub === '--coreutils-prog=sleep') return 'sleep'
  }

  // 2. Shell `-c` wrappers: inspect body for sleep polling, worker CLI, test runner, or MCP launcher
  if (SHELL_BASENAME_RE.test(base)) {
    const body = extractShellDashCBody(raw)
    if (body !== null) {
      if (isSleepPollingShellBody(body)) return 'sleep'
      const bodyTokens = unwrapCommandTokens(tokenizeCommand(body))
      if (bodyTokens.length > 0) {
        const bodyBase = getTokenBasename(bodyTokens[0])
        if (WORKER_CLI_BASENAMES.has(bodyBase) || isWorkerCliCommand(body)) return 'active_work'
        if (isTestRunnerTokens(bodyTokens)) return 'active_work'
        if (BUILD_OR_TOOL_BASENAMES.has(bodyBase)) return 'active_work'
      }
      if (
        KNOWN_RESIDENT_MCP_RE.test(body) ||
        CODEGRAPH_MCP_RE.test(body) ||
        STANDALONE_MCP_FLAG_RE.test(body) ||
        MCP_PATH_RE.test(body)
      ) {
        return 'resident_mcp'
      }
    }
    return 'active_work'
  }

  // 3. Explicit test runners, worker CLIs, and standard build/VCS tools are ALWAYS `active_work`
  //    (even when their arguments mention `mcp` in a test filename or prompt string).
  if (isTestRunnerTokens(tokens)) return 'active_work'
  if (isWorkerCliCommand(raw)) return 'active_work'
  if (BUILD_OR_TOOL_BASENAMES.has(base)) return 'active_work'

  // 4. Resident stdio MCP servers
  if (MCP_EXEC_BASENAME_RE.test(base)) return 'resident_mcp'
  if (tokens.length > 1 && String(tokens[1] || '').toLowerCase() === 'mcp') return 'resident_mcp'
  if (
    KNOWN_RESIDENT_MCP_RE.test(raw) ||
    CODEGRAPH_MCP_RE.test(raw) ||
    STANDALONE_MCP_FLAG_RE.test(raw) ||
    MCP_PATH_RE.test(raw)
  ) {
    return 'resident_mcp'
  }
  if (['node', 'nodejs', 'python', 'python3', 'bun', 'deno', 'npx', 'uvx', 'uv'].includes(base)) {
    for (let i = 1; i < tokens.length; i += 1) {
      const arg = tokens[i]
      if (arg.startsWith('-')) continue
      if (MCP_SCRIPT_ARG_RE.test(arg)) return 'resident_mcp'
      break
    }
  }

  return 'active_work'
}

/**
 * O(N) linear parser for `ps -eo pid=,ppid=,pgid=,time=,command=` output.
 * Safely preserves multi-space command tails without regex backtracking.
 */
export function parsePsProcessEntries(psOutput = '') {
  const entries = []
  const lines = String(psOutput || '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const len = line.length
    let pos = 0
    const skipWs = () => {
      while (pos < len && (line.charCodeAt(pos) === 32 || line.charCodeAt(pos) === 9)) pos += 1
    }
    const readTok = () => {
      skipWs()
      const start = pos
      while (pos < len && line.charCodeAt(pos) !== 32 && line.charCodeAt(pos) !== 9) pos += 1
      return pos > start ? line.slice(start, pos) : ''
    }
    const pid = readTok()
    const ppid = readTok()
    const pgid = readTok()
    const timeStr = readTok()
    if (!pid || !ppid || !pgid || !timeStr) continue
    if (!/^\d+$/.test(pid) || !/^\d+$/.test(ppid) || !/^\d+$/.test(pgid)) continue
    skipWs()
    const command = line.slice(pos).trimEnd()
    entries.push({
      pid,
      ppid,
      pgid,
      timeStr,
      cpuSec: parsePsCpuTimeSec(timeStr),
      command
    })
  }
  return entries
}

/**
 * Pure process-tree analyzer for `probeProcessGroupActivity`.
 * Walks all processes in `rootPid`'s process group and full descendant tree via BFS,
 * classifies each process (`active_work` / `resident_mcp` / `sleep`), promotes shell wrappers
 * whose only children are `sleep` (or `resident_mcp`), and computes clean non-inflated counts.
 */
export function analyzeProcessGroupEntries(entries = [], rootPid = null) {
  const empty = {
    alive: false,
    cpuSec: 0,
    activeCpuSec: 0,
    procCount: 0,
    rawProcCount: 0,
    activeWorkCount: 0,
    residentMcpCount: 0,
    idleSleepCount: 0,
    idleOnlyTree: false
  }
  if (!rootPid || !Array.isArray(entries) || entries.length === 0) return empty

  const target = String(rootPid)
  const procs = []
  const byPid = new Map()
  const childrenByPpid = new Map()

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i]
    if (!raw) continue
    const pid = String(raw.pid ?? '').trim()
    const ppid = String(raw.ppid ?? '').trim()
    const pgid = String(raw.pgid ?? '').trim()
    if (!pid) continue
    const command = String(raw.command ?? raw.cmdStr ?? '')
    const cpuSec =
      typeof raw.cpuSec === 'number' && Number.isFinite(raw.cpuSec)
        ? raw.cpuSec
        : parsePsCpuTimeSec(raw.timeStr ?? raw.time ?? '')
    const norm = { pid, ppid, pgid, command, cpuSec }
    procs.push(norm)
    byPid.set(pid, norm)
    if (!childrenByPpid.has(ppid)) childrenByPpid.set(ppid, [])
    childrenByPpid.get(ppid).push(norm)
  }

  const seenPids = new Set()
  const queue = []
  for (const p of procs) {
    if (p.pid === target || p.pgid === target) {
      if (!seenPids.has(p.pid)) {
        seenPids.add(p.pid)
        queue.push(p)
      }
    }
  }
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]
    for (const ch of childrenByPpid.get(cur.pid) || []) {
      if (!seenPids.has(ch.pid)) {
        seenPids.add(ch.pid)
        queue.push(ch)
      }
    }
  }

  if (queue.length === 0) return empty

  // Pass 1: individual command classification
  const categoryByPid = new Map()
  for (const p of queue) {
    categoryByPid.set(p.pid, classifyProcessCommand(p.command))
  }

  // Pass 2: bottom-up shell wrapper refinement (shells whose ONLY active children are `sleep` or `resident_mcp`)
  let changed = true
  let guard = 0
  while (changed && guard < 16) {
    changed = false
    guard += 1
    for (const p of queue) {
      if (categoryByPid.get(p.pid) !== 'active_work') continue
      if (!isShellExecutable(p.command)) continue
      const treeChildren = (childrenByPpid.get(p.pid) || []).filter((ch) => seenPids.has(ch.pid))
      if (treeChildren.length === 0) continue
      const childCats = treeChildren.map((ch) => categoryByPid.get(ch.pid))
      if (childCats.every((c) => c === 'sleep')) {
        categoryByPid.set(p.pid, 'sleep')
        changed = true
      } else if (p.pid !== target && childCats.every((c) => c === 'resident_mcp')) {
        categoryByPid.set(p.pid, 'resident_mcp')
        changed = true
      } else if (p.pid !== target && childCats.every((c) => c === 'sleep' || c === 'resident_mcp') && childCats.includes('sleep')) {
        categoryByPid.set(p.pid, 'sleep')
        changed = true
      }
    }
  }

  // Pass 3: identify the worker harness spine (root -> launcher wrappers -> single primary worker CLI)
  // so `sa-worker -> claude -p -> (12 MCPs + 3 sleep)` is recognized as having zero real subtask descendants.
  const spinePids = new Set()
  if (seenPids.has(target)) {
    spinePids.add(target)
    const spineQueue = [byPid.get(target)]
    while (spineQueue.length > 0) {
      const cur = spineQueue.shift()
      if (!cur || !isLauncherWrapperCommand(cur.command)) continue
      const directActive = (childrenByPpid.get(cur.pid) || []).filter(
        (ch) => seenPids.has(ch.pid) && categoryByPid.get(ch.pid) === 'active_work'
      )
      for (const ch of directActive) {
        if (spinePids.has(ch.pid)) continue
        if (isLauncherWrapperCommand(ch.command)) {
          spinePids.add(ch.pid)
          spineQueue.push(ch)
        } else if (isWorkerCliCommand(ch.command)) {
          spinePids.add(ch.pid)
        }
      }
    }
  }

  let cpuSec = 0
  let activeCpuSec = 0
  let activeWorkCount = 0
  let residentMcpCount = 0
  let idleSleepCount = 0
  let nonSpineActiveWorkCount = 0
  let meaningfulActiveCount = 0

  for (const p of queue) {
    const cat = categoryByPid.get(p.pid)
    cpuSec += p.cpuSec
    if (cat === 'resident_mcp') {
      residentMcpCount += 1
    } else if (cat === 'sleep') {
      idleSleepCount += 1
    } else {
      activeWorkCount += 1
      activeCpuSec += p.cpuSec
      if (!spinePids.has(p.pid)) nonSpineActiveWorkCount += 1
      if (!isLauncherWrapperCommand(p.command)) meaningfulActiveCount += 1
    }
  }

  const rawProcCount = queue.length
  const alive = rawProcCount > 0
  const procCount = alive ? Math.max(1, meaningfulActiveCount) : 0
  const idleOnlyTree = alive && nonSpineActiveWorkCount === 0 && (idleSleepCount > 0 || residentMcpCount > 0)

  return {
    alive,
    cpuSec: Number(cpuSec.toFixed(3)),
    activeCpuSec: Number(activeCpuSec.toFixed(3)),
    procCount,
    rawProcCount,
    activeWorkCount,
    residentMcpCount,
    idleSleepCount,
    idleOnlyTree
  }
}

/**
 * Lightweight OS liveness probe for a worker process tree (macOS/Linux):
 * walks the full descendant tree via BFS (`ppid` + `pgid`), classifies each process
 * (`active_work` / `resident_mcp` / `sleep`) to avoid inflating `procCount` with resident
 * MCP servers or `sleep` pollers, and checks ONLY this job's own `outputFilePath` and `cwd/.git`.
 */
export async function probeProcessGroupActivity(rootPid, { scratchDir = '', outputFilePath = '', cwd = '' } = {}) {
  void scratchDir
  let breakdown = {
    alive: false,
    cpuSec: 0,
    activeCpuSec: 0,
    procCount: 0,
    rawProcCount: 0,
    activeWorkCount: 0,
    residentMcpCount: 0,
    idleSleepCount: 0,
    idleOnlyTree: false
  }
  if (rootPid && process.platform !== 'win32') {
    try {
      const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,pgid=,time=,command='], { timeout: 2000 })
      const entries = parsePsProcessEntries(stdout)
      breakdown = analyzeProcessGroupEntries(entries, rootPid)
    } catch {
      // fail-open
    }
  }
  let latestMtimeMs = 0
  const statSafe = (p) => {
    if (!p) return
    try {
      const st = fs.statSync(p)
      latestMtimeMs = Math.max(latestMtimeMs, Number(st.mtimeMs || 0))
    } catch {
      // ignore missing file
    }
  }
  if (outputFilePath) statSafe(outputFilePath)
  if (cwd) {
    statSafe(path.join(cwd, '.git', 'index'))
    statSafe(path.join(cwd, '.git', 'HEAD'))
  }
  return { ...breakdown, latestMtimeMs }
}

/**
 * Execute a single Freehand bash command with activity-based idle watchdog, role-adaptive
 * safety ceiling, live dynamic timeout extension, process-group termination on abort/timeout,
 * and scratch log archival for oversized outputs.
 */
export function runFreehandBash({
  command,
  cwd,
  timeoutSec = null,
  idleTimeoutMs = null,
  maxTimeoutMs = null,
  watchdogIntervalMs = 20_000,
  autoExtend = false,
  autoExtendRatio = 0.72,
  autoExtendStepMs = 900_000,
  autoExtendCeilingMs = 0,
  stepIndex = 1,
  turnTag = '',
  memoryFile = '',
  scratchDir = '',
  rosterFile = '',
  recalledMemoriesFile = '',
  activeSkillsFile = '',
  blackboardBriefFile = '',
  parallelL1Count = null,
  memfwVaultRoot = '',
  excludeVendors = [],
  disabledVendors = [],
  targetHost = null,
  signal = null,
  onProgress = null,
  onMetaFile = null,
  registerExtender = null,
  activityProbeImpl = probeProcessGroupActivity,
  spawnImpl = spawn
} = {}) {
  const effectiveCommand = sanitizeFreehandShellCommand(command)
  const workDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir()
  const policy = resolveAdaptiveTimeoutPolicy(effectiveCommand, timeoutSec)
  const effectiveIdleMs = idleTimeoutMs !== null && idleTimeoutMs !== undefined ? Math.max(0, Number(idleTimeoutMs)) : policy.idleSec * 1000
  let effectiveMaxMs = maxTimeoutMs !== null && maxTimeoutMs !== undefined ? Math.max(0, Number(maxTimeoutMs)) : policy.maxSec * 1000

  return new Promise((resolve) => {
    const startedAt = Date.now()
    let lastActivityAt = startedAt
    let deadlineAt = effectiveMaxMs > 0 ? startedAt + effectiveMaxMs : 0
    let stdoutBuf = ''
    let stderrBuf = ''
    let metaBuf = ''
    let lastMetaSize = 0
    let settled = false
    let killedByAbort = false
    let killedByTimeout = false
    let killedByIdle = false
    let lastEmitAt = 0
    let lastCpuSec = -1
    let lastActiveCpuSec = -1
    let lastScratchMtime = 0
    let probeInFlight = false
    let totalStdoutBytes = 0
    let stdoutBytesAtLastTick = 0
    let totalStderrBytes = 0
    let stderrBytesAtLastTick = 0
    let idlePollingStreak = 0
    let resumedStreamStreak = 0
    let idlePollingDetected = false
    let idlePollingWarningEmitted = false
    let autoExtendCount = 0
    let lastAutoExtendAt = 0

    let metaFile = ''
    try {
      const metaBase = scratchDir || os.tmpdir()
      fs.mkdirSync(metaBase, { recursive: true, mode: 0o700 })
      metaFile = path.join(metaBase, `.sa-meta-${stepIndex}-${crypto.randomBytes(3).toString('hex')}.log`)
    } catch {
      metaFile = ''
    }

    const readMetaFileIfGrown = () => {
      if (!metaFile) return false
      try {
        const st = fs.statSync(metaFile)
        if (!st || st.size <= lastMetaSize) return false
        lastMetaSize = st.size
        metaBuf = fs.readFileSync(metaFile, 'utf8')
        if (metaBuf.length > 131072) metaBuf = metaBuf.slice(-131072)
        lastActivityAt = Date.now()
        return true
      } catch {
        return false
      }
    }

    const normalizedExcludeEnv = Array.from(
      new Set(
        (Array.isArray(excludeVendors) ? excludeVendors : [])
          .flatMap((v) => String(v || '').split(/[,;\s]+/))
          .map((v) => v.trim().toLowerCase())
          .filter(Boolean)
      )
    )
    const normalizedDisabledEnv = Array.from(
      new Set(
        (Array.isArray(disabledVendors) ? disabledVendors : [])
          .flatMap((v) => String(v || '').split(/[,;\s]+/))
          .map((v) => v.trim().toLowerCase())
          .filter(Boolean)
      )
    )

    const childEnv = {
      ...process.env,
      PATH: DEFAULT_SHELL_PATH,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      SA_WORKTREE_PATH: workDir,
      SA_MEMORY_FILE: memoryFile,
      SA_SCRATCH_DIR: scratchDir,
      SA_ROSTER_JSON: rosterFile,
      ...(metaFile ? { SA_WORKER_META_FILE: metaFile } : {}),
      ...(recalledMemoriesFile ? { SA_RECALLED_MEMORIES_FILE: recalledMemoriesFile } : {}),
      ...(activeSkillsFile ? { SA_ACTIVE_SKILLS_FILE: activeSkillsFile } : {}),
      ...(blackboardBriefFile ? { SA_BLACKBOARD_BRIEF_FILE: blackboardBriefFile } : {}),
      ...(Number.isFinite(Number(parallelL1Count)) && Number(parallelL1Count) > 1
        ? { SA_PARALLEL_L1_COUNT: String(Math.floor(Number(parallelL1Count))) }
        : {}),
      ...(memfwVaultRoot ? { SA_MEMFW_VAULT: memfwVaultRoot } : {}),
      ...(normalizedExcludeEnv.length > 0 ? { SA_EXCLUDE_VENDORS: normalizedExcludeEnv.join(',') } : {}),
      ...(normalizedDisabledEnv.length > 0 ? { SA_DISABLED_VENDORS: normalizedDisabledEnv.join(',') } : {}),
      SA_TARGET_HOST: String(targetHost || getLocalHostId()),
      SA_CODEXBAR_SNAPSHOT: CODEXBAR_SNAPSHOT_PATH,
      SA_ROUTING_POLICY: ROUTING_POLICY_PATH
    }

    let child
    try {
      child = spawnImpl('/bin/sh', ['-c', effectiveCommand], {
        cwd: workDir,
        env: childEnv,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      return resolve({
        ok: false,
        exitCode: -1,
        output: '',
        error: String(err?.message || err),
        elapsedMs: Date.now() - startedAt
      })
    }

    function terminateTree() {
      const pid = child.pid
      try {
        if (pid && process.platform !== 'win32') process.kill(-pid, 'SIGTERM')
        else child.kill('SIGTERM')
      } catch {
        try { child.kill('SIGTERM') } catch {}
      }
      const hard = setTimeout(() => {
        try {
          if (pid && process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch {
          try { child.kill('SIGKILL') } catch {}
        }
      }, 3000)
      hard.unref?.()
    }

    const onAbort = () => {
      killedByAbort = true
      terminateTree()
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const selectWorkerMetaSource = () => {
      if (!stderrBuf) return metaBuf || ''
      if (!metaBuf) return stderrBuf
      const countLines = (s) => (String(s).match(/\[sa-worker\]/g) || []).length
      const primary = countLines(metaBuf) >= countLines(stderrBuf) ? metaBuf : stderrBuf
      const cliInitLines = String(stderrBuf)
        .split(/\r?\n/)
        .filter((l) => /模型已就绪:/.test(l))
      return cliInitLines.length > 0 ? `${primary}\n${cliInitLines.join('\n')}` : primary
    }

    let lastMetaSig = ''
    let lastProcCount = 1
    let lastRawProcCount = 1
    let lastActiveWorkCount = 1
    let lastResidentMcpCount = 0
    let lastIdleSleepCount = 0
    let lastIdleOnlyTree = false
    const emitProgress = (force = false, watchdogNotice = '') => {
      if (typeof onProgress !== 'function') return
      readMetaFileIfGrown()
      const metaSource = selectWorkerMetaSource()
      const workerMeta = parseSaWorkerMetadata(metaSource)
      const metaSig = workerMeta ? `${workerMeta.agentId || ''}|${workerMeta.modelUsed || ''}|${workerMeta.failoverNote || ''}` : ''
      const metaChanged = Boolean(metaSig && metaSig !== lastMetaSig)
      if (metaChanged) lastMetaSig = metaSig
      const now = Date.now()
      if (!force && !metaChanged && !watchdogNotice && now - lastEmitAt < 650) return
      lastEmitAt = now
      const idleMs = Math.max(0, now - lastActivityAt)
      try {
        const rawLive = stdoutBuf || stderrBuf || metaBuf
        const baseTail = extractProgressTail(rawLive, 4, 320).replace(/^\[sa-worker:progress\]\s*/gm, '')
        const tail = watchdogNotice
          ? (baseTail ? `${baseTail}\n${watchdogNotice}` : watchdogNotice)
          : baseTail
        onProgress({
          tail,
          elapsedMs: now - startedAt,
          idleMs,
          activityState: idleMs >= 90_000 ? 'quiet' : 'active',
          maxSec: deadlineAt > 0 ? Math.round((deadlineAt - startedAt) / 1000) : 0,
          idleSec: Math.round(effectiveIdleMs / 1000),
          procCount: lastProcCount,
          rawProcCount: lastRawProcCount,
          activeWorkCount: lastActiveWorkCount,
          residentMcpCount: lastResidentMcpCount,
          idleSleepCount: lastIdleSleepCount,
          idlePollingDetected,
          cpuSec: lastCpuSec >= 0 ? Number(lastCpuSec.toFixed(2)) : 0,
          workerMeta,
          metaLogPath: metaFile || null
        })
      } catch {
        // ignore
      }
    }

    if (metaFile) {
      if (typeof onMetaFile === 'function') {
        try { onMetaFile(metaFile) } catch {}
      }
      emitProgress(true)
    }

    const metaPollTimer = metaFile
      ? setInterval(() => {
          if (settled) return
          if (readMetaFileIfGrown()) emitProgress(true)
        }, 1500)
      : null
    metaPollTimer?.unref?.()

    if (typeof registerExtender === 'function') {
      registerExtender({
        canAutoExtend: () => !settled && !idlePollingDetected,
        isIdlePolling: () => idlePollingDetected,
        extend: (extraSec = 900, opts = {}) => {
          if (settled) return { ok: false, error: '当前步骤已结束' }
          const force = Boolean(opts && opts.force === true)
          if (idlePollingDetected && !force) {
            return {
              ok: false,
              suppressed: true,
              reason: 'idle_polling_detected',
              idlePollingDetected: true,
              error: `检测到空等轮询（sleep=${lastIdleSleepCount}, 常驻MCP=${lastResidentMcpCount}），已暂停自动顺延`,
              maxSec: deadlineAt > 0 ? Math.round((deadlineAt - startedAt) / 1000) : 0,
              remainingSec: deadlineAt > 0 ? Math.max(0, Math.round((deadlineAt - Date.now()) / 1000)) : 0
            }
          }
          const addSec = Math.max(60, Math.min(3600, Math.round(Number(extraSec) || 900)))
          const now = Date.now()
          if (deadlineAt > 0) {
            deadlineAt = Math.max(deadlineAt, now) + addSec * 1000
            effectiveMaxMs = deadlineAt - startedAt
          }
          lastActivityAt = now
          emitProgress(true)
          return {
            ok: true,
            addedSec: addSec,
            maxSec: deadlineAt > 0 ? Math.round((deadlineAt - startedAt) / 1000) : 0,
            remainingSec: deadlineAt > 0 ? Math.max(0, Math.round((deadlineAt - now) / 1000)) : 0
          }
        }
      })
    }

    const tickMs = Math.max(50, Math.min(30_000, Number(watchdogIntervalMs) || 20_000))
    const effectiveAutoExtendRatio = Math.max(0.1, Math.min(0.98, Number(autoExtendRatio) || 0.72))
    const effectiveAutoExtendStepMs = Math.max(100, Number(autoExtendStepMs) || 900_000)
    const effectiveAutoExtendCeilingMs = Math.max(0, Number(autoExtendCeilingMs) || 0)
    const effectiveAutoExtendCooldownMs = Math.min(60_000, Math.max(tickMs, Math.floor((effectiveMaxMs || tickMs) * 0.25)))

    const watchdogTimer = setInterval(async () => {
      if (settled) return
      const now = Date.now()

      if (deadlineAt > 0 && now >= deadlineAt) {
        killedByTimeout = true
        terminateTree()
        return
      }

      let pendingNotice = ''
      let hasRealProgressThisTick = false

      if (!probeInFlight && typeof activityProbeImpl === 'function') {
        probeInFlight = true
        try {
          const outMatch = String(effectiveCommand || '').match(/--output-file\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
          const rawOutPath = (outMatch?.[1] || outMatch?.[2] || outMatch?.[3] || '').trim()
          const jobOutputFilePath = rawOutPath
            ? rawOutPath.replace(/\$(?:SA_SCRATCH_DIR|\{SA_SCRATCH_DIR\})/g, scratchDir || '')
            : ''
          const probe = await activityProbeImpl(child.pid, {
            scratchDir,
            outputFilePath: jobOutputFilePath,
            cwd: workDir
          })
          if (probe && !settled) {
            if (typeof probe.procCount === 'number' && probe.procCount > 0) {
              lastProcCount = probe.procCount
            }
            if (typeof probe.rawProcCount === 'number' && probe.rawProcCount >= 0) {
              lastRawProcCount = probe.rawProcCount
            } else {
              lastRawProcCount = lastProcCount
            }
            if (typeof probe.activeWorkCount === 'number' && probe.activeWorkCount >= 0) {
              lastActiveWorkCount = probe.activeWorkCount
            } else {
              lastActiveWorkCount = lastProcCount
            }
            if (typeof probe.residentMcpCount === 'number' && probe.residentMcpCount >= 0) {
              lastResidentMcpCount = probe.residentMcpCount
            }
            if (typeof probe.idleSleepCount === 'number' && probe.idleSleepCount >= 0) {
              lastIdleSleepCount = probe.idleSleepCount
            }
            lastIdleOnlyTree = Boolean(probe.idleOnlyTree)

            const stdoutDelta = totalStdoutBytes - stdoutBytesAtLastTick
            const stderrDelta = totalStderrBytes - stderrBytesAtLastTick
            stdoutBytesAtLastTick = totalStdoutBytes
            stderrBytesAtLastTick = totalStderrBytes
            const streamGrewSinceLastTick = stdoutDelta > 0 || stderrDelta > 0

            const prevCpuSec = lastCpuSec
            const curCpuSec = typeof probe.cpuSec === 'number' ? probe.cpuSec : null
            const curActiveCpuSec = typeof probe.activeCpuSec === 'number' ? probe.activeCpuSec : curCpuSec
            const activeCpuDelta =
              lastActiveCpuSec >= 0 && curActiveCpuSec !== null ? Math.max(0, curActiveCpuSec - lastActiveCpuSec) : 0
            const rawCpuMoved = prevCpuSec >= 0 && curCpuSec !== null && Math.abs(curCpuSec - prevCpuSec) > 0.05
            const mtimeMoved =
              lastScratchMtime > 0 && typeof probe.latestMtimeMs === 'number' && probe.latestMtimeMs > lastScratchMtime

            if (curCpuSec !== null) lastCpuSec = curCpuSec
            if (curActiveCpuSec !== null) lastActiveCpuSec = curActiveCpuSec
            if (typeof probe.latestMtimeMs === 'number') lastScratchMtime = Math.max(lastScratchMtime, probe.latestMtimeMs)

            const isIdlePollingTick =
              lastIdleOnlyTree &&
              !mtimeMoved &&
              activeCpuDelta < 0.5 &&
              (lastIdleSleepCount > 0 || (lastResidentMcpCount > 0 && !streamGrewSinceLastTick))

            const genuineActiveWorkResumed =
              mtimeMoved ||
              (!lastIdleOnlyTree && (activeCpuDelta >= 0.5 || rawCpuMoved)) ||
              (lastActiveWorkCount > 1 && activeCpuDelta >= 0.5) ||
              (!isIdlePollingTick && activeCpuDelta >= 0.5)

            if (isIdlePollingTick) {
              resumedStreamStreak = 0
              idlePollingStreak += 1
              if (idlePollingStreak >= 2) {
                idlePollingDetected = true
                if (!idlePollingWarningEmitted) {
                  idlePollingWarningEmitted = true
                  pendingNotice = `[watchdog] 检测到空等轮询（sleep=${lastIdleSleepCount}, 常驻MCP=${lastResidentMcpCount}），暂停自动顺延`
                }
              }
            } else if (genuineActiveWorkResumed) {
              idlePollingStreak = 0
              resumedStreamStreak = 0
              idlePollingDetected = false
              idlePollingWarningEmitted = false
            } else if (idlePollingDetected) {
              if (lastIdleSleepCount === 0 && streamGrewSinceLastTick) {
                resumedStreamStreak += 1
                if (resumedStreamStreak >= 2) {
                  idlePollingDetected = false
                  idlePollingStreak = 0
                  idlePollingWarningEmitted = false
                  resumedStreamStreak = 0
                  lastActivityAt = Date.now()
                  hasRealProgressThisTick = true
                  pendingNotice = '[watchdog] 检测到有效流式输出恢复，恢复自动顺延'
                }
              } else {
                resumedStreamStreak = 0
              }
            } else {
              idlePollingStreak = 0
              resumedStreamStreak = 0
            }

            const cpuMoved = isIdlePollingTick ? false : rawCpuMoved
            const activeStreamProgress = !idlePollingDetected && lastIdleSleepCount === 0 && streamGrewSinceLastTick
            if (cpuMoved || mtimeMoved || activeStreamProgress) {
              lastActivityAt = Date.now()
              hasRealProgressThisTick = true
            }
          }
        } catch {
          // ignore probe error
        } finally {
          probeInFlight = false
        }
      }

      if (settled) return
      const afterProbeNow = Date.now()
      if (
        Boolean(autoExtend) &&
        !idlePollingDetected &&
        deadlineAt > 0 &&
        effectiveMaxMs > 0 &&
        afterProbeNow - startedAt >= effectiveMaxMs * effectiveAutoExtendRatio &&
        afterProbeNow - lastAutoExtendAt >= effectiveAutoExtendCooldownMs &&
        (effectiveAutoExtendCeilingMs <= 0 || effectiveMaxMs < effectiveAutoExtendCeilingMs) &&
        (hasRealProgressThisTick || (!lastIdleOnlyTree && afterProbeNow - lastActivityAt < effectiveIdleMs))
      ) {
        const nextMaxMs =
          effectiveAutoExtendCeilingMs > 0
            ? Math.min(effectiveAutoExtendCeilingMs, effectiveMaxMs + effectiveAutoExtendStepMs)
            : effectiveMaxMs + effectiveAutoExtendStepMs
        if (nextMaxMs > effectiveMaxMs) {
          effectiveMaxMs = nextMaxMs
          deadlineAt = startedAt + effectiveMaxMs
          lastAutoExtendAt = afterProbeNow
          autoExtendCount += 1
          if (!pendingNotice) {
            pendingNotice = `[watchdog] 检测到持续进展，自动顺延上限至 ${Math.round(effectiveMaxMs / 1000)}s`
          }
        }
      }

      const idleMs = Date.now() - lastActivityAt
      if (effectiveIdleMs > 0 && idleMs >= effectiveIdleMs) {
        killedByIdle = true
        terminateTree()
        return
      }
      emitProgress(true, pendingNotice)
    }, tickMs)
    watchdogTimer.unref?.()

    const MAX_BUF = 1024 * 1024
    child.stdout?.on('data', (chunk) => {
      const text = String(chunk || '')
      const meaningfulLen = stripAnsi(text).replace(/\s+/g, '').length
      if (meaningfulLen > 0) totalStdoutBytes += meaningfulLen
      if (!idlePollingDetected) {
        lastActivityAt = Date.now()
      }
      stdoutBuf += text
      if (stdoutBuf.length > MAX_BUF) stdoutBuf = stdoutBuf.slice(-MAX_BUF)
      emitProgress(false)
    })
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk || '')
      const meaningfulLen = stripAnsi(text).replace(/\s+/g, '').length
      if (meaningfulLen > 0) totalStderrBytes += meaningfulLen
      if (!idlePollingDetected) {
        lastActivityAt = Date.now()
      }
      stderrBuf += text
      if (stderrBuf.length > MAX_BUF) stderrBuf = stderrBuf.slice(-MAX_BUF)
      emitProgress(false)
    })

    const finish = (code, errMsg = null) => {
      if (settled) return
      settled = true
      clearInterval(watchdogTimer)
      if (metaPollTimer) clearInterval(metaPollTimer)
      if (signal) signal.removeEventListener('abort', onAbort)

      readMetaFileIfGrown()
      if (metaFile) {
        try { fs.unlinkSync(metaFile) } catch {}
      }

      const cleanOut = stripAnsi(stdoutBuf).trim()
      const metaSource = selectWorkerMetaSource()
      const workerMeta = parseSaWorkerMetadata(metaSource)
      const cleanErr = stripAnsi(stderrBuf)
        .split(/\r?\n/)
        .filter((line) => !line.startsWith('[sa-worker:progress]'))
        .join('\n')
        .trim()
      const combined = cleanOut && cleanErr ? `${cleanOut}\n--- stderr ---\n${cleanErr}` : (cleanOut || cleanErr)
      const elapsedMs = Date.now() - startedAt

      let logPath = null
      let modelOutput = combined
      const isFailureOrTimeout = Boolean(killedByIdle || killedByTimeout || errMsg || (!killedByAbort && code !== 0))
      if (scratchDir && (combined.length > ARCHIVE_LOG_THRESHOLD_CHARS || isFailureOrTimeout)) {
        try {
          fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 })
          const safeTag = String(turnTag || '')
            .replace(/^m_[au]_/, '')
            .replace(/[^a-zA-Z0-9_-]/g, '')
            .slice(-10)
          logPath = path.join(scratchDir, safeTag ? `step-${safeTag}-${stepIndex}.log` : `step-${stepIndex}.log`)
          const cleanMetaFallback = stripAnsi(metaBuf || '').trim()
          const failBanner = killedByIdle
            ? `[watchdog] 无活动看门狗超时（连续 ${Math.round(effectiveIdleMs / 1000)}s 无输出且无进程推进）`
            : killedByTimeout
              ? `[watchdog] 达到安全总上限 (${deadlineAt > 0 ? Math.round((deadlineAt - startedAt) / 1000) : policy.maxSec}s)`
              : errMsg
                ? `[error] ${errMsg}`
                : code !== 0
                  ? `[exit] code=${code}`
                  : ''
          const logPayload = [
            combined,
            cleanMetaFallback && !combined.includes(cleanMetaFallback.slice(0, 80)) ? `--- live meta log ---\n${cleanMetaFallback}` : '',
            failBanner
          ]
            .filter(Boolean)
            .join('\n\n')
          fs.writeFileSync(logPath, `${logPayload || '(empty output)'}\n`, { encoding: 'utf8', mode: 0o600 })
        } catch {
          logPath = null
        }
      }
      if (combined.length > MAX_INLINE_OUTPUT_CHARS) {
        const half = Math.floor(MAX_INLINE_OUTPUT_CHARS / 2) - 80
        modelOutput = `${combined.slice(0, half)}\n\n...[truncated ${combined.length - half * 2} chars${logPath ? `; full log saved to ${logPath}` : ''}]...\n\n${combined.slice(-half)}`
      }

      if (killedByAbort) {
        return resolve({
          ok: false,
          cancelled: true,
          exitCode: code ?? -1,
          output: modelOutput,
          logPath,
          workerMeta,
          idlePollingDetected,
          autoExtensions: autoExtendCount,
          error: '已取消执行',
          elapsedMs
        })
      }
      if (killedByIdle) {
        return resolve({
          ok: false,
          idleTimedOut: true,
          exitCode: code ?? -1,
          output: modelOutput,
          logPath,
          workerMeta,
          idlePollingDetected,
          autoExtensions: autoExtendCount,
          error: `无活动看门狗超时（连续 ${Math.round(effectiveIdleMs / 1000)}s 无输出且无进程推进）`,
          elapsedMs
        })
      }
      if (killedByTimeout) {
        const capSec = deadlineAt > 0 ? Math.round((deadlineAt - startedAt) / 1000) : policy.maxSec
        return resolve({
          ok: false,
          exitCode: code ?? -1,
          output: modelOutput,
          logPath,
          workerMeta,
          idlePollingDetected,
          autoExtensions: autoExtendCount,
          error: `达到安全总上限 (${capSec}s，可在界面点 +15m 续时或增大 timeout_s 重试)`,
          elapsedMs
        })
      }
      if (errMsg) {
        return resolve({
          ok: false,
          exitCode: code ?? -1,
          output: modelOutput,
          logPath,
          workerMeta,
          idlePollingDetected,
          autoExtensions: autoExtendCount,
          error: errMsg,
          elapsedMs
        })
      }
      return resolve({
        ok: code === 0,
        exitCode: code ?? 0,
        output: modelOutput,
        logPath,
        workerMeta,
        idlePollingDetected,
        autoExtensions: autoExtendCount,
        error: code === 0 ? null : (cleanErr.slice(-280) || `exit ${code}`),
        elapsedMs
      })
    }

    child.on('error', (err) => finish(-1, String(err?.message || err)))
    child.on('close', (code) => finish(code))
  })
}
