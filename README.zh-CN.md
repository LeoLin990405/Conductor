<div align="center">

# Conductor

**面向 [Orca Desktop](https://github.com/stablyai/orca) 的事件驱动、验证工程化 Super-Agent 插件套件**

零运行时 npm 依赖 · 纯 Node.js ESM · 4 个原生 Orca 插件 · **Pure Dispatcher v2**（6 原语零 Shell `board`/`memory` 与结构化 `dispatch_worker`/`dispatch_fleet`） · **统一决策平面与三层热启动 FuguNano**（`decideDispatch` 统一内核 + 5 角色 `warmstart-v1` 实测题库 + 外挂 JSONL 基准导入 + 热路径 ECE `calibrationTemperatures`） · 前后端全模块化架构（88 个强类型 RPC） · AlphaCN 风格发送前提示词补全与确认后全程自动推进 · 实时运行日志与轨迹流 · 跨 Worktree 共享会话黑板与 AOCI/CodeGraph 适配 · Jev 成本-效果前沿 `model@effort` 预算路由 · 四层独立验证工程（`sa-verify` + `DET-01..13`） · Sigma 延迟记忆门控 · `memfw` 实时记忆闭环。

[**English**](README.md) · **简体中文**

<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License"></a>
<a href="https://github.com/LeoLin990405/Conductor/releases/tag/v12.7.0"><img src="https://img.shields.io/badge/release-v12.7.0-2563EB?style=flat-square" alt="v12.7.0"></a>
<a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-20%2B_(zero_runtime_deps)-10B981?style=flat-square" alt="Node 20+"></a>
<a href="#包含的-orca-插件"><img src="https://img.shields.io/badge/orca_plugins-4-8B5CF6?style=flat-square" alt="4 Orca plugins"></a>
<a href="#1-四层独立验证工程v103"><img src="https://img.shields.io/badge/sa--verify-4_layers_(L1--L4)-0EA5E9?style=flat-square" alt="sa-verify 4 layers"></a>

</div>

*(早期 v1 Python/FastAPI/Web/Desktop 架构只读归档于 git tag `archive/legacy-v1-python`。)*

---

## 整体架构

```text
用户指令 / Slash 命令（/plan /review /security /probe）
        │
        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Super-Agent 纯调度主管 Pure Dispatcher v2（事件驱动异步唤醒 · 自动推进） │
│   ├─ 结构化原语（v12.0–v12.5）──► dispatch_worker / dispatch_batch /     │
│   │   dispatch_pipeline（多波次自动推进）/ fleet / 进程内 board & memory │
│   ├─ Prompt Refiner（v11.0）──► 发送前提示词补全卡 + 零预设个人偏好       │
│   ├─ 共享会话黑板 + 跨线程事件索引 + AOCI/CodeGraph ──► L2/L1/L0 注入    │
│   ├─ 前缀账本（v12.1）+ Sigma 延迟记忆门控 ──► 保住 Prompt Cache 命中    │
│   ├─ 安全防线（v12.1）+ HCP 三层 Harness + 逐 Worker 技能/MCP 授权       │
│   └─ 统一决策平面与三层热启动 FuguNano（v12.6–v12.7）                     │
│         ├─ decideDispatch 统一内核：P1 人工锁定 trusted 规则硬优先        │
│         ├─ 三层证据权重：真实(1.0x) > 热启动实测(0.6x) > 公开榜单(0.25x)  │
│         ├─ Model Radar + 空闲评测场 + 5 角色热启动题库（sa-models）      │
│         ├─ Jev 四维效用预算路由 + 热路径 ECE 温度校准                     │
│         └─ 贝叶斯+UCB 跨厂配对飞轮 + Softmax 前屏蔽异常/冷却节点          │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ 结构化派发（sa-worker / sa-fleet）       │ MoL 隐藏交接摘要
                ▼（Barrier 栅栏 / 多波次队列 / L1×L2 扇出） ▼（仅切阶段/切模型注入）
   隔离 Worktree 执行 Worker                 跨厂商独立复核 Worker
   （Codex / Claude / Step-5 / GLM-5.3 /     （实现厂商 ≠ 复核厂商）
     MiniMax-M4 / Qwen / 本地 Qwen）
                │
                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  独立四层验证工程（bin/sa-verify，v10.3+）                              │
│   L1 范围与测试防篡改守卫        L2 隔离确定性预言机（自动隔离 PYTHONPATH）│
│   L3 红绿差分证明（Red-Green）   L4 轨迹确定性审计（DET-01..13）        │
│   └─ 输出带 receiptSha256 的防篡改验证回执 + 反熵扫描（bin/sa-entropy）  │
└─────────────────────────────────────────────────────────────────────────┘
                │
                ▼
   memfw 实时记忆确认卡（人工勾选落库）与冷仓按需 Skill Hub
```

---

## 包含的 Orca 插件

| 插件标识 | 路径 | 职责 |
|---|---|---|
| `local.conductor` | [`extensions/orca-plugin`](extensions/orca-plugin) | **Super-Agent 编排主管**：事件驱动异步唤醒（支持入口确认自动推进、多波次流水线 `dispatch_pipeline`、批量栅栏唤醒 Barrier、L1×L2 多 Agent 子代理扇出与逐 Worker 技能/MCP 授权）；统一决策平面（`decideDispatch`）+ Model Radar 模型雷达与空闲评测场 + 三层热启动 FuguNano（5 角色 `warmstart-v1` + 外挂 JSONL 导入 + 热路径 ECE 温度校准）；AlphaCN 风格提示词补全、跨 Worktree 共享会话黑板 + 跨线程事件索引（`sa-events`）+ AOCI/CodeGraph、SHA-256 前缀账本、零依赖安全防线、四层独立验证工程（`sa-verify` + `DET-01..13` + `sa-entropy`）、实时 Worker Live Computer、`memfw` 实时记忆确认卡、冷仓 Skill Hub、多厂商静默 CLI 派发（`sa-worker`）、可配置 SSH/Ego-lite 机队调度（`sa-fleet`）与自动调度器。 |
| `local.agent-toolkit` | [`extensions/orca-toolkit`](extensions/orca-toolkit) | **Agent 工具箱**：安全 CLI 自动升级（忙会话保护）、记忆与项目中心检索、候选记忆审核，以及 Ego-lite / CrossDesk 跨机浏览器调度。 |
| `local.codexbar-status` | [`extensions/orca-codexbar-status`](extensions/orca-codexbar-status) | **CodexBar 状态栏**：在 Orca 状态栏实时展示多厂商额度遥测（由零外部依赖的 [`scripts/codexbar_snapshot.py`](scripts/codexbar_snapshot.py) 驱动）。 |
| `local.workspace-views` | [`extensions/orca-workspace-views`](extensions/orca-workspace-views) | **工作区视图**：原生左侧边栏一键专注视图（经 `project.setHidden` 隐藏而不打断运行中的 Agent）、可折叠色标项目分组、活跃 Agent 与 git-dirty 过滤、Worktree 快捷跳转与空闲自动整理。 |

---

## 核心能力（`v10.3` → `v12.7`）

### 1. 四层独立验证工程（`v10.3` → `v11.0`）
通过 [`worker/verification/`](extensions/orca-plugin/worker/verification) 与可执行 CLI [`bin/sa-verify`](extensions/orca-plugin/bin/sa-verify) 彻底解耦“实现者”与“验证者”，输出带 `receiptSha256` 的防篡改回执：

- **L1 范围与测试防篡改守卫**（[`contract.mjs`](extensions/orca-plugin/worker/verification/contract.mjs)）：校验 `allowedPaths` / `protectedPaths`，拦截新增 `skip` / `xfail` / `.only` / `assert True` 与删断言行为，同时区分并放行合法移除旧 `@pytest.mark.xfail`。
- **L2 隔离确定性预言机**（[`runner.mjs`](extensions/orca-plugin/worker/verification/runner.mjs)）：在独立临时 `HOME` / `TMPDIR` 沙箱内运行冻结验收命令，清除 `MEMFW_HOME` / `SA_MEMFW_VAULT` 保护真实记忆库，并自动将当前 worktree 的 `src/` 与 `packages/*/src` 前置到 `PYTHONPATH`，杜绝可编辑 venv 跨 worktree 污染。
- **L3 红绿差分证明（Red-Green）**（[`runner.mjs`](extensions/orca-plugin/worker/verification/runner.mjs)）：在临时 detached worktree 检出 `baseRef`，仅覆盖改动测试文件验证旧代码必 **红（FAIL）**、新代码必 **绿（PASS）**，杜绝空心恒绿测试。
- **L4 轨迹确定性审计（`DET-01..13`）**（[`eval-regression.mjs`](extensions/orca-plugin/worker/decision/eval-regression.mjs)、[`det-rules.mjs`](extensions/orca-plugin/worker/decision/det-rules.mjs)）：自动检测 Shell 提示注入（`DET-05`）、重复事件（`DET-06`）、跨域 UI 技能误召回（`DET-07`）、只读唤醒越权建构（`DET-08`）、故障切换字段错位或越权切入禁用厂商（`DET-09`）、调度器遥测缺字段（`DET-10`）、未闭合回合或排队等待锁被误判 `job.stalled` 误杀（`DET-11`）、`shadow` 观察态误发阻塞确认卡或并行 `--mode build` 未隔离 worktree（`DET-12`），以及安全策略穿透或高频前缀缓存抖动（`DET-13`）。

```bash
extensions/orca-plugin/bin/sa-verify \
  --cwd /path/to/repo --base main --head HEAD \
  --cmd "lint::ruff check src tests" \
  --cmd "test::pytest -q tests/test_feature.py" \
  --red-green-test tests/test_feature.py \
  --red-green-cmd "pytest -q tests/test_feature.py" \
  --out /tmp/verification-receipt.json --json
```

### 2. Jev 成本-效果前沿智能预算路由（`v10.4`）
实现于 [`worker/decision/budget-router.mjs`](extensions/orca-plugin/worker/decision/budget-router.mjs)：

- **`model@effort` 联合动作臂**：按任务真实语义难度（而非输入字符长度）联合评估模型与思考预算，并遵循各 CLI 真实档位约束（如 `glm-53` 仅 `low|high`、`claude` 自动区分 `sonnet` 与 `opus`）。
- **四维效用权重与 Softmax 前异常屏蔽**：推理期按 `w = (质量, 成本, 延迟, 稳定性)` 即时切换策略——`economy`（27/47/16/10）、`balanced`（48/22/16/14）、`quality`（72/4/20/4）或自定义权重；耗尽/冷却节点在 Softmax 前直接屏蔽，剩余健康候选条件概率干净重归一化。
- **会话级状态锁定（`session-sticky`）**：同一工单同阶段多轮 / `async_wakeup` 期间锁定首轮选定的 `model@effort` 以保住 Prompt Cache 与工具协议一致；遇到显式点名、跨厂商 `review`、并行 `/swarm` 扇出或上游冷却故障时自动让权。
- **低置信度升档与零训练 `memfw` 飞轮**：使用臂数无关的归一化熵置信度对高不确定性非平凡任务自动升档（绝不为简单杂活浪费旗舰）；通过 `sa-verify` 或复核的旗舰/升档任务自动提炼为 `requiresUserConfirm: true` 的 `memfw` 经验草稿，供后续低成本主力复用。

### 3. Sigma 延迟记忆门控、MoL 隐藏交接与 HCP 仓库 Harness（`v10.5`）
- **延迟记忆读取门控**（[`harness-profile.mjs`](extensions/orca-plugin/worker/knowledge/harness-profile.mjs)）：开启 `delayed` 模式后，新鲜未压缩短对话跳过重型 `memfw` 召回，显式提及历史线索时走 `fast` 档，**首次触发上下文压缩（`compactFreehandLoopMessages`）或跨会话续聊时自动升级为 `deep`（`balanced`/`accurate` + 1-hop SAG）**。
- **跨模型隐藏交接摘要**（[`chat-routing-helpers.mjs`](extensions/orca-plugin/worker/orchestrator/chat-routing-helpers.mjs)）：在 `thread.hiddenHandoffs` 维护脱敏结构化内部交接记录（上限 6 条），**仅在切阶段（`implement → review`）或故障切模型时注入**，同模型续跑不插块以最大化 KV/Prompt Cache 命中。
- **仓库声明式 `.conductor/harness.json` 与 `--dry-run` 预演**（[`harness-profile.mjs`](extensions/orca-plugin/worker/knowledge/harness-profile.mjs)）：严格遵守 `global → repo → local` 三层覆盖顺序（本机配置永远高于仓库默认），拒绝符号链接、超 64 KiB 文件及任何密钥/环境变量字段，并提供 `dryRunHarnessResolution` 查看每个字段的生效来源：

```json
{
  "version": 1,
  "budgetUtility": { "preset": "balanced", "stickySession": true },
  "memoryGate": { "mode": "delayed", "compactTriggerChars": 12000 },
  "verification": {
    "mode": "enforce",
    "protectedPaths": ["vault.yaml"],
    "commands": [{ "name": "lint", "cmd": "ruff check src tests" }]
  }
}
```

### 4. 实时日志流、共享会话黑板、AOCI/CodeGraph 与发送前提示词补全（`v11.0`）
- **实时运行日志与轨迹查看器**（[`RightRail.tsx`](extensions/orca-plugin/editor/src/components/RightRail.tsx)、[`chat-store.mjs`](extensions/orca-plugin/worker/orchestrator/chat-store.mjs)、[`cli-runner.mjs`](extensions/orca-plugin/worker/runtime/cli-runner.mjs)）：在 `runHeadlessWorker` 内做流式行合并彻底消除 `zcode`/`pi-jsonl` 单字刷屏，统一 `tool.updated` 工具轨迹（`⚡ Bash` / `📖 Read` / `✏️ Edit` / `🔌 MCP`）；前端每 2 秒拉取最新 120KB 实时日志与实时轨迹，提供 `实时运行中 · LIVE` 状态条、自动滚底开关与向上滚动自动暂停/「回到底部」悬浮按钮，且失败/超时必定落盘 `step-*.log`。
- **跨 Worktree 共享会话黑板**（[`session-blackboard.mjs`](extensions/orca-plugin/worker/knowledge/session-blackboard.mjs)、[`bin/sa-mem`](extensions/orca-plugin/bin/sa-mem)）：与永久 `memfw` 严格隔离的原子私有会话存储（`0600`），支持 commit 级陈旧检测、`claim_lock` 写路径声明、完成/故障切换 `finding` 共享，以及固定顺序 L2/L1/L0 分级简报经 `SA_BLACKBOARD_BRIEF_FILE` 注入并行 Worker。
- **零耦合只读 AOCI-CODE + CodeGraph 适配器**（[`aoci-adapter.mjs`](extensions/orca-plugin/worker/knowledge/aoci-adapter.mjs)）：只读探测仓库内可选 `aoci.txt` / `aoci.code.txt` 与 `.codegraph/`，按目标路径注入相关 FRAS 摘要并严禁在并行 worktree 中修改 `aoci.*.txt`。
- **AlphaCN 风格发送前提示词补全、全程自动推进与收官完整清单**（[`prompt-refiner.mjs`](extensions/orca-plugin/worker/knowledge/prompt-refiner.mjs)、[`PromptRefinerCard.tsx`](extensions/orca-plugin/editor/src/components/PromptRefinerCard.tsx)）：零预设个人工程画像（`~/.conductor/personal-profile.json`），支持前端零延迟勾选/增删维度与一句话微调重写；入口点击「确认并自动推进」（`entryConfirmed: true`）后跳过中途逐个 Worker 弹窗（仅拦截破坏性操作与 enforce 防护），并在本轮最后一个后台任务收官时注入 `[End-of-Run Full Manifest]` 输出一份完整的结构化交付账本。
- **12+ 项实跑故障彻底修复**：消除 `same_scratch_file` 误串行与排队等锁误杀 `job.stalled`、隔离并行 `--role research --mode build` worktree、支持中文限额报错与重置时间冷却（`[1308]` / `parseQuotaResetMs`）、修复 `async_wakeup` 汇报核实误判（读取 8KB 落盘产物）、升级中英文 `reviewVerdict` 解析、修复双键重启恢复重复标记、放行 `$SA_SCRATCH_DIR` 只读检索，并根治 `shadow` 语义监督误熔断。

### 5. Freehand Pure Dispatcher v2 与全栈模块化架构（`v12.0`）
- **6 原语 Pure Dispatcher v2**（[`freehand-protocol.mjs`](extensions/orca-plugin/worker/orchestrator/freehand-protocol.mjs)、[`dispatcher-ops.mjs`](extensions/orca-plugin/worker/orchestrator/dispatcher-ops.mjs)、[`turn-executor.mjs`](extensions/orca-plugin/worker/orchestrator/turn-executor.mjs)）：结构化 `dispatch_worker` / `dispatch_fleet` 经 `compileStructuredDispatchToBash` 确定性编译为零注入风险命令并接入 Jev 路由与隔离 worktree；`board` / `memory` 经 `executeInProcessDispatcherOp` 在进程内零 `/bin/sh` 执行（严格阻断符号链接与路径穿越）；严格模式 `isBlockedRawShellFallback` 拦截非授权 raw bash 并引导回结构化原语。
- **五域后端与强类型前端全模块化**：彻底拆解前后端巨石文件，永久固化行数/无环 DAG/导出恒等守卫；新增 [`supervisorApi.ts`](extensions/orca-plugin/editor/src/lib/supervisorApi.ts) 与 [`rpc-registry.mjs`](extensions/orca-plugin/worker/orchestrator/rpc-registry.mjs) 88 个 RPC 1:1 强类型对齐，4 个插件前端统一接入 [`PluginErrorBoundary.tsx`](extensions/orca-plugin/ui-shared/PluginErrorBoundary.tsx)，并新增 [`scripts/check-shared-modules.mjs`](scripts/check-shared-modules.mjs) 跨插件共享模块一致守卫。
- **L4 轨迹审计治理（`DET-06` 与 `DET-07`）**：在 [`chat-store.mjs`](extensions/orca-plugin/worker/orchestrator/chat-store.mjs) 对 `turn.started` 与 `worker.runtime` 做幂等去重，并在 [`skill-hub.mjs`](extensions/orca-plugin/worker/knowledge/skill-hub.mjs) 根治后端/CLI/运维轮次跨域误召回前端 UI 技能的问题。

### 6. 前缀账本、安全防线、多波次流水线与逐 Worker 授权（`v12.1` → `v12.5`）
- **上下文缓存前缀账本与反熵扫描（`v12.1`）**：[`prefix-ledger.mjs`](extensions/orca-plugin/worker/orchestrator/prefix-ledger.mjs) 通过 SHA-256 批次冻结保持两轮冻结间前缀逐字节不变，最大化上游 Prompt Cache 命中；[`security-guard.mjs`](extensions/orca-plugin/worker/knowledge/security-guard.mjs) 阻断间接提示注入、未授权仓库 Harness 注入与记忆投毒自动落库；[`bin/sa-entropy`](extensions/orca-plugin/bin/sa-entropy) 输出确定性 `0–100` 健康度分并执行 5 维 AND 技能回归门禁。
- **L1×L2 多 Agent 扇出、可恢复中断与 MCP 隔离（`v12.2` → `v12.3`）**：`dispatch_batch` 支持单次并行派发最多 8 个 L1 Worker 并按 `M × N ≤ 18` 预算自动分配 L2 子代理；[`interrupt-advisor.mjs`](extensions/orca-plugin/worker/orchestrator/interrupt-advisor.mjs) 与 [`bin/sa-advisor`](extensions/orca-plugin/bin/sa-advisor) 提供跨重启不丢的 `interrupt_id` 人工确认；无头 `claude -p` 默认启用 `--strict-mcp-config` 隔离空闲 MCP，进程分类看门狗自动识别 `sleep`/常驻 MCP 空等轮询并停止盲目顺延。
- **逐 Worker 技能/MCP 授权、批量栅栏与跨线程事件索引（`v12.4`）**：[`worker-capability-grants.mjs`](extensions/orca-plugin/worker/knowledge/worker-capability-grants.mjs) 支持为单个 Worker 指定 `skills` 与白名单 `mcps`（全量过 `scanSkillContent` 门禁）；`wakeupPolicy: "barrier"`（[`batch-wakeup-barrier.mjs`](extensions/orca-plugin/worker/orchestrator/batch-wakeup-barrier.mjs)）等整批并行 Worker 全部落盘后仅唤醒主管一次；[`bin/sa-events`](extensions/orca-plugin/bin/sa-events) 提供零依赖纯 Node 增量跨线程事件索引。
- **一等公民多波次流水线队列（`v12.5`）**：[`wave-pipeline.mjs`](extensions/orca-plugin/worker/orchestrator/wave-pipeline.mjs) 新增 `dispatch_pipeline`（1–6 波次，支持 `advanceMode: "auto" | "brain"`），自动串联 `plan → implement → 跨厂 review → fix → merge`，全链路复用预算路由、Gate 1 防护、Worktree 隔离与 Barrier 栅栏。

### 7. Model Radar 模型雷达与空闲评测场（`v12.6`）
- **多源本地模型发现**（[`model-radar.mjs`](extensions/orca-plugin/worker/decision/model-radar.mjs)、[`bin/sa-models`](extensions/orca-plugin/bin/sa-models)）：自动扫描并对比 Orca ACP `agentModels`、`pi --list-models`、本机 `:8093` agent-bridge `/v1/models` 及可扩展探针中的新旧模型，以 `0600` 原子写入 `~/.conductor/model-catalog.json`。
- **五门禁可抢占空闲评测场**（[`model-arena-runner.mjs`](extensions/orca-plugin/worker/orchestrator/model-arena-runner.mjs)）：仅在 Conductor 完全空闲（零活跃回合/作业/任务、用户空闲窗口、日上限、新鲜 CodexBar 厂商额度门槛全过）时触发，用户随时发起任务即通过 `AbortController` 抢占让路；评测运行在只读（`--mode plan --no-failover`）+ Node `--permission` 沙箱中，带严格 provenance 溯源与基线 A/B 对比。

### 8. 统一决策平面与三层热启动 FuguNano（`v12.7`）
- **单一派发决策内核（`decideDispatch`）**（[`decision-kernel.mjs`](extensions/orca-plugin/worker/decision/decision-kernel.mjs)）：将 FuguNano 校验后验、Model Radar / 热启动能力画像（`avoidRoles` + `roleScores`）、Tier 3 公开榜单弱先验、Jev 四维预算路由、热路径 ECE 温度校准（`calibrationTemperatures` 持久化于 `routing-policy.json`）与 SystemOne/Nemotron 后端收口到统一流水线。严格贯彻 **P1 硬优先**：人工锁定的 `trusted` 规则永远优先（若实测命中 `avoidRoles` 仅发非阻塞提示），未锁定自动派发遇到弱项角色自动切走（`arena_avoid_role_rerouted`）。
- **三层证据权重与 5 角色热启动题库（`warmstart-v1`）**（[`experience-ledger.mjs`](extensions/orca-plugin/worker/decision/experience-ledger.mjs)、[`warmstart-suite.mjs`](extensions/orca-plugin/worker/decision/warmstart-suite.mjs)、[`benchmark-priors.mjs`](extensions/orca-plugin/worker/decision/benchmark-priors.mjs)、[`warmstart-runner.mjs`](extensions/orca-plugin/worker/orchestrator/warmstart-runner.mjs)）：按严格层级融合证据（`real_verified: 1.0x > warmstart_benchmark: 0.6x > external_prior: 0.25x`，仅真实过检任务允许自动升格 `trusted`），彻底告别新模型冷启动盲派；内置反污染 5 角色题库（`implement` / `debug` / `review` / `architect` / `research`）并支持安全外挂 JSONL 评测集（`--dataset`，拒绝符号链接、零非受信任 Shell 执行）。
- **决策域模块化拆解**：将超大文件 `fugunano-learner.mjs` 与 `systemone-engine.mjs` 拆分为职责清晰的小模块（`experience-ledger.mjs`、`playbook-distiller.mjs`、`decision-backend.mjs`、`runtime-gates.mjs`），以兼容桶导出并通过 `evaluateRuntimeGate(gateId, ctx)` 统一收口 5 类运行期门控（`sa-entropy` 健康度 `78.5 → 81.8`）。

```bash
# 查看已发现模型、跑 5 角色热启动（或导入自定义 JSONL 题库）、查看热路径 ECE 校准
extensions/orca-plugin/bin/sa-models status
extensions/orca-plugin/bin/sa-models warmstart --full --model claude/sonnet
extensions/orca-plugin/bin/sa-models warmstart --dataset /path/to/custom-eval.jsonl --model codex/gpt-5.4
extensions/orca-plugin/bin/sa-models calibrate --json

# 运行确定性仓库反熵健康扫描
extensions/orca-plugin/bin/sa-entropy --cwd . --json
```

---

## 快速开始

```bash
# 1. 运行全部 4 个插件测试套件（需要 Node 20+，零运行时依赖）
npm test

# 2. 运行离线 EDD 回归评估
npm run eval:edd

# 3. 用 Orca CLI 校验插件清单
npm run validate:all

# 4. 热安装到运行中的 Orca Desktop
npm run install:conductor
npm run install:toolkit
npm run install:codexbar
npm run install:views
```

---

## 可选：多机机队配置

所有主机拓扑（主机名、SSH 目标、CrossDesk ID、`reviewHost` 与 `blockedHosts` 隔离红线）均保存在 git 仓库之外的 `~/.conductor/fleet.json`（`chmod 0600`）。不配置时默认纯本机运行。

```bash
mkdir -p ~/.conductor
cp extensions/orca-plugin/fleet.example.json ~/.conductor/fleet.json
chmod 600 ~/.conductor/fleet.json
```

---

## 安全与零密钥遥测约束

- `~/.conductor/*` 下所有运行态文件统一使用 `0600` 权限；路由台账与训练导出绝不写入原始 Prompt、代码片段或凭据。
- 仓库内 `.conductor/harness.json` 实施严格非敏感字段白名单（自动剥离并上报 `env`、`apiKey`、`token` 等键），拒绝符号链接，且永远不能覆盖本机人工配置（`~/.conductor/harness-profiles/<domain>.json`）。

## 变更记录与许可证

- **统一决策平面、三层热启动 FuguNano 与决策域模块化拆解（`v12.7`）**：新增 `decision-kernel.mjs`（`decideDispatch` 统一融合 FuguNano、Model Radar/热启动 `avoidRoles`、Tier 3 榜单先验、Jev 四维预算路由、热路径 `calibrationTemperatures` 与 SystemOne，并强制 P1 人工锁定 `trusted` 硬优先）；FuguNano 升级三层证据权重（`1.0x / 0.6x / 0.25x`）+ 内置 5 角色 `warmstart-v1` 题库 + 安全外挂 JSONL `--dataset` 导入（`sa-models warmstart|calibrate`，新增 2 个 RPC 达成 88/88 对齐）；拆解 `fugunano-learner.mjs` 与 `systemone-engine.mjs`（`sa-entropy` `78.5 → 81.8`）。
- **Model Radar 模型雷达与空闲评测场（`v12.6`）**：新增多源本地模型发现（`model-radar.mjs`、`bin/sa-models`）、零 Token 能力先验、五门禁可抢占空闲评测场（`model-arena-runner.mjs`，Node `--permission` 沙箱 + 严格 provenance 溯源）、FuguNano 候选入库及 6 个强类型面板 RPC。
- **一等公民多波次流水线队列（`v12.5`）**：新增 `dispatch_pipeline`（`wave-pipeline.mjs`，1–6 波次，支持 `advanceMode: "auto" | "brain"`），收窄中间只读唤醒误杀，默认 `maxConsecutiveAutoWakeups` 提至 12，将无条件波次终止改为条件多波次续推。
- **逐 Worker 技能/MCP 授权、批量栅栏唤醒与跨线程事件索引（`v12.4` / `v12.4.1`）**：新增逐 Worker `skills` / 白名单 `mcps` 授权（`worker-capability-grants.mjs`）、`wakeupPolicy: "barrier"` 批量单次唤醒（`batch-wakeup-barrier.mjs`）、纯 Node 增量 `bin/sa-events` 索引，并修复否定语境高危命令误报、Gate 1 短指令目标锚定与确认卡文案透明度。
- **L1×L2 多 Agent 扇出、可恢复中断、MCP 隔离与事件驱动记忆提炼（`v12.2` / `v12.3`）**：新增 8-Worker `dispatch_batch` 与 `M × N ≤ 18` L2 子代理预算、跨重启 `interrupt_id` 人工确认与 `bin/sa-advisor`、`--strict-mcp-config` 默认隔离空闲 MCP、进程分类空等轮询看门狗、黑板 L1 统一检查点、事件驱动记忆草稿提炼，以及前三大巨石文件（`eval-regression` / `turn-executor` / `chat-store`）反熵拆解。
- **上下文缓存前缀账本、安全防线、路由校准与反熵治理（`v12.1`）**：新增 SHA-256 批次冻结前缀账本（`prefix-ledger.mjs`）、零依赖 Skill/Repo Harness/记忆投毒防线（`security-guard.mjs` + 白名单脱敏遥测 + 串行化污点二次确认）、ECE/Brier 路由校准与 `DET-13` 轨迹审计（`router-calibration.mjs`），以及 fail-closed 仓库反熵扫描 CLI `bin/sa-entropy` 与 5 维 AND 技能回归门禁（`entropy-audit.mjs`）。
- **Freehand Pure Dispatcher v2 与全栈模块化架构（`v12.0`）**：主管大脑升级为 6 个结构化纯调度原语（`dispatch_worker` / `dispatch_fleet` / 进程内零 Shell `board` & `memory` / `ask` / `reply`）；在严格五域 DAG 与行数守卫下彻底拆解 6 个后端巨石与 5 个前端巨石；引入 86/86 强类型 `supervisorApi.ts` 与全 4 插件统一 `PluginErrorBoundary.tsx`；新增 `scripts/check-shared-modules.mjs` 并根治 `DET-06` 重复事件与 `DET-07` 跨域 UI 技能误召回。
- **自定义编辑器响应加固与面板消息合并（`v11.1.1`）**：新增 `createDeltaCoalescer`（`140ms`/`220ms`）与 `createPanelPostCoalescer`（通道 + `50ms` 全局 delta 节拍），在 `App.tsx` 引入 `requestAnimationFrame` 合批与 `docSession.dispose()` 清理，并用 `WorkbenchErrorBoundary` 兜底渲染异常，彻底消除 `orca.panels.post` 限流丢包与 iframe 卡死。
- **配对级经验闭环自迭代、MemFW 确认卡双保险与单行底栏收口（`v11.1`）**：新增 `~/.conductor/pair-experience.jsonl` 跨厂 `(implement × review)` 贝叶斯+UCB 配对自迭代飞轮并接入 `assembleFuguTeam`，默认策略收敛为 `经验自动`（免常规配对确认、仍拦高危破坏动作）；补齐终局 `memoryProposals` JSON 契约与 Markdown「建议沉淀」兜底解析器确保必弹交互式 `MemoryProposalCard`；收口输入框底栏严格单行不折行（「短句自动优化」收纳进策略菜单）；并为无 `--output-file` 的 `async_wakeup` 补齐 `logPath` grounding 证据。
- **滑动保活看门狗与 `zcode` 实时流式协议（`v10.8`）**：为 `zcode`（`glm-53`）启用 `--output-format stream-json`（`zcode-stream-json` 解析 + 缺失终态 `result` 拦截）；在 `cli-runner.mjs` 新增 POSIX 进程树 CPU 感知 `idleTimer`（`parsePsCpuSeconds`、`probeChildProcessTreeCpu`），沉默但在持续消耗 CPU 的子进程自动延期、零 CPU 真卡死立即终止；并在 `bin/sa-worker` 开启进展驱动的滑动 `timeoutMs` 延期（最高 7,200s 硬上限），消除 1800s 静默误杀。
- **子 Agent 稳定性加固、故障切换纪律与遥测审计（`v10.7`）**：修复 P0-1..P0-4（`mcode` `minimax/` 模型名规范化、失败/切流/耗尽即时失效 `session-sticky` 与显式提示保护、`routing-policy.json` 持久化 `disabledVendors` + 逗号分隔 `--exclude-vendor` + 跨进程共享额度冷却 `~/.conductor/vendor-cooldowns.json`、`grok` 只读 `plan` 模式与 `PermissionCancelled` 识别、`pi`/`omp` `--mode json` 实时流式 JSONL 与 `zcode` stderr 噪声保活过滤）、P1-1..P1-3（补齐 `job.alive_extended` / `worker.failover` / `scheduler-cursor.json` 真实字段、实时注入 `[Active Background Jobs]` 到主管上下文、无事实声明回合 `judge.grounding` 返回 `SKIPPED` 与 6,000 字符头尾摘录预算）及 `DET-09`/`DET-10` 轨迹审计规则。
- **统一五域后端架构（`v10.6`）**：全部后端模块整合为对称的 5 个领域桶（`runtime` / `decision` / `knowledge` / `verification` / `orchestrator`）与顶层门面 [`worker/index.mjs`](extensions/orca-plugin/worker/index.mjs)，合并调度器 [`scheduler.mjs`](extensions/orca-plugin/worker/orchestrator/scheduler.mjs)，消除跨桶直连与循环依赖，并由 [`backend-architecture.test.mjs`](extensions/orca-plugin/tests/backend-architecture.test.mjs) 永久守护。
- 完整版本演进（`v6.0.0` → `v12.7.0`）：[CHANGELOG.md](CHANGELOG.md)
- 许可证：[LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
