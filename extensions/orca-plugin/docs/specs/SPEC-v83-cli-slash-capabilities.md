# SPEC-v83-cli-slash-capabilities — Multi-Vendor CLI Capability & Slash-Command Unification

- **Status**: Normative (Conductor v8.3)
- **Branch**: `feat/v83-sdd-tdd-edd-modular`
- **Owner Scope**:
  - `extensions/orca-plugin/worker/cli-slash-adapter.mjs` (NEW)
  - `extensions/orca-plugin/tests/v83-cli-slash-adapter.test.mjs` (NEW TDD contract suite)
- **Aligned With (READ-ONLY — DO NOT MODIFY)**:
  - `extensions/orca-plugin/worker/headless-runner.mjs` (`CLI_CAPABILITIES`, `buildHeadlessCommandSpec`, `expandSlashCommandPrompt`)
  - `extensions/orca-plugin/worker/super-agent.mjs` (`SUPER_AGENT_ROSTER`)

---

## 1. Problem Statement & Architectural Layering

Conductor orchestrates 15 roster agents across 9+ distinct vendor CLIs (`claude`, `codex`, `zcode`, `mcode`, `omp`, `qwen`, `pi`, `dsh`, `opencode`, plus `grok`, `kimi`, `mimo`, `agy`, `cursor`, and `manus-research`). While `headless-runner.mjs` already provides low-level process spawn specs and filesystem template expansion (`expandSlashCommandPrompt`), there is no unified, declarative, shell-safe adapter that:

1. Declares canonical engineering slash commands (`/review`, `/plan`, `/compact`, `/status`, `/test`, `/security`, `/explain`, `/diff`, `/fix`).
2. Honestly models each vendor CLI's capabilities in headless vs interactive modes (`native_slash` vs `prompt_emulated` vs `unsupported`), subagent concurrency, and headless availability.
3. Compiles a slash invocation into either a safe native argv array (`cliArgs`) or a deterministic structured `promptDirective` with recommended `role` and `execMode` (`plan` vs `build`), or fails closed (`unsupported`) with ranked `fallbackVendors`.
4. Selects the best available vendor from a live quota-aware `roster` and exports a clean serializable capability matrix for UI and diagnostics.

**Layering Invariant**: `cli-slash-adapter.mjs` is a **100% pure, stateless, zero-I/O** module. It does NOT spawn processes, read the filesystem, or modify `headless-runner.mjs`.

---

## 2. Canonical Slash-Command Catalog (`SLASH_COMMAND_CATALOG`)

Frozen map keyed by canonical command name (with leading `/`, e.g. `'/review'`):

| Command | `recommendedRole` | `recommendedExecMode` | `mutating` | Purpose |
|---|---|---|---|---|
| `/review` | `'review'` | `'plan'` | `false` | Independent code/diff review for correctness, regressions, and edge cases |
| `/plan` | `'architect'` | `'plan'` | `false` | Read-only implementation architecture & step-by-step plan |
| `/compact` | `'research'` | `'plan'` | `false` | Context compaction / durable handoff summary |
| `/status` | `'research'` | `'plan'` | `false` | Read-only workspace, git, and task status inspection |
| `/test` | `'implement'` | `'build'` | `true` | Run/write tests and report verbatim pass/fail evidence |
| `/security` | `'review'` | `'plan'` | `false` | Read-only security audit (auth, injection, secret leaks, boundaries) |
| `/explain` | `'research'` | `'plan'` | `false` | Read-only explanation of symbols, call paths, and behavior |
| `/diff` | `'review'` | `'plan'` | `false` | Read-only diff summary and risk analysis |
| `/fix` | `'debug'` | `'build'` | `true` | Root-cause diagnosis, minimal code fix, and verification |

Each entry MUST expose at minimum:
```ts
interface SlashCommandSpec {
  command: string                  // e.g. '/review'
  name: string                     // e.g. 'review'
  recommendedRole: 'architect' | 'implement' | 'review' | 'research' | 'debug'
  recommendedExecMode: 'plan' | 'build'
  mutating: boolean
  description: string
  directiveHeader: string          // deterministic structured prompt instruction
}
```

---

## 3. Vendor Capability Profiles (`VENDOR_CAPABILITY_PROFILES`)

