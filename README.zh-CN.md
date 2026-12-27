<div align="center">

<img src="extensions/orca-plugin/images/super-agent-icon.png" width="72" height="72" alt="Conductor Super-Agent 图标">

# Conductor

**面向 [Orca Desktop](https://github.com/stablyai/orca) 的事件驱动、验证工程化多 Agent 编排插件套件**

在隔离的 Git Worktree 中静默并行调度多厂商编程 Agent，在单一工作台内直接点进黑底实时 CLI 控制台，以本地语义决策模型校准路由并执行独立四层验证工程——零运行时 npm 依赖。

[**English**](README.md) · **简体中文**

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License: MIT"></a>
  <a href="https://github.com/LeoLin990405/Conductor/releases/tag/v17.2.0"><img src="https://img.shields.io/badge/release-v17.2.0-0B5FFF?style=flat-square" alt="Release v17.2.0"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-20%2B_(zero_runtime_deps)-10B981?style=flat-square" alt="Node 20+"></a>
  <a href="#包含的插件"><img src="https://img.shields.io/badge/orca_plugins-3-8B5CF6?style=flat-square" alt="3 个 Orca 插件"></a>
  <a href="#3-独立验证工程与反熵治理"><img src="https://img.shields.io/badge/sa--verify-4_layers_(L1--L4)-0EA5E9?style=flat-square" alt="sa-verify 四层验证"></a>
  <a href="#仓库目录与开发"><img src="https://img.shields.io/badge/tests-753_passing-0E8A57?style=flat-square" alt="753 项测试全绿"></a>
</p>

<p>
  <a href="#为什么选择-conductor">核心价值</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#包含的插件">插件套件</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#cli-工具参考">CLI 参考</a> ·
  <a href="#配置说明">配置说明</a> ·
  <a href="#安全与隐私模型">安全模型</a>
</p>

</div>

---

## 为什么选择 Conductor？

常见的多 Agent 封装往往把规划、执行、选模与验收混在同一个脆弱的 Shell 循环里。Conductor 将它们彻底拆分为确定性、可审计的独立层次：

| 痛点 | Conductor 的解法 |
|---|---|
| **主管上下文膨胀、长任务频繁卡死** | 事件驱动 **Pure Dispatcher** 纯调度架构：主管通过结构化原语将任务派发到隔离 Git Worktree，异步休眠等待唤醒，自动串联多波次流水线。 |
| **执行 Agent 自检自过、隐藏漏改或删断言** | **实现者 ≠ 验证者**：强制跨厂商独立复核，配合 `sa-verify` 四层验证工程（范围与测试防篡改、隔离预言机、红绿差分证明、`DET-01..13` 轨迹审计）。 |
| **静态路由浪费高阶额度或新模型冷启动盲派** | **统一决策平面（`decideDispatch`）**：融合多源模型发现、可抢占空闲评测场、三层热启动先验、四维成本-效果效用与热路径 ECE 置信度校准。 |
| **长会话频繁击穿 Prompt Cache、跨 Worktree 信息断层** | **SHA-256 前缀账本**按批次冻结历史保持前缀逐字节不变，**Sigma 延迟记忆门控**跳过无效召回，**共享会话黑板**跨 Worktree 同步关键发现。 |
| **依赖沉重、运行态不透明** | **纯 Node.js 20+ ESM**，零运行时 npm 依赖；全部台账、信任清单与机队配置均以 `0600` 权限保存在本机 `~/.conductor/`，永不入库。 |

---

## 快速开始

### 环境要求

- **Node.js 20+**（零运行时 npm 依赖；仅在二次开发前端 React 面板时才需要安装 `devDependencies`）
- **Git**（用于隔离工作树与红绿差分验证）
- **[Orca Desktop](https://github.com/stablyai/orca)**（用于安装插件与使用原生桌面面板）

### 安装与验证

```bash
# 1. 克隆仓库
git clone https://github.com/LeoLin990405/Conductor.git
cd Conductor

# 2. 运行全部 3 个插件测试套件
npm test

# 3. 运行离线 EDD（Evaluation-Driven Development）轨迹回归检查
npm run eval:edd

# 4. 使用 Orca CLI 校验全部插件清单
npm run validate:all

# 5. 热安装到正在运行的 Orca Desktop
npm run install:conductor
npm run install:toolkit
npm run install:codexbar
```

> **提示**：仓库已内置构建好的前端面板产物。仅在修改 React/TypeScript 源码后才需要执行 `npm install && npm run build:panels`。

---

## 包含的插件

Conductor 包含 **3 个原生 Orca Desktop 插件**，可全部安装或按需启用：

| 插件 ID | 目录 | 职责说明 |
|---|---|---|
| `local.conductor` | [`extensions/orca-plugin`](extensions/orca-plugin) | **Super-Agent 编排主管** — 事件驱动主管工作台、Pure Dispatcher 结构化原语、统一决策平面、Model Radar 与热启动评测场、四层验证（`sa-verify`）、反熵扫描（`sa-entropy`）、实时 Worker 日志轨迹流与交互式 `memfw` 记忆闭环。 |
| `local.agent-toolkit` | [`extensions/orca-toolkit`](extensions/orca-toolkit) | **Agent 工具箱与项目导航（二合一）** — 单进程托管两个独立右侧栏图标：`项目导航`（不打断运行中 Agent 的一键专注视图、色标项目分组、Worktree/终端/Automations/历史会话管理）与 `工具箱`（忙会话保护 CLI 自动升级、`:8093` 模型桥接、`.memhub` 记忆全景大屏、Blurt 语音队列与机队巡检）（[插件说明](extensions/orca-toolkit/README.md)）。 |
| `local.codexbar-status` | [`extensions/orca-codexbar-status`](extensions/orca-codexbar-status) | **CodexBar 状态栏** — 在 Orca 底部状态栏独立展示 7 个厂商矢量品牌图标与实时额度变色遥测（由零外部依赖的 [`scripts/codexbar_snapshot.py`](scripts/codexbar_snapshot.py) 驱动）。 |

---

## 系统架构

### 端到端执行流

```text
用户指令 / Slash 命令（/plan /review /security /probe）
        │
        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Super-Agent 纯调度主管（事件驱动异步唤醒 · 入口确认后自动推进）         │
│   ├─ Prompt Refiner ──► 发送前提示词补全卡与零预设个人工程画像          │
│   ├─ 结构化原语 ──► dispatch_worker / batch / pipeline / fleet          │
│   │                 进程内零 Shell board 与 memory 操作                 │
│   ├─ 上下文治理 ──► SHA-256 前缀账本 · Sigma 延迟记忆门控               │
│   │                 共享会话黑板 · 跨线程事件索引 · AOCI/CodeGraph      │
│   └─ 统一决策平面（`decideDispatch`）                                   │
│         ├─ 人工锁定 `trusted` 硬优先 + 实测弱项 `avoidRoles` 自动切走   │
│         ├─ 三层证据权重：真实(1.0x) > 热启动实测(0.6x) > 公开榜单(0.25x)│
│         ├─ Model Radar + 五门禁可抢占空闲评测场（`sa-models`）          │
│         └─ Jev 四维效用预算路由 + 热路径 ECE `calibrationTemperatures`  │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ 隔离 Worktree + 逐 Worker 技能/MCP 授权  │ MoL 隐藏交接摘要
                ▼（Barrier 栅栏 / 多波次队列 / L1×L2 扇出） ▼（切阶段 / 切模型）
   并行执行 Worker                            跨厂商独立复核 Worker
   （Codex / Claude / Step-5 / GLM /          （实现厂商 ≠ 复核厂商）
     MiniMax / Qwen / 本地模型）
                │
                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  独立四层验证工程（`sa-verify`）与反熵治理                              │
│   L1 范围与测试防篡改守卫      L2 隔离确定性预言机（自动隔离 PYTHONPATH）│
│   L3 红绿差分证明（Red-Green） L4 轨迹确定性审计（DET-01..13）          │
│   └─ 输出带 `receiptSha256` 的防篡改验证回执 + 反熵扫描（`sa-entropy`） │
└─────────────────────────────────────────────────────────────────────────┘
                │
                ▼
   `memfw` 实时记忆确认卡（人工勾选落库）与安全扫描冷仓 Skill Hub
```

### 五域无环后端架构

核心编排后端 [`extensions/orca-plugin/worker/`](extensions/orca-plugin/worker) 严格划分为 5 个对称领域桶，并由 [`backend-architecture.test.mjs`](extensions/orca-plugin/tests/backend-architecture.test.mjs) 永久守护无环 DAG、单向 barrel 导入与文件行数上限：

| 领域桶 | 允许依赖 | 核心职责 |
|---|---|---|
| `runtime/` | `[]` | 无头 CLI 运行时、进程树看门狗、Git Worktree 隔离、MCP 隔离、机队传输 |
| `decision/` | `[]` | `decideDispatch` 决策内核、FuguNano 三层经验账本、Model Radar、5 角色热启动题库、Jev 预算路由、ECE 校准、`DET-01..13` 审计 |
| `knowledge/` | `decision` | 静态安全防线、`.conductor/harness.json` 三层解析、会话黑板、Prompt Refiner、记忆提案、逐 Worker 技能/MCP 授权、AOCI/CodeGraph 适配 |
| `verification/` | `decision` | 四层 `sa-verify` 验证执行器与防篡改守卫、`sa-entropy` 静态仓库健康度扫描、5 维 AND 技能回归门禁 |
| `orchestrator/` | `runtime`, `decision`, `knowledge` | Pure Dispatcher 协议、回合执行器、多波次流水线与批量栅栏、前缀账本、跨线程事件索引、88 个强类型 RPC 注册表 |

跨域访问严禁深层直连（必须通过对应域的 `index.mjs`），全部 88 个后端 RPC 与前端 [`supervisorApi.ts`](extensions/orca-plugin/editor/src/lib/supervisorApi.ts) 保持 1:1 强类型对齐。

---

## 核心能力

### 1. 事件驱动多 Agent 编排与多波次流水线
- **结构化 Pure Dispatcher + 原生 Function Calling 与三支柱反幽灵派发**：用类型化原语（`dispatch_worker`、`dispatch_batch`、`dispatch_pipeline`、`dispatch_fleet`、进程内零 Shell `board` / `memory`、`ask`、`reply`）替代脆弱 Shell 拼接，结合原生 OpenAI Function Calling（`SUPERVISOR_OPENAI_TOOLS` 及 `400/422` 自动降级）、宿主确定性异步派发回执与 Anti-Ghost-Dispatch 安全门禁，彻底根治“口头宣称已派发但未真正落盘”的幻觉。
- **类 3FS 持续自治编排器（`v15.0.0`）**：自动初始化 CAS **Meta Backlog Store**（`meta-backlog.json`）与验收 Oracle 驱动的持续目标门禁、**Chunk Budget Gate**（单切片 `<= 5` 文件 / 单阶段 / `600s` 软预算）、**CRAQ 三层共享上下文与文件租约**（`craq-manifest.md` + `SA_CRAQ_MANIFEST_FILE`，独立评审者作为链尾将 `dirty` 事实提交为 `committed` 并递增 `contextEpoch`）以及 **USRBIO 风格 SQ/CQ** 持续补位闭环。
- **L1 × L2 细粒度并行扇出与多波次自动推进**：单次 `dispatch_batch` 最多并行派发 8 个细粒度 L1 Worker，按 `M × N ≤ 18` 预算分配 L2 子代理，并按角色配置看门狗上限（`research/review: 1800s`、`architect: 2400s`、`implement/debug: 5400s`）；通过 `dispatch_pipeline`（1–6 波次）与 `wakeupPolicy: "each" | "barrier"` 自动串联 `plan → implement → 跨厂 review → fix → merge`。
- **逐 Worker 能力授权与 MCP 隔离**：支持为单个 Worker 按需授予 `skills` 与白名单 `mcps`（全量过静态安全门禁、私有临时配置退出自动清理）；无头 `claude -p` 默认启用 `--strict-mcp-config` 隔离空闲常驻 MCP。
- **全自动多轮跨厂商互审与零弹窗交付**：默认开启 `autonomousDelivery` 与 `maxAutoRemediateRounds: 3`（可配 `0..5`），自动串联 `implement → 跨厂商 review → fix → 换厂复审` 直至 `P0=0 && P1=0`（内置停滞熔断防震荡烧额度），仅在缺外部凭据或真正不可逆破坏命令（`git push --force` / `rm -rf`）时拦停。
- **记忆双门禁自动互审落库**：干净的 `memfw` 记忆经确定性去重实证过滤 + 独立 Gate 4 互审后自动入库，并在终版账本底部展示带「一键撤销」的绿色收据；投毒条目严格硬拦截（`DET-13` 零绕过），`skill` / `harness` 变更仍保持人工确认。

### 2. 统一决策平面、Model Radar 与三层热启动 FuguNano
- **单一派发内核（`decideDispatch`）**：融合人工锁定 `trusted` 规则（硬优先；若实测命中弱项角色仅发非阻塞提醒）、未锁定派发自动规避弱项（`avoidRoles`）、Jev 四维成本-效果 `model@effort` 效用路由（`economy` / `balanced` / `quality`）、Softmax 前异常/冷却屏蔽、会话级粘性锁定与热路径 ECE 温度校准（`calibrationTemperatures`）。
- **三层证据权重体系**：既告别新模型冷启动盲派，又确保合成基准绝不压倒真实生产验证：
  - **第一层（`1.0x`）**：真实生产过检任务（通过 `sa-verify` 或跨厂复核；**唯一**允许自动升格为 `trusted` 的层级）
  - **第二层（`0.6x`）**：内置反污染 5 角色 `warmstart-v1` 实测题库（`implement` / `debug` / `review` / `architect` / `research`）或安全导入的外挂 JSONL 评测集（`--dataset`）
  - **第三层（`0.25x`）**：公开权威榜单映射的弱 Beta 先验
- **Model Radar、自动新模型适配与可抢占空闲评测场**：基于版本无关的动态能力先验与实时模型目录默认路由，自动发现本地 ACP、ZCode、`pi --list-models` 与本机桥接中的新模型，仅在 Conductor 完全空闲（五门禁全过，用户一旦发起任务即刻 `AbortController` 抢占让路）时在只读 Node `--permission` 沙箱中完成能力评测与基线 A/B 对比。

### 3. 独立验证工程与反熵治理
- **四层独立验证（`bin/sa-verify`）**：
  - **L1 范围与测试防篡改守卫**：强制 `allowedPaths` / `protectedPaths`，拦截新增 `skip` / `xfail` / `.only` / `assert True` 与删断言行为。
  - **L2 隔离确定性预言机**：在全新临时 `HOME`/`TMPDIR` 沙箱中执行冻结验收命令，并隔离 `PYTHONPATH` 防止跨 Worktree 污染。
  - **L3 红绿差分证明（Red-Green）**：仅将改动测试覆盖到 `baseRef`，证明旧代码必红（FAIL）、新代码必绿（PASS）。
  - **L4 轨迹确定性审计（`DET-01..13`）**：自动检出命令注入、重复事件、跨域技能误召回、故障切换违规、空等误杀、安全穿透与高频前缀缓存抖动。
- **仓库反熵扫描与技能回归门禁（`bin/sa-entropy`）**：纯静态扫描 ESM 仓库的无引用导出、超长文件、重复函数与废弃注释块，输出确定性 `0–100` 健康度分与带文件/行号证据的清理清单，并提供 5 维 AND 技能回归门禁。

### 4. 上下文缓存治理、共享黑板与记忆闭环
- **内容寻址 SHA-256 前缀账本**：以批次冻结取代每轮滑动改写，两次冻结之间历史前缀逐字节不变以保住上游 Prompt Cache 命中，同时保留 `exitCode` / `receiptSha256` / `logPath` 等验收锚点。
- **Sigma 延迟记忆门控与 MoL 隐藏交接**：新鲜短对话跳过重型记忆召回，上下文压缩或跨会话续聊自动升档深召回；跨阶段或故障切换时才注入脱敏隐藏交接摘要。
- **跨 Worktree 会话黑板与跨线程事件索引**：通过 `SA_BLACKBOARD_BRIEF_FILE` 在并行 Worktree 间共享写锁声明与关键发现（与永久记忆严格分离），可选接入只读 AOCI/CodeGraph 上下文，经 `bin/sa-events` 增量检索全历史 `events.jsonl`，并在收官时通过 `memfw` 交互式确认卡由人工勾选沉淀长期记忆。

---

## CLI 工具参考

全部独立可执行 CLI 位于 [`extensions/orca-plugin/bin/`](extensions/orca-plugin/bin)，仅需 Node.js 20+：

| 命令 | 用途 |
|---|---|
| `sa-worker` | 多厂商静默无头 Worker 执行器（Worktree 隔离、故障切换、provenance 溯源与 MCP 隔离） |
| `sa-verify` | 四层独立验证工程执行器，产出带 `receiptSha256` 的防篡改 JSON 回执 |
| `sa-pr-merge` | 多方两厂商会审 PR 自动合并门禁（4 层 fail-closed 校验）与 GitHub 仓库映射 PR/Issue 自动接单（`intake --dry-run`） |
| `sa-models` | Model Radar 模型发现、5 角色热启动评测（`--full` / `--dataset`）与热路径 ECE 校准 |
| `sa-entropy` | 确定性仓库反熵健康度扫描（`0–100` 分与带证据热点清单） |
| `sa-events` | 零依赖纯 Node 跨线程 `events.jsonl` 增量索引与检索工具 |
| `sa-mem` | 跨 Worktree 共享会话黑板 CLI（`board-put` / `board-claim` / `board-list` / `board-brief`） |
| `sa-advisor` | 跨重启可恢复 `interrupt_id` 人工确认与中途黑板顾问 |
| `sa-fleet` | 可选多机 SSH / 浏览器机队派发工具 |
| `sa-harness-profile` | 检查与预演 `.conductor/harness.json` 三层配置合并结果 |
| `sa-skill-hub` | 冷仓技能按需召回与安全扫描工具 |
| `sa-ctl` | 本机主管存活探测（`activeJobsCount` / `busy`）、实时任务查询（`sa-ctl status`）、控制工具与 Orca Mobile 手机交互终端（`sa-ctl chat`） |

### 常用命令示例

```bash
# 运行四层独立验证 + 红绿差分证明
extensions/orca-plugin/bin/sa-verify \
  --cwd /path/to/repo --base main --head HEAD \
  --cmd "test::npm test" \
  --red-green-test tests/feature.test.mjs \
  --red-green-cmd "node --test tests/feature.test.mjs" \
  --out /tmp/verification-receipt.json --json

# 查看模型雷达状态、跑 5 角色热启动、导入外部 JSONL 题库、查看 ECE 校准
extensions/orca-plugin/bin/sa-models status
extensions/orca-plugin/bin/sa-models warmstart --full --model claude/sonnet
extensions/orca-plugin/bin/sa-models warmstart --dataset /path/to/eval.jsonl --model codex/gpt-5.4
extensions/orca-plugin/bin/sa-models calibrate --json

# 运行仓库反熵基线扫描
extensions/orca-plugin/bin/sa-entropy --cwd . --json

# 多方会审 PR 自动合并与 GitHub PR/Issue 自动接单预演
extensions/orca-plugin/bin/sa-pr-merge intake --dry-run --json
extensions/orca-plugin/bin/sa-pr-merge merge --repo owner/repo --pr 123 --cwd /path/to/repo --dry-run --json
```

---

## 配置说明

### 仓库声明式 Harness（`.conductor/harness.json`）

在任意业务仓库根目录放置可选的 `.conductor/harness.json`，即可为该仓库声明路由预设、记忆门控与验收命令。Conductor 严格按 `global → repo → local` 三层合并（未写字段继承，本机人工配置永远优先级最高）：

```json
{
  "version": 1,
  "budgetUtility": { "preset": "balanced", "stickySession": true },
  "memoryGate": { "mode": "delayed", "compactTriggerChars": 12000 },
  "verification": {
    "mode": "enforce",
    "protectedPaths": ["package-lock.json"],
    "commands": [{ "name": "test", "cmd": "npm test" }]
  }
}
```

### 可选：多机机队配置（`~/.conductor/fleet.json`）

不配置时默认纯本机运行。如需通过 SSH 调度多台主机，请将机队拓扑保存在 git 仓库之外并设置为 `0600` 权限：

```bash
mkdir -p ~/.conductor
cp extensions/orca-plugin/fleet.example.json ~/.conductor/fleet.json
chmod 600 ~/.conductor/fleet.json
```

---

## 安全与隐私模型

- **本机私有状态（`0600`）**：全部运行台账、会话黑板、信任清单与机队配置均保存在 `~/.conductor/*`（`0600`），路由台账与遥测导出绝不写入原始 Prompt、代码片段或凭据。
- **零依赖静态安全防线（`security-guard.mjs`）**：对召回的冷仓 Skill、`.conductor/harness.json` 附加指令与记忆提案执行静态扫描，拦截间接提示注入、零宽/双向控制字符混淆、凭据外发与配置篡改；未授权仓库附加指令需在 `~/.conductor/trusted-repo-harnesses.json` 显式信任，命中污点的记忆提案禁止自动落库并强制人工二次确认。
- **沙箱执行与默认隔离**：仓库 Harness 拒绝符号链接并自动剥离敏感/环境变量字段；无头 Claude Worker 默认开启 `--strict-mcp-config`；评测预言机运行于 Node `--permission` 只读沙箱与最小环境变量白名单中；外挂 `--dataset` 导入拒绝符号链接且不执行任何不受信任的 Shell 命令。

---

## 仓库目录与开发

```text
Conductor/
├── extensions/
│   ├── orca-plugin/              # local.conductor — 五域 worker/、bin/、editor/、tests/
│   ├── orca-toolkit/             # local.agent-toolkit — 工具箱 + 项目导航二合一插件
│   ├── orca-codexbar-status/     # local.codexbar-status — 7 厂商独立底栏状态插件
│   └── shared-ui/                # 跨插件共享 UI 组件
├── scripts/                      # 面板构建、共享模块一致性校验、CodexBar 采集脚本
├── DESIGN.md                     # 架构与设计文档
├── CHANGELOG.md                  # 完整版本演进（v6.0.0 → v13.5.1）
└── package.json
```

### 开发常用命令

```bash
npm test                                    # 运行全部 3 个插件测试（含五域架构守卫）
npm run eval:edd                            # 运行离线 EDD 轨迹回归评估（DET-01..13）
node scripts/check-shared-modules.mjs       # 校验跨插件共享模块无漂移
npm run build:panels                        # 重新构建全部前端面板产物（需先 npm install）
npm run validate:all                        # 校验全部 3 个 Orca 插件清单
```

*（早期 v1 Python/FastAPI/Web/Desktop 架构只读归档于 git tag `archive/legacy-v1-python`。）*

---

## v16.1–v17.2 核心更新

- **生产日志与轨迹优化（`v17.2.0`）**：`board.read_artifact` 兼容剥离 `scratch/` / `SA_SCRATCH_DIR/` 前缀；CRAQ `acquireFileLeases` 忽略未展开变量与 `/.local/` 系统路径；`chunk-budget-gate` 增加 `COMBINED_PR_AND_CI_WAIT` 告警防旗舰干等 CI；无 `_chunkId` 独立成功任务不再误触 `no_progress_circuit_breaker`；`judge.grounding` 8 事实峰值从 `28.8k` 压至 `14k` 字符。
- **升级粒度与红线白名单（`v17.1.0`）**：单张 `AttentionCard` 硬上限 `<= 2` 道红线题（`countEmbeddedSubQuestions`），结合本地 `SenseNova-Decision-4B` 三分类（`auto_decide_default` / `wait_for_evidence` / `human_redline`，约 `115ms`，离线 fail-open），并高亮 `推荐默认` 选项。
- **单窗口静默直连 CLI 默认通道（`v17.0.0–v17.0.1`）**：`sa-worker` 默认 `--backend direct`（零原生 Chat 标签/橙色 `🔔`，`--backend orca` 显式 opt-in）、内嵌黑底实时 `CLI` 控制台（`#0D1117`、行筛选、`跟随`）、按需 **`终端`** 按钮（`supervisor.openWorkerCli`），修复 `terminal switch --terminal <handle>`、`ExecutionView` ReferenceError 与额度列表 `flex-shrink` 裁剪。
- **工单快捷派发台与全新棱镜 Logo（`v17.0.0`）**：`工单` 页新增顶部快捷派发条（自动/实现/规划/审查 + 回车新建并直达任务 CLI）、筛选实时计数与一键「已知悉」；重绘 `SuperAgentLogo` 与 `super-agent-icon.png`（256×256）为 Signal Cobalt **精密棱镜调度枢纽**。
- **Batch-Before-Ask 与过期目标自动退休（`v16.4.0`）**：拆分“在飞期间即放行硬阻塞”与“任务收齐后再问的生产/数据丢失决策”，低风险可逆工程决定自主闭环；自动退休耗尽的旧 `metaBacklog` 并将 `iteration` 封顶 `maxIterations`，彻底消除永久 `halt_circuit_breaker`；将 `antigravity` 子代理提示对齐至原生 `invoke_subagent` / `run_workflow` / `manage_subagents`。
- **本地决策模型语义迁移与技能自动挂载（`v16.1–v16.3`）**：通过原子 `0600` `_active_skills.md`（`SA_ACTIVE_SKILLS_FILE`）实现无感按角色挂载；8 项自然语言语义判定迁移至 `SenseNova-Decision-4B`（实测 `18/18`）；移除按角色硬超时上限仅保留活性/空闲看门狗；修复跨根 Skill 符号链接与 `DESTRUCTIVE_FS_CMD` 误报并收紧自动挂载域匹配。

---

## 变更记录与许可证

- **变更记录**：完整版本演进（`v6.0.0` → `v17.2.0`）请见 [CHANGELOG.md](CHANGELOG.md)。
- **许可证**：[MIT License](LICENSE) · 第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
