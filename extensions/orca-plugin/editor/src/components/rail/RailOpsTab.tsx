import React, { useEffect, useRef, useState } from 'react'
import { Cpu, RefreshCw, Sliders, Terminal } from 'lucide-react'
import { formatResetShort } from '../../../../ui-shared/ipc'
import { VendorIcon } from '../../../../ui-shared/VendorIcon'
import { resolveAgentModelSuggestions } from '../../lib/modelSuggestions'
import { supervisorApi } from '../../lib/supervisorApi'
import { SupervisorSnapshot } from '../../lib/types'
import { RailBlackboardTab } from './RailBlackboardTab'
import { RailDisciplineCard } from './RailDisciplineCard'

export function QuotaPanel({ snap }: { snap: SupervisorSnapshot }) {
  const [showAll, setShowAll] = useState(false)
  const roster = [...(snap.roster || [])].sort((a: any, b: any) => {
    if (Boolean(a.available) !== Boolean(b.available)) return a.available ? -1 : 1
    return Number(b.remainingPct ?? 50) - Number(a.remainingPct ?? 50)
  })
  const active = roster.filter((a: any) => a.available)
  const visible = showAll ? roster : active
  const breaker = snap.circuitBreaker || {}

  return (
    <div className="fd-rail-scroll">
      <div className="fd-rail-section-head">
        <span className="fd-rail-section-title">CodexBar 实时额度池 ({active.length})</span>
        <span className="fd-subtle-meta">已用≥{snap.policy?.quotaHardStopPct ?? 95}%熔断</span>
      </div>
      {breaker.tripped && <div className="fd-err-banner">额度熔断：{breaker.reason || '已触发'}</div>}
      <div className="fd-quota-list">
        {visible.map((a: any) => {
          const rem = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : null
          const wins = Array.isArray(a.quotaWindows) ? a.quotaWindows : []
          const cd = snap.infraCooldowns?.[String(a.id || '').toLowerCase()]
          const cdMins = cd ? Math.max(1, Math.ceil(Number(cd.remainingSec || 60) / 60)) : 0
          const tone = a.depleted ? 'danger' : cd || (rem !== null && rem <= 20) ? 'warn' : 'ok'
          const offlineLabel = a.id === 'local-qwen' ? '离线' : '未装'
          return (
            <div key={a.id} className={`fd-quota-card${!a.available ? ' is-dim' : ''}`}>
              <div className="fd-quota-head">
                <div className="fd-row-gap">
                  <VendorIcon agentId={a.id} vendor={a.vendor} size={14} />
                  <span className="fd-quota-name">{a.label}</span>
                  {cd && (
                    <span
                      className="fd-chip-meta tone-warn"
                      title={`近 10 分钟基础故障 ${cd.count} 次（剩余冷却约 ${cdMins} 分钟，派发自动降权）${cd.reason ? `：${cd.reason}` : ''}`}
                    >
                      冷却 {cdMins}m
                    </span>
                  )}
                </div>
                <span className={`fd-quota-pct tone-${tone} mono tnum`}>
                  {!a.available ? offlineLabel : rem !== null ? `${rem}%` : '就绪'}
                </span>
              </div>
              {cd && (
                <div className="fd-quota-cd-note" title={cd.reason || undefined}>
                  近10分故障 {cd.count} 次 · 派发降权{cd.reason ? ` · ${cd.reason}` : ''}
                </div>
              )}
              {wins.length > 0 ? (
                <div className="fd-quota-wins">
                  {wins.slice(0, 4).map((w: any, wi: number) => {
                    const p = Math.max(0, Math.min(100, Number(w.remainingPct ?? 0)))
                    const wTone = p <= 10 ? 'danger' : p <= 25 ? 'warn' : 'ok'
                    return (
                      <div key={wi} className="fd-quota-win-row">
                        <span className="fd-quota-win-label">{w.label || w.name}</span>
                        <div className="fd-bar-track">
                          <div className={`fd-bar-fill tone-${wTone}`} style={{ width: `${p}%` }} />
                        </div>
                        <span className="fd-quota-win-val mono tnum">{p}%</span>
                        <span className="fd-quota-win-reset">{formatResetShort(w.resetsAt)}</span>
                      </div>
                    )
                  })}
                </div>
              ) : (
                rem !== null && (
                  <div className="fd-bar-track">
                    <div className={`fd-bar-fill tone-${tone}`} style={{ width: `${Math.max(0, Math.min(100, rem))}%` }} />
                  </div>
                )
              )}
            </div>
          )
        })}
      </div>
      {roster.length > active.length && (
        <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={() => setShowAll(!showAll)}>
          {showAll ? '仅看可用模型' : `显示离线/未装 (${roster.length - active.length})`}
        </button>
      )}
    </div>
  )
}