Must align 100% with real Conductor `SUPER_AGENT_ROSTER` IDs (`super-agent.mjs`) and `CLI_CAPABILITIES` (`headless-runner.mjs`). Every required vendor MUST be resolvable by canonical `vendor`, `agentId`, and `orcaAgent`/CLI alias:

| Canonical Key / Agent ID | Vendor | CLI / `orcaAgent` | `supportsHeadless` | `supportsSubagents` | `maxParallelSubagents` | Headless Slash Mode |
|---|---|---|---|---|---|---|
| `claude` | `anthropic` | `claude` | `true` | `true` | `4` | `native_slash` for `/compact`, `/review`, `/plan`, `/security` (or Claude-supported native set); `prompt_emulated` for remaining catalog commands |
| `codex` | `openai` | `codex` | `true` | `true` | `4` | `prompt_emulated` in `codex exec` headless mode (native TUI slash commands are not interactive in `exec`; `/compact` supported via native token budget or emulated) |
| `glm-53` (`zcode`) | `zhipu` | `zcode` | `true` | `false` | `1` | `prompt_emulated` across catalog (`--mode yolo` + `--disallowed-tools Edit Write` for `plan`) |
| `minimax-m3` (`minimax`) | `minimax` | `minimax-code` (`mcode`) | `true` | `false` | `1` | `prompt_emulated` across catalog (`mcode exec`) |
| `doubao-21` (`omp`) | `bytedance` | `omp` | `true` | `false` | `1` | `prompt_emulated` across catalog (`omp -p`) |
| `qwen-code` (`qwen`) | `alibaba` | `qwen-code` (`qwen`) | `true` | `false` | `1` | `prompt_emulated` across catalog (`qwen -p --yolo`) |
| `step-5` (`pi`) | `stepfun` | `pi` | `true` | `false` | `1` | `prompt_emulated` across catalog (`pi -p --no-session`) |
| `dsh` | `deepseek` | `dsh` | `true` | `true` | `3` | `prompt_emulated` across catalog (`dsh headless --json`) |
| `local-qwen` (`opencode`) | `local` | `opencode` | `true` | `false` | `1` | `prompt_emulated` for read-only/fast commands; `/compact` or heavy commands either emulated or noted as local-budget constrained |
| `cursor` (non-headless native) | `cursor` | `cursor` | `false` | `false` | `0` | **`unsupported` when `headless === true`** (no `buildHeadlessCommandSpec` case in `headless-runner.mjs`); MUST return `fallbackVendors` |

Optional additional roster entries (`grok`, `kimi-k31`, `mimo-code`, `antigravity`, `manus-research`) may also be included using identical schema (`manus-research` has `supportsHeadless: false` for repo code slash commands because `cloudOnly: true`).

### Profile Schema
```ts
interface VendorCapabilityProfile {
  id: string                             // canonical profile key (e.g. 'claude', 'glm-53', 'local-qwen')
  vendor: string                         // e.g. 'anthropic', 'openai', 'zhipu', 'minimax', 'bytedance', 'alibaba', 'stepfun', 'deepseek', 'local', 'cursor'
  aliases: string[]                      // accepted agentId / orcaAgent / cli names
  cliBin: string | null                  // e.g. 'claude', 'codex', 'zcode', 'mcode', 'omp', 'qwen', 'pi', 'dsh', 'opencode'
  supportsHeadless: boolean
  supportsSubagents: boolean
  maxParallelSubagents: number
  nativeSlashCommands: string[]          // canonical '/cmd' list supported natively in headless mode
  promptEmulatedSlashCommands: string[]  // canonical '/cmd' list compiled via structured promptDirective
  unsupportedSlashCommands: string[]     // canonical '/cmd' list explicitly unsupported
  notes: string
}
```

### Disjointness Invariant
- **INV-CLI-1 (Partition Disjointness)**: For every profile in `VENDOR_CAPABILITY_PROFILES`, `nativeSlashCommands`, `promptEmulatedSlashCommands`, and `unsupportedSlashCommands` MUST be pairwise disjoint sets of canonical `/cmd` names.

---

## 4. Exported Function Contracts

### 4.1 `parseSlashInput(text)`
Safely parses raw user input for a leading slash command.

