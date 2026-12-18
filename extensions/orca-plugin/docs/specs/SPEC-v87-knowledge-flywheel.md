# SPEC-v87: Data Flywheel 2.0 × REDtech 3-Layer OKF Knowledge Engine & Promptfoo A/B Regression

## 1. Objective
Fuse the core engineering practices from ByteDance Data Flywheel 2.0 (knowledge compilation, verified admission shield, feedback→eval→re-verify loop) and Xiaohongshu REDtech's Data-Dev Knowledge Engineering (3-layer Ontology / Semantic / Physical model, 4-state adoption + gap drill-down, forward + reverse Git staleness iteration, A/B snapshot regression) into Conductor's Freehand Super-Agent using mature, local-first third-party open-source tools:

1. **`microsoft/markitdown`** (MIT) — multi-format document ingestion (PDF/DOCX/PPTX/XLSX/HTML → Markdown).
2. **`GoogleCloudPlatform/knowledge-compiler`** (Apache-2.0) + **`memfw 0.8.3 okf`** — OKF v0.3 bundle compilation, strict validation (`vault-lint` / `memfw okf lint`), BM25 retrieval (`vault-query`), 3D WebGL graph (`vault-graph`), and candidate-gated staging (`memfw okf import`).
3. **`CodeGraph` + `git`** — physical-layer ground truth (file existence, symbol lineage, reverse staleness detection when referenced repo files change or vanish).
4. **`promptfoo/promptfoo`** (MIT) — local-first Node.js A/B snapshot regression evaluation (`baseline` vs `candidate` on golden + live feedback cases) before promoting FuguNano rules or OKF bundles.
5. **SystemOne Gate 0 (`evaluateContextReadiness`)** — pre-dispatch context & constraint completeness verification (4-state: `PASS | FAIL | INCONCLUSIVE | ERROR`, mapped to REDtech's `adopt | adapt | reject | insufficient`).

## 2. Modular Architecture (Strict Separation, Zero Core Bloat)
All external CLIs sit behind fail-open adapters so core Super-Agent chat and CI never break if an optional tool is absent:

- **`worker/okf-compiler-bridge.mjs`** (~450L):
  - `detectKnowledgeToolchain()` — probes `~/.conductor/tools/okf-venv/bin/{vault-lint,vault-query,vault-graph,markitdown}`, `~/.local/bin/memfw`, `~/.local/bin/codegraph`.
  - `compileProjectOkfBundle({ projectId, projectName, repoPath, docPaths, memfwVaultRoot, playbookPath, outDir })`:
    - Builds an **OKF v0.3** 3-layer directory under `~/.conductor/okf-bundles/<slug>/`:
      - `index.md` (manifest with `type: index`, `okf_version: "0.3"`, `project_id`, `repo_head`, `compiled_at`)
      - `log.md` (newest-first ISO changelog)
      - `ontology/` — L2 concepts, architecture boundaries, pitfalls (from `memfw okf export --okf-version 0.3` + `markitdown` ingested docs)
      - `semantic/` — L1 verified routing/workflow rules & command contracts (from FuguNano `Trusted` rules + repo `package.json`/scripts)
      - `physical/` — L3 ground-truth snapshot (repo `HEAD`, key entry files, `CodeGraph` presence, referenced file hashes)
    - Validates via `vault-lint --strict` (if installed) and `memfw okf validate` / `memfw okf lint` (if installed), with a zero-dependency structural fallback validator.
  - `detectOkfStaleness({ bundleDir, repoPath })` — **REDtech reverse iteration**: compares `physical/repo-manifest.md` + `sources` file references against live repo `git rev-parse HEAD` & `fs.existsSync`, marking affected OKF cards `stale` with exact reasons.
  - `queryThreeLayerKnowledge({ projectId, repoPath, query, bundleDir, memfwHints, maxChars })` — **REDtech 3-way fusion + 4-state adoption**:
    - Parallel L1 (`semantic/` stable+verified cards) + L2 (`vault-query` BM25 or built-in lexical scorer over `ontology/` + `memfwHints`) + L3 (physical file existence & CodeGraph cross-check).
    - Returns `{ adoption: 'adopt' | 'adapt' | 'reject' | 'insufficient', block, citations, staleCards, gaps, counts }`.
  - `stageOkfToMemfwCandidates({ bundleDir, memfwVaultRoot, dryRun })` — **ByteDance verified shield**: runs `memfw okf import <bundleDir> --root <vault> [--apply] --json`, NEVER writes directly to authoritative vault.
  - `launchVaultGraph({ bundleDir, port })` — spawns loopback `vault-graph` (127.0.0.1 only) and returns URL for 3D WebGL inspection.

- **`worker/feedback-regression.mjs`** (~420L):
  - Store: `~/.conductor/eval-feedback-cases.jsonl` (strict schema, deduped by content hash).
  - `captureFeedbackRegressionCase({ kind, gate, expected, title, projectId, input, sourceEventId, note })`:
    - Turns real user approval overrides, thumbs-down corrections, worker failures, or cross-vendor review rejections into reusable EDD/Promptfoo regression cases (`kind: 'harness_gate' | 'routing_rule' | 'context_readiness'`).
  - `listFeedbackRegressionCases({ limit, projectId, kind })` & `deleteFeedbackRegressionCase(id)`.
  - `runAbSnapshotRegression({ baselinePolicy, candidatePolicy, baselinePlaybook, candidatePlaybook, goldenPath, feedbackPath, usePromptfoo })`:
    - **REDtech Slide 32–33 A/B comparison**: evaluates the exact same dataset (`golden + feedback`) under `baseline` vs `candidate` snapshots, computing **Recall**, **Accuracy**, **Regression Count** (previously PASS → now FAIL), and **Fixed Count** (previously FAIL → now PASS).
    - When local `promptfoo` CLI (`~/.conductor/tools/promptfoo/node_modules/.bin/promptfoo`) is available and `usePromptfoo: true`, generates a real ephemeral `promptfooconfig.yaml` + JS provider and invokes `promptfoo eval --output <json>` to verify full third-party Promptfoo compatibility; transparently falls back to deterministic in-process evaluation when `promptfoo` is unavailable (e.g. CI).
    - Returns `{ ok, engine: 'promptfoo' | 'builtin', verdict: 'APPROVE' | 'REGRESSION_BLOCKED' | 'NEUTRAL', baseline, candidate, delta, regressions, fixes, caseCount }`.

- **`worker/decision-harness.mjs` (Gate 0 addition)**:
  - Add `contextReadiness` gate (`off | shadow | enforce`, default `shadow`) + `evaluateContextReadiness({ taskGoal, command, okfContext, repoPath, policy })`:
    - Deterministic pre-checks (stale OKF cards, missing target files) + SystemOne structured `noul` (`context_complete`) & `choice` (`adoption`: `adopt | adapt | reject | insufficient`).
    - In `shadow`: emits `judge.context_readiness` event + advisory warning. In `enforce`: if `FAIL` / `insufficient`, blocks blind dispatch or prompts for gap drill-down.

## 3. RPC & Frontend Integration
- **Worker RPCs (`worker/main.mjs`)**:
  - `supervisor.knowledgeStatus({ projectId, repoPath })` — returns toolchain availability, OKF bundle status, staleness check, feedback case count.
  - `supervisor.compileProjectOkf({ projectId, projectName, repoPath, docPaths })` — compiles 3-layer OKF v0.3 bundle + runs `vault-lint` + `memfw okf validate`.
  - `supervisor.stageOkfCandidates({ projectId })` — stages compiled OKF bundle into `memfw` `_candidates/remember/` (human-verified shield).
  - `supervisor.captureFeedbackCase({ ... })` — 1-click capture from ChatPane / Event row into `eval-feedback-cases.jsonl`.
  - `supervisor.runAbRegression({ ruleId?, candidatePolicy?, usePromptfoo? })` — runs Baseline vs Candidate A/B regression before promoting a FuguNano rule or policy change.
- **Super-Agent Dispatch Chain (`worker/supervisor-chat.mjs` + `worker/chat-routing-helpers.mjs`)**:
  - Inject deterministic L1+L2+L3 OKF context (`queryThreeLayerKnowledge`) alongside `project-briefs` when dispatching workers, annotating stale cards and physical verification status.
  - Run Gate 0 `evaluateContextReadiness` (`shadow` by default) and emit `judge.context_readiness` into the Event Store.
- **Frontend Cockpit (`editor/src/components/RightRail.tsx` + `ChatPane.tsx` + `ComposerDock.tsx`)**:
  - Inside `RightRail` → `决策模型 · FuguNano` sub-view:
    - Add **OKF 三层知识引擎卡** (toolchain badges `markitdown / OKF / memfw / promptfoo`, bundle status & stale badge, 1-click **`编译 OKF`** & **`送审 memfw`** buttons).
    - Add **`A/B 复验`** trigger next to FuguNano Candidate rules (`晋升 + memfw`) + inline 4+1 gate toggle (`资料完备` Gate 0).
  - Inside `ChatPane`: add subtle **`沉淀回归用例`** button on assistant messages (alongside `复制 / 存入 memfw / 从头重跑`) to turn any real failure/correction into a feedback regression test in 1 click!

## 4. Acceptance Criteria (TDD + EDD)
1. Unit tests (`okf-compiler-bridge.test.mjs`, `feedback-regression.test.mjs`, updated `decision-harness.test.mjs`) pass with zero network calls and zero flaky timers.
2. Live run on `Conductor-dev` compiles a real OKF v0.3 bundle verified by **both** `GoogleCloudPlatform/knowledge-compiler`'s `vault-lint` AND `memfw 0.8.3`'s `memfw okf validate` + `memfw okf lint`, plus live `vault-query` BM25 search and live `promptfoo eval` A/B regression run!
3. Full suite `TMPDIR=/tmp npm test` + `npm run validate:all` green; Ego-lite dark/light visual check clean; hot-installed in Orca (`local.conductor 6.0.0 running`); PR merged & public repo Ubuntu CI green.