export interface RolesPanelProps {
  snap: SupervisorSnapshot
  onSavePolicy: (patch: Record<string, any>) => Promise<void>
  onDistillExperience: () => Promise<void> | void
  onPromoteRule: (ruleId: string) => Promise<void> | void
  onRejectRule: (ruleId: string) => Promise<void> | void
  onToast: (msg: string) => void
}

export function RolesPanel({
  snap,
  onSavePolicy,
  onDistillExperience,
  onPromoteRule,
  onRejectRule,
  onToast
}: RolesPanelProps) {
  const [subTab, setSubTab] = useState<'roles' | 'engine'>('roles')
  const [confirmReset, setConfirmReset] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [probingModel, setProbingModel] = useState(false)
  const [probeResult, setProbeResult] = useState<any | null>(null)
  const [eddLoading, setEddLoading] = useState<string | null>(null)
  const [eddReport, setEddReport] = useState<any | null>(null)
  const [applyingThresh, setApplyingThresh] = useState(false)
  const [cliOpen, setCliOpen] = useState(false)
  const [cliLoading, setCliLoading] = useState(false)
  const [cliMatrix, setCliMatrix] = useState<any | null>(null)
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const activeWorktreePath = snap.activeThread?.worktreePath || (snap as any).activeWorktreePath || ''
  const activeProjectId =
    (snap.activeThread as any)?.projectName ||
    snap.activeThread?.worktreeName ||
    (activeWorktreePath ? activeWorktreePath.split(/[\\/]/).filter(Boolean).pop() : '') ||
    'conductor'

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
    }
  }, [])

  const roster = (snap.roster || []).filter((a: any) => a.available)
  const policy = snap.policy || {}
  const bindings = policy.roleBindings || {}
  const profiles = policy.roleProfiles || {}
  const roles = [
    { id: 'architect', label: '架构规划 (architect)' },
    { id: 'implement', label: '编码实现 (implement)' },
    { id: 'review', label: '跨厂审查 (review)' },
    { id: 'research', label: '只读调研 (research)' },
    { id: 'debug', label: '故障排查 (debug)' }
  ]

  const handleResetRoles = async () => {
    if (resetting) return
    if (!confirmReset) {
      setConfirmReset(true)
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current)
      resetTimerRef.current = setTimeout(() => {
        setConfirmReset(false)
        resetTimerRef.current = null
      }, 3200)
      return
    }
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current)
      resetTimerRef.current = null
    }
    setConfirmReset(false)
    setResetting(true)
    try {
      await onSavePolicy({ reset: true })
    } finally {
      setResetting(false)
    }
  }

  const handleProbeDecision = async () => {
    if (probingModel) return
    setProbingModel(true)
    try {
      const res = await supervisorApi.probeDecisionModel()
      setProbeResult(res)
      if (res?.ok) onToast(`决策模型在线：${res.activeEngine || 'SystemOne'} (${res.latencyMs ?? 0}ms)`)
      else onToast(`决策模型探测降级：${res?.fallbackReason || res?.error || '已回退本地 Bandit'}`)
    } catch (err: any) {
      onToast(`决策模型探测失败：${err?.message || err}`)
    } finally {
      setProbingModel(false)
    }
  }

  const runEddEval = async (mode: 'offline' | 'live' | 'events') => {
    if (eddLoading) return
    setEddLoading(mode)
    try {
      const res = await supervisorApi.runEddEval({ mode, threadId: snap.activeThread?.id || null, gateMode: 'shadow' })
      if (res?.ok) {
        setEddReport(res)
        const acc = res.metrics?.accuracy != null ? `${Math.round(res.metrics.accuracy * 100)}%` : '-'
        onToast(
          `EDD ${mode === 'live' ? '实机评测' : mode === 'events' ? '工单审计' : '离线回归'}完成：${res.metrics?.decided ?? 0}/${res.metrics?.total ?? 0}（准确率 ${acc}）`
        )
      } else {
        onToast(`EDD 评测失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`EDD 评测异常：${err?.message || err}`)
    } finally {
      setEddLoading(null)
    }
  }

  const applyCalibratedThresholds = async () => {
    if (applyingThresh || !eddReport?.calibration) return
    const nextThresholds: Record<string, { pass: number; fail: number }> = {}
    for (const gate of ['guard', 'supervision', 'grounding', 'memoryGate']) {
      const c = eddReport.calibration?.[gate]
      if (c && Number.isFinite(c.recommendedPass) && Number.isFinite(c.recommendedFail) && c.recommendedFail < c.recommendedPass) {
        nextThresholds[gate] = { pass: Number(c.recommendedPass), fail: Number(c.recommendedFail) }
      }
    }
    if (Object.keys(nextThresholds).length === 0) {
      onToast('当前报告无可应用的有效校准阈值')
      return
    }
    setApplyingThresh(true)
    try {
      await onSavePolicy({ decisionHarness: { thresholds: nextThresholds } })
      onToast(`已将 ${Object.keys(nextThresholds).length} 道护栏校准阈值写入策略`)
    } finally {
      setApplyingThresh(false)
    }
  }

  const toggleCliMatrix = async () => {
    const next = !cliOpen
    setCliOpen(next)
    if (next && !cliMatrix && !cliLoading) {
      setCliLoading(true)
      try {
        const res = await supervisorApi.getCliCapabilities()
        if (res?.ok && res.matrix) setCliMatrix(res.matrix)
        else onToast(`加载 CLI 能力矩阵失败：${res?.error || '未知错误'}`)
      } catch (err: any) {
        onToast(`加载 CLI 能力矩阵失败：${err?.message || err}`)
      } finally {
        setCliLoading(false)
      }
    }
  }

  const curBackend = String(policy.decisionBackend || 'local-bandit').toLowerCase()
  const curEndpoint = String(policy.decisionEndpoint || '')
  const curDecisionModel = String(policy.decisionModel || '')
  const isSenseNovaModel = /sensenova/i.test(curDecisionModel) || /:8095\b/.test(curEndpoint)
  const isLemonModel = /lemon/i.test(curDecisionModel)
  const isSystemOneActive = curBackend !== 'local-bandit' && /\/systemone/i.test(curEndpoint)
  const activePreset =
    curBackend === 'local-bandit'
      ? 'bandit'
      : isSenseNovaModel
        ? 'sensenova'
        : isLemonModel
          ? 'lemon'
          : 'nemotron'
  const curHarness = {
    contextReadiness: policy.decisionHarness?.contextReadiness || 'shadow',
    guard: policy.decisionHarness?.guard || 'shadow',
    supervision: policy.decisionHarness?.supervision || 'shadow',
    grounding: policy.decisionHarness?.grounding || 'shadow',
    memoryGate: policy.decisionHarness?.memoryGate || 'shadow'
  }
  const harnessGates = [
    { key: 'contextReadiness' as const, label: '资料完备', allowEnforce: true },
    { key: 'guard' as const, label: '执行防护', allowEnforce: true },
    { key: 'supervision' as const, label: '语义监督', allowEnforce: false },
    { key: 'grounding' as const, label: '汇报核实', allowEnforce: true },
    { key: 'memoryGate' as const, label: '记忆准入', allowEnforce: true }
  ]
  const gateLabels: Record<string, string> = { off: '关', shadow: '观察', enforce: '拦截' }

  return (
    <div className="fd-rail-scroll">
      <div className="fd-subseg" role="tablist" aria-label="配队与决策视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'roles'}
          className={`fd-subseg-btn${subTab === 'roles' ? ' is-active' : ''}`}
          onClick={() => setSubTab('roles')}
        >
          <Sliders size={11} />
          <span>角色配队 &amp; CLI</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'engine'}
          className={`fd-subseg-btn${subTab === 'engine' ? ' is-active' : ''}`}
          onClick={() => setSubTab('engine')}
        >
          <Cpu size={11} />
          <span>决策模型 · FuguNano</span>
        </button>
      </div>

      {subTab === 'roles' ? (
        <>
          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">角色配队与单权威路由</span>
            <button
              type="button"
              className={`fd-btn-ghost fd-btn-xs${confirmReset ? ' is-danger' : ''}`}
              disabled={resetting}
              title={confirmReset ? '再点一次重置全部 5 个角色为自动路由' : '重置所有角色配队为自动'}
              onClick={handleResetRoles}
            >
              {resetting ? '重置中…' : confirmReset ? '确认重置？' : '重置自动'}
            </button>
          </div>

          <div className="fd-roles-list">
            {roles.map((r) => {
              const curAgent = bindings[r.id] || 'auto'
              const prof = profiles[r.id] || {}
              const modelSuggestions = resolveAgentModelSuggestions(curAgent, roster, snap.agentModels, snap.cliCapabilities)
              return (
                <div key={r.id} className="fd-role-card">
                  <div className="fd-role-label">{r.label}</div>
                  <div className="fd-role-grid">
                    <select
                      className="fd-select"
                      value={curAgent}
                      onChange={(e) => {
                        const nextAgent = e.target.value
                        onSavePolicy({
                          roleBindings: { ...bindings, [r.id]: nextAgent },
                          roleProfiles: { ...profiles, [r.id]: { ...prof, model: '' } }
                        })
                      }}
                    >
                      <option value="auto">自动选厂 (FuguNano × SystemOne)</option>
                      {roster.map((a: any) => (
                        <option key={a.id} value={a.id}>
                          {a.label} ({a.remainingPct ?? '?'}%)
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      className="fd-input fd-role-model mono"
                      list={`dl-role-model-${r.id}`}
                      placeholder={curAgent === 'auto' ? '模型：自动' : '模型：默认（可覆盖）'}
                      defaultValue={prof.model || ''}
                      key={`${r.id}-${curAgent}-${prof.model || ''}`}
                      onBlur={(e) => {
                        const nextModel = e.target.value.trim()
                        if (nextModel !== String(prof.model || '')) {
                          onSavePolicy({ roleProfiles: { ...profiles, [r.id]: { ...prof, model: nextModel } } })
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                      }}
                    />
                    <datalist id={`dl-role-model-${r.id}`}>
                      {modelSuggestions.map((m) => {
                        const id = typeof m === 'string' ? m : m.id
                        const label = typeof m === 'string' ? m : m.label || m.id
                        return <option key={id} value={id} label={label} />
                      })}
                    </datalist>
                    <select
                      className="fd-select"
                      value={prof.effort || 'auto'}
                      onChange={(e) => onSavePolicy({ roleProfiles: { ...profiles, [r.id]: { ...prof, effort: e.target.value } } })}
                    >
                      <option value="auto">思考: 自动</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                      <option value="max">max</option>
                    </select>
                    <select
                      className="fd-select"
                      value={prof.context || 'auto'}
                      onChange={(e) => onSavePolicy({ roleProfiles: { ...profiles, [r.id]: { ...prof, context: e.target.value } } })}
                    >
                      <option value="auto">窗口: 默认</option>
                      <option value="compact">128K</option>
                      <option value="standard">256K</option>
                      <option value="large">500K</option>
                      <option value="max_1m">1M</option>
                    </select>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="fd-rail-divider" />

          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">多厂 CLI 能力与斜杠矩阵</span>
            <button type="button" className="fd-btn-ghost fd-btn-xs" onClick={toggleCliMatrix}>
              <Terminal size={11} />
              <span>{cliOpen ? '收起矩阵' : '查看矩阵'}</span>
            </button>
          </div>

          {cliOpen && (
            <div className="fd-cli-matrix">
              {cliLoading ? (
                <div className="fd-rail-empty">正在读取多厂 CLI 能力矩阵…</div>
              ) : !cliMatrix?.vendors?.length ? (
                <div className="fd-rail-empty">暂无可用 CLI 能力数据。</div>
              ) : (
                cliMatrix.vendors.slice(0, 10).map((v: any) => {
                  const nativeCount = Array.isArray(v.nativeSlashCommands) ? v.nativeSlashCommands.length : 0
                  const emuCount = Array.isArray(v.promptEmulatedSlashCommands) ? v.promptEmulatedSlashCommands.length : 0
                  return (
                    <div key={v.agentId} className="fd-cli-row">
                      <div className="fd-cli-row-head">
                        <span className="mono">{v.agentId}</span>
                        <div className="fd-row-gap">
                          {!v.supportsHeadless && <span className="fd-chip-meta tone-warn">非静默</span>}
                          {v.supportsSubagents && <span className="fd-chip-meta tone-accent">子代理</span>}
                          {nativeCount > 0 && <span className="fd-chip-meta tone-ok">原生 {nativeCount}</span>}
                          {emuCount > 0 && <span className="fd-chip-meta">转译 {emuCount}</span>}
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">SystemOne 决策引擎</span>
            <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={probingModel} onClick={handleProbeDecision}>
              <RefreshCw size={11} className={probingModel ? 'fd-spin' : ''} />
              <span>{probingModel ? '探测中…' : '连通探测'}</span>
            </button>
          </div>

          <div className="fd-engine-card">
            <div className="fd-engine-head">
              <div className="fd-row-gap">
                <span className={`fd-live-dot ${isSystemOneActive ? 'tone-ok' : 'tone-accent'}`} />
                <strong className="fd-engine-name">
                  {activePreset === 'bandit'
                    ? 'Local Bandit (零延迟)'
                    : activePreset === 'sensenova'
                      ? 'SenseNova-Decision-4B'
                      : activePreset === 'lemon'
                        ? 'LemonDecider-4B (MPS)'
                        : 'Nemotron-3.5-8B (MPS)'}
                </strong>
              </div>
              {probeResult && (
                <span className={`fd-status-pill ${probeResult.ok ? 'tone-ok' : 'tone-warn'} mono tnum`}>
                  {probeResult.ok ? `在线 ${probeResult.latencyMs ?? 0}ms` : '已降级'}
                </span>
              )}
            </div>

            <div className="fd-engine-readout mono">
              {activePreset === 'bandit'
                ? 'local-bandit'
                : activePreset === 'sensenova'
                  ? 'SenseNova-Decision-4B @ :8095'
                  : curEndpoint || 'http://127.0.0.1:8094/v1/systemone'}
            </div>

            <div className="fd-engine-presets">
              <button
                type="button"
                className={`fd-strategy-opt${activePreset === 'sensenova' ? ' is-active' : ''}`}
                onClick={() =>
                  onSavePolicy({
                    decisionBackend: 'local-http',
                    decisionEndpoint: 'http://127.0.0.1:8095/v1/systemone',
                    decisionModel: 'sensenova/SenseNova-Decision-4B'
                  })
                }
              >
                SenseNova-4B
              </button>
              <button
                type="button"
                className={`fd-strategy-opt${activePreset === 'nemotron' ? ' is-active' : ''}`}
                onClick={() =>
                  onSavePolicy({
                    decisionBackend: 'local-http',
                    decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
                    decisionModel: 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16'
                  })
                }
              >
                Nemotron-8B
              </button>
              <button
                type="button"
                className={`fd-strategy-opt${activePreset === 'lemon' ? ' is-active' : ''}`}
                onClick={() =>
                  onSavePolicy({
                    decisionBackend: 'local-http',
                    decisionEndpoint: 'http://127.0.0.1:8094/v1/systemone',
                    decisionModel: 'inclusionAI/LemonDecider-4B-preview'
                  })
                }
              >
                Lemon-4B
              </button>
              <button
                type="button"
                className={`fd-strategy-opt${activePreset === 'bandit' ? ' is-active' : ''}`}
                onClick={() => onSavePolicy({ decisionBackend: 'local-bandit' })}
              >
                本地 Bandit
              </button>
            </div>

            <div className="fd-harness-list">
              {harnessGates.map((g) => {
                const curVal = curHarness[g.key]
                const modes = g.allowEnforce ? (['off', 'shadow', 'enforce'] as const) : (['off', 'shadow'] as const)
                return (
                  <div key={g.key} className="fd-harness-row">
                    <span className="fd-harness-label">{g.label}</span>
                    <div className="fd-harness-seg">
                      {modes.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={`fd-harness-pill${
                            curVal === m ? (m === 'enforce' ? ' is-enforce' : m === 'shadow' ? ' is-active' : ' is-off') : ''
                          }`}
                          onClick={() => curVal !== m && onSavePolicy({ decisionHarness: { [g.key]: m } })}
                        >
                          {gateLabels[m]}
                        </button>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="fd-rail-divider" />

          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">工程纪律与防漂移（v16 融合）</span>
            <span className="fd-subtle-meta mono">Ponytail · TDD · Budget</span>
          </div>

          <RailDisciplineCard
            policy={policy}
            activePreset={activePreset}
            curDecisionModel={curDecisionModel}
            curEndpoint={curEndpoint}
            onSavePolicy={onSavePolicy}
          />

          <div className="fd-rail-divider" />

          <RailBlackboardTab
            snap={snap}
            activeProjectId={activeProjectId}
            activeWorktreePath={activeWorktreePath}
            onDistillExperience={onDistillExperience}
            onPromoteRule={onPromoteRule}
            onRejectRule={onRejectRule}
            onToast={onToast}
          />

          <div className="fd-rail-divider" />

          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">EDD 评测与校准</span>
            <div className="fd-row-gap">
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(eddLoading)}
                title="运行 20 条黄金样本零 LLM 离线回归"
                onClick={() => runEddEval('offline')}
              >
                {eddLoading === 'offline' ? '回归中…' : '离线回归'}
              </button>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(eddLoading)}
                title="直连本机 SystemOne 模型实跑 20 条黄金评测"
                onClick={() => runEddEval('live')}
              >
                {eddLoading === 'live' ? '实测中…' : '实机评测'}
              </button>
              <button
                type="button"
                className="fd-btn-ghost fd-btn-xs"
                disabled={Boolean(eddLoading)}
                title="审计当前工单 events.jsonl 中的真实 judge.* 样本"
                onClick={() => runEddEval('events')}
              >
                {eddLoading === 'events' ? '审计中…' : '工单审计'}
              </button>
            </div>
          </div>

          {eddReport ? (
            <div className="fd-edd-card">
              <div className="fd-edd-kpis">
                <div className="fd-edd-kpi">
                  <span className="fd-subtle-meta">已判/总计</span>
                  <strong className="mono tnum">
                    {eddReport.metrics?.decided ?? 0}/{eddReport.metrics?.total ?? 0}
                  </strong>
                </div>
                <div className="fd-edd-kpi">
                  <span className="fd-subtle-meta">准确率</span>
                  <strong className="mono tnum">
                    {eddReport.metrics?.accuracy != null ? `${Math.round(eddReport.metrics.accuracy * 100)}%` : '-'}
                  </strong>
                </div>
                <div className="fd-edd-kpi">
                  <span className="fd-subtle-meta">FPR / FNR</span>
                  <strong className="mono tnum">
                    {eddReport.metrics?.falsePositiveRate != null ? `${Math.round(eddReport.metrics.falsePositiveRate * 100)}%` : '-'} /{' '}
                    {eddReport.metrics?.falseNegativeRate != null ? `${Math.round(eddReport.metrics.falseNegativeRate * 100)}%` : '-'}
                  </strong>
                </div>
                <div className="fd-edd-kpi">
                  <span className="fd-subtle-meta">P50 / P95</span>
                  <strong className="mono tnum">
                    {eddReport.metrics?.p50LatencyMs ?? 0}/{eddReport.metrics?.p95LatencyMs ?? 0}ms
                  </strong>
                </div>
              </div>

              <div className="fd-edd-gates">
                {(['guard', 'supervision', 'grounding', 'memoryGate'] as const).map((g) => {
                  const labels: Record<string, string> = {
                    guard: '执行防护',
                    supervision: '语义监督',
                    grounding: '汇报核实',
                    memoryGate: '记忆准入'
                  }
                  const cal = eddReport.calibration?.[g]
                  const gm = eddReport.metrics?.perGate?.[g] || eddReport.metrics?.byGate?.[g]
                  const readiness = cal?.readiness || 'NEEDS_MORE_SAMPLES'
                  const tone = readiness === 'READY' ? 'tone-ok' : readiness === 'NEEDS_TUNING' ? 'tone-warn' : 'tone-neutral'
                  const readyText = readiness === 'READY' ? '可升拦截' : readiness === 'NEEDS_TUNING' ? '待调优' : '样本不足'
                  return (
                    <div key={g} className="fd-edd-row" title={cal?.reason || ''}>
                      <span className="fd-edd-gate-name">{labels[g]}</span>
                      <span className="fd-subtle-meta mono tnum">
                        {gm?.accuracy != null ? `${Math.round(gm.accuracy * 100)}%` : '-'}
                      </span>
                      <span className="fd-subtle-meta mono tnum">
                        {cal?.recommendedPass ?? '-'} / {cal?.recommendedFail ?? '-'}
                      </span>
                      <span className={`fd-status-pill ${tone}`}>{readyText}</span>
                    </div>
                  )
                })}
              </div>

              <div className="fd-edd-foot">
                <span className="fd-subtle-meta">
                  模式：{eddReport.mode === 'live' ? '实机 SystemOne' : eddReport.mode === 'events' ? '真实工单事件' : '离线黄金集'}
                </span>
                <button
                  type="button"
                  className="fd-btn-ghost fd-btn-xs"
                  disabled={applyingThresh}
                  title="将本次校准推荐阈值写入 routing-policy.json"
                  onClick={applyCalibratedThresholds}
                >
                  {applyingThresh ? '写入中…' : '应用校准阈值'}
                </button>
              </div>
            </div>
          ) : (
            <div className="fd-rail-empty">
              点击「离线回归」「实机评测」或「工单审计」，查看四门护栏准确率、P50/P95 延迟与校准就绪度。
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function FleetPanel({ snap, probing, onProbe }: { snap: SupervisorSnapshot; probing: boolean; onProbe: () => void }) {
  const hosts = snap.fleet?.hosts || []
  const onlineCount = hosts.filter((h) => h.online === true).length
  return (
    <div className="fd-rail-scroll">
      <div className="fd-rail-section-head">
        <span className="fd-rail-section-title">
          Homelab 机队 ({onlineCount}/{hosts.length})
        </span>
        <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={probing} onClick={onProbe}>
          <RefreshCw size={11} className={probing ? 'fd-spin' : ''} />
          <span>{probing ? '探测中…' : '探测'}</span>
        </button>
      </div>
      <div className="fd-fleet-list">
        {hosts.map((h) => (
          <div key={h.id} className={`fd-fleet-card${h.online === false ? ' is-offline' : ''}`}>
            <div className="fd-quota-head">
              <div className="fd-row-gap">
                <span
                  className={`fd-live-dot ${h.online === true ? 'tone-ok' : h.online === false ? 'tone-danger' : 'tone-neutral'}`}
                />
                <span className="fd-quota-name">{h.id}</span>
                {h.supportsEgo && <span className="fd-chip-meta tone-accent">Ego</span>}
              </div>
              <span className={`fd-subtle-meta mono tnum${h.online === false ? ' tone-danger' : ''}`}>
                {h.isLocal ? '本机' : h.online === true ? `${h.ms ?? 0}ms` : h.online === false ? '离线' : '未测'}
              </span>
            </div>
            <div className="fd-fleet-sub">
              {h.label} · {h.os || 'host'}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