- **Return schema**:
  ```ts
  {
    isSlash: boolean,
    command: string | null,     // normalized lowercase '/<name>' or null
    args: string,               // trimmed argument text (control/NUL chars stripped)
    raw: string,
    rejectedReason?: string     // populated when input starts with '/' but fails security validation
  }
  ```
- **Security Invariants (Fail-Closed on Command Injection)**:
  - **INV-CLI-2**: Command token MUST match `/^\/([a-zA-Z][a-zA-Z0-9_-]{0,31})$/` (after splitting on first whitespace).
  - Any command name containing shell metacharacters (`;`, `|`, `&`, `$`, `` ` ``, `(`, `)`, `<`, `>`, `\`, `/`, `'`, `"`, `*`, `?`, `\n`, `\r`, `\0`) or path traversal (`..`) MUST be rejected (`isSlash: false, command: null, rejectedReason: 'invalid_command_syntax'`).
  - `args` MUST strip NUL bytes (`\0`) and ASCII C0 control characters (except `\n`, `\t`), and NEVER be interpolated into a shell command string.

### 4.2 `resolveVendorSlashDispatch({ agentId, vendor, slashCommand, args = '', headless = true })`
Resolves how a given vendor/agent executes a slash command in the requested execution mode.

- **Input normalization**:
  - Accepts `slashCommand` with or without leading `/` (or full `'/review src/foo.mjs'` string via `parseSlashInput`); rejects malformed command names (`ok: false, mode: 'unsupported', reason: 'invalid_slash_command'`).
  - Resolves vendor profile by `agentId` first, then `vendor` (case-insensitive alias matching across `SUPER_AGENT_ROSTER` IDs, vendor names, and `orcaAgent` CLI names).
- **Return schema**:
  ```ts
  {
    ok: boolean,
    mode: 'native_slash' | 'prompt_emulated' | 'unsupported',
    command: string | null,
    vendor: string | null,
    agentId: string | null,
    cliArgs: string[],                 // safe argv array (NEVER a shell string); empty when prompt_emulated-only or unsupported
    promptDirective: string | null,    // deterministic structured prompt when prompt_emulated (or null)
    recommendedRole: string | null,
    recommendedExecMode: 'plan' | 'build' | null,
    reason: string,
    fallbackVendors: string[]          // ranked fallback vendor/agent IDs capable of executing the command
  }
  ```
- **Mode & Failure Semantics**:
  - **Unknown vendor or unknown slash command**: **Fail-closed** -> `ok: false, mode: 'unsupported'`, non-empty `reason`, and `fallbackVendors` populated for known commands.
  - **`headless === true && !profile.supportsHeadless`**: **Fail-closed** -> `ok: false, mode: 'unsupported'`, `reason` explicitly states lack of headless CLI support (never silently falls back or spawns broken command), `fallbackVendors` lists headless-capable vendors supporting that command.
  - **`native_slash`**: `ok: true`, `cliArgs` contains safe argv elements (zero shell concatenation; user `args` sanitized and passed as a distinct argument or structured payload, never via `sh -c`), `recommendedRole` & `recommendedExecMode` populated from `SLASH_COMMAND_CATALOG`.
  - **`prompt_emulated`**: `ok: true`, `promptDirective` is a deterministic, self-contained structured instruction block incorporating `command`, `recommendedExecMode` (explicit read-only guardrail when `'plan'`), and sanitized user `args` (delimited clearly so user text cannot forge protocol headers).

### 4.3 `selectBestVendorForSlash({ slashCommand, roster = [], headless = true, excludeVendors = [] })`
Selects the highest-capability available vendor from a live Conductor `roster`.

- **Filtering Rules (Fail-Closed on Availability & Quota)**:
  - Exclude entries where `!entry.available || entry.depleted`.
  - Exclude entries where `entry.remainingPct !== null && entry.remainingPct !== undefined && Number(entry.remainingPct) <= 0`.
  - Exclude entries whose `vendor`, `id`, or `orcaAgent` matches `excludeVendors` (case-insensitive).
  - Resolve each remaining entry via `resolveVendorSlashDispatch({ agentId: entry.id, vendor: entry.vendor, slashCommand, headless })`; discard entries with `!res.ok` (`mode === 'unsupported'`).
- **Deterministic Ranking Order**:
  1. Dispatch mode tier: `native_slash` (rank 2) > `prompt_emulated` (rank 1).
  2. Role match: roster entry declares `recommendedRole` in `entry.roles`.
  3. Subagent capability tie-break (higher `supportsSubagents` / `maxParallelSubagents` when command is `/plan`, `/review`, or `/security`).
  4. Remaining quota headroom (`remainingPct`, treating `null`/`undefined` local free models neutrally).
- **Return schema**: `{ ok: boolean, selected: { agentId, vendor, mode, dispatch } | null, candidates: Array<{ agentId, vendor, mode, remainingPct }>, reason: string }`.

### 4.4 `buildCapabilityMatrix(roster = [])`
Returns a clean, JSON-serializable capability matrix for Workbench UI and CLI diagnostics:
```ts
{
  commands: string[],                  // canonical SLASH_COMMAND_CATALOG keys
  vendors: Array<{
    id: string,
    vendor: string,
    cliBin: string | null,
    available: boolean | null,         // hydrated from roster when provided, else null
    remainingPct: number | null,
    supportsHeadless: boolean,
    supportsSubagents: boolean,
    maxParallelSubagents: number,
    slashSupport: Record<string, 'native_slash' | 'prompt_emulated' | 'unsupported'>,
    notes: string
  }>
}
```
- **INV-CLI-3 (JSON Serializability)**: `JSON.parse(JSON.stringify(buildCapabilityMatrix(roster)))` MUST deep-equal the original output (no `Set`, `Map`, functions, or circular refs).

---

## 5. Failure Modes Summary

| Scenario | Policy | Expected Result |
|---|---|---|
| Shell metacharacter in command (`/review;rm -rf /`, `/plan$(id)`, `/../etc`) | **Fail-closed** | `parseSlashInput` returns `isSlash: false, command: null, rejectedReason`; `resolveVendorSlashDispatch` returns `ok: false, mode: 'unsupported'`. |
| Non-headless vendor (`cursor`) invoked with `headless: true` | **Fail-closed** | `ok: false, mode: 'unsupported'`, clear `reason`, non-empty `fallbackVendors`. |
| Unknown vendor or unknown command (`/nonexistent`) | **Fail-closed** | `ok: false, mode: 'unsupported'`, empty `cliArgs`, `promptDirective: null`. |
| All roster entries depleted / `remainingPct <= 0` / excluded | **Fail-closed** | `selectBestVendorForSlash` returns `ok: false, selected: null, candidates: [], reason`. |
| Empty or non-slash text (`"fix the login bug"`) | **Fail-open** | `parseSlashInput` returns `{ isSlash: false, command: null, args: '', raw }`. |

---

## 6. SDD / TDD / AIDD / EDD Verification Matrix

| Pillar | Verification Artifact / Command | Pass Condition | Auditor Check |
|---|---|---|---|
| **SDD** | `docs/specs/SPEC-v83-cli-slash-capabilities.md` | All 6 exports (`SLASH_COMMAND_CATALOG`, `VENDOR_CAPABILITY_PROFILES`, `parseSlashInput`, `resolveVendorSlashDispatch`, `selectBestVendorForSlash`, `buildCapabilityMatrix`), all 9 required vendors, and all 9 canonical slash commands match implementation 1:1. | `qa-auditor` verifies vendor IDs against `super-agent.mjs` and `headless-runner.mjs`. |
| **TDD** | `TMPDIR=/tmp node --test extensions/orca-plugin/tests/v83-cli-slash-adapter.test.mjs` | Tests written red-first; covers injection rejection, all 3 dispatch modes (`native_slash`, `prompt_emulated`, `unsupported`), non-headless fail-closed + `fallbackVendors`, quota/exclusion vendor selection, and JSON-serializable matrix. | 100% pass, 0 skipped. |
| **AIDD** | `TMPDIR=/tmp npm test && npm run validate:all` | Zero regressions in existing `headless-runner.test.mjs`, `super-agent.test.mjs`, or `supervisor-chat.test.mjs`; zero unintended edits to `headless-runner.mjs` or `supervisor-chat.mjs`. | All checks exit 0. |
| **EDD** | Deterministic safety & capability coverage audit | 100% of `SLASH_COMMAND_CATALOG` commands map deterministically across all 9 required vendors with zero `undefined` modes, zero shell metacharacter leaks, and zero PII/secrets. | Verified via `buildCapabilityMatrix()` assertions and PII grep = 0 hits. |
