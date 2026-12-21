import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  BookOpen,
  Cpu,
  Database,
  Download,
  FlaskConical,
  Layers,
  RefreshCw,
  ShieldCheck,
  Sparkles
} from 'lucide-react'
import { copyTextToClipboard } from '../../../../ui-shared/ipc'
import { supervisorApi } from '../../lib/supervisorApi'
import { SupervisorSnapshot } from '../../lib/types'

export interface RailBlackboardTabProps {
  snap: SupervisorSnapshot
  activeProjectId: string
  activeWorktreePath: string
  onDistillExperience: () => Promise<void> | void
  onPromoteRule: (ruleId: string) => Promise<void> | void
  onRejectRule: (ruleId: string) => Promise<void> | void
  onToast: (msg: string) => void
}

export function RailBlackboardTab({
  snap,
  activeProjectId,
  activeWorktreePath,
  onDistillExperience,
  onPromoteRule,
  onRejectRule,
  onToast
}: RailBlackboardTabProps) {
  const [knowledgeStat, setKnowledgeStat] = useState<any | null>(null)
  const [blackboardEntries, setBlackboardEntries] = useState<any[]>([])
  const [boardLoading, setBoardLoading] = useState(false)
  const [okfBusy, setOkfBusy] = useState<string | null>(null)
  const [distilling, setDistilling] = useState(false)
  const [exportingDs, setExportingDs] = useState(false)
  const [busyRuleId, setBusyRuleId] = useState<string | null>(null)
  const [confirmRejectId, setConfirmRejectId] = useState<string | null>(null)
  const [abBusyRuleId, setAbBusyRuleId] = useState<string | null>(null)
  const [abReports, setAbReports] = useState<Record<string, any>>({})
  const rejectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const exp = snap.experience || {}
  const rules = exp.playbook?.rules || []
  const threadId = snap.activeThread?.id || null

  const refreshKnowledgeStatus = async () => {
    try {
      const res = await supervisorApi.getKnowledgeStatus({
        projectId: activeProjectId,
        repoPath: activeWorktreePath
      })
      if (res?.ok) setKnowledgeStat(res)
    } catch {
      // fail-open
    }
  }

  const refreshBlackboard = async () => {
    if (!threadId) return
    setBoardLoading(true)
    try {
      const res = await supervisorApi.getBlackboard({ threadId, limit: 12 })
      if (Array.isArray(res?.entries)) setBlackboardEntries(res.entries)
      else if (Array.isArray(res?.items)) setBlackboardEntries(res.items)
    } catch {
      // fail-open
    } finally {
      setBoardLoading(false)
    }
  }

  useEffect(() => {
    void refreshKnowledgeStatus()
    void refreshBlackboard()
  }, [activeProjectId, activeWorktreePath, threadId])

  useEffect(() => {
    return () => {
      if (rejectTimerRef.current) clearTimeout(rejectTimerRef.current)
    }
  }, [])

  const handleCompileOkf = async () => {
    if (okfBusy) return
    setOkfBusy('compile')
    try {
      const res = await supervisorApi.compileProjectOkf({
        projectId: activeProjectId,
        projectName: activeProjectId,
        repoPath: activeWorktreePath
      })
      if (res?.ok) {
        const vl = res.validation?.vaultLint?.ok ? 'vault-lint ✓' : 'OKF ✓'
        const ml = res.validation?.memfwLint?.ok ? 'memfw-lint ✓' : ''
        onToast(`已编译 ${res.noteCount || 0} 张三层 OKF 口径卡（${[vl, ml].filter(Boolean).join(' · ')}）`)
        await refreshKnowledgeStatus()
      } else {
        onToast(`OKF 编译失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`OKF 编译异常：${err?.message || err}`)
    } finally {
      setOkfBusy(null)
    }
  }

  const handleStageOkf = async () => {
    if (okfBusy) return
    setOkfBusy('stage')
    try {
      const res = await supervisorApi.stageOkfCandidates({ projectId: activeProjectId })
      if (res?.ok) {
        const staged = res.result?.staged ?? res.result?.imported ?? res.result?.candidates ?? 0
        onToast(`已通过核实盾牌送入 memfw 候选审阅区（${staged} 条待审，不直写权威库）`)
      } else {
        onToast(`送审 memfw 失败：${res?.error || '请先编译 OKF 口径包'}`)
      }
    } catch (err: any) {
      onToast(`送审 memfw 异常：${err?.message || err}`)
    } finally {
      setOkfBusy(null)
    }
  }

  const handleExportOkfGraph = async () => {
    if (okfBusy) return
    setOkfBusy('graph')
    try {
      const res = await supervisorApi.exportOkfGraph({ projectId: activeProjectId })
      if (res?.ok && res.htmlPath) {
        await copyTextToClipboard(res.htmlPath)
        onToast('已导出 3D WebGL 知识图谱（路径已复制）')
        await refreshKnowledgeStatus()
      } else {
        onToast(`导出 3D 图谱失败：${res?.error || '请先编译 OKF 口径包'}`)
      }
    } catch (err: any) {
      onToast(`导出 3D 图谱异常：${err?.message || err}`)
    } finally {
      setOkfBusy(null)
    }
  }

  const handleDistill = async () => {
    if (distilling) return
    setDistilling(true)
    try {
      await onDistillExperience()
    } finally {
      setDistilling(false)
    }
  }

  const handleExportDataset = async () => {
    if (exportingDs) return
    setExportingDs(true)
    try {
      const res = await supervisorApi.exportDecisionDataset()
      if (res?.ok) onToast(`已导出 ${res.count ?? res.exported ?? 0} 条 FuguNano 决策样本`)
      else onToast(res?.error || '暂无可导出的已验证样本')
    } catch (err: any) {
      onToast(`导出样本失败：${err?.message || err}`)
    } finally {
      setExportingDs(false)
    }
  }

  const handleRunAbRegression = async (ruleId?: string) => {
    const key = ruleId || '__global__'
    if (abBusyRuleId) return
    setAbBusyRuleId(key)
    try {
      const res = await supervisorApi.runAbRegression({ ruleId: ruleId || null, usePromptfoo: true })
      if (res?.ok) {
        setAbReports((prev) => ({ ...prev, [key]: res }))
        const eng = res.engine === 'promptfoo' ? 'Promptfoo' : '内置引擎'
        onToast(
          `${eng} A/B 复验：${res.baseline?.accuracyRate ?? 0}% → ${res.candidate?.accuracyRate ?? 0}%（修复 ${res.delta?.fixes ?? 0} / 回退 ${res.delta?.regressions ?? 0}）`
        )
      } else {
        onToast(`A/B 复验失败：${res?.error || '未知错误'}`)
      }
    } catch (err: any) {
      onToast(`A/B 复验异常：${err?.message || err}`)
    } finally {
      setAbBusyRuleId(null)
    }
  }

  const handlePromote = async (ruleId: string) => {
    if (busyRuleId) return
    setBusyRuleId(ruleId)
    try {
      await onPromoteRule(ruleId)
    } finally {
      setBusyRuleId(null)
    }
  }

  const handleReject = async (ruleId: string) => {
    if (busyRuleId) return
    if (confirmRejectId !== ruleId) {
      setConfirmRejectId(ruleId)
      if (rejectTimerRef.current) clearTimeout(rejectTimerRef.current)
      rejectTimerRef.current = setTimeout(() => {
        setConfirmRejectId((cur) => (cur === ruleId ? null : cur))
        rejectTimerRef.current = null
      }, 3200)
      return
    }
    if (rejectTimerRef.current) {
      clearTimeout(rejectTimerRef.current)
      rejectTimerRef.current = null
    }
    setConfirmRejectId(null)
    setBusyRuleId(ruleId)
    try {
      await onRejectRule(ruleId)
    } finally {
      setBusyRuleId(null)
    }
  }

  return (
    <>
      <div className="fd-rail-section-head">
        <span className="fd-rail-section-title">OKF 三层知识引擎</span>
        <div className="fd-row-gap">
          <button
            type="button"
            className="fd-btn-ghost fd-btn-xs"
            disabled={Boolean(okfBusy)}
            title="编译 L1 语义 / L2 本体 / L3 物理 OKF v0.3 口径包并校验"
            onClick={handleCompileOkf}
          >
            <Layers size={11} className={okfBusy === 'compile' ? 'fd-spin' : ''} />
            <span>{okfBusy === 'compile' ? '编译中…' : '编译 OKF'}</span>
          </button>
          <button
            type="button"
            className="fd-btn-ghost fd-btn-xs"
            disabled={Boolean(okfBusy) || !knowledgeStat?.okf?.exists}
            title="经 memfw okf import 送入候选审阅区（永不直写权威库）"
            onClick={handleStageOkf}
          >
            <BookOpen size={11} />
            <span>{okfBusy === 'stage' ? '送审中…' : '送审 memfw'}</span>
          </button>
        </div>
      </div>

      <div className="fd-okf-card">
        <div className="fd-engine-head">
          <span className="fd-subtle-meta mono">{activeProjectId}</span>
          <span
            className={`fd-status-pill ${
              !knowledgeStat?.okf?.exists
                ? 'tone-muted'
                : knowledgeStat.okf.stale
                  ? 'tone-warn'
                  : 'tone-ok'
            }`}
          >
            {!knowledgeStat?.okf?.exists
              ? '未编译'
              : knowledgeStat.okf.stale
                ? `陈旧 (${knowledgeStat.okf.staleCount})`
                : `OKF v0.3 · ${knowledgeStat.okf.noteCount} 卡`}
          </span>
        </div>
        <div className="fd-toolchain-row">
          {[
            { label: 'OKF', ok: knowledgeStat?.okf?.toolchain?.vaultLint?.available },
            { label: 'markitdown', ok: knowledgeStat?.okf?.toolchain?.markitdown?.available },
            { label: 'memfw', ok: knowledgeStat?.okf?.toolchain?.memfw?.available },
            { label: 'promptfoo', ok: knowledgeStat?.okf?.toolchain?.promptfoo?.available }
          ].map((t) => (
            <span key={t.label} className={`fd-tool-chip${t.ok ? ' is-ok' : ''}`}>
              <span className={`fd-live-dot ${t.ok ? 'tone-ok' : 'tone-muted'}`} />
              <span>{t.label}</span>
            </span>
          ))}
          {knowledgeStat?.okf?.exists && (
            <button
              type="button"
              className="fd-btn-ghost fd-btn-xs"
              style={{ marginLeft: 'auto' }}
              disabled={Boolean(okfBusy)}
              onClick={handleExportOkfGraph}
            >
              {okfBusy === 'graph' ? '导出中…' : '3D 图谱'}
            </button>
          )}
        </div>
      </div>

      {blackboardEntries.length > 0 && (
        <>
          <div className="fd-rail-divider" />
          <div className="fd-rail-section-head">
            <span className="fd-rail-section-title">会话黑板 ({blackboardEntries.length})</span>
            <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={boardLoading} onClick={refreshBlackboard}>
              <RefreshCw size={11} className={boardLoading ? 'fd-spin' : ''} />
              <span>刷新</span>
            </button>
          </div>
          <div className="fd-rules-list">
            {blackboardEntries.slice(0, 6).map((entry: any, i: number) => (
              <div key={`${entry.kind || 'note'}-${entry.key || i}`} className="fd-rule-card">
                <div className="fd-rule-head">
                  <span className="mono">{entry.key || entry.id || `#${i + 1}`}</span>
                  {entry.kind && <span className="fd-chip-meta">{entry.kind}</span>}
                </div>
                {(entry.summary || entry.value) && (
                  <div className="fd-rule-sub">{String(entry.summary || entry.value).slice(0, 140)}</div>
                )}
              </div>
            ))}
          </div>
        </>
      )}

      <div className="fd-rail-divider" />

      <div className="fd-rail-section-head">
        <span
          className="fd-rail-section-title"
          title={`${exp.sampleCount || 0} 条路由经验样本 · ${knowledgeStat?.feedback?.total ?? 0} 条反馈回归用例`}
        >
          FuguNano ({exp.sampleCount || 0}·{knowledgeStat?.feedback?.total ?? 0}回)
        </span>
        <div className="fd-row-gap">
          <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={exportingDs} onClick={handleExportDataset}>
            <Download size={11} />
            <span>{exportingDs ? '导出中…' : '导出样本'}</span>
          </button>
          <button type="button" className="fd-btn-ghost fd-btn-xs" disabled={distilling} onClick={handleDistill}>
            <Sparkles size={11} className={distilling ? 'fd-spin' : ''} />
            <span>{distilling ? '提炼中…' : '提炼规则'}</span>
          </button>
        </div>
      </div>

      <div className="fd-fusion-flow" title="FuguNano 经验账本与 SystemOne 决策模型协同闭环">
        <span className="fd-fusion-node">
          <Database size={10} />
          <span>FuguNano</span>
        </span>
        <ArrowRight size={10} className="fd-muted-icon" />
        <span className="fd-fusion-node">
          <Cpu size={10} />
          <span>SystemOne 融合</span>
        </span>
        <ArrowRight size={10} className="fd-muted-icon" />
        <span className="fd-fusion-node">
          <ShieldCheck size={10} />
          <span>memfw 规则</span>
        </span>
      </div>

      {rules.length === 0 ? (
        <div className="fd-rail-empty">暂无提炼规则。持续运行带跨厂审查的任务后，点击「提炼规则」沉淀高胜率配队。</div>
      ) : (
        <div className="fd-rules-list">
          {rules.slice(0, 6).map((rule: any) => {
            const isBusy = busyRuleId === rule.id
            const isConfirmReject = confirmRejectId === rule.id
            return (
              <div key={rule.id} className="fd-rule-card">
                <div className="fd-rule-head">
                  <span className="mono">
                    {rule.role} → {rule.agentId}
                  </span>
                  <span className={`fd-status-pill ${rule.status === 'trusted' ? 'tone-ok' : 'tone-accent'}`}>
                    {rule.status === 'trusted' ? 'Trusted' : 'Candidate'}
                  </span>
                </div>
                {rule.summary && <div className="fd-rule-sub">{rule.summary}</div>}
                <div className="fd-job-actions">
                  {rule.status !== 'trusted' && (
                    <>
                      <button
                        type="button"
                        className="fd-btn-ghost fd-btn-xs"
                        disabled={Boolean(abBusyRuleId)}
                        title="用 Promptfoo 跑 Baseline vs Candidate 同类回归对照"
                        onClick={() => handleRunAbRegression(rule.id)}
                      >
                        <FlaskConical size={11} />
                        <span>{abBusyRuleId === rule.id ? '复验中…' : 'A/B 复验'}</span>
                      </button>
                      <button
                        type="button"
                        className="fd-btn-ghost fd-btn-xs"
                        disabled={Boolean(busyRuleId)}
                        onClick={() => handlePromote(rule.id)}
                      >
                        {isBusy ? '处理中…' : '晋升 + memfw'}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="fd-btn-ghost fd-btn-xs is-danger"
                    disabled={Boolean(busyRuleId)}
                    title={isConfirmReject ? '再点一次确认退役此规则' : '退役此编排规则'}
                    onClick={() => handleReject(rule.id)}
                  >
                    {isBusy ? '处理中…' : isConfirmReject ? '确认退役？' : '退役'}
                  </button>
                </div>
                {abReports[rule.id] && (
                  <div
                    className={`fd-ab-banner ${
                      abReports[rule.id].verdict === 'REGRESSION_BLOCKED'
                        ? 'tone-danger'
                        : abReports[rule.id].verdict === 'APPROVE'
                          ? 'tone-ok'
                          : 'tone-accent'
                    } mono tnum`}
                  >
                    <span>{abReports[rule.id].engine === 'promptfoo' ? 'Promptfoo' : 'A/B'}</span>
                    <span>
                      {abReports[rule.id].baseline?.accuracyRate ?? 0}% →{' '}
                      {abReports[rule.id].candidate?.accuracyRate ?? 0}%
                    </span>
                    <span>
                      +{abReports[rule.id].delta?.fixes ?? 0} / -{abReports[rule.id].delta?.regressions ?? 0}
                    </span>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
