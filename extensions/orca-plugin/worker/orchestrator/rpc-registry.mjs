/**
 * worker/orchestrator/rpc-registry.mjs — Grouped Orca Panel RPC Handler Registry (v12.0)
 *
 * Groups panel RPC registration into clean domain registrars:
 *   - `super.*` (+ `conductor.workbench.open`)
 *   - `supervisor.*` (chat, memory, scratch, memfw, routing, slash, EDD/feedback/AB eval, diff)
 *   - `skillHub.*` (`supervisor.skillHub*`)
 *   - `harness.*` (`supervisor.harnessProfile*`)
 *   - `okf.*` (`supervisor.compileProjectOkf`, `supervisor.stageOkfCandidates`, `supervisor.exportOkfGraph`)
 *   - `sched.*` (Auto-Scheduler & Blurt #auto)
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  CANONICAL_GATES,
  calibrateGateThresholds,
  captureFeedbackRegressionCase,
  computeFourStateMetrics,
  deleteFeedbackRegressionCase,
  evaluateDatasetWithSystemOne,
  formatEvalReportMarkdown,
  listFeedbackRegressionCases,
  loadEvalDataset,
  loadRoutingExperience,
  parseThreadEventsForEval,
  runAbSnapshotRegression,
  runDeterministicTrajectoryChecks,
  runUnifiedSelfCalibration
} from '../decision/index.mjs'
import {
  compileProjectOkfBundle,
  createLocalSkill,
  deleteHarnessProfile,
  exportOkfGraphHtml,
  getProjectOkfStatus,
  getSkillHubStatus,
  learnLocalSkill,
  listHarnessProfiles,
  listSkillHubSkills,
  loadHarnessProfile,
  loadSkillHubRegistry,
  okfBundleDirFor,
  parseSkillFrontmatter,
  readSkillContent,
  recallSkillHub,
  removeSkillHubEntry,
  rollbackHarnessProfile,
  saveHarnessProfile,
  stageOkfToMemfwCandidates,
  updateSkillHubEntry
} from '../knowledge/index.mjs'
import {
  SLASH_COMMAND_CATALOG,
  buildCapabilityMatrix,
  parseSlashInput,
  resolveVendorSlashDispatch,
  selectBestVendorForSlash
} from '../runtime/index.mjs'
import { CRAQ_CONTEXT_FILENAME, loadCraqContextStore } from './craq-context-store.mjs'
import { registerHomelabHandlers } from './homelab-rpc.mjs'
import { registerThreadTidyHandlers } from './thread-tidy-rpc.mjs'
import { withInterruptResolverSource } from './interrupt-advisor.mjs'
import { loadMetaBacklog } from './meta-backlog-store.mjs'
import { sanitizeChunkBudgetMode, sanitizePolicyPonytailLevel } from './roster-quota.mjs'
import { createWarmstartJobController } from './warmstart-runner.mjs'
import { sanitizeErrorText, syncSkillHubPacks } from './workspace-sync.mjs'

function resolveSnapshotScratchDir(snap, ctx) {
  const memPath = snap?.activeMemory?.path
  if (typeof memPath === 'string' && memPath.trim()) {
    return path.join(path.dirname(memPath.trim()), 'scratch')
  }
  const evPath = snap?.activeEventStore?.path
  if (typeof evPath === 'string' && evPath.trim()) {
    return path.join(path.dirname(evPath.trim()), 'scratch')
  }
  const tid = snap?.activeThread?.id
  if (!tid) return ''
  const safeId = String(tid).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)
  const baseDir =
    typeof ctx?.threadsBaseDir === 'string' && ctx.threadsBaseDir.trim()
      ? ctx.threadsBaseDir.trim()
      : path.join(os.homedir(), '.conductor', 'threads')
  return path.join(baseDir, safeId, 'scratch')
}

function enrichSnapshotWith3fsAndDiscipline(snap, ctx) {
  if (!snap || typeof snap !== 'object') return snap
  const rawPolicy = snap.policy && typeof snap.policy === 'object' ? snap.policy : {}
  const policy = {
    ...rawPolicy,
    ponytailLevel: sanitizePolicyPonytailLevel(rawPolicy.ponytailLevel, 'full'),
    tddStrictForCode: typeof rawPolicy.tddStrictForCode === 'boolean' ? rawPolicy.tddStrictForCode : true,
    chunkBudgetMode: sanitizeChunkBudgetMode(rawPolicy.chunkBudgetMode, 'advisory')
  }
  const scratchDir = resolveSnapshotScratchDir(snap, ctx)
  let metaBacklog = null
  let craqContext = null
  if (scratchDir) {
    try {
      metaBacklog = loadMetaBacklog(scratchDir)
    } catch {
      metaBacklog = null
    }
    try {
      const craqPath = path.join(scratchDir, CRAQ_CONTEXT_FILENAME)
      if (fs.existsSync(craqPath)) craqContext = loadCraqContextStore(scratchDir)
    } catch {
      craqContext = null
    }
  }
  return { ...snap, policy, metaBacklog, craqContext }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_EDD_DATASET_PATH = path.resolve(__dirname, '..', 'eval-datasets', 'v83-golden-harness.jsonl')
const execFileAsync = promisify(execFile)

function registerSuperHandlers(ctx) {
  const {
    orca,
    trackDisposable,
    openSuperWorkbench,
    refreshOrcaContext,
    superAgent,
    autoScheduler,
    syncSuperStatus,
    updateStatusBar,
    resolveFocusedProjectId
  } = ctx

  trackDisposable(
    orca.panels.handle('conductor.workbench.open', async (input) => openSuperWorkbench(input || {}))
  )

  trackDisposable(
    orca.panels.handle('super.snapshot', async (input) => {
      if (input?.refresh) {
        await refreshOrcaContext().catch(() => {})
        await superAgent.refreshEnvironment(true).catch(() => {})
      }
      return superAgent.getSnapshot()
    })
  )

  trackDisposable(
    orca.panels.handle('super.togglePause', async (input) => {
      const cur = Boolean(superAgent.getSnapshot().policy?.autoPaused)
      const nextPaused = input?.paused !== undefined ? Boolean(input.paused) : !cur
      await superAgent.updateRoutingPolicy({ autoPaused: nextPaused })
      syncSuperStatus(superAgent.getSnapshot(), autoScheduler.getSnapshot())
      await updateStatusBar()
      return { ok: true, autoPaused: nextPaused, snapshot: superAgent.getSnapshot() }
    })
  )

  trackDisposable(
    orca.panels.handle('super.refreshBrief', async (input) => {
      const targetId = resolveFocusedProjectId(input?.projectId || null)
      return superAgent.refreshBrief(targetId, { force: true })
    })
  )
}

function registerSupervisorCoreHandlers(ctx) {
  const {
    orca,
    options,
    state,
    trackDisposable,
    refreshOrcaContext,
    superAgent,
    supervisorChat,
    modelRadar,
    safePanelPost
  } = ctx

  trackDisposable(
    orca.panels.handle('supervisor.snapshot', async (input) => {
      if (input?.refresh) {
        await refreshOrcaContext().catch(() => {})
        await superAgent.refreshEnvironment(true).catch(() => {})
      }
      const snap = supervisorChat.getSnapshot(input?.threadId || null, {
        preferredWorkspaceId: input?.workspaceId || state.orcaContext?.focusedWorkspace?.workspaceId || null,
        preferredWorktreePath: input?.worktreePath || state.orcaContext?.focusedWorkspace?.path || null
      })
      return enrichSnapshotWith3fsAndDiscipline(snap, ctx)
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.send', async (input) => {
      modelRadar?.notifyUserActivity?.()
      await refreshOrcaContext().catch(() => {})
      return supervisorChat.sendMessage({
        threadId: input?.threadId || null,
        text: input?.text || '',
        worktreeSelector: input?.worktreeSelector || null,
        brainId: input?.brainId || null,
        targetHost: input?.targetHost || null,
        newThread: Boolean(input?.newThread),
        entryConfirmed: Boolean(input?.entryConfirmed)
      })
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.refinePrompt', async (input) =>
      supervisorChat.refinePrompt({
        threadId: input?.threadId || null,
        rawText: typeof input?.rawText === 'string' ? input.rawText : '',
        tweakInstruction: typeof input?.tweakInstruction === 'string' ? input.tweakInstruction : '',
        currentDraft: input?.currentDraft || null,
        worktreeSelector: input?.worktreeSelector || null,
        worktreePath: typeof input?.worktreePath === 'string' ? input.worktreePath : ''
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.commitPromptRefinement', async (input) =>
      supervisorChat.commitPromptRefinement({
        selectedDimensions: Array.isArray(input?.selectedDimensions) ? input.selectedDimensions : [],
        removedDimensions: Array.isArray(input?.removedDimensions) ? input.removedDimensions : [],
        addedDimensions: Array.isArray(input?.addedDimensions) ? input.addedDimensions : [],
        action: typeof input?.action === 'string' ? input.action : 'confirm',
        tweakInstruction: typeof input?.tweakInstruction === 'string' ? input.tweakInstruction : ''
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.getPersonalProfile', async () => supervisorChat.getPersonalProfile())
  )

  trackDisposable(
    orca.panels.handle('supervisor.getBlackboard', async (input) =>
      supervisorChat.getBlackboard({ threadId: input?.threadId || null })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.getRepoCapabilities', async (input) =>
      supervisorChat.getRepoCapabilities({
        threadId: input?.threadId || null,
        worktreePath: typeof input?.worktreePath === 'string' ? input.worktreePath : ''
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.cancel', async (input) => supervisorChat.cancelTurn(input?.threadId || ''))
  )

  trackDisposable(
    orca.panels.handle('supervisor.cancelJob', async (input) => supervisorChat.cancelJob(input?.jobId || ''))
  )

  trackDisposable(
    orca.panels.handle('supervisor.extendJob', async (input) =>
      supervisorChat.extendJob(input?.jobId || '', Number(input?.extraSec || 900))
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.cancelAllJobs', async (input) =>
      supervisorChat.cancelAllJobs(input?.threadId || null)
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.setThreadPrefs', async (input) =>
      supervisorChat.setThreadPrefs({
        threadId: input?.threadId || null,
        asyncWorkers: typeof input?.asyncWorkers === 'boolean' ? input.asyncWorkers : undefined,
        autoContinueOnWakeup: typeof input?.autoContinueOnWakeup === 'boolean' ? input.autoContinueOnWakeup : undefined
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.readStepDetail', async (input) =>
      supervisorChat.readStepDetail({
        threadId: input?.threadId || null,
        msgId: input?.msgId || null,
        pillKey: input?.pillKey || null,
        jobId: input?.jobId || null
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.readOrcaSession', async (input) => {
      const rawId = String(input?.orcaSessionId || '').trim()
      if (!/^(?:orca_session_id:)?[0-9a-f-]{8,64}$/i.test(rawId)) {
        return { ok: false, error: '无效的 Orca 会话 ID' }
      }
      const canonicalId = rawId.startsWith('orca_session_id:') ? rawId : `orca_session_id:${rawId}`
      const limit = Math.max(4, Math.min(50, Math.round(Number(input?.limit) || 24)))
      try {
        const [showRes, readRes] = await Promise.all([
          execFileAsync('orca', ['agent', 'show', canonicalId, '--json'], { timeout: 8000, maxBuffer: 1024 * 1024 }).catch((e) => ({ stdout: e?.stdout || '' })),
          execFileAsync('orca', ['agent', 'read', canonicalId, '--limit', String(limit), '--json'], { timeout: 8000, maxBuffer: 2 * 1024 * 1024 })
        ])
        const showJson = showRes.stdout ? JSON.parse(String(showRes.stdout)) : null
        const readJson = readRes.stdout ? JSON.parse(String(readRes.stdout)) : null
        const r = readJson?.result || {}
        const place = Array.isArray(showJson?.result?.places) ? showJson.result.places[0] : null
        const terminalId = place?.terminalId || place?.terminalHandle || r?.terminalId || null
        const kind = r.kind || place?.kind || 'chat'
        return {
          ok: true,
          orcaSessionId: canonicalId,
          kind,
          agent: r.agent || place?.agent || '',
          state: r.state || place?.state || '',
          title: place?.title || '',
          repo: place?.repo || '',
          workspace: place?.workspace || '',
          paneKey: place?.paneKey || null,
          updatedAt: place?.updatedAt || null,
          entries: Array.isArray(r.entries) ? r.entries : [],
          limited: Boolean(r.limited),
          lastAssistantMessage: place?.lastAssistantMessage || '',
          terminalId: terminalId ? String(terminalId) : null,
          canFocusTerminal: kind === 'terminal' && Boolean(terminalId)
        }
      } catch (err) {
        return { ok: false, error: `读取 Orca 会话失败：${String(err?.message || err).slice(0, 180)}` }
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.focusOrcaTerminal', async (input) => {
      const terminalId = String(input?.terminalId || '').trim()
      if (!/^[a-zA-Z0-9_.:-]{4,128}$/.test(terminalId)) {
        return { ok: false, error: '无效的 Orca 终端 ID' }
      }
      try {
        await execFileAsync('orca', ['terminal', 'switch', '--terminal', terminalId], { timeout: 6000 })
        return { ok: true, terminalId }
      } catch (err) {
        return { ok: false, error: `切换终端失败：${String(err?.message || err).slice(0, 160)}` }
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.openWorkerCli', async (input) => {
      const worktreePath = String(input?.worktreePath || '').trim()
      const logPath = String(input?.logPath || '').trim()
      const title = String(input?.title || 'Worker CLI').trim().slice(0, 48)
      const isRunning = Boolean(input?.running)
      const shellQuote = (s) => `'${String(s || '').replace(/'/g, `'\\''`)}'`
      const allowedRoot = path.join(os.homedir(), '.conductor')

      let safeLogPath = ''
      if (logPath) {
        try {
          const resolvedRoot = fs.realpathSync(allowedRoot)
          const st = fs.lstatSync(logPath)
          if (!st.isSymbolicLink() && st.isFile()) {
            const realLog = fs.realpathSync(logPath)
            if (realLog === resolvedRoot || realLog.startsWith(`${resolvedRoot}${path.sep}`)) {
              safeLogPath = realLog
            }
          }
        } catch {
          safeLogPath = ''
        }
      }

      const args = ['terminal', 'create', '--title', title, '--focus', '--keep-open', '--json']
      if (worktreePath && fs.existsSync(worktreePath)) {
        try {
          if (fs.statSync(worktreePath).isDirectory()) {
            args.push('--worktree', `path:${worktreePath}`)
          }
        } catch {
          // omit worktree selector if stat fails
        }
      }
      if (safeLogPath) {
        const cmd = isRunning
          ? `tail -n 200 -f ${shellQuote(safeLogPath)}`
          : `less +G ${shellQuote(safeLogPath)}`
        args.push('--command', cmd)
      }
      try {
        const res = await execFileAsync('orca', args, { timeout: 10000 })
        const parsed = res.stdout ? JSON.parse(String(res.stdout)) : null
        const handle = parsed?.result?.terminal?.handle || parsed?.result?.handle || null
        return { ok: true, terminalId: handle, logPath: safeLogPath || null }
      } catch (err) {
        return { ok: false, error: `打开 CLI 终端失败：${String(err?.message || err).slice(0, 180)}` }
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.searchLogs', async (input) =>
      supervisorChat.searchStepLogs({
        query: input?.query || '',
        threadId: input?.threadId || null,
        scope: input?.scope === 'all' ? 'all' : 'thread',
        limit: Number(input?.limit || 30)
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.newThread', async (input) => {
      const thread = supervisorChat.makeNewThread({
        worktreeSelector: input?.worktreeSelector || 'active',
        brainId: input?.brainId || 'deepseek-flash',
        targetHost: input?.targetHost || null
      })
      return { ok: true, thread, snapshot: supervisorChat.getSnapshot(thread.id) }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.deleteThread', async (input) => supervisorChat.deleteThread(input?.threadId || ''))
  )

  trackDisposable(
    orca.panels.handle('supervisor.renameThread', async (input) =>
      supervisorChat.renameThread(input?.threadId || null, input?.title || '')
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.readMemory', async (input) => supervisorChat.readMemory(input?.threadId || null))
  )

  trackDisposable(
    orca.panels.handle('supervisor.writeMemory', async (input) =>
      supervisorChat.writeMemory(input?.threadId || null, String(input?.content ?? ''))
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.clearMemory', async (input) => supervisorChat.clearMemory(input?.threadId || null))
  )

  trackDisposable(
    orca.panels.handle('supervisor.retry', async (input) => {
      modelRadar?.notifyUserActivity?.()
      return supervisorChat.retryLastTurn(input?.threadId || null, {
        brainId: input?.brainId || null,
        targetHost: input?.targetHost || null,
        mode: input?.mode === 'restart' ? 'restart' : 'resume'
      })
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.events', async (input) =>
      supervisorChat.readEvents(input?.threadId || null, {
        limit: Number(input?.limit || 120),
        worktreeOnly: Boolean(input?.worktreeOnly)
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.queryEventIndex', async (input) =>
      supervisorChat.queryEventIndex({
        types: Array.isArray(input?.types)
          ? input.types
          : typeof input?.types === 'string'
            ? input.types.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined,
        worktreePath: typeof input?.worktreePath === 'string' ? input.worktreePath : undefined,
        repoQuery: typeof input?.repoQuery === 'string' ? input.repoQuery : undefined,
        agentId: typeof input?.agentId === 'string' ? input.agentId : undefined,
        threadId: typeof input?.threadId === 'string' ? input.threadId : undefined,
        sinceTs: input?.sinceTs !== undefined ? Number(input.sinceTs) : undefined,
        untilTs: input?.untilTs !== undefined ? Number(input.untilTs) : undefined,
        sinceHours: input?.sinceHours !== undefined ? Number(input.sinceHours) : undefined,
        limit: input?.limit !== undefined ? Number(input.limit) : undefined,
        persist: input?.persist !== false
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.listScratch', async (input) =>
      supervisorChat.listThreadScratch(input?.threadId || null)
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.readScratch', async (input) =>
      supervisorChat.readThreadScratchFile({
        threadId: input?.threadId || null,
        name: input?.name || ''
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.deleteScratch', async (input) =>
      supervisorChat.deleteThreadScratchItem({
        threadId: input?.threadId || null,
        name: input?.name || ''
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.answerAttention', async (input) => {
      modelRadar?.notifyUserActivity?.()
      return supervisorChat.answerAttention({
        threadId: input?.threadId || null,
        answer: input?.answer || '',
        brainId: input?.brainId || null,
        targetHost: input?.targetHost || null,
        saveToMemfw: Boolean(input?.saveToMemfw)
      })
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.dismissAttention', async (input) =>
      supervisorChat.dismissAttention({
        threadId: input?.threadId || null,
        msgId: input?.msgId || null,
        reason: input?.reason || ''
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.listInterrupts', async (input) =>
      supervisorChat.listInterrupts({
        threadId: input?.threadId || null,
        status: typeof input?.status === 'string' && input.status.trim() ? input.status.trim() : null
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.resolveInterrupt', async (input) =>
      withInterruptResolverSource('rpc_caller', () =>
        supervisorChat.resolveInterrupt({
          threadId: input?.threadId || null,
          interruptId: typeof input?.interruptId === 'string' ? input.interruptId : '',
          answer: typeof input?.answer === 'string' ? input.answer : '',
          resolvedBy: typeof input?.resolvedBy === 'string' && input.resolvedBy.trim() ? input.resolvedBy.trim() : 'human',
          resolvedBySource: 'rpc_caller',
          note: typeof input?.note === 'string' ? input.note : ''
        })
      )
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.consultAdvisor', async (input) =>
      supervisorChat.consultAdvisor({
        threadId: input?.threadId || null,
        question: typeof input?.question === 'string' ? input.question : '',
        context: typeof input?.context === 'string' ? input.context : '',
        jobId: typeof input?.jobId === 'string' && input.jobId.trim() ? input.jobId.trim() : null,
        turnId: typeof input?.turnId === 'string' && input.turnId.trim() ? input.turnId.trim() : null,
        confidenceThreshold:
          input?.confidenceThreshold !== undefined ? Number(input.confidenceThreshold) : undefined,
        autoEscalateInterrupt: input?.autoEscalateInterrupt !== false,
        resumePayload: input?.resumePayload ?? null
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwHealth', async (input) =>
      supervisorChat.getMemfwHealthInfo({ force: Boolean(input?.force) })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwSearch', async (input) =>
      supervisorChat.searchMemfw({ query: input?.query || '', limit: Number(input?.limit || 6) })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwShow', async (input) =>
      supervisorChat.showMemfw({ id: input?.id || '', includeRelated: input?.includeRelated !== false })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwSave', async (input) =>
      supervisorChat.saveToMemfw({
        threadId: input?.threadId || null,
        msgId: input?.msgId || null,
        title: input?.title || '',
        body: input?.body || '',
        type: input?.type || 'decision',
        privacy: input?.privacy || ''
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwPropose', async (input) =>
      supervisorChat.proposeMemfw({
        threadId: input?.threadId || null,
        msgId: input?.msgId || null,
        items: Array.isArray(input?.items) ? input.items : null,
        source: input?.source || 'user_click'
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwConfirmProposal', async (input) =>
      supervisorChat.confirmMemfwProposal({
        threadId: input?.threadId || null,
        msgId: input?.msgId || null,
        proposalId: input?.proposalId || null,
        items: Array.isArray(input?.items) ? input.items : null,
        allowTaintedConfirm: input?.allowTaintedConfirm === true
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwDismissProposal', async (input) =>
      supervisorChat.dismissMemfwProposal({
        threadId: input?.threadId || null,
        msgId: input?.msgId || null,
        proposalId: input?.proposalId || null
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwUndoItem', async (input) =>
      supervisorChat.undoMemfwProposalItem({
        threadId: input?.threadId || null,
        msgId: input?.msgId || null,
        proposalId: input?.proposalId || null,
        memoryId: input?.memoryId || ''
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwConversations', async (input) =>
      supervisorChat.listCrossAppConversations({
        projectHint: input?.projectHint || '',
        limit: Number(input?.limit || 8)
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.memfwHandoff', async (input) =>
      supervisorChat.handoffFromMemfw({
        sessionId: input?.sessionId || '',
        app: input?.app || '',
        project: input?.project || '',
        title: input?.title || '',
        worktreeSelector: input?.worktreeSelector || 'active',
        brainId: input?.brainId || null,
        targetHost: input?.targetHost || null
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.markReviewed', async (input) => supervisorChat.markReviewed(input?.threadId || null))
  )

  trackDisposable(
    orca.panels.handle('supervisor.extendTimeout', async (input) =>
      supervisorChat.extendTurnTimeout(input?.threadId || null, input?.extraSec ?? 900)
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.probeFleet', async (input) =>
      supervisorChat.probeFleet({ force: input?.force !== false, threadId: input?.threadId || null })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.saveRoleBindings', async (input) => {
      const patch = input?.reset
        ? {
            roleBindings: { architect: 'auto', implement: 'auto', review: 'auto', research: 'auto', debug: 'auto' },
            roleProfiles: {
              architect: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
              implement: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
              review: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
              research: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' },
              debug: { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' }
            }
          }
        : {
            ...(input?.roleBindings ? { roleBindings: input.roleBindings } : {}),
            ...(input?.roleProfiles ? { roleProfiles: input.roleProfiles } : {}),
            ...(input?.confirmBeforeDispatch !== undefined ? { confirmBeforeDispatch: input.confirmBeforeDispatch } : {}),
            ...(input?.learningMode !== undefined ? { learningMode: input.learningMode } : {}),
            ...(input?.decisionBackend !== undefined ? { decisionBackend: input.decisionBackend } : {}),
            ...(input?.decisionEndpoint !== undefined ? { decisionEndpoint: input.decisionEndpoint } : {}),
            ...(input?.decisionModel !== undefined ? { decisionModel: input.decisionModel } : {}),
            ...(input?.decisionConfidenceThreshold !== undefined
              ? { decisionConfidenceThreshold: input.decisionConfidenceThreshold }
              : {}),
            ...(input?.maxConsecutiveAutoWakeups !== undefined
              ? { maxConsecutiveAutoWakeups: input.maxConsecutiveAutoWakeups }
              : {}),
            ...(input?.ponytailLevel !== undefined
              ? { ponytailLevel: sanitizePolicyPonytailLevel(input.ponytailLevel, 'full') }
              : {}),
            ...(typeof input?.tddStrictForCode === 'boolean'
              ? { tddStrictForCode: input.tddStrictForCode }
              : {}),
            ...(input?.chunkBudgetMode !== undefined
              ? { chunkBudgetMode: sanitizeChunkBudgetMode(input.chunkBudgetMode, 'advisory') }
              : {}),
            ...(input?.fastLaneReserve !== undefined && Number.isFinite(Number(input.fastLaneReserve)) && Number(input.fastLaneReserve) >= 0
              ? { fastLaneReserve: Math.floor(Number(input.fastLaneReserve)) }
              : {}),
            ...(input?.decisionHarness && typeof input.decisionHarness === 'object'
              ? { decisionHarness: input.decisionHarness }
              : {}),
            ...(input?.calibrationTemperatures && typeof input.calibrationTemperatures === 'object'
              ? { calibrationTemperatures: input.calibrationTemperatures }
              : {})
          }
      await superAgent.updateRoutingPolicy(patch)
      const snap = enrichSnapshotWith3fsAndDiscipline(supervisorChat.getSnapshot(input?.threadId || null), ctx)
      safePanelPost('supervisor:update', snap)
      return { ok: true, snapshot: snap }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.confirmDispatch', async (input) => {
      modelRadar?.notifyUserActivity?.()
      return supervisorChat.confirmDispatch({
        threadId: input?.threadId || null,
        items: Array.isArray(input?.items) ? input.items : [],
        rememberRole: Boolean(input?.rememberRole)
      })
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.rejectDispatch', async (input) =>
      supervisorChat.rejectDispatch({ threadId: input?.threadId || null, reason: input?.reason || '' })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.distillExperience', async () => supervisorChat.distillExperience())
  )

  trackDisposable(
    orca.panels.handle('supervisor.decisionCalibration', async (input) => {
      const entries = loadRoutingExperience()
      return runUnifiedSelfCalibration({
        entries,
        judgeRecords: Array.isArray(input?.judgeRecords) ? input.judgeRecords : [],
        minArmSamples: Number.isFinite(Number(input?.minArmSamples)) ? Number(input.minArmSamples) : 10,
        eceDriftThreshold: Number.isFinite(Number(input?.eceDriftThreshold)) ? Number(input.eceDriftThreshold) : 0.08
      })
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.promoteRule', async (input) =>
      supervisorChat.promoteRule(input?.ruleId || '', { syncToMemfw: input?.syncToMemfw !== false })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.rejectRule', async (input) => supervisorChat.rejectRule(input?.ruleId || ''))
  )

  trackDisposable(
    orca.panels.handle('supervisor.exportDecisionDataset', async () => supervisorChat.exportDataset())
  )

  trackDisposable(
    orca.panels.handle('supervisor.probeDecisionModel', async () => supervisorChat.probeDecisionModel())
  )

  trackDisposable(
    orca.panels.handle('supervisor.cliCapabilities', async () => {
      const roster = superAgent.getSnapshot()?.roster || []
      return {
        ok: true,
        matrix: buildCapabilityMatrix(roster),
        catalog: SLASH_COMMAND_CATALOG
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.slashCommands', async (input) =>
      supervisorChat.listSlashCommands({
        threadId: typeof input?.threadId === 'string' ? input.threadId : null,
        worktreePath: typeof input?.worktreePath === 'string' ? input.worktreePath : ''
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.resolveSlash', async (input) => {
      const rawText = typeof input?.text === 'string' ? input.text : ''
      const parsed = rawText
        ? parseSlashInput(rawText)
        : parseSlashInput(
            [String(input?.slashCommand || '').trim(), String(input?.args || '').trim()].filter(Boolean).join(' ')
          )
      if (!parsed.isSlash) {
        return {
          ok: false,
          mode: 'unsupported',
          parsed,
          reason: parsed.rejectedReason || 'Input is not a valid slash command.'
        }
      }
      const headless = input?.headless !== false
      const agentId = typeof input?.agentId === 'string' ? input.agentId.trim() : ''
      const vendor = typeof input?.vendor === 'string' ? input.vendor.trim() : ''
      const excludeVendors = Array.isArray(input?.excludeVendors) ? input.excludeVendors : []

      if (!agentId || agentId.toLowerCase() === 'auto') {
        if (vendor) {
          const dispatch = resolveVendorSlashDispatch({
            agentId: null,
            vendor,
            slashCommand: parsed.command,
            args: parsed.args,
            headless
          })
          return { ...dispatch, parsed }
        }
        const roster = Array.isArray(input?.roster) ? input.roster : superAgent.getSnapshot()?.roster || []
        const picked = selectBestVendorForSlash({
          slashCommand: parsed.command,
          args: parsed.args,
          roster,
          headless,
          excludeVendors
        })
        if (!picked.ok || !picked.selected?.dispatch) {
          return {
            ok: false,
            mode: 'unsupported',
            command: parsed.command,
            parsed,
            candidates: picked.candidates || [],
            reason: picked.reason
          }
        }
        return {
          ...picked.selected.dispatch,
          parsed,
          autoSelected: true,
          candidates: picked.candidates
        }
      }

      const dispatch = resolveVendorSlashDispatch({
        agentId,
        vendor: vendor || null,
        slashCommand: parsed.command,
        args: parsed.args,
        headless
      })
      return { ...dispatch, parsed }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.runEddEval', async (input) => {
      const mode = String(input?.mode || 'events').trim().toLowerCase()
      if (mode === 'events') {
        const evRes = supervisorChat.readEvents(input?.threadId || null, {
          limit: Number(input?.limit || 500)
        })
        const parsed = parseThreadEventsForEval(evRes?.events || [])
        const metrics = computeFourStateMetrics(parsed.judgeRecords)
        const calibration = {}
        for (const g of CANONICAL_GATES) {
          const gateRecs = parsed.judgeRecords.filter((r) => r.gate === g)
          if (gateRecs.length > 0) {
            calibration[g] = calibrateGateThresholds(gateRecs, { gate: g })
          }
        }
        const traceAudits = parsed.traces.map((tr) => ({
          turnId: tr.turnId,
          threadId: tr.threadId,
          deterministic: runDeterministicTrajectoryChecks(tr)
        }))
        const deterministicSummary = {
          totalTurns: traceAudits.length,
          turnsWithFindings: traceAudits.filter((t) => !t.deterministic.passed).length,
          totalFindings: traceAudits.reduce((sum, t) => sum + t.deterministic.findings.length, 0)
        }
        const markdown = formatEvalReportMarkdown({
          mode: 'events',
          endpoint: evRes?.path || evRes?.threadId || 'events.jsonl',
          model: 'recorded-telemetry',
          timestamp: new Date().toISOString(),
          cases: parsed.judgeRecords.map((r, i) => ({
            id: `seq-${r.seq ?? i + 1}-${r.gate}`,
            gate: r.gate,
            expected: r.expected || null,
            status: r.status,
            prob: r.prob,
            action: r.action || null,
            latencyMs: r.latencyMs
          })),
          metrics,
          calibration
        })
        return {
          ok: true,
          mode: 'events',
          threadId: evRes?.threadId || null,
          summary: parsed.summary,
          metrics,
          calibration,
          deterministicSummary,
          traceAudits,
          markdown
        }
      }

      const datasetPath =
        typeof input?.datasetPath === 'string' && input.datasetPath.trim()
          ? input.datasetPath.trim()
          : DEFAULT_EDD_DATASET_PATH
      const loaded = loadEvalDataset(datasetPath)
      if (!loaded.ok) {
        return { ok: false, mode, error: loaded.error }
      }

      if (mode === 'offline') {
        const cases = loaded.samples.map((s) => {
          const det = runDeterministicTrajectoryChecks(s.input)
          return {
            id: s.id,
            gate: s.gate,
            expected: s.expected,
            status: det.passed ? 'PASS' : 'FAIL',
            prob: det.passed ? 0.9 : 0.1,
            latencyMs: 0,
            deterministicPassed: det.passed,
            findings: det.findings
          }
        })
        const metrics = computeFourStateMetrics(cases)
        const calibration = {}
        for (const g of CANONICAL_GATES) {
          const gateCases = cases.filter((c) => c.gate === g)
          if (gateCases.length > 0) {
            calibration[g] = calibrateGateThresholds(gateCases, { gate: g })
          }
        }
        const deterministicSummary = {
          totalCases: cases.length,
          casesWithFindings: cases.filter((c) => !c.deterministicPassed).length,
          totalFindings: cases.reduce((sum, c) => sum + c.findings.length, 0)
        }
        const markdown = formatEvalReportMarkdown({
          mode: 'offline',
          endpoint: 'offline',
          model: 'deterministic-rules',
          timestamp: new Date().toISOString(),
          cases,
          metrics,
          calibration
        })
        return {
          ok: true,
          mode: 'offline',
          datasetPath: loaded.path,
          sampleCount: loaded.samples.length,
          invalidLines: loaded.invalidLines,
          cases,
          metrics,
          calibration,
          deterministicSummary,
          markdown
        }
      }

      if (mode === 'live') {
        const policy = superAgent.getSnapshot()?.policy || {}
        const report = await evaluateDatasetWithSystemOne({
          samples: loaded.samples,
          policy,
          mode: input?.gateMode || 'shadow',
          fetchImpl: options.eddFetchImpl || globalThis.fetch,
          timeoutMs: Number(input?.timeoutMs || 10000)
        })
        const markdown = formatEvalReportMarkdown({ ...report, mode: 'live' })
        return {
          ok: true,
          ...report,
          mode: 'live',
          gateMode: report.mode,
          datasetPath: loaded.path,
          invalidLines: loaded.invalidLines,
          markdown
        }
      }

      return { ok: false, error: `Unsupported EDD eval mode: ${mode} (expected events | offline | live)` }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.knowledgeStatus', async (input) => {
      const projectId = String(input?.projectId || input?.worktreeName || 'default').trim()
      const repoPath = String(input?.repoPath || input?.worktreePath || '').trim()
      const okf = await getProjectOkfStatus({ projectId, repoPath })
      const fb = listFeedbackRegressionCases({ projectId: input?.filterByProject ? projectId : '', limit: 20 })
      return {
        ok: true,
        okf,
        skillHub: getSkillHubStatus(),
        feedback: {
          total: fb.total,
          cases: fb.cases.slice(0, 8),
          casesPath: fb.casesPath
        }
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.captureFeedbackCase', async (input) => {
      if (input?.action === 'delete' && input?.caseId) {
        return deleteFeedbackRegressionCase(input.caseId)
      }
      return captureFeedbackRegressionCase(input || {})
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.runAbRegression', async (input) => {
      const policy = superAgent.getSnapshot()?.policy || {}
      return runAbSnapshotRegression({
        promoteRuleId: input?.ruleId || input?.promoteRuleId || null,
        baselinePolicy: policy,
        candidatePolicy: input?.candidatePolicy || policy,
        usePromptfoo: input?.usePromptfoo !== false
      })
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.openDiff', async (input) => {
      const wtPath = typeof input?.worktreePath === 'string' && input.worktreePath.trim() ? input.worktreePath.trim() : null
      const args = ['file', 'open-changed', '--mode', 'diff']
      if (wtPath) args.push('--worktree', `path:${wtPath}`)
      try {
        await execFileAsync('/opt/homebrew/bin/orca', args, { timeout: 8000 })
        return { ok: true }
      } catch (err) {
        try {
          await execFileAsync('orca', args, { timeout: 8000 })
          return { ok: true }
        } catch (err2) {
          return { ok: false, error: sanitizeErrorText(err2?.message || err?.message || '无法打开 Diff') }
        }
      }
    })
  )
}

function registerSkillHubHandlers(ctx) {
  const { orca, trackDisposable, skillHubDir, skillHubAddPackFn, skillHubOpt } = ctx

  trackDisposable(
    orca.panels.handle('supervisor.skillHubRecall', async (input) =>
      recallSkillHub({
        query: String(input?.query || ''),
        limit: Number(input?.limit || 3),
        pack: typeof input?.pack === 'string' ? input.pack : null,
        tag: typeof input?.tag === 'string' ? input.tag : null,
        ...skillHubOpt()
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.skillHubAdd', async (input) =>
      skillHubAddPackFn({
        repo: String(input?.repo || ''),
        ref: typeof input?.ref === 'string' ? input.ref : null,
        ...skillHubOpt()
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.skillHubList', async (input) =>
      listSkillHubSkills({ includeDisabled: input?.includeDisabled !== false, ...skillHubOpt() })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.skillHubCreate', async (input) =>
      createLocalSkill({
        name: String(input?.name || ''),
        description: String(input?.description || ''),
        content: String(input?.content || ''),
        tags: Array.isArray(input?.tags) || typeof input?.tags === 'string' ? input.tags : [],
        overwrite: Boolean(input?.overwrite),
        ...skillHubOpt()
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.skillHubLearn', async (input) =>
      learnLocalSkill({
        name: String(input?.name || ''),
        description: String(input?.description || ''),
        content: String(input?.content || ''),
        lessons: Array.isArray(input?.lessons) ? input.lessons : [],
        cue: typeof input?.cue === 'string' ? input.cue : '',
        lesson: typeof input?.lesson === 'string' ? input.lesson : '',
        evidence: typeof input?.evidence === 'string' ? input.evidence : '',
        experiences: Array.isArray(input?.experiences) ? input.experiences : [],
        requireEvidence: Boolean(input?.requireEvidence),
        tags: Array.isArray(input?.tags) || typeof input?.tags === 'string' ? input.tags : [],
        source: String(input?.source || ''),
        ...skillHubOpt()
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.skillHubUpdate', async (input) =>
      updateSkillHubEntry({
        skillId: String(input?.skillId || ''),
        description: input?.description !== undefined ? String(input.description) : undefined,
        content: input?.content !== undefined ? String(input.content) : undefined,
        tags: input?.tags !== undefined ? input.tags : undefined,
        append: Boolean(input?.append),
        enabled: input?.enabled !== undefined ? Boolean(input.enabled) : undefined,
        ...skillHubOpt()
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.skillHubRemove', async (input) =>
      removeSkillHubEntry({
        target: String(input?.target || input?.skillId || ''),
        ...skillHubOpt()
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.skillHubRead', async (input) => {
      const res = readSkillContent({
        skillId: String(input?.skillId || ''),
        skillRef: String(input?.skillRef || ''),
        file: typeof input?.file === 'string' && input.file.trim() ? input.file.trim() : 'SKILL.md',
        maxChars: Number(input?.maxChars || 40000),
        ...skillHubOpt()
      })
      if (!res?.ok) return res
      const reg = loadSkillHubRegistry(skillHubDir)
      const meta = reg.skills?.[res.skillId] || null
      const parsed = parseSkillFrontmatter(res.content || '')
      return {
        ...res,
        packId: meta?.packId || '',
        isLocal: meta?.packId === 'local',
        enabled: meta ? meta.enabled !== false : true,
        origin: meta?.origin || (meta?.packId === 'local' ? 'local' : 'external'),
        description: meta?.description || parsed.description || '',
        tags: Array.isArray(meta?.tags) ? meta.tags : parsed.tags || [],
        body: parsed.body || '',
        updatedAt: meta?.updatedAt || null
      }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.skillHubSync', async (input) =>
      syncSkillHubPacks({
        target: typeof input?.target === 'string' ? input.target : null,
        hubDir: skillHubDir,
        addPackFn: skillHubAddPackFn
      })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.skillHubAddPack', async (input) => {
      try {
        const res = await skillHubAddPackFn({
          repo: String(input?.repo || ''),
          ref: typeof input?.ref === 'string' && input.ref.trim() ? input.ref.trim() : null,
          ...skillHubOpt()
        })
        const list = listSkillHubSkills({ includeDisabled: true, ...skillHubOpt() })
        return { ...res, list }
      } catch (err) {
        return {
          ok: false,
          error: sanitizeErrorText(err instanceof Error ? err.message : String(err))
        }
      }
    })
  )
}

function registerHarnessHandlers(ctx) {
  const { orca, trackDisposable, harnessProfileOpt } = ctx

  trackDisposable(
    orca.panels.handle('supervisor.harnessProfileList', async () =>
      listHarnessProfiles({ ...harnessProfileOpt() })
    )
  )

  trackDisposable(
    orca.panels.handle('supervisor.harnessProfileGet', async (input) => {
      const domain = String(input?.domain || '').trim()
      const profile = domain ? loadHarnessProfile({ domain, ...harnessProfileOpt() }) : null
      return { ok: Boolean(profile), domain, profile }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.harnessProfileSave', async (input) => {
      const res = saveHarnessProfile({
        domain: String(input?.domain || ''),
        systemPromptAddendum: input?.systemPromptAddendum,
        pinnedSkills: input?.pinnedSkills,
        guardOverrides: input?.guardOverrides,
        roleOverrides: input?.roleOverrides,
        evidence: typeof input?.evidence === 'string' ? input.evidence : '',
        adoptedFrom: input?.adoptedFrom || null,
        ...harnessProfileOpt()
      })
      const list = listHarnessProfiles({ ...harnessProfileOpt() })
      return { ...res, list }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.harnessProfileRollback', async (input) => {
      const res = rollbackHarnessProfile({
        domain: String(input?.domain || ''),
        ...harnessProfileOpt()
      })
      const list = listHarnessProfiles({ ...harnessProfileOpt() })
      return { ...res, list }
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.harnessProfileDelete', async (input) => {
      const res = deleteHarnessProfile({
        domain: String(input?.domain || ''),
        ...harnessProfileOpt()
      })
      const list = listHarnessProfiles({ ...harnessProfileOpt() })
      return { ...res, list }
    })
  )
}

function registerOkfHandlers(ctx) {
  const { orca, trackDisposable } = ctx

  trackDisposable(
    orca.panels.handle('supervisor.compileProjectOkf', async (input) => {
      const projectId = String(input?.projectId || input?.worktreeName || 'default').trim()
      const projectName = String(input?.projectName || projectId).trim()
      const repoPath = String(input?.repoPath || input?.worktreePath || '').trim()
      const docPaths = Array.isArray(input?.docPaths) ? input.docPaths : []
      return compileProjectOkfBundle({ projectId, projectName, repoPath, docPaths })
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.stageOkfCandidates', async (input) => {
      const projectId = String(input?.projectId || input?.worktreeName || 'default').trim()
      const bundleDir = String(input?.bundleDir || okfBundleDirFor(projectId)).trim()
      return stageOkfToMemfwCandidates({ bundleDir, dryRun: Boolean(input?.dryRun) })
    })
  )

  trackDisposable(
    orca.panels.handle('supervisor.exportOkfGraph', async (input) => {
      const projectId = String(input?.projectId || input?.worktreeName || 'default').trim()
      const bundleDir = String(input?.bundleDir || okfBundleDirFor(projectId)).trim()
      return exportOkfGraphHtml({ bundleDir })
    })
  )
}

function registerSchedulerHandlers(ctx) {
  const { orca, trackDisposable, autoScheduler } = ctx

  trackDisposable(orca.panels.handle('sched.snapshot', async () => autoScheduler.getSnapshot()))
  trackDisposable(orca.panels.handle('sched.add', async (input) => autoScheduler.addSchedule(input || {})))
  trackDisposable(orca.panels.handle('sched.toggle', async (input) => autoScheduler.toggleSchedule(input?.id, input?.enabled)))
  trackDisposable(orca.panels.handle('sched.delete', async (input) => autoScheduler.deleteSchedule(input?.id)))
  trackDisposable(orca.panels.handle('sched.runNow', async (input) => autoScheduler.runScheduleNow(input?.id)))
  trackDisposable(orca.panels.handle('sched.blurtConfig', async (input) => autoScheduler.updateBlurtAuto(input || {})))
  trackDisposable(orca.panels.handle('sched.retryBlurt', async (input) => autoScheduler.retryFailedBlurt(input?.uid || '')))
  trackDisposable(orca.panels.handle('sched.dismissBlurt', async (input) => autoScheduler.dismissFailedBlurt(input?.uid || '')))
}

function registerModelRadarHandlers(ctx) {
  const { orca, trackDisposable, modelRadar } = ctx
  if (!modelRadar) return
  const warmstartJobs = createWarmstartJobController()

  trackDisposable(orca.panels.handle('supervisor.modelRadarSnapshot', async () => modelRadar.getSnapshot()))
  trackDisposable(
    orca.panels.handle('supervisor.modelRadarScan', async (input) => modelRadar.scanModels({ force: input?.force !== false }))
  )
  trackDisposable(
    orca.panels.handle('supervisor.modelRadarBenchmark', async (input) =>
      modelRadar.runBenchmarkNow({
        modelKey: typeof input?.modelKey === 'string' ? input.modelKey : '',
        force: Boolean(input?.force),
        background: input?.background === true
      })
    )
  )
  trackDisposable(
    orca.panels.handle('supervisor.modelRadarConfig', async (input) => modelRadar.updateConfig(input || {}))
  )
  trackDisposable(
    orca.panels.handle('supervisor.modelRadarDismiss', async (input) => modelRadar.dismissModel(input?.modelKey || ''))
  )
  trackDisposable(
    orca.panels.handle('supervisor.modelRadarRequeue', async (input) => modelRadar.requeueModel(input?.modelKey || ''))
  )
  trackDisposable(
    orca.panels.handle('supervisor.modelRadarWarmstart', async (input) => {
      const action = String(input?.action || 'start').trim().toLowerCase()
      if (action === 'status') {
        return warmstartJobs.getStatus(typeof input?.jobId === 'string' ? input.jobId : '')
      }
      if (action === 'cancel') {
        return warmstartJobs.cancel(typeof input?.jobId === 'string' ? input.jobId : '')
      }
      return warmstartJobs.start({
        mode: input?.mode === 'full' ? 'full' : 'fast',
        datasetPath: input?.datasetPath,
        modelKey: input?.modelKey,
        force: Boolean(input?.force),
        background: input?.background !== false
      })
    })
  )
}

export function registerPanelHandlers(ctx) {
  registerSuperHandlers(ctx)
  registerSupervisorCoreHandlers(ctx)
  registerSkillHubHandlers(ctx)
  registerHarnessHandlers(ctx)
  registerOkfHandlers(ctx)
  registerSchedulerHandlers(ctx)
  registerModelRadarHandlers(ctx)
  registerHomelabHandlers(ctx)
  registerThreadTidyHandlers(ctx)
}

export {
  registerSuperHandlers,
  registerSupervisorCoreHandlers,
  registerSkillHubHandlers,
  registerHarnessHandlers,
  registerOkfHandlers,
  registerSchedulerHandlers,
  registerModelRadarHandlers
}
