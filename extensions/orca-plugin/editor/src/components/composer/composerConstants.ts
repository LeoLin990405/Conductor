export const CONFIRM_OPTIONS = [
  { id: 'off', label: '经验自动', desc: '按配对经验自动派发并自迭代，仅高危破坏操作拦截（推荐）' },
  { id: 'smart', label: '低置信确认', desc: '仅决策置信度低于阈值或高风险时确认' },
  { id: 'writes', label: '改码确认', desc: '仅写入/改码前确认' },
  { id: 'always', label: '每次确认', desc: '每次派发前先确认配队' }
] as const

export const CONFIRM_LABELS: Record<string, string> = {
  off: '经验自动',
  smart: '低置信确认',
  writes: '改码确认',
  always: '每次确认'
}

export const WAKEUP_LIMIT_OPTIONS = [
  { value: 5, label: '5 轮' },
  { value: 10, label: '10 轮' },
  { value: 20, label: '20 轮' },
  { value: 0, label: '不限' }
] as const

export const HARNESS_GATES = [
  { key: 'contextReadiness' as const, label: '资料完备', allowEnforce: true, desc: '派发前核对三层 OKF 口径卡与物理文件是否齐备' },
  { key: 'guard' as const, label: '执行防护', allowEnforce: true, desc: '改码前核验用户约束（拦截态失败闭环转人工）' },
  { key: 'supervision' as const, label: '语义监督', allowEnforce: false, desc: '连环唤醒时检测空转/偏航并提前暂停（仅观察）' },
  { key: 'grounding' as const, label: '汇报核实', allowEnforce: true, desc: '核对最终汇报与执行证据（拦截态单轮纯文本修订）' },
  { key: 'memoryGate' as const, label: '记忆准入', allowEnforce: true, desc: '写入 memfw 前筛重或自动替换旧记忆' }
] as const

export const GATE_MODE_LABELS: Record<string, string> = {
  off: '关',
  shadow: '观察',
  enforce: '拦截'
}

export const PONYTAIL_CYCLE = ['lite', 'full', 'ultra'] as const
export type PonytailLevel = (typeof PONYTAIL_CYCLE)[number]

export function nextPonytailLevel(cur?: string | null): PonytailLevel {
  const norm = String(cur || 'full').toLowerCase()
  const idx = PONYTAIL_CYCLE.indexOf(norm as PonytailLevel)
  return PONYTAIL_CYCLE[(idx + 1) % PONYTAIL_CYCLE.length]
}

export interface SlashCatalogItem {
  cmd: string
  category: 'freehand' | 'skill' | 'engineering' | 'local' | 'skill-hub'
  modeLabel: string
  desc: string
  keywords?: string
  vendorLabel?: string
  composable?: boolean
  control?: boolean
}

export const DEFAULT_SLASH_ITEMS: SlashCatalogItem[] = [
  { cmd: '/grill', category: 'freehand', modeLabel: '压测', desc: '需求压测访谈：动工前追问 2–4 个关键边界与验收条件', keywords: 'grill 压测 需求 边界 澄清', vendorLabel: 'v16 融合', composable: true },
  { cmd: '/ponytail', category: 'freehand', modeLabel: '极简', desc: '切换极简纪律等级：lite / full / ultra', keywords: 'ponytail 极简 yagni lite full ultra', vendorLabel: 'v16 融合', control: true },
  { cmd: '/goal', category: 'freehand', modeLabel: '编排', desc: '长程自动推进：解除唤醒上限、分阶段验证直至达成目标', keywords: 'goal 目标 自动推进 持续', vendorLabel: '纯调度', composable: true },
  { cmd: '/swarm', category: 'freehand', modeLabel: '并行', desc: '多厂蜂群并发：按子任务并发派发多路 Worker（改码自动隔离）', keywords: 'swarm 蜂群 并行 并发 多厂', vendorLabel: '纯调度', composable: true },
  { cmd: '/audit', category: 'freehand', modeLabel: '跨厂审查', desc: '双厂独立只读审计：同时派发两家不同厂商 Worker 交叉核查', keywords: 'audit 审计 复核 交叉', vendorLabel: '纯调度', composable: true },
  { cmd: '/probe', category: 'freehand', modeLabel: '双探针', desc: 'Harness² 双探针对比融合：同一高难任务探测 2 条正交策略并对比实跑结果融合', keywords: 'probe 探针 对比 融合 harness2 propose compose', vendorLabel: '纯调度', composable: true },
  { cmd: '/stop', category: 'freehand', modeLabel: '控制', desc: '中断控制信号：立即停止当前主管回合与本对话全部后台 Worker', keywords: 'stop 停止 取消 中断', vendorLabel: '控制信号', control: true },
  { cmd: '/skill', category: 'skill', modeLabel: '技能召回', desc: '按需召回 Skill Hub 规范并随调度指令注入给 Worker 执行', keywords: 'skill 技能 动效 前端 设计 召回', vendorLabel: 'Skill Hub', composable: true },
  { cmd: '/skill-create', category: 'skill', modeLabel: '造技能', desc: '派 Worker 编写新 SKILL.md 并通过 sa-skill-hub create 入冷仓建索引', keywords: 'skill-create 创建 创造 新建 编写 技能', vendorLabel: 'Skill Hub' },
  { cmd: '/learn', category: 'skill', modeLabel: '学技能', desc: '派 Worker 按证据三元组（cue/lesson/evidence）复盘并沉淀进 Skill Hub', keywords: 'learn 学习 沉淀 复盘 经验 教训 证据 技能', vendorLabel: 'Skill Hub' },
  { cmd: '/harness', category: 'skill', modeLabel: '领域进化', desc: '派 Worker 管理当前项目增量 Harness Profile（覆写/回滚/继承）', keywords: 'harness profile 领域 进化 配置 覆写 回滚', vendorLabel: 'Harness²' },
  { cmd: '/remember', category: 'skill', modeLabel: '记入记忆', desc: '提炼当前对话长期记忆并在对话内弹出实时选定确认卡，经你确认后写入 memfw', keywords: 'remember 记忆 记住 沉淀 memfw 确认 归档', vendorLabel: 'memfw' },
  { cmd: '/skill-manage', category: 'skill', modeLabel: '管技能', desc: '派 Worker 管理 Skill Hub（列表/启停/更新/同步 GitHub 包/删除）', keywords: 'skill-manage 管理 列表 启用 禁用 删除 同步 技能', vendorLabel: 'Skill Hub' },
  { cmd: '/review', category: 'engineering', modeLabel: '只读', desc: '跨厂代码审查与风险定位', keywords: 'review 审查 评审 代码', vendorLabel: '跨厂' },
  { cmd: '/plan', category: 'engineering', modeLabel: '只读', desc: '架构拆解与分步实施计划', keywords: 'plan 规划 方案 架构', vendorLabel: '跨厂' },
  { cmd: '/security', category: 'engineering', modeLabel: '只读', desc: '权限、注入与密钥安全审计', keywords: 'security 安全 注入 密钥', vendorLabel: '跨厂' },
  { cmd: '/test', category: 'engineering', modeLabel: '改码', desc: '运行或补全单测与回归验证', keywords: 'test 测试 单测 回归', vendorLabel: '跨厂' },
  { cmd: '/fix', category: 'engineering', modeLabel: '改码', desc: '定位根因并做最小化缺陷修复', keywords: 'fix 修复 bug 排障', vendorLabel: '跨厂' },
  { cmd: '/explain', category: 'engineering', modeLabel: '只读', desc: '梳理模块调用链与数据流', keywords: 'explain 解释 原理 调用链', vendorLabel: '跨厂' },
  { cmd: '/diff', category: 'engineering', modeLabel: '只读', desc: '总结当前工作树改动与影响面', keywords: 'diff 变更 差异 改动', vendorLabel: '跨厂' },
  { cmd: '/status', category: 'engineering', modeLabel: '只读', desc: '派发只读查探盘点仓库、分支与改动状态', keywords: 'status 状态 进度 盘点', vendorLabel: '跨厂' },
  { cmd: '/compact', category: 'engineering', modeLabel: '整理', desc: '整理提炼当前对话上下文与工作记忆', keywords: 'compact 压缩 记忆 清理', vendorLabel: '跨厂' }
]

export const CATEGORY_LABELS: Record<string, string> = {
  freehand: 'Freehand 纯调度编排 · 控制',
  skill: '技能生命周期（造技能 · 学技能 · 管技能）',
  engineering: '跨厂工程快捷派发',
  'skill-hub': 'Skill Hub 冷仓技能（按需召回）',
  local: '本机命令模板与技能'
}

export function parseActiveSlashToken(draft: string): { prefix: string; query: string } | null {
  const trimmed = draft.trimStart()
  if (!trimmed.startsWith('/')) return null
  const m = trimmed.match(/^((?:\/[a-zA-Z0-9._:-]+\s+){0,2})(\/[^\s]*)$/)
  if (!m) return null
  return { prefix: m[1] || '', query: m[2].toLowerCase() }
}

export function extractLeadingSlashChain(draft: string, catalogByCmd: Map<string, SlashCatalogItem>): {
  matched: SlashCatalogItem[]
  rest: string
} {
  const matched: SlashCatalogItem[] = []
  let cursor = draft.trimStart()
  for (let i = 0; i < 3; i += 1) {
    const m = cursor.match(/^(\/[a-zA-Z0-9._:-]+)(?:\s+([\s\S]*)|$)/)
    if (!m) break
    const hit = catalogByCmd.get(m[1].toLowerCase())
    if (!hit) break
    matched.push(hit)
    cursor = (m[2] || '').trimStart()
    if (!hit.composable) break
  }
  return { matched, rest: cursor }
}

const SHORT_CONTROL_WORDS_RE =
  /^(?:好|好的|好吧|好了|行|行吧|可以|可以了|可以的|没问题|继续|继续吧|继续推进|确认|确认执行|同意|批准|通过|跳过|不用了|算了|取消|停止|暂停|重试|全部按默认|按默认|默认即可|按这个做|就这样|谢谢|收到|明白|知道了|开始|开始吧|开始做|开始做吧|可以了开始做吧|可以开始做吧|好的开始吧|搞吧|开干|执行|下一步|ok|okay|yes|yep|yeah|y|no|nope|n|go|go ahead|continue|proceed|confirm|confirmed|approve|approved|stop|cancel|abort|skip|done|thanks|thx|lgtm|ship it|default|all default|retry|sure)[。！!？?，,、~～.\s]*$/i

const STRUCTURED_PROMPT_RE = /(?:^#{1,4}\s|^[-*•]\s|^\d+[.)]\s|```)/m

export function shouldAutoRefineShortPrompt(rawText: string): boolean {
  const clean = String(rawText || '').trim()
  if (!clean) return false
  if (clean.startsWith('/')) return false
  if (clean.includes('\n') || clean.includes('\r')) return false
  if (STRUCTURED_PROMPT_RE.test(clean)) return false
  if (clean.length < 3 || clean.length > 64) return false
  const compact = clean.replace(/[，,、。！!？?~～.\s]+/g, '')
  if (SHORT_CONTROL_WORDS_RE.test(clean) || SHORT_CONTROL_WORDS_RE.test(compact)) return false
  return true
}
