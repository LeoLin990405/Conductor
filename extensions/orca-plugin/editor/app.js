// Conductor Super-Agent v5.0.0 — Studio-Grade DSH Super-Agent Workbench × memfw Closed-Loop (.superagent)
// Attention-First Router/Ticket/Executor · Hydrated memfw Recall · Cross-App Handoff · Human-Confirmed Memory Save.

const ui = {
  loading: true,
  error: null,
  snap: null,
  view: 'chat', // 'chat' | 'overview' | 'execution'
  execFilter: 'all', // 'all' | 'person' | 'working' | 'idle'
  execSearch: '',
  activeThreadId: null,
  lastSyncedThreadId: null,
  draft: '',
  worktree: 'active',
  brainId: 'deepseek-flash',
  targetHost: 'local',
  sending: false,
  answering: false,
  refreshing: false,
  probingFleet: false,
  showRail: typeof window !== 'undefined' ? window.innerWidth >= 1140 : false,
  railTab: 'tasks', // 'tasks' | 'quota' | 'roles' | 'fleet'
  selectedTaskKey: null, // `${msgId}:${pillKey}`
  taskInspectorTab: 'trace', // 'trace' | 'files' | 'raw'
  stepDetails: new Map(), // `${msgId}:${pillKey}` -> { loading, data, error }
  optimisticTurn: null, // { threadId, text, createdAt, queued }
  savingRoles: false,
  confirmingDispatch: false,
  distillingExp: false,
  exportingDataset: false,
  probingDecision: false,
  decisionProbeResult: null,
  mutatingRuleId: null,
  dispatchDrafts: new Map(), // approvalId -> { rememberRole, items: Map<idx, draft> }
  showInactiveRoster: false,
  memoryOpen: false,
  memoryTab: 'thread', // 'thread' | 'events' | 'memfw'
  memoryContent: '',
  memoryDirty: false,
  memorySaving: false,
  memoryPath: '',
  memoryLoading: false,
  eventsLoading: false,
  eventsData: null,
  eventsWorktreeOnly: false,
  memfwQuery: '',
  memfwSearching: false,
  memfwResults: [],
  memfwExpandedId: null,
  memfwLoadedBodies: new Map(), // id -> body
  memfwSaveDraft: null, // { msgId, title, body, type }
  memfwSaving: false,
  saveAttentionToMemfw: false,
  handoffSessions: [],
  handoffLoadedKey: '',
  handoffLoading: false,
  handoffPullingId: null,
  retrying: false,
  pendingRender: false,
  lastSnapSig: '',
  lastPushAt: 0,
  confirmDeleteThreadId: null,
  confirmDeleteTimer: null,
  confirmDeleteHeader: false,
  confirmDeleteHeaderTimer: null,
  expandedDelegations: new Set(),
  workerComputerTabs: new Map(), // pillKey -> 'trace' | 'files' | 'raw'
  expandedDiffs: new Set(),
  streamState: new Map(), // msgId -> { phase, content, reasoningTail, chars }
  userScrolledUp: false,
  toast: null,
  toastTimer: null,
  toastFresh: false,
  seenThreadId: null,
  seenMsgIds: new Set(),
  seenPillKeys: new Set(),
  seenAttentionKeys: new Set(),
  animateView: false,
  animateRail: false,
  animateRailPane: false,
  animateMemory: false,
  justToggledPill: null, // { key, opened }
  docSession: null,
  shouldScrollBottom: false,
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  let deferredValue = undefined
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue
    if (k === 'className') node.className = v
    else if (k === 'text') node.textContent = String(v)
    else if (k === 'style') node.setAttribute('style', v)
    else if (k === 'value') deferredValue = v
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v)
    } else if (k === 'disabled' || k === 'checked' || k === 'selected') {
      node[k] = Boolean(v)
    } else {
      node.setAttribute(k, String(v))
    }
  }
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue
    node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child)
  }
  if (deferredValue !== undefined) node.value = deferredValue
  return node
}

function showToast(msg) {
  ui.toast = msg
  ui.toastFresh = true
  if (ui.toastTimer) clearTimeout(ui.toastTimer)
  ui.toastTimer = setTimeout(() => {
    ui.toast = null
    render()
  }, 3200)
  render()
}

function setView(nextView) {
  if (ui.view !== nextView) {
    ui.view = nextView
    ui.animateView = true
  }
}

function setShowRail(nextShow) {
  const target = Boolean(nextShow)
  if (target && !ui.showRail) ui.animateRail = true
  ui.showRail = target
}

function setRailTab(nextTab) {
  if (ui.railTab !== nextTab) {
    ui.railTab = nextTab
    ui.animateRailPane = true
  }
}

function seedSeenForThread(activeThread) {
  const tid = activeThread?.id || null
  if (tid === ui.seenThreadId) return
  ui.seenThreadId = tid
  ui.seenMsgIds.clear()
  ui.seenPillKeys.clear()
  ui.seenAttentionKeys.clear()
  const msgs = activeThread?.messages || []
  for (const m of msgs) {
    if (m?.id) ui.seenMsgIds.add(m.id)
    if (m?.attention?.question) ui.seenAttentionKeys.add(`${tid}:${m.attention.question}`)
    for (const d of m?.delegations || []) {
      if (m?.id && d?.key) ui.seenPillKeys.add(`${m.id}:${d.key}`)
    }
  }
}

function normalizeInlineTail(raw) {
  return String(raw || '').replace(/\s+/g, ' ').trim()
}

function pulseElement(node, cls = 'is-updated') {
  if (!node) return
  node.classList.remove(cls)
  // Force reflow so rapid telemetry ticks replay the subtle micro-flash cleanly
  void node.offsetWidth
  node.classList.add(cls)
  node.addEventListener('animationend', () => node.classList.remove(cls), { once: true })
}

function detectTheme() {
  const html = document.documentElement
  if (html.classList.contains('light') || html.dataset.theme === 'light') return 'light'
  if (html.classList.contains('dark') || html.dataset.theme === 'dark') return 'dark'
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

function initThemeSync() {
  const apply = () => {
    const mode = detectTheme()
    if (document.documentElement.dataset.theme !== mode) {
      document.documentElement.dataset.theme = mode
    }
  }
  apply()
  window.orca?.on?.('theme', apply)
  new MutationObserver(apply).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class'],
  })
  window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', apply)
}

async function callWorker(name, input = {}, timeoutMs = 25000) {
  const api = window.orca
  if (api?.plugin?.request) {
    const res = await api.plugin.request(name, input, { timeoutMs })
    // Only unwrap `{ output: <object> }` host envelopes (NEVER unwrap domain payloads like `readStepDetail` that have `ok` + string `output`!)
    return res && typeof res === 'object' && !('ok' in res) && 'output' in res && typeof res.output === 'object' && res.output !== null
      ? res.output
      : res
  }
  if (api?.host?.call) {
    const res = await api.host.call('plugin.request', { name, input, timeoutMs })
    return res && typeof res === 'object' && !('ok' in res) && 'output' in res && typeof res.output === 'object' && res.output !== null
      ? res.output
      : res
  }
  throw new Error('当前环境缺少 Orca plugin.request 桥接接口')
}

function isConcreteWorktreeSelector(sel) {
  const clean = String(sel || '').trim()
  return Boolean(clean && clean !== 'active' && clean !== 'current')
}

function normalizeWorktreeSelectorForSelect(selector, snap) {
  const clean = String(selector || '').trim()
  if (!clean || clean === 'active' || clean === 'current') return 'active'
  const list = Array.isArray(snap?.worktrees) ? snap.worktrees : []
  if (clean.startsWith('path:')) {
    const targetPath = clean.slice(5).replace(/\/+$/, '')
    const hit = list.find((w) => String(w?.path || '').replace(/\/+$/, '') === targetPath)
    if (hit?.id) return `id:${hit.id}`
  }
  return clean
}

function applySnapshot(snap, { preserveLocalPickers = true } = {}) {
  if (!snap) return
  ui.snap = snap
  // Clear any stale streaming cursor state for settled messages so `▮` can never linger
  for (const m of snap.activeThread?.messages || []) {
    if (m?.id && !['thinking', 'delegating', 'synthesizing'].includes(m.status)) {
      ui.streamState.delete(m.id)
    }
  }
  const threads = snap.threads || []
  if (!ui.activeThreadId || !threads.some((t) => t.id === ui.activeThreadId)) {
    ui.activeThreadId = snap.activeThread?.id || threads[0]?.id || null
  }
  const active =
    snap.activeThread && snap.activeThread.id === ui.activeThreadId
      ? snap.activeThread
      : snap.activeThread
  const fallbackHost = getLocalHostId(snap)
  const switchedThread = Boolean(active?.id && active.id !== ui.lastSyncedThreadId)
  const activeSel = normalizeWorktreeSelectorForSelect(active?.worktreeSelector || 'active', snap)
  if (active && (!preserveLocalPickers || switchedThread || !ui.snapSyncedOnce)) {
    ui.worktree = activeSel
    ui.brainId = active.brainId || 'deepseek-flash'
    ui.targetHost = active.targetHost || fallbackHost
    ui.snapSyncedOnce = true
    ui.lastSyncedThreadId = active.id
  } else if (active && isConcreteWorktreeSelector(activeSel) && (!isConcreteWorktreeSelector(ui.worktree) || ui.worktree.startsWith('path:'))) {
    // When backend pins a thread on Turn 1 (active -> id:...) or migrates legacy thread, immediately reflect it in the picker
    ui.worktree = activeSel
    ui.lastSyncedThreadId = active.id
  }
}

function computeSnapSig(snap) {
  if (!snap) return ''
  return JSON.stringify({
    tid: snap.activeThread?.id,
    wtSel: snap.activeThread?.worktreeSelector || '',
    msgs: snap.activeThread?.messages?.length,
    last: snap.activeThread?.messages?.at(-1),
    mem: snap.activeMemory?.bytes,
    evTotal: snap.activeEventStore?.stats?.totalAll || 0,
    running: snap.runningThreadIds,
    att: snap.overview?.attentionCount ?? 0,
    workers: (snap.overview?.activeWorkers || []).map((w) => [w.threadId, w.pillKey, w.agentId, w.activityState, w.maxSec]),
    jobs: (snap.activeJobs || []).map((j) => [j.jobId, j.status, j.agentId, j.modelUsed, j.procCount, Math.floor((j.elapsedMs || 0) / 5000)]),
    threadJobsCount: (snap.threadJobs || []).length,
    asyncPrefs: `${snap.asyncWorkers ? 1 : 0}:${snap.autoContinueOnWakeup ? 1 : 0}`,
    pendingAtt: snap.activeThread?.pendingAttention?.msgId || '',
    threadsCount: (snap.threads || []).length,
    fleetAt: snap.fleet?.checkedAt || null,
    expAt: snap.experience?.playbook?.updatedAt || 0,
    expCount: snap.experience?.sampleCount || 0,
    memfwSynced: snap.experience?.memfwSyncedCount || 0,
    policySig: `${snap.policy?.confirmBeforeDispatch || ''}:${snap.policy?.learningMode || ''}:${snap.policy?.decisionBackend || ''}:${snap.policy?.decisionEndpoint || ''}`,
  })
}

async function refreshSnapshot({ force = false, threadId = null } = {}) {
  if (ui.refreshing && !threadId) return
  const wasLoading = ui.loading
  ui.refreshing = true
  if (force) render()
  let shouldRender = Boolean(force || threadId || wasLoading)
  try {
    const targetId = threadId || ui.activeThreadId || null
    const snap = await callWorker('supervisor.snapshot', { threadId: targetId, refresh: force }, 20000)
    if (threadId) ui.activeThreadId = threadId
    const sig = computeSnapSig(snap)
    if (sig !== ui.lastSnapSig || ui.error) {
      ui.lastSnapSig = sig
      shouldRender = true
    }
    applySnapshot(snap, { preserveLocalPickers: !threadId })
    ui.error = null
  } catch (err) {
    ui.error = err?.message || String(err)
    shouldRender = true
  } finally {
    ui.loading = false
    ui.refreshing = false
    if (shouldRender && !hasActiveTextSelection()) {
      render()
    } else if (shouldRender) {
      ui.pendingRender = true
    }
  }
}

function syncDocumentMetadata() {
  if (!ui.docSession || ui.docSession.readOnly) return
  try {
    ui.docSession.change({
      kind: 'conductor-super-agent',
      version: 4,
      activeThreadId: ui.activeThreadId,
      brainId: ui.brainId,
      worktree: ui.worktree,
      targetHost: ui.targetHost,
    })
  } catch {
    // optional document persistence; fail-open
  }
}

async function createNewThread() {
  try {
    const res = await callWorker(
      'supervisor.newThread',
      {
        worktreeSelector: 'active',
        brainId: ui.brainId || 'deepseek-flash',
        targetHost: ui.targetHost || getLocalHostId(ui.snap),
      },
      10000
    )
    if (res?.snapshot) {
      ui.activeThreadId = res.thread?.id || res.snapshot.activeThread?.id || null
      applySnapshot(res.snapshot, { preserveLocalPickers: false })
      ui.draft = ''
      ui.memoryOpen = false
      syncDocumentMetadata()
      render()
      setTimeout(() => document.querySelector('[data-field-id="wb-chat-input"]')?.focus(), 0)
    }
  } catch (err) {
    showToast(`新建对话失败：${err?.message || err}`)
  }
}

async function deleteThreadById(threadId) {
  if (!threadId) return
  try {
    const res = await callWorker('supervisor.deleteThread', { threadId }, 10000)
    if (res?.snapshot) {
      ui.confirmDeleteThreadId = null
      ui.activeThreadId = res.snapshot.activeThread?.id || null
      applySnapshot(res.snapshot, { preserveLocalPickers: false })
      syncDocumentMetadata()
      render()
      showToast('已删除工单')
    }
  } catch (err) {
    showToast(`删除失败：${err?.message || err}`)
  }
}

async function deleteActiveThread() {
  if (!ui.activeThreadId) return
  if (!ui.confirmDeleteHeader) {
    ui.confirmDeleteHeader = true
    if (ui.confirmDeleteHeaderTimer) clearTimeout(ui.confirmDeleteHeaderTimer)
    ui.confirmDeleteHeaderTimer = setTimeout(() => {
      if (ui.confirmDeleteHeader) {
        ui.confirmDeleteHeader = false
        render()
      }
    }, 3200)
    render()
    return
  }
  ui.confirmDeleteHeader = false
  if (ui.confirmDeleteHeaderTimer) clearTimeout(ui.confirmDeleteHeaderTimer)
  await deleteThreadById(ui.activeThreadId)
}

async function loadThreadEvents({ worktreeOnly = ui.eventsWorktreeOnly } = {}) {
  ui.eventsLoading = true
  render()
  try {
    const res = await callWorker(
      'supervisor.events',
      { threadId: ui.activeThreadId || null, limit: 120, worktreeOnly: Boolean(worktreeOnly) },
      8000
    )
    if (res?.ok) ui.eventsData = res
  } catch (err) {
    showToast(`读取事件库失败：${err?.message || err}`)
  } finally {
    ui.eventsLoading = false
    render()
  }
}

async function toggleMemoryDrawer(initialTab = null) {
  const tab = typeof initialTab === 'string' ? initialTab : null
  if (tab && ui.memoryOpen && ui.memoryTab !== tab) {
    ui.memoryTab = tab
    if (tab === 'events') {
      await loadThreadEvents()
      return
    }
    render()
    return
  }
  ui.memoryOpen = !ui.memoryOpen
  if (!ui.memoryOpen) {
    render()
    return
  }
  if (tab) ui.memoryTab = tab
  ui.animateMemory = true
  ui.memoryLoading = true
  render()
  try {
    const [memRes, evRes] = await Promise.all([
      callWorker('supervisor.readMemory', { threadId: ui.activeThreadId || null }, 8000).catch(() => null),
      callWorker(
        'supervisor.events',
        { threadId: ui.activeThreadId || null, limit: 120, worktreeOnly: Boolean(ui.eventsWorktreeOnly) },
        8000
      ).catch(() => null),
    ])
    if (memRes) {
      ui.memoryContent = memRes.content || ''
      ui.memoryDirty = false
      ui.memoryPath = memRes.path || ''
    }
    if (evRes?.ok) {
      ui.eventsData = evRes
    }
  } catch (err) {
    showToast(`读取记忆与事件库失败：${err?.message || err}`)
  } finally {
    ui.memoryLoading = false
    render()
  }
}

async function saveThreadMemory() {
  if (ui.memorySaving) return
  ui.memorySaving = true
  render()
  try {
    const res = await callWorker(
      'supervisor.writeMemory',
      { threadId: ui.activeThreadId || null, content: ui.memoryContent },
      8000
    )
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    ui.memoryDirty = false
    showToast('已保存记忆文件')
  } catch (err) {
    showToast(`保存记忆失败：${err?.message || err}`)
  } finally {
    ui.memorySaving = false
    render()
  }
}

async function clearThreadMemory() {
  try {
    const res = await callWorker('supervisor.clearMemory', { threadId: ui.activeThreadId || null }, 8000)
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    ui.memoryContent = ''
    ui.memoryDirty = false
    showToast('已清空本线程记忆')
    render()
  } catch (err) {
    showToast(`清空失败：${err?.message || err}`)
  }
}

async function retryLastTurn({ mode = 'resume' } = {}) {
  if (ui.retrying || !ui.activeThreadId) return
  ui.retrying = true
  ui.shouldScrollBottom = true
  render()
  try {
    const res = await callWorker(
      'supervisor.retry',
      {
        threadId: ui.activeThreadId,
        brainId: ui.brainId || 'deepseek-flash',
        targetHost: ui.targetHost || getLocalHostId(ui.snap),
        mode: mode === 'restart' ? 'restart' : 'resume',
      },
      20000
    )
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (mode === 'restart') {
      showToast('已从头重跑本轮（原记录仍保留在事件库）')
    } else if (res?.preservedDoneCount > 0) {
      showToast(`已从断点续跑（保留 ${res.preservedDoneCount} 个已完成步骤）`)
    } else {
      showToast('已从事件库断点续跑')
    }
  } catch (err) {
    showToast(`续跑失败：${err?.message || err}`)
  } finally {
    ui.retrying = false
    render()
  }
}

async function copyText(text, label = '内容') {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(String(text || ''))
      showToast(`已复制${label}`)
      return
    }
  } catch {
    // ignore
  }
  showToast('当前环境无法自动写入剪贴板')
}

async function sendCurrentMessage(overrideText = null) {
  const text = (overrideText !== null ? overrideText : ui.draft).trim()
  if (!text || ui.sending) return
  const savedDraft = overrideText === null ? ui.draft : null
  const wasBusy = Boolean(ui.activeThreadId && (ui.snap?.runningThreadIds || []).includes(ui.activeThreadId))
  ui.sending = true
  if (overrideText === null) ui.draft = ''
  ui.optimisticTurn = {
    threadId: ui.activeThreadId || null,
    text,
    createdAt: Date.now(),
    queued: wasBusy
  }
  ui.shouldScrollBottom = true
  render()
  try {
    const res = await callWorker(
      'supervisor.send',
      {
        threadId: ui.activeThreadId || null,
        text,
        worktreeSelector: ui.worktree || 'active',
        brainId: ui.brainId || 'deepseek-flash',
        targetHost: ui.targetHost || getLocalHostId(ui.snap),
      },
      20000
    )
    ui.optimisticTurn = null
    if (res?.snapshot) {
      ui.activeThreadId = res.threadId || res.snapshot.activeThread?.id || ui.activeThreadId
      applySnapshot(res.snapshot, { preserveLocalPickers: true })
    }
    syncDocumentMetadata()
  } catch (err) {
    ui.optimisticTurn = null
    if (savedDraft !== null && !ui.draft) ui.draft = savedDraft
    showToast(`发送失败：${err?.message || err}`)
  } finally {
    ui.sending = false
    ui.shouldScrollBottom = true
    render()
  }
}

async function cancelBackgroundJob(jobId) {
  if (!jobId) return
  try {
    const res = await callWorker('supervisor.cancelJob', { jobId }, 10000)
    if (res?.snapshot) {
      applySnapshot(res.snapshot, { preserveLocalPickers: true })
      showToast(res?.ok ? '已停止该后台任务' : res?.error || '该任务已结束')
      render()
    }
  } catch (err) {
    showToast(`停止任务失败：${err?.message || err}`)
  }
}

async function cancelAllBackgroundJobs() {
  try {
    const res = await callWorker('supervisor.cancelAllJobs', { threadId: ui.activeThreadId || null }, 10000)
    if (res?.snapshot) {
      applySnapshot(res.snapshot, { preserveLocalPickers: true })
      showToast(res?.cancelledCount > 0 ? `已停止 ${res.cancelledCount} 个后台任务` : '当前无运行中的后台任务')
      render()
    }
  } catch (err) {
    showToast(`一键全停失败：${err?.message || err}`)
  }
}

async function updateThreadExecPrefs(patch = {}) {
  try {
    const res = await callWorker(
      'supervisor.setThreadPrefs',
      {
        threadId: ui.activeThreadId || null,
        ...patch
      },
      8000
    )
    if (res?.snapshot) {
      applySnapshot(res.snapshot, { preserveLocalPickers: true })
      render()
    }
  } catch (err) {
    showToast(`切换模式失败：${err?.message || err}`)
  }
}

async function loadStepDetail({ threadId = null, msgId = null, pillKey = null, jobId = null, force = false } = {}) {
  const key = msgId && pillKey ? `${msgId}:${pillKey}` : jobId || ''
  if (!key) return null
  const existing = ui.stepDetails.get(key)
  if (existing?.loading) return null
  if (existing?.data && !force) return existing.data
  ui.stepDetails.set(key, { loading: true, data: existing?.data || null, error: null })
  render()
  try {
    const res = await callWorker(
      'supervisor.readStepDetail',
      { threadId: threadId || ui.activeThreadId || null, msgId, pillKey, jobId },
      12000
    )
    if (res?.ok) {
      ui.stepDetails.set(key, { loading: false, data: res, error: null })
    } else {
      ui.stepDetails.set(key, { loading: false, data: existing?.data || null, error: res?.error || '加载失败' })
    }
  } catch (err) {
    ui.stepDetails.set(key, { loading: false, data: existing?.data || null, error: err?.message || String(err) })
  }
  render()
  return ui.stepDetails.get(key)?.data || null
}

function openJobInTasksRail({ msgId, pillKey, jobId = null, tab = 'trace' } = {}) {
  const key = msgId && pillKey ? `${msgId}:${pillKey}` : jobId || null
  if (key) ui.selectedTaskKey = key
  ui.taskInspectorTab = tab
  setShowRail(true)
  setRailTab('tasks')
  render()
  if (key && tab === 'raw') {
    loadStepDetail({ msgId, pillKey, jobId })
  }
}

async function extendBackgroundJob(jobId, extraSec = 900) {
  if (!jobId) return
  try {
    const res = await callWorker('supervisor.extendJob', { jobId, extraSec }, 8000)
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (res?.ok) {
      showToast(`已为该后台任务顺延 +${Math.round(extraSec / 60)} 分钟`)
      render()
    } else {
      showToast(res?.error || '暂不可续时')
    }
  } catch (err) {
    showToast(`续时失败：${err?.message || err}`)
  }
}

async function cancelActiveTurn() {
  if (!ui.activeThreadId) return
  try {
    const res = await callWorker('supervisor.cancel', { threadId: ui.activeThreadId }, 10000)
    if (res?.snapshot) {
      applySnapshot(res.snapshot, { preserveLocalPickers: true })
      showToast(res?.alreadySettled ? '后台任务已结束，已同步最新状态' : '已停止后台执行')
      render()
    } else {
      await refreshSnapshot({ force: false })
      showToast(res?.error || '已同步最新状态')
    }
  } catch (err) {
    await refreshSnapshot({ force: false }).catch(() => {})
    showToast(`停止失败：${err?.message || err}`)
  }
}

async function openDiffInOrca(worktreePath) {
  try {
    const res = await callWorker('supervisor.openDiff', { worktreePath: worktreePath || '' }, 10000)
    if (res?.ok) showToast('已在 Orca 中打开变更 Diff')
    else showToast(`打开 Diff 失败：${res?.error || '当前无未提交改动'}`)
  } catch (err) {
    showToast(`打开 Diff 失败：${err?.message || err}`)
  }
}

async function searchMemfwFromDrawer(overrideQuery = null) {
  const q = String(overrideQuery !== null ? overrideQuery : ui.memfwQuery).trim()
  if (!q || ui.memfwSearching) return
  ui.memfwSearching = true
  render()
  try {
    const res = await callWorker('supervisor.memfwSearch', { query: q, limit: 6 }, 10000)
    ui.memfwResults = Array.isArray(res?.items) ? res.items : []
    if (!res?.ok) showToast(`memfw 检索失败：${res?.error || '未找到结果'}`)
  } catch (err) {
    showToast(`memfw 检索失败：${err?.message || err}`)
  } finally {
    ui.memfwSearching = false
    render()
  }
}

async function expandMemfwItem(item) {
  const id = item?.id
  if (!id) return
  if (ui.memfwExpandedId === id) {
    ui.memfwExpandedId = null
    render()
    return
  }
  ui.memfwExpandedId = id
  if (item.body) {
    ui.memfwLoadedBodies.set(id, item.body)
    render()
    return
  }
  if (ui.memfwLoadedBodies.has(id)) {
    render()
    return
  }
  render()
  try {
    const res = await callWorker('supervisor.memfwShow', { id }, 8000)
    if (res?.ok && res.body) {
      ui.memfwLoadedBodies.set(id, res.body)
      render()
    }
  } catch {
    // ignore
  }
}

async function pinMemfwToThreadMemory(item) {
  if (!item) return
  const body = ui.memfwLoadedBodies.get(item.id) || item.body || item.excerpt || ''
  const snippet = `\n\n## [memfw · ${item.title} (${item.id})]\n${String(body).slice(0, 1200)}\n`
  try {
    const cur = await callWorker('supervisor.readMemory', { threadId: ui.activeThreadId || null }, 6000)
    const nextContent = `${String(cur?.content || '').trimEnd()}${snippet}`.trim()
    const res = await callWorker(
      'supervisor.writeMemory',
      { threadId: ui.activeThreadId || null, content: nextContent },
      8000
    )
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    ui.memoryContent = nextContent
    ui.memoryDirty = false
    showToast(`已将「${item.title}」钉入本工单 memory.md`)
    render()
  } catch (err) {
    showToast(`钉入失败：${err?.message || err}`)
  }
}

async function submitMemfwSaveDraft() {
  const d = ui.memfwSaveDraft
  if (!d || ui.memfwSaving) return
  ui.memfwSaving = true
  render()
  try {
    const res = await callWorker(
      'supervisor.memfwSave',
      {
        threadId: ui.activeThreadId || null,
        msgId: d.msgId,
        title: d.title,
        body: d.body,
        type: d.type || 'decision',
      },
      12000
    )
    if (res?.ok) {
      if (res.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
      ui.memfwSaveDraft = null
      showToast(`已沉淀到 memfw fleet-vault：${res.title}`)
    } else {
      showToast(`写入 memfw 失败：${res?.error || '校验未通过'}`)
    }
  } catch (err) {
    showToast(`写入 memfw 失败：${err?.message || err}`)
  } finally {
    ui.memfwSaving = false
    render()
  }
}

async function loadHandoffConversations(projectHint = '', { force = false } = {}) {
  const key = String(projectHint || '').trim().toLowerCase() || '__all__'
  if (!force && (ui.handoffLoading || ui.handoffLoadedKey === key)) return
  ui.handoffLoading = true
  ui.handoffLoadedKey = key
  try {
    const res = await callWorker('supervisor.memfwConversations', { projectHint, limit: 5 }, 20000)
    if (res?.ok && Array.isArray(res.sessions)) {
      ui.handoffSessions = res.sessions
    }
  } catch {
    // fail-open
  } finally {
    ui.handoffLoading = false
    render()
  }
}

function formatHandoffAppMeta(app) {
  const a = String(app || '').trim().toLowerCase()
  if (a === 'antigravity') return { label: 'AGY', cls: 'app-agy' }
  if (a === 'claude') return { label: 'Claude', cls: 'app-claude' }
  if (a === 'codex') return { label: 'Codex', cls: 'app-codex' }
  if (a === 'glm' || a === 'zcode') return { label: 'GLM', cls: 'app-glm' }
  if (a === 'grok') return { label: 'Grok', cls: '' }
  if (a === 'kimi') return { label: 'Kimi', cls: 'app-kimi' }
  if (a === 'qwen' || a === 'qwen-code') return { label: 'Qwen', cls: 'app-qwen' }
  if (a === 'cursor') return { label: 'Cursor', cls: '' }
  return { label: app || 'App', cls: '' }
}

async function startFromMemfwHandoff(session) {
  if (!session?.sessionId || ui.handoffPullingId) return
  ui.handoffPullingId = session.sessionId
  render()
  try {
    const res = await callWorker(
      'supervisor.memfwHandoff',
      {
        sessionId: session.sessionId,
        app: session.app || '',
        project: session.title || session.project || '',
        worktreeSelector: ui.worktree || 'active',
        brainId: ui.brainId || 'deepseek-flash',
        targetHost: ui.targetHost || getLocalHostId(ui.snap),
      },
      12000
    )
    if (!res?.ok) {
      showToast(`拉取交接包失败：${res?.error || '未知错误'}`)
      return
    }
    if (res.snapshot) {
      ui.activeThreadId = res.threadId || res.snapshot.activeThread?.id || ui.activeThreadId
      applySnapshot(res.snapshot, { preserveLocalPickers: true })
    }
    ui.draft = res.suggestedPrompt || ''
    ui.memoryOpen = true
    ui.memoryTab = 'thread'
    ui.animateMemory = true
    const memRes = await callWorker('supervisor.readMemory', { threadId: ui.activeThreadId }, 6000).catch(() => null)
    if (memRes) {
      ui.memoryContent = memRes.content || ''
      ui.memoryPath = memRes.path || ''
      ui.memoryDirty = false
    }
    setView('chat')
    syncDocumentMetadata()
    showToast(`已拉取 ${session.app} 交接包（${formatBytes(res.bytes || 0)}）到 memory.md，按 Enter 立即续做`)
  } catch (err) {
    showToast(`拉取交接包失败：${err?.message || err}`)
  } finally {
    ui.handoffPullingId = null
    render()
    setTimeout(() => document.querySelector('[data-field-id="wb-chat-input"]')?.focus(), 40)
  }
}

async function answerAttentionCard(threadId, answerText) {
  const clean = String(answerText || '').trim()
  if (!clean || ui.answering) return
  const shouldSave = Boolean(ui.saveAttentionToMemfw)
  ui.answering = true
  ui.shouldScrollBottom = true
  render()
  try {
    const res = await callWorker(
      'supervisor.answerAttention',
      {
        threadId: threadId || ui.activeThreadId || null,
        answer: clean,
        brainId: ui.brainId || 'deepseek-flash',
        targetHost: ui.targetHost || getLocalHostId(ui.snap),
        saveToMemfw: shouldSave,
      },
      20000
    )
    if (res?.snapshot) {
      ui.activeThreadId = res.threadId || res.snapshot.activeThread?.id || ui.activeThreadId
      applySnapshot(res.snapshot, { preserveLocalPickers: true })
    }
    ui.saveAttentionToMemfw = false
    setView('chat')
    showToast(shouldSave ? '已拍板并记入 memfw，主管继续推进' : '已提交决策，主管继续推进')
  } catch (err) {
    showToast(`提交决策失败：${err?.message || err}`)
  } finally {
    ui.answering = false
    ui.shouldScrollBottom = true
    render()
  }
}

async function markTicketReviewed(threadId) {
  try {
    const res = await callWorker('supervisor.markReviewed', { threadId: threadId || ui.activeThreadId || null }, 10000)
    if (res?.snapshot) {
      applySnapshot(res.snapshot, { preserveLocalPickers: true })
      showToast('已标记审阅完成')
      render()
    }
  } catch (err) {
    showToast(`标记失败：${err?.message || err}`)
  }
}

async function openTicketInChat(threadId) {
  setView('chat')
  if (threadId && threadId !== ui.activeThreadId) {
    await refreshSnapshot({ force: false, threadId })
  } else {
    render()
  }
}

async function extendActiveTurnTimeout(threadId, extraSec = 900) {
  try {
    const res = await callWorker('supervisor.extendTimeout', { threadId: threadId || ui.activeThreadId || null, extraSec }, 8000)
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (res?.ok) {
      const mins = res.maxSec ? Math.round(res.maxSec / 60) : Math.round(extraSec / 60)
      showToast(`已顺延 +${Math.round(extraSec / 60)} 分钟（当前安全上限约 ${mins}m，活跃期间自动续期）`)
      render()
    } else {
      showToast(res?.error || '当前无运行中步骤可续时')
    }
  } catch (err) {
    showToast(`续时失败：${err?.message || err}`)
  }
}

// ---------------------------------------------------------------------------
// Safe Pure-DOM Lightweight Markdown Renderer (Zero innerHTML)
// ---------------------------------------------------------------------------

function appendInlineMarkdown(parent, text) {
  const src = String(text || '')
  const regex = /(\*\*[^*\n]+?\*\*|`[^`\n]+?`)/g
  let last = 0
  let match
  while ((match = regex.exec(src)) !== null) {
    if (match.index > last) {
      parent.appendChild(document.createTextNode(src.slice(last, match.index)))
    }
    const token = match[0]
    if (token.startsWith('**') && token.endsWith('**')) {
      parent.appendChild(el('strong', { text: token.slice(2, -2) }))
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parent.appendChild(el('code', { className: 'md-inline-code', text: token.slice(1, -1) }))
    }
    last = match.index + token.length
  }
  if (last < src.length) {
    parent.appendChild(document.createTextNode(src.slice(last)))
  }
}

function renderMarkdown(raw) {
  const container = el('div', { className: 'md-body' })
  const lines = String(raw || '').replace(/\r\n/g, '\n').split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i += 1
      continue
    }
    // Fenced code block with Copy button
    const fenceMatch = line.match(/^```([\w-]*)\s*$/)
    if (fenceMatch) {
      const lang = fenceMatch[1] || ''
      const buf = []
      i += 1
      while (i < lines.length && !lines[i].startsWith('```')) {
        buf.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      const codeStr = buf.join('\n')
      container.appendChild(
        el('div', { className: 'md-code-wrap' }, [
          el('div', { className: 'md-code-head' }, [
            el('span', { className: 'md-pre-lang', text: lang || 'text' }),
            el('button', {
              className: 'wb-ghost-btn wb-ghost-btn--xs',
              type: 'button',
              text: '复制',
              onClick: () => copyText(codeStr, '代码块'),
            }),
          ]),
          el('pre', { className: 'md-pre' }, [el('code', { text: codeStr })]),
        ])
      )
      continue
    }
    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const bq = el('blockquote', { className: 'md-quote' })
      const qLines = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i += 1
      }
      qLines.forEach((ql, idx) => {
        if (idx > 0) bq.appendChild(document.createElement('br'))
        appendInlineMarkdown(bq, ql)
      })
      container.appendChild(bq)
      continue
    }
    // Markdown table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      const splitRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
      const headers = splitRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]))
        i += 1
      }
      const thead = el('thead', {}, [
        el('tr', {}, headers.map((h) => {
          const th = el('th')
          appendInlineMarkdown(th, h)
          return th
        })),
      ])
      const tbody = el('tbody', {}, rows.map((r) =>
        el('tr', {}, headers.map((_, ci) => {
          const td = el('td')
          appendInlineMarkdown(td, r[ci] ?? '')
          return td
        }))
      ))
      container.appendChild(el('div', { className: 'md-table-wrap' }, [el('table', { className: 'md-table' }, [thead, tbody])]))
      continue
    }
    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(line.trim())) {
      container.appendChild(el('hr', { className: 'md-hr' }))
      i += 1
      continue
    }
    // Headings
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/)
    if (hMatch) {
      const level = Math.min(4, hMatch[1].length)
      const h = el(`h${level}`, { className: `md-h md-h${level}` })
      appendInlineMarkdown(h, hMatch[2].trim())
      container.appendChild(h)
      i += 1
      continue
    }
    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = el('ul', { className: 'md-list' })
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const li = el('li')
        appendInlineMarkdown(li, lines[i].replace(/^\s*[-*•]\s+/, ''))
        ul.appendChild(li)
        i += 1
      }
      container.appendChild(ul)
      continue
    }
    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = el('ol', { className: 'md-list' })
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = el('li')
        appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ''))
        ol.appendChild(li)
        i += 1
      }
      container.appendChild(ol)
      continue
    }
    // Paragraph
    const pLines = [line]
    i += 1
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith('```') &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^(-{3,}|\*{3,})$/.test(lines[i].trim())
    ) {
      pLines.push(lines[i])
      i += 1
    }
    const p = el('p', { className: 'md-p' })
    pLines.forEach((pl, idx) => {
      if (idx > 0) p.appendChild(document.createElement('br'))
      appendInlineMarkdown(p, pl)
    })
    container.appendChild(p)
  }
  return container
}

// ---------------------------------------------------------------------------
// Component Helpers
// ---------------------------------------------------------------------------

function formatElapsed(ms) {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000))
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}m${s < 10 ? '0' : ''}${s}s`
}

function formatBytes(n) {
  const b = Number(n || 0)
  if (b >= 1024) return `${(b / 1024).toFixed(1)}KB`
  return `${b}B`
}

function formatRelativeTime(ts) {
  if (!ts) return ''
  const diffMin = Math.max(0, Math.round((Date.now() - Number(ts)) / 60000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const h = Math.floor(diffMin / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

const ROLE_SLOTS = [
  { id: 'architect', label: '架构规划', hint: '方案拆解、依赖边界与设计决策' },
  { id: 'implement', label: '核心实现', hint: '功能编码、重构修改与单测编写' },
  { id: 'review', label: '跨厂审阅', hint: '独立代码复核、安全与边界验收' },
  { id: 'research', label: '调研查证', hint: '仓库盘点、文档检索与外部调研' },
  { id: 'debug', label: '调试排错', hint: '报错定位、根因分析与回归修复' },
]

function svgBrandMark() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '15')
  svg.setAttribute('height', '15')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.4')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('wb-brand-svg')
  const p1 = document.createElementNS(ns, 'path')
  p1.setAttribute('d', 'M8 1.8L14 5.2L8 8.6L2 5.2L8 1.8Z')
  const p2 = document.createElementNS(ns, 'path')
  p2.setAttribute('d', 'M2.5 8.6L8 11.7L13.5 8.6')
  const p3 = document.createElementNS(ns, 'path')
  p3.setAttribute('d', 'M2.5 11.4L8 14.5L13.5 11.4')
  svg.append(p1, p2, p3)
  return svg
}

function svgBranchIcon() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '12')
  svg.setAttribute('height', '12')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const add = (tag, attrs) => {
    const n = document.createElementNS(ns, tag)
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v)
    svg.appendChild(n)
  }
  add('circle', { cx: '5', cy: '3.5', r: '1.5' })
  add('circle', { cx: '11', cy: '5', r: '1.5' })
  add('circle', { cx: '5', cy: '12.5', r: '1.5' })
  add('path', { d: 'M5 5v6' })
  add('path', { d: 'M11 6.5c0 2-1.5 3-6 3' })
  return svg
}

function svgChevronIcon() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '12')
  svg.setAttribute('height', '12')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.7')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', 'M6 4l4 4-4 4')
  svg.appendChild(path)
  return svg
}

function svgRefreshIcon() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '13')
  svg.setAttribute('height', '13')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const p1 = document.createElementNS(ns, 'path')
  p1.setAttribute('d', 'M13.5 8a5.5 5.5 0 1 1-1.4-3.67')
  const p2 = document.createElementNS(ns, 'path')
  p2.setAttribute('d', 'M13.5 2.5v2.7h-2.7')
  svg.append(p1, p2)
  return svg
}

function svgTrashIcon() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '13')
  svg.setAttribute('height', '13')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.4')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const add = (d) => {
    const p = document.createElementNS(ns, 'path')
    p.setAttribute('d', d)
    svg.appendChild(p)
  }
  add('M2.5 4.2h11')
  add('M6 4.2V2.8c0-.4.3-.8.8-.8h2.4c.5 0 .8.4.8.8v1.4')
  add('M4 4.2l.6 8.6c0 .6.5 1.2 1.2 1.2h4.4c.7 0 1.2-.6 1.2-1.2l.6-8.6')
  return svg
}

function svgDiffIcon() {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '13')
  svg.setAttribute('height', '13')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const add = (d) => {
    const p = document.createElementNS(ns, 'path')
    p.setAttribute('d', d)
    svg.appendChild(p)
  }
  add('M8 3.2v5')
  add('M5.5 5.7h5')
  add('M5.5 12h5')
  return svg
}

async function saveRoleBindingPatch(
  patch,
  {
    reset = false,
    roleProfiles = null,
    confirmBeforeDispatch = undefined,
    learningMode = undefined,
    decisionBackend = undefined,
    decisionEndpoint = undefined,
    decisionModel = undefined,
    decisionConfidenceThreshold = undefined,
    toastMsg = '',
  } = {}
) {
  if (ui.savingRoles) return
  ui.savingRoles = true
  render()
  try {
    const res = await callWorker(
      'supervisor.saveRoleBindings',
      {
        threadId: ui.activeThreadId || null,
        ...(patch ? { roleBindings: patch } : {}),
        ...(roleProfiles ? { roleProfiles } : {}),
        ...(confirmBeforeDispatch !== undefined ? { confirmBeforeDispatch } : {}),
        ...(learningMode !== undefined ? { learningMode } : {}),
        ...(decisionBackend !== undefined ? { decisionBackend } : {}),
        ...(decisionEndpoint !== undefined ? { decisionEndpoint } : {}),
        ...(decisionModel !== undefined ? { decisionModel } : {}),
        ...(decisionConfidenceThreshold !== undefined ? { decisionConfidenceThreshold } : {}),
        reset,
      },
      10000
    )
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (toastMsg) showToast(toastMsg)
  } catch (err) {
    showToast(`保存角色编排失败：${err?.message || err}`)
  } finally {
    ui.savingRoles = false
    render()
  }
}

async function confirmDispatchCard(threadId, approval) {
  if (!approval || ui.confirmingDispatch) return
  const draftState = ui.dispatchDrafts.get(approval.id)
  const items = (approval.items || [])
    .filter((it) => it.isWorker)
    .map((it) => {
      const d = draftState?.items?.get(it.index) || it
      return {
        index: it.index,
        agentId: d.agentId,
        model: d.model || '',
        mode: d.mode || 'auto',
        effort: d.effort || 'auto',
        context: d.context || 'auto',
      }
    })
  ui.confirmingDispatch = true
  render()
  try {
    const res = await callWorker(
      'supervisor.confirmDispatch',
      {
        threadId: threadId || ui.activeThreadId || null,
        items,
        rememberRole: Boolean(draftState?.rememberRole),
      },
      20000
    )
    ui.dispatchDrafts.delete(approval.id)
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (res?.ok) showToast(draftState?.rememberRole ? '已按修改配队派发并记住角色配置' : '已确认配队，正在后台派发')
    else showToast(`确认派发失败：${res?.error || '未知错误'}`)
  } catch (err) {
    showToast(`确认派发失败：${err?.message || err}`)
  } finally {
    ui.confirmingDispatch = false
    render()
  }
}

async function rejectDispatchCard(threadId, approval) {
  if (ui.confirmingDispatch) return
  ui.confirmingDispatch = true
  render()
  try {
    const res = await callWorker('supervisor.rejectDispatch', { threadId: threadId || ui.activeThreadId || null }, 10000)
    if (approval?.id) ui.dispatchDrafts.delete(approval.id)
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    showToast('已取消本次派发')
  } catch (err) {
    showToast(`取消派发失败：${err?.message || err}`)
  } finally {
    ui.confirmingDispatch = false
    render()
  }
}

async function triggerDistillExperience() {
  if (ui.distillingExp) return
  ui.distillingExp = true
  render()
  try {
    const res = await callWorker('supervisor.distillExperience', {}, 25000)
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (res?.ok) {
      const engineLabel =
        res.engine === 'qwen4-35b'
          ? '本地 Qwen4-35B'
          : String(res.engine || '').startsWith('ollama:')
            ? `本地 ${res.engine.slice(7)}`
            : '统计规则'
      showToast(`已由 ${engineLabel} 完成编排复盘（${res.sampleCount || 0} 条实战样本）`)
    } else {
      showToast(`复盘失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`复盘失败：${err?.message || err}`)
  } finally {
    ui.distillingExp = false
    render()
  }
}

async function promoteExpRule(ruleId, { syncToMemfw = true } = {}) {
  if (!ruleId || ui.mutatingRuleId) return
  ui.mutatingRuleId = ruleId
  render()
  try {
    const res = await callWorker('supervisor.promoteRule', { ruleId, syncToMemfw }, 15000)
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (res?.ok) {
      const supNote = res.supersededIds?.length ? ` · 替代 ${res.supersededIds.length} 条旧规则` : ''
      const memNote = res.memfwSync?.ok
        ? res.memfwSync.mode === 'supersede'
          ? ' · 已 memfw supersede 替换旧记忆'
          : ' · 已同步到 memfw'
        : ''
      showToast(`已晋升为 Trusted 规则${supNote}${memNote}`)
    } else {
      showToast(`晋升失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`晋升失败：${err?.message || err}`)
  } finally {
    ui.mutatingRuleId = null
    render()
  }
}

async function triggerExportDecisionDataset() {
  if (ui.exportingDataset) return
  ui.exportingDataset = true
  render()
  try {
    const res = await callWorker('supervisor.exportDecisionDataset', {}, 12000)
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (res?.ok) {
      showToast(
        `已导出 ${res.exportedVerified || 0} 条真实过验样本到 fugu-decision-dataset.jsonl（已剔除 ${res.skippedPending || 0} 条 pending / ${res.skippedUnverified || 0} 条未验）`
      )
    } else {
      showToast(`导出微调集失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`导出微调集失败：${err?.message || err}`)
  } finally {
    ui.exportingDataset = false
    render()
  }
}

async function triggerProbeDecisionModel() {
  if (ui.probingDecision) return
  ui.probingDecision = true
  render()
  try {
    const res = await callWorker('supervisor.probeDecisionModel', {}, 10000)
    ui.decisionProbeResult = res || null
    if (res?.ok) {
      showToast(`决策器就绪：${res.activeEngine} · ${res.latencyMs ?? 0}ms · 置信 ${Math.round((res.confidence || 0) * 100)}%`)
    } else {
      showToast(`决策器已回落至 ${res?.activeEngine || 'local-bandit'}（原因：${res?.fallbackReason || '不可达'}）`)
    }
  } catch (err) {
    ui.decisionProbeResult = { ok: false, activeEngine: 'local-bandit', fallbackReason: String(err?.message || err) }
    showToast(`测试决策器失败：${err?.message || err}`)
  } finally {
    ui.probingDecision = false
    render()
  }
}

async function rejectExpRule(ruleId, { isRetire = false } = {}) {
  if (!ruleId || ui.mutatingRuleId) return
  ui.mutatingRuleId = ruleId
  render()
  try {
    const res = await callWorker('supervisor.rejectRule', { ruleId }, 10000)
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (res?.ok) showToast(isRetire ? '已退役该 Trusted 规则' : '已忽略该候选规则')
    else showToast(`操作失败：${res?.error || '未知错误'}`)
  } catch (err) {
    showToast(`操作失败：${err?.message || err}`)
  } finally {
    ui.mutatingRuleId = null
    render()
  }
}

function getAgentCap(agentObj, snap) {
  const caps = snap?.cliCapabilities || {}
  const key = String(agentObj?.orcaAgent || agentObj?.id || '').toLowerCase()
  return caps[key] || { supportsModel: true, efforts: ['low', 'medium', 'high', 'max'], contextKind: 'budget', fallbackModels: [] }
}

function getModelOptionsForAgent(agentObj, snap) {
  if (!agentObj) return []
  const key = String(agentObj.orcaAgent || agentObj.id || '').toLowerCase()
  const probed = Array.isArray(snap?.agentModels?.[key]) ? snap.agentModels[key] : []
  const seen = new Set()
  const out = []
  const push = (id, label, efforts = []) => {
    const clean = String(id || '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push({ id: clean, label: label || clean, efforts })
  }
  for (const m of probed) push(m.id, m.label || m.id, m.efforts || [])
  const cap = getAgentCap(agentObj, snap)
  for (const fm of cap.fallbackModels || []) push(fm, fm, cap.efforts || [])
  if (agentObj.model) push(agentObj.model, agentObj.model, cap.efforts || [])
  return out
}

function getEffortOptionsForAgent(agentObj, selectedModel, snap) {
  if (!agentObj) return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  const models = getModelOptionsForAgent(agentObj, snap)
  const matched = selectedModel ? models.find((m) => m.id === selectedModel) : null
  if (matched && Array.isArray(matched.efforts) && matched.efforts.length > 0) {
    return matched.efforts
  }
  const cap = getAgentCap(agentObj, snap)
  return Array.isArray(cap.efforts) ? cap.efforts : []
}

const EFFORT_LABELS = {
  auto: '思考: 自动',
  low: '低 (low)',
  medium: '中 (med)',
  high: '高 (high)',
  xhigh: '超高 (xhigh)',
  max: '极高 (max)',
  ultra: '极致 (ultra)',
  persistent: '持续 (persistent)',
}

const CONTEXT_OPTIONS = [
  ['auto', '上下文: 默认'],
  ['compact', '精简 (128K)'],
  ['standard', '标准 (256K)'],
  ['large', '大窗 (500K)'],
  ['max_1m', '超大 (1M)'],
]

const CONFIRM_MODE_OPTIONS = [
  ['off', '派前确认: 关（直跑）'],
  ['smart', '派前确认: 智能置信度门控'],
  ['writes', '派前确认: 改代码前'],
  ['always', '派前确认: 每次派发'],
]

const CONFIRM_MODE_SHORT = {
  off: '直跑',
  smart: '智能确认',
  writes: '改码确认',
  always: '每次确认',
}

const DECISION_BACKEND_OPTIONS = [
  ['local-bandit', '决策模型: 本地 Bandit (<2ms)'],
  ['nemotron-api', '决策模型: Nemotron 3.5 (API)'],
  ['local-http', '决策模型: Nemotron 3.5 (本地端点)'],
]

const DECISION_BACKEND_SHORT = {
  'local-bandit': '本地 Bandit',
  'nemotron-api': 'Nemotron 3.5 API',
  'local-http': 'Nemotron 3.5 本地端点',
}

const ROUTING_AUTHORITY_LABELS = {
  'user-explicit': '用户点名',
  'role-binding': '角色钉死',
  'paired-reviewer': '跨厂锁审',
  'fugu-trusted': 'FuguNano Trusted',
  'local-bandit': '本地 Bandit',
  'codexbar-fallback': 'CodexBar 兜底',
}

const CONFIDENCE_THRESHOLD_OPTIONS = [
  ['0.6', '阈值: 60% 宽松'],
  ['0.72', '阈值: 72% 标准'],
  ['0.85', '阈值: 85% 严格'],
]

const LEARNING_MODE_OPTIONS = [
  ['shadow', 'FuguNano: 影子对比'],
  ['prefill', 'FuguNano: 派前确认预填'],
  ['auto_trusted', 'FuguNano: Trusted 自动'],
]

const LEARNING_MODE_SHORT = {
  shadow: '影子对比',
  prefill: '确认预填',
  auto_trusted: 'Trusted 自动',
}

async function probeFleetStatus(force = true) {
  if (ui.probingFleet) return
  ui.probingFleet = true
  render()
  try {
    const res = await callWorker(
      'supervisor.probeFleet',
      { force, threadId: ui.activeThreadId || null },
      20000
    )
    if (res?.snapshot) applySnapshot(res.snapshot, { preserveLocalPickers: true })
    if (force) {
      const hosts = res?.fleet?.hosts || []
      const blocked = res?.fleet?.blockedHosts || []
      const online = hosts.filter((h) => h.online === true).length
      const isoNote = blocked.length ? `（已隔离 ${blocked.join('/')}）` : ''
      if (res?.ok) showToast(`机队巡检完成：${online}/${hosts.length} 在线${isoNote}`)
      else showToast(`机队巡检部分失败：${res?.fleet?.error || '请检查 Tailscale/SSH'}`)
    }
  } catch (err) {
    if (force) showToast(`机队巡检失败：${err?.message || err}`)
  } finally {
    ui.probingFleet = false
    render()
  }
}

function getFleetHosts(snap) {
  const hosts = snap?.fleet?.hosts
  if (Array.isArray(hosts) && hosts.length > 0) return hosts
  return [
    { id: 'local', label: '本机', shortLabel: '本机', os: 'macos', group: 'Local', isLocal: true, supportsEgo: true, online: true, ms: 0, role: '主控本机' },
  ]
}

function getLocalHostId(snap) {
  if (snap?.fleet?.localHostId) return snap.fleet.localHostId
  const hosts = getFleetHosts(snap)
  const local = hosts.find((h) => h.isLocal) || hosts[0]
  return local?.id || 'local'
}

function isLocalHost(snap, hostId) {
  const s = snap || ui.snap
  const clean = String(hostId || '').trim().toLowerCase()
  if (!clean) return true
  if (clean === 'local') return true
  return clean === getLocalHostId(s)
}

function resolveTargetHostMeta(snap, hostId = ui.targetHost) {
  const id = String(hostId || getLocalHostId(snap)).trim().toLowerCase()
  if (id === 'auto') {
    return { id: 'auto', label: '机队自动选机', shortLabel: '机队自动选机' }
  }
  const hosts = getFleetHosts(snap)
  return hosts.find((h) => h.id === id) || hosts[0]
}

function selectTargetHost(hostId, snap, { toast = true } = {}) {
  ui.targetHost = hostId || getLocalHostId(snap)
  syncDocumentMetadata()
  if (toast) {
    const meta = resolveTargetHostMeta(snap, ui.targetHost)
    showToast(`目标主机已切换为 ${meta.label}`)
  } else {
    render()
  }
}

function countPinnedRoles(policy) {
  const bindings = policy?.roleBindings || {}
  return ROLE_SLOTS.filter((r) => bindings[r.id] && bindings[r.id] !== 'auto').length
}

function isHomeWorktree(name, pathStr) {
  const n = String(name || '').trim()
  if (n === '~' || n === 'home') return true
  const p = String(pathStr || '').replace(/\/+$/, '')
  if (/^\/(?:Users|home)\/[^/]+$/.test(p)) return true
  return false
}

function resolveSelectedWorktree(snap, { ignoreUiSelection = false } = {}) {
  const list = Array.isArray(snap?.worktrees) ? snap.worktrees : []
  const isGenericBranchName = (n) => /^(main|master|head|dev|develop|default)$/i.test(String(n || '').trim())
  const repoLabelFromPath = (p) => {
    const parts = String(p || '').replace(/\/+$/, '').split('/').filter(Boolean)
    const last = parts.at(-1) || ''
    if (isGenericBranchName(last) && parts.length >= 2) return parts.at(-2) || last
    return last
  }
  const bestLabel = (wt, fallbackName = '') => {
    const remote = String(wt?.remoteRepoName || '').trim()
    const fromPath = repoLabelFromPath(wt?.path)
    const disp = String(wt?.displayName || fallbackName || '').trim()
    if (remote && !isGenericBranchName(remote)) {
      const sub = fromPath && !isGenericBranchName(fromPath) && fromPath.toLowerCase() !== remote.toLowerCase()
        ? fromPath
        : ''
      return sub ? `${remote} · ${sub}` : remote
    }
    if (fromPath && !isGenericBranchName(fromPath)) return fromPath
    const proj = String(wt?.project || '').trim()
    if (proj && !isGenericBranchName(proj)) return proj
    return disp || fromPath || ''
  }
  if (!ignoreUiSelection && ui.worktree && ui.worktree.startsWith('id:')) {
    const hit = list.find((w) => w.id === ui.worktree.slice(3))
    if (hit && !isHomeWorktree(hit.displayName, hit.path)) {
      return {
        displayName: bestLabel(hit),
        branch: hit.branch || '',
        path: hit.path || null,
      }
    }
    const activeTh = snap?.activeThread
    if (activeTh?.worktreePath && !isHomeWorktree(activeTh.worktreeName, activeTh.worktreePath)) {
      return {
        displayName: activeTh.worktreeName || repoLabelFromPath(activeTh.worktreePath),
        branch: '',
        path: activeTh.worktreePath,
      }
    }
    return null
  }
  if (!ignoreUiSelection && ui.worktree && ui.worktree.startsWith('path:')) {
    const targetPath = ui.worktree.slice(5).replace(/\/+$/, '')
    const hit = list.find((w) => String(w?.path || '').replace(/\/+$/, '') === targetPath)
    if (hit && !isHomeWorktree(hit.displayName, hit.path)) {
      return {
        displayName: bestLabel(hit),
        branch: hit.branch || '',
        path: hit.path || null,
      }
    }
    if (targetPath && !isHomeWorktree('', targetPath)) {
      return {
        displayName: snap?.activeThread?.worktreeName || repoLabelFromPath(targetPath),
        branch: '',
        path: targetPath,
      }
    }
    return null
  }
  const focused = snap?.focusedWorkspace
  if (focused && !isHomeWorktree(focused.project || focused.displayName, focused.path) && (focused.project || focused.path || focused.displayName)) {
    const matched = list.find(
      (w) => (focused.path && w.path === focused.path) || (focused.workspaceId && w.id === focused.workspaceId)
    )
    return {
      displayName: bestLabel(matched || focused, focused.displayName || focused.project),
      branch: matched?.branch || focused.branch || '',
      path: focused.path || matched?.path || null,
    }
  }
  const nonHome = list.find((w) => !isHomeWorktree(w.displayName, w.path) && (w.path || w.displayName))
  return nonHome
    ? { displayName: bestLabel(nonHome), branch: nonHome.branch || '', path: nonHome.path || null }
    : null
}

const AGENT_VISUAL_MAP = {
  claude: { cls: 'ag-claude', badge: 'C', label: 'Claude' },
  codex: { cls: 'ag-codex', badge: 'O', label: 'Codex' },
  grok: { cls: 'ag-grok', badge: 'X', label: 'Grok' },
  zcode: { cls: 'ag-zcode', badge: 'Z', label: '智谱 GLM' },
  minimax: { cls: 'ag-minimax', badge: 'M', label: 'MiniMax' },
  'qwen-code': { cls: 'ag-qwen', badge: 'Q', label: 'Qwen' },
  qwen: { cls: 'ag-qwen', badge: 'Q', label: 'Qwen' },
  'mimo-code': { cls: 'ag-mimo', badge: 'Mi', label: 'MiMo' },
  mimo: { cls: 'ag-mimo', badge: 'Mi', label: 'MiMo' },
  kimi: { cls: 'ag-kimi', badge: 'K', label: 'Kimi' },
  antigravity: { cls: 'ag-agy', badge: 'A', label: 'Antigravity' },
  manus: { cls: 'ag-manus', badge: 'Ma', label: 'Manus' },
  opencode: { cls: 'ag-opencode', badge: 'OC', label: 'OpenCode' },
  'sa-fleet': { cls: 'ag-fleet', badge: '⌁', label: '机队' },
  'sa-worker': { cls: 'ag-auto', badge: '⚡', label: '自动选厂' },
  shell: { cls: 'ag-shell', badge: '$', label: 'Shell' },
}

const ROLE_LABELS = {
  research: '调研',
  architect: '架构',
  implement: '编码',
  review: '审阅',
  debug: '排错',
}

function getAgentVisual(agentId, vendor = '') {
  const id = String(agentId || '').toLowerCase()
  if (AGENT_VISUAL_MAP[id]) return AGENT_VISUAL_MAP[id]
  for (const [k, v] of Object.entries(AGENT_VISUAL_MAP)) {
    if (id.includes(k)) return v
  }
  const ven = String(vendor || '').toLowerCase()
  if (ven.includes('anthropic')) return AGENT_VISUAL_MAP.claude
  if (ven.includes('openai')) return AGENT_VISUAL_MAP.codex
  if (ven.includes('xai')) return AGENT_VISUAL_MAP.grok
  if (ven.includes('zhipu') || ven.includes('glm')) return AGENT_VISUAL_MAP.zcode
  if (ven.includes('minimax')) return AGENT_VISUAL_MAP.minimax
  if (ven.includes('homelab')) return AGENT_VISUAL_MAP['sa-fleet']
  return AGENT_VISUAL_MAP['sa-worker']
}

function extractDelegationRoleBadge(d) {
  if (d.role === 'fleet') return /(?:^|\s)--ego(?:\s|$)/.test(String(d.command || '')) ? 'Ego 浏览器' : '机队'
  if (d.role === 'shell') return '记忆'
  const m = String(d.command || '').match(/--role\s+([a-z]+)/i)
  if (m && ROLE_LABELS[m[1].toLowerCase()]) return ROLE_LABELS[m[1].toLowerCase()]
  return null
}

let vendorLogoSeq = 0

function normalizeVendorLogoKey(rawKey, vendor = '') {
  const s = `${String(rawKey || '')} ${String(vendor || '')}`.toLowerCase()
  if (s.includes('antigravity') || /\bagy\b/.test(s) || s.includes('google') || s.includes('gemini')) return 'antigravity'
  if (s.includes('glm') || s.includes('zcode') || s.includes('zhipu')) return 'glm'
  if (s.includes('claude') || s.includes('anthropic')) return 'claude'
  if (s.includes('codex') || s.includes('openai')) return 'codex'
  if (s.includes('grok') || s.includes('xai')) return 'grok'
  if (s.includes('doubao') || s.includes('volc') || s.includes('bytedance') || /\bomp\b/.test(s)) return 'doubao'
  if (s.includes('step-5') || s.includes('stepfun') || s.includes('阶跃') || /\bpi\b/.test(s)) return 'step'
  if (s.includes('kimi') || s.includes('moonshot')) return 'kimi'
  if (s.includes('qwen') || s.includes('alibaba')) return 'qwen'
  if (s.includes('cursor')) return 'cursor'
  if (s.includes('minimax')) return 'minimax'
  if (s.includes('mimo') || s.includes('xiaomi')) return 'mimo'
  if (s.includes('deepseek') || /\bdsh\b/.test(s)) return 'deepseek'
  if (s.includes('manus')) return 'manus'
  if (s.includes('fleet') || s.includes('homelab')) return 'fleet'
  return 'default'
}

function svgVendorLogo(rawKey, { size = 15, vendor = '' } = {}) {
  const key = normalizeVendorLogoKey(rawKey, vendor)
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('wb-vendor-svg', `v-${key}`)
  const add = (tag, attrs = {}, parent = svg) => {
    const n = document.createElementNS(ns, tag)
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v))
    parent.appendChild(n)
    return n
  }

  switch (key) {
    case 'antigravity': {
      // Iconic multi-color Antigravity floating arch-delta
      const gid = `agy-g-${++vendorLogoSeq}`
      const defs = add('defs')
      const lg = add('linearGradient', { id: gid, x1: '3', y1: '20', x2: '21', y2: '4', gradientUnits: 'userSpaceOnUse' }, defs)
      add('stop', { offset: '0%', 'stop-color': '#34A853' }, lg)
      add('stop', { offset: '38%', 'stop-color': '#06B6D4' }, lg)
      add('stop', { offset: '72%', 'stop-color': '#2563EB' }, lg)
      add('stop', { offset: '100%', 'stop-color': '#EA4335' }, lg)
      add('path', {
        d: 'M4.5 19.2C6.8 11.2 9.4 4.2 12 4.2C14.6 4.2 17.2 11.2 19.5 19.2C16.6 15.8 14.3 14.3 12 14.3C9.7 14.3 7.4 15.8 4.5 19.2Z',
        fill: `url(#${gid})`,
      })
      break
    }
    case 'glm': {
      // Zhipu ZCode crisp dark square + geometric white Z
      add('rect', { x: '2', y: '2', width: '20', height: '20', rx: '5', fill: '#111827' })
      add('path', {
        d: 'M7 7.5H17L7 16.5H17',
        stroke: '#FFFFFF',
        'stroke-width': '2.4',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      })
      break
    }
    case 'claude': {
      // Official Anthropic Claude 12-ray asymmetric sunburst
      add('path', {
        d: 'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z',
        fill: '#D97757',
      })
      break
    }
    case 'codex': {
      // Official OpenAI 6-petal interlocking blossom
      add('path', {
        d: 'M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z',
        fill: '#10A37F',
      })
      break
    }
    case 'grok': {
      // Official xAI Grok slashed ring mark
      add('path', {
        d: 'M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815',
        fill: 'currentColor',
      })
      break
    }
    case 'doubao': {
      // ByteDance Doubao iconic blue-violet orbital bean/seed mark
      const gid = `db-g-${++vendorLogoSeq}`
      const defs = add('defs')
      const lg = add('linearGradient', { id: gid, x1: '3', y1: '3', x2: '21', y2: '21', gradientUnits: 'userSpaceOnUse' }, defs)
      add('stop', { offset: '0%', 'stop-color': '#3B82F6' }, lg)
      add('stop', { offset: '100%', 'stop-color': '#6366F1' }, lg)
      add('circle', { cx: '12', cy: '12', r: '9.5', fill: `url(#${gid})` })
      add('circle', { cx: '9.3', cy: '11.2', r: '1.5', fill: '#FFFFFF' })
      add('circle', { cx: '14.7', cy: '11.2', r: '1.5', fill: '#FFFFFF' })
      add('path', { d: 'M8.8 14.8c.9 1.3 2 1.9 3.2 1.9s2.3-.6 3.2-1.9', stroke: '#FFFFFF', 'stroke-width': '1.8', 'stroke-linecap': 'round' })
      break
    }
    case 'step': {
      // StepFun ascending geometric step-spark
      const gid = `st-g-${++vendorLogoSeq}`
      const defs = add('defs')
      const lg = add('linearGradient', { id: gid, x1: '3', y1: '20', x2: '21', y2: '4', gradientUnits: 'userSpaceOnUse' }, defs)
      add('stop', { offset: '0%', 'stop-color': '#2563EB' }, lg)
      add('stop', { offset: '100%', 'stop-color': '#06B6D4' }, lg)
      add('path', {
        d: 'M4 18h5.5v-4.5H15V9h5V5.5h-8.5V10H6v4.5H4V18Z',
        fill: `url(#${gid})`,
      })
      add('circle', { cx: '18.5', cy: '16.5', r: '2.2', fill: '#06B6D4' })
      break
    }
    case 'kimi': {
      // Kimi Code teal rounded square + crisp K
      add('rect', { x: '2.5', y: '2.5', width: '19', height: '19', rx: '5', fill: '#0D9488' })
      add('path', { d: 'M8.5 7V17M15.8 7L9.4 12L16 17', stroke: '#FFFFFF', 'stroke-width': '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })
      break
    }
    case 'qwen': {
      // Qwen violet 4-point faceted star
      add('path', {
        d: 'M12 2.5L14.8 9.2L21.5 12L14.8 14.8L12 21.5L9.2 14.8L2.5 12L9.2 9.2L12 2.5Z',
        fill: '#7C3AED',
      })
      add('circle', { cx: '12', cy: '12', r: '2.2', fill: '#FFFFFF' })
      break
    }
    case 'cursor': {
      // Cursor isometric cube-arrow
      add('path', { d: 'M12 2.5L20.5 7.4V16.6L12 21.5L3.5 16.6V7.4L12 2.5Z', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linejoin': 'round' })
      add('path', { d: 'M12 12L20.5 7.4M12 12V21.5M12 12L3.5 7.4', stroke: 'currentColor', 'stroke-width': '1.6', opacity: '0.65' })
      break
    }
    case 'minimax': {
      // MiniMax crimson equalizer wave bars
      const bars = [
        [5, 10, 2.2, 6],
        [9.2, 6, 2.2, 12],
        [13.4, 8, 2.2, 10],
        [17.6, 11, 2.2, 5],
      ]
      for (const [x, y, w, h] of bars) {
        add('rect', { x, y, width: w, height: h, rx: '1.1', fill: '#E11D48' })
      }
      break
    }
    case 'mimo': {
      // MiMo Code sky-blue M wave
      add('rect', { x: '2.5', y: '2.5', width: '19', height: '19', rx: '5', fill: '#0284C7' })
      add('path', { d: 'M6.8 16.5V8.5L12 13.5L17.2 8.5V16.5', stroke: '#FFFFFF', 'stroke-width': '2.1', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })
      break
    }
    case 'deepseek': {
      // DeepSeek cobalt dual wave
      add('path', {
        d: 'M4 13.5C6.5 8 11 5.5 15.5 7.5C18.5 8.8 20 11.5 20 14.5C17.5 16.8 14 18 10 17.5C7 17.1 5 15.5 4 13.5Z',
        fill: '#3B82F6',
      })
      add('circle', { cx: '14.5', cy: '11.2', r: '1.3', fill: '#FFFFFF' })
      break
    }
    case 'manus': {
      // Manus amber orbital spark
      add('circle', { cx: '12', cy: '12', r: '7.5', stroke: '#D97706', 'stroke-width': '1.9', 'stroke-dasharray': '3.5 2.5' })
      add('circle', { cx: '12', cy: '12', r: '3.2', fill: '#D97706' })
      break
    }
    case 'fleet': {
      // Homelab fleet nodes
      add('circle', { cx: '12', cy: '5.5', r: '2.4', fill: '#0891B2' })
      add('circle', { cx: '6', cy: '17', r: '2.4', fill: '#0891B2' })
      add('circle', { cx: '18', cy: '17', r: '2.4', fill: '#0891B2' })
      add('path', { d: 'M10.7 7.6L7.3 14.9M13.3 7.6L16.7 14.9M8.4 17H15.6', stroke: '#0891B2', 'stroke-width': '1.7' })
      break
    }
    default: {
      add('circle', { cx: '12', cy: '12', r: '7', stroke: 'currentColor', 'stroke-width': '1.8' })
      add('circle', { cx: '12', cy: '12', r: '2.3', fill: 'currentColor' })
      break
    }
  }
  return svg
}

function renderAgentBadge(agentId, agentLabel, vendor = '') {
  const vis = getAgentVisual(agentId, vendor)
  return el(
    'span',
    {
      className: `wb-agent-chip ${vis.cls}`,
      'data-agent-chip': '1',
      title: vendor ? `${agentLabel || vis.label} (${vendor})` : (agentLabel || vis.label),
    },
    [
      el('span', { className: 'wb-agent-logo' }, [svgVendorLogo(agentId || vis.cls, { size: 13, vendor })]),
      el('span', { className: 'wb-agent-name', text: agentLabel || vis.label }),
    ]
  )
}

function delegationGlyph(status) {
  if (status === 'working') return { sym: '◌', cls: 'is-working' }
  if (status === 'done') return { sym: '✓', cls: 'is-ok' }
  if (status === 'failed') return { sym: '✗', cls: 'is-danger' }
  if (status === 'cancelled') return { sym: '×', cls: 'is-muted' }
  return { sym: '·', cls: 'is-muted' }
}

function formatExecProfileSummary(d) {
  const parts = []
  if (d?.execMode === 'plan') parts.push('规划')
  else if (d?.execMode === 'build') parts.push('执行')
  if (d?.effort) parts.push(d.effort)
  if (d?.modelUsed) {
    const shortM = String(d.modelUsed).split('/').at(-1)
    parts.push(shortM.length > 18 ? `${shortM.slice(0, 17)}…` : shortM)
  }
  return parts.join(' · ')
}

function renderDelegationPill(msgId, d) {
  const key = `${msgId}:${d.key}`
  const expanded = ui.expandedDelegations.has(key)
  const isFreshPill = !ui.seenPillKeys.has(key)
  if (isFreshPill) ui.seenPillKeys.add(key)
  const toggleAnim = ui.justToggledPill && ui.justToggledPill.key === key ? ui.justToggledPill : null
  const g = delegationGlyph(d.status)
  const liveElapsedMs = d.status === 'working' && d.startedAt ? Math.max(Number(d.elapsedMs || 0), Date.now() - Number(d.startedAt)) : d.elapsedMs
  const elapsedTxt = liveElapsedMs ? formatElapsed(liveElapsedMs) : d.status === 'working' ? '0s' : ''
  const verdict = d.reviewVerdict || null
  const roleBadge = extractDelegationRoleBadge(d)
  const profileTxt = formatExecProfileSummary(d)
  const inlineTail = normalizeInlineTail(d.progressTail) || '正在启动专业 Agent…'
  const caretCls = `wb-worker-caret${toggleAnim ? (toggleAnim.opened ? ' is-rotating-open' : ' is-rotating-close') : ''}`

  return el('div', { className: `wb-worker-pill${expanded ? ' is-open' : ''}${isFreshPill ? ' is-entering' : ''} ${g.cls}`, 'data-pill-key': key }, [
    el(
      'button',
      {
        className: 'wb-worker-head',
        type: 'button',
        onClick: () => {
          const opening = !expanded
          if (expanded) ui.expandedDelegations.delete(key)
          else ui.expandedDelegations.add(key)
          ui.justToggledPill = { key, opened: opening }
          render()
        },
      },
      [
        d.status === 'working'
          ? el('span', { className: 'wb-worker-glyph is-working' }, [
              el('span', { className: 'wb-ring-spinner', 'aria-hidden': 'true' }),
            ])
          : el('span', { className: `wb-worker-glyph ${g.cls}`, text: g.sym }),
        roleBadge ? el('span', { className: 'wb-role-pill', text: roleBadge }) : null,
        el('span', { className: 'wb-worker-title', text: d.title }),
        renderAgentBadge(d.agentId, d.agentLabel || d.agentId, d.vendor),
        el('span', {
          className: `wb-profile-pill mono${profileTxt ? '' : ' is-empty'}`,
          'data-pill-profile': key,
          title: [d.execMode ? `模式: ${d.execMode}` : '', d.effort ? `思考: ${d.effort}` : '', d.modelUsed ? `模型: ${d.modelUsed}` : ''].filter(Boolean).join(' · '),
          text: profileTxt,
        }),
        verdict
          ? el('span', {
              className: `wb-tag ${verdict === 'approved' || verdict === 'APPROVE' ? 'wb-tag--ok' : 'wb-tag--warn'}`,
              text: verdict === 'approved' || verdict === 'APPROVE' ? '审阅通过' : '建议修改',
            })
          : null,
        d.exitCode !== null && d.exitCode !== undefined && d.exitCode !== 0
          ? el('span', { className: 'wb-tag wb-tag--danger mono', text: `exit ${d.exitCode}` })
          : null,
        d.status === 'working' && d.startedAt
          ? el('span', {
              className: 'mono wb-sub',
              'data-live-elapsed': '1',
              'data-started-at': String(d.startedAt),
              title: `活体看门狗：连续 ${Math.round((d.idleSec || 300) / 60)}m 无活动自动切换 · 安全总上限 ${Math.round((d.maxSec || 1800) / 60)}m`,
              text: elapsedTxt,
            })
          : elapsedTxt
            ? el('span', { className: 'mono wb-sub', text: elapsedTxt })
            : null,
        d.status === 'working'
          ? el('span', {
              className: `wb-activity-pill${d.activityState === 'quiet' ? ' is-quiet' : ''}`,
              'data-pill-activity': key,
              title: `活体看门狗：活跃自动续期；无活动 ${Math.round((d.idleSec || 300) / 60)}m 判定卡死；安全上限 ${Math.round((d.maxSec || 1800) / 60)}m`,
              text: d.activityState === 'quiet' && d.idleMs >= 90_000 ? `静默 ${formatElapsed(d.idleMs)}` : '活跃续期',
            })
          : null,
        d.status === 'working'
          ? el('span', {
              className: 'wb-extend-chip',
              role: 'button',
              tabindex: '0',
              title: '手动顺延 15 分钟安全上限并刷新看门狗',
              text: '+15m',
              onClick: (e) => {
                e.stopPropagation()
                extendActiveTurnTimeout(ui.activeThreadId, 900)
              },
              onKeydown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  e.stopPropagation()
                  extendActiveTurnTimeout(ui.activeThreadId, 900)
                }
              },
            })
          : null,
        el('span', { className: caretCls }, [svgChevronIcon()]),
      ]
    ),
    !expanded && d.status === 'working'
      ? el('div', {
          className: 'wb-worker-live-tail mono',
          'data-pill-tail': key,
          text: inlineTail,
        })
      : null,
    expanded
      ? (() => {
          const traceEvents = Array.isArray(d.traceEvents) ? d.traceEvents : []
          const isNoiseFile = (p) => {
            const clean = String(p || '').trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/')
            return !clean || clean === '.orca' || clean.startsWith('.orca/') || clean.includes('/.orca/') || /\.(?:superagent|memhub)$/i.test(clean)
          }
          const formatFileStatusBadge = (rawStatus) => {
            const code = String(rawStatus || 'M').trim().toUpperCase()
            if (code === '??' || code === 'U') return { text: '新', cls: 'is-A', title: '新增未跟踪文件' }
            if (code.includes('D')) return { text: '删', cls: 'is-D', title: '已删除' }
            if (code.includes('R')) return { text: '移', cls: 'is-R', title: '已重命名 / 移动' }
            if (code.includes('A')) return { text: '增', cls: 'is-A', title: '已新增' }
            if (code.includes('C')) return { text: '复', cls: 'is-M', title: '已复制' }
            return { text: '改', cls: 'is-M', title: `已修改 (${code})` }
          }
          const changedFiles = (Array.isArray(d.changedFiles) ? d.changedFiles : []).filter((f) => !isNoiseFile(f?.path))
          const defaultTab = traceEvents.length > 0 ? 'trace' : changedFiles.length > 0 ? 'files' : 'raw'
          const activeTab = ui.workerComputerTabs.get(key) || defaultTab
          const hasComputerTabs = traceEvents.length > 0 || changedFiles.length > 0 || Boolean(d.hasFullDetail || d.logPath)
          const detailEntry = ui.stepDetails.get(key) || null
          const detailData = detailEntry?.data || null
          if (activeTab === 'raw' && d.hasFullDetail && !detailEntry) {
            setTimeout(() => loadStepDetail({ msgId, pillKey: d.key, jobId: d.jobId || null }), 0)
          }
          const tabBtn = (id, text) =>
            el('button', {
              className: `wb-comp-tab${activeTab === id ? ' is-active' : ''}`,
              type: 'button',
              text,
              onClick: () => {
                ui.workerComputerTabs.set(key, id)
                if (id === 'raw' && d.hasFullDetail && !ui.stepDetails.get(key)?.data) {
                  loadStepDetail({ msgId, pillKey: d.key, jobId: d.jobId || null })
                } else {
                  render()
                }
              },
            })
          const effectiveCmd = detailData?.command || d.command || ''
          const effectiveOut = detailData?.output || d.output || ''
          return el('div', { className: `wb-worker-drawer${toggleAnim?.opened ? ' is-opening' : ''}` }, [
            hasComputerTabs
              ? el('div', { className: 'wb-comp-bar' }, [
                  el('div', { className: 'wb-comp-tabs' }, [
                    tabBtn('trace', `实时轨迹 (${d.traceCount || traceEvents.length})`),
                    tabBtn('files', `改动文件 (${d.changedFileCount || changedFiles.length})`),
                    tabBtn('raw', '原始日志'),
                  ]),
                  el('div', { className: 'wb-row' }, [
                    d.role === 'worker' || d.role === 'fleet'
                      ? el('button', {
                          className: 'wb-ghost-btn wb-ghost-btn--xs',
                          type: 'button',
                          title: '在右侧常驻「任务」台查看此任务详情',
                          text: '任务台 →',
                          onClick: () => openJobInTasksRail({ msgId, pillKey: d.key, jobId: d.jobId || null, tab: activeTab }),
                        })
                      : null,
                    changedFiles.length > 0
                      ? el('button', {
                          className: 'wb-ghost-btn wb-ghost-btn--xs',
                          type: 'button',
                          text: '打开 Diff',
                          onClick: () => openDiffInOrca(ui.snap?.activeThread?.messages?.find((m) => m.id === msgId)?.worktreePath || null),
                        })
                      : null,
                  ]),
                ])
              : null,
            d.failoverNote ? el('div', { className: 'wb-worker-note', text: `自动容灾：${d.failoverNote}` }) : null,
            d.error ? el('div', { className: 'wb-worker-err', text: d.error }) : null,
            activeTab === 'trace'
              ? traceEvents.length > 0
                ? el(
                    'div',
                    { className: 'wb-trace-list mono' },
                    traceEvents.map((ev, eIdx) => {
                      const isLiveTip = d.status === 'working' && eIdx === traceEvents.length - 1
                      return el('div', { className: `wb-trace-row is-${ev.kind || 'meta'}${isLiveTip ? ' is-active' : ''}` }, [
                        el('span', { className: 'wb-trace-kind', text: ev.label || ev.kind }),
                        el('span', { className: 'wb-trace-detail', text: ev.detail }),
                      ])
                    })
                  )
                : el('div', {
                    className: 'wb-sub wb-tab-empty',
                    text: d.status === 'working' ? '正在采集实时执行轨迹，可切到「原始日志」查看底层输出…' : '本步暂无结构化轨迹事件，可切到「原始日志」查看完整输出。',
                  })
              : activeTab === 'files'
                ? changedFiles.length > 0
                  ? el(
                      'div',
                      { className: 'wb-files-list mono' },
                      changedFiles.map((f) => {
                        const badge = formatFileStatusBadge(f.status)
                        const cleanPath = String(f.path || '')
                        const slash = cleanPath.lastIndexOf('/')
                        const dirPart = slash >= 0 ? cleanPath.slice(0, slash + 1) : ''
                        const basePart = slash >= 0 ? cleanPath.slice(slash + 1) : cleanPath
                        return el('div', { className: 'wb-file-row', title: `${badge.title} · ${cleanPath}` }, [
                          el('span', { className: `wb-file-st ${badge.cls}`, text: badge.text }),
                          el('span', { className: 'wb-file-path' }, [
                            dirPart ? el('span', { className: 'wb-file-dir', text: dirPart }) : null,
                            el('span', { className: 'wb-file-base', text: basePart }),
                          ]),
                        ])
                      })
                    )
                  : el('div', {
                      className: 'wb-sub wb-tab-empty',
                      text:
                        d.status === 'working'
                          ? '本步执行中，完成后自动统计工作区未提交与本步新增提交的全部改动文件。'
                          : '本步未检测到工作区代码改动（可能是只读调研/审阅步骤，或改动发生在外部目录）。',
                    })
                : el('div', { className: 'wb-raw-pane' }, [
                    effectiveCmd ? el('pre', { className: 'wb-worker-cmd mono', text: `$ ${effectiveCmd}` }) : null,
                    d.outputFilePath ? el('div', { className: 'wb-sub mono', text: `自动落盘：${d.outputFilePath}` }) : null,
                    d.logPath ? el('div', { className: 'wb-sub mono', text: `完整日志：${d.logPath}` }) : null,
                    detailEntry?.loading
                      ? el('div', { className: 'wb-sub', text: '正在按需加载完整日志…' })
                      : effectiveOut
                        ? el('pre', { className: 'wb-worker-out mono', text: effectiveOut })
                        : d.progressTail
                          ? el('pre', { className: 'wb-worker-out mono', 'data-pill-tail': key, text: d.progressTail })
                          : el('div', { className: 'wb-sub', text: '暂无输出内容' }),
                  ]),
          ])
        })()
      : null,
  ])
}

function assistantStatusMeta(status) {
  if (status === 'thinking') return { label: '调度推演中', cls: 'wb-tag--warn', busy: true }
  if (status === 'delegating') return { label: '专业 Agent 执行中', cls: 'wb-tag--warn', busy: true }
  if (status === 'synthesizing') return { label: '整理汇报', cls: 'wb-tag--warn', busy: true }
  if (status === 'awaiting_dispatch') return { label: '待确认配队', cls: 'wb-tag--danger', busy: false }
  if (status === 'awaiting_answer') return { label: '需你拍板', cls: 'wb-tag--danger', busy: false }
  if (status === 'cancelled') return { label: '已停止', cls: '', busy: false }
  if (status === 'error') return { label: '阻塞 · 失败', cls: 'wb-tag--danger', busy: false }
  return { label: '已交付', cls: 'wb-tag--ok', busy: false }
}

function parseAttentionOption(raw, idx) {
  const txt = String(raw || '').trim()
  const m = txt.match(/^([A-Z]|\d+)[.、:：)\]]\s*(.+)$/)
  if (m) return { keycap: m[1], body: m[2] }
  const fallback = idx < 26 ? String.fromCharCode(65 + idx) : String(idx + 1)
  return { keycap: fallback, body: txt }
}

function renderAttentionCard(threadId, attention, { compact = false } = {}) {
  if (!attention) return null
  const answered = Boolean(attention.answeredAt)
  if (answered) {
    return el('div', { className: 'wb-attention-resolved' }, [
      el('span', { className: 'wb-tag wb-tag--ok', text: '已拍板' }),
      el('span', { className: 'wb-attention-q-sm', text: attention.question }),
      el('span', { className: 'wb-attention-ans', text: `→ ${attention.answer}` }),
    ])
  }
  const options = Array.isArray(attention.options) ? attention.options : []
  const attKey = `${threadId || ''}:${attention.question || ''}`
  const isFreshAtt = !compact && !ui.seenAttentionKeys.has(attKey)
  if (isFreshAtt) ui.seenAttentionKeys.add(attKey)
  return el('div', { className: `wb-attention-card${compact ? ' is-compact' : ''}${isFreshAtt ? ' is-entering' : ''}` }, [
    el('div', { className: 'wb-attention-head' }, [
      el('span', { className: 'wb-dot is-danger is-pulse' }),
      el('span', { className: 'wb-attention-label', text: '需你拍板 · 停下等待决策' }),
    ]),
    attention.context ? el('div', { className: 'wb-attention-ctx', text: attention.context }) : null,
    el('div', { className: 'wb-attention-q', text: attention.question }),
    options.length > 0
      ? el(
          'div',
          { className: 'wb-attention-opts' },
          options.map((opt, idx) => {
            const parsed = parseAttentionOption(opt, idx)
            return el(
              'button',
              {
                className: 'wb-attention-opt-btn',
                type: 'button',
                disabled: ui.answering,
                onClick: () => answerAttentionCard(threadId, opt),
              },
              [
                el('span', { className: 'wb-attention-keycap mono', text: parsed.keycap }),
                el('span', { className: 'wb-attention-opt-text', text: parsed.body }),
              ]
            )
          })
        )
      : null,
    !compact
      ? el('div', { className: 'wb-attention-foot' }, [
          el('div', { className: 'wb-attention-hint', text: '点选上方任一方案立即继续，或在下方输入框补充你的决定。' }),
          el('label', { className: 'wb-check-label', title: '勾选后在提交拍板时将此决定写入 memfw fleet-vault 长期记忆' }, [
            el('input', {
              type: 'checkbox',
              checked: ui.saveAttentionToMemfw,
              onChange: (e) => {
                ui.saveAttentionToMemfw = Boolean(e.target.checked)
              },
            }),
            el('span', { text: '同时记入 memfw 决策' }),
          ]),
        ])
      : null,
  ])
}

function renderMeterStrip(meter, { busy = false, createdAt = null, msgId = '' } = {}) {
  if (!meter) return null
  const ctxK = meter.ctxChars >= 1000 ? `${(meter.ctxChars / 1000).toFixed(1)}k` : `${meter.ctxChars || 0}`
  const liveElapsedMs = busy && createdAt ? Math.max(Number(meter.elapsedMs || 0), Date.now() - Number(createdAt)) : meter.elapsedMs
  const elapsedNode =
    busy && createdAt
      ? el('span', {
          'data-live-elapsed': '1',
          'data-started-at': String(createdAt),
          text: formatElapsed(liveElapsedMs),
        })
      : el('span', { text: formatElapsed(meter.elapsedMs) })
  const rawItems = [
    el('span', { 'data-step-id': msgId || null, text: `步数 ${meter.step}/${meter.maxSteps}` }),
    elapsedNode,
    el('span', { text: `上下文 ${ctxK}` }),
  ]
  if (Number(meter.memoryBytes || 0) > 0) rawItems.push(el('span', { text: `记忆 ${formatBytes(meter.memoryBytes)}` }))
  if (meter.recalledMemories > 0) {
    rawItems.push(
      el('button', {
        className: 'wb-ghost-btn wb-ghost-btn--xs mono',
        type: 'button',
        style: 'padding:0 4px;font-size:11px;',
        title: '查看本轮从 memfw 召回的长期记忆并按需钉入 memory.md',
        text: `召回 ${meter.recalledMemories}条`,
        onClick: () => {
          ui.memoryOpen = true
          ui.memoryTab = 'memfw'
          ui.animateMemory = true
          render()
        },
      })
    )
  }
  if (meter.workerCalls > 0) rawItems.push(el('span', { text: `跨厂 ${meter.workerCalls}次` }))
  if (meter.fleetCalls > 0) rawItems.push(el('span', { text: `机队 ${meter.fleetCalls}次` }))
  const children = []
  rawItems.forEach((node, idx) => {
    if (idx > 0) children.push(el('span', { className: 'wb-meter-sep', text: '·' }))
    children.push(node)
  })
  return el('div', { className: 'wb-meter-strip mono' }, children)
}

function getThinkingLabel(msg, live) {
  let label =
    msg.status === 'delegating'
      ? '后台静默执行中，完成后自动汇总结果…'
      : msg.status === 'synthesizing'
        ? '正在流式整理最终报告…'
        : '正在调度专业 Agent 与上下文…'
  if (live && live.phase === 'planning_bash' && live.content) {
    label = `准备派发：${live.content}…`
  } else if (live && live.phase === 'asking' && live.content) {
    label = `正在整理待决策问题：${live.content.slice(0, 48)}…`
  } else if (live && live.reasoningTail) {
    label = `思考：${live.reasoningTail}`
  } else if (live && live.chars > 0) {
    label = `主管推演调度中 · 已生成 ${live.chars} 字…`
  }
  return label
}

function buildLiveStreamNode(msg, st) {
  const live = ui.streamState.get(msg.id)
  if (live && live.phase === 'reply' && live.content) {
    const md = renderMarkdown(live.content)
    const wrap = el('div', { className: 'wb-stream-live', 'data-stream-box': msg.id, 'data-stream-kind': 'reply' }, [
      md,
      el('span', { className: 'wb-caret' }),
    ])
    return wrap
  }
  const label = getThinkingLabel(msg, live)
  return el('div', { className: 'wb-thinking-line', 'data-stream-box': msg.id, 'data-stream-kind': 'thinking' }, [
    el('span', { className: 'wb-dot is-pulse' }),
    el('span', { className: 'wb-shimmer', 'data-shimmer-text': '1', text: label }),
  ])
}

function renderDispatchApprovalCard(threadId, approval, snap) {
  if (!approval) return null
  if (approval.resolvedAt) {
    const approved = approval.decision === 'approved'
    const summaryItems = (approval.items || [])
      .filter((it) => it.isWorker)
      .map((it) => {
        const c = it.chosen || it
        return [c.agentId, c.model, c.effort && c.effort !== 'auto' ? c.effort : null].filter(Boolean).join(' · ')
      })
      .filter(Boolean)
    return el('div', { className: 'wb-dispatch-resolved' }, [
      el('span', { className: `wb-tag ${approved ? 'wb-tag--ok' : ''}`, text: approved ? '已确认配队' : '已取消派发' }),
      summaryItems.length > 0 ? el('span', { className: 'wb-sub mono', text: summaryItems.join(' / ') }) : null,
    ])
  }

  let draftState = ui.dispatchDrafts.get(approval.id)
  if (!draftState) {
    const map = new Map()
    for (const it of approval.items || []) {
      if (it.isWorker) {
        map.set(it.index, {
          agentId: it.agentId || 'auto',
          model: it.model || '',
          mode: it.mode || 'auto',
          effort: it.effort || 'auto',
          context: it.context || 'auto',
        })
      }
    }
    draftState = { rememberRole: false, items: map }
    ui.dispatchDrafts.set(approval.id, draftState)
  }

  const roster = snap?.roster || []
  const available = roster
    .filter((a) => a.available)
    .sort((a, b) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))
  const byId = new Map(roster.map((a) => [a.id, a]))
  const workerItems = (approval.items || []).filter((it) => it.isWorker)

  const learningMode = approval.learningMode || snap?.policy?.learningMode || 'prefill'

  return el('section', { className: 'wb-dispatch-card' }, [
    el('div', { className: 'wb-dispatch-head' }, [
      el('div', { className: 'wb-row wb-row--between' }, [
        el('div', { className: 'wb-row' }, [
          el('span', { className: 'wb-dot is-warn' }),
          el('span', { className: 'wb-dispatch-title', text: `待你确认配队 · 共 ${workerItems.length} 个子任务` }),
        ]),
        el('span', {
          className: 'wb-tag mono',
          title: '当前 FuguNano 编排学习接管模式',
          text: `FuguNano · ${LEARNING_MODE_SHORT[learningMode] || learningMode}`,
        }),
      ]),
      el('span', { className: 'wb-sub', text: '可直接确认，或调整 Agent / 模型 / 思考强度 / 上下文' }),
    ]),
    el(
      'div',
      { className: 'wb-dispatch-items' },
      workerItems.map((it) => {
        const d = draftState.items.get(it.index) || {
          agentId: it.agentId || 'auto',
          model: it.model || '',
          mode: it.mode || 'auto',
          effort: it.effort || 'auto',
          context: it.context || 'auto',
        }
        const selectedAgent = d.agentId && d.agentId !== 'auto' ? byId.get(d.agentId) : null
        const candidates = available.filter((a) => !a.cloudOnly || it.role === 'research')
        const modelOpts = getModelOptionsForAgent(selectedAgent, snap)
        const effortOpts = getEffortOptionsForAgent(selectedAgent, d.model, snap)
        const cap = getAgentCap(selectedAgent, snap)
        const ctxKindLabel = cap.contextKind === 'native' ? '原生窗口' : '输入预算'

        return el('div', { className: 'wb-dispatch-item' }, [
          el('div', { className: 'wb-dispatch-item-top' }, [
            el('span', { className: 'wb-dispatch-role mono', text: it.role }),
            el('span', { className: 'wb-dispatch-label', text: it.label || it.briefPreview }),
            it.routingAuthority
              ? el('span', {
                  className: `wb-scope-badge${it.routingAuthority === 'fugu-trusted' || it.routingAuthority === 'paired-reviewer' ? ' is-trusted' : ''}`,
                  title: `唯一路由权威: ${it.routingAuthority}`,
                  text:
                    ROUTING_AUTHORITY_LABELS[it.routingAuthority] ||
                    (String(it.routingAuthority).startsWith('nemotron') ? 'Nemotron 3.5' : it.routingAuthority),
                })
              : null,
            it.decision
              ? el('span', {
                  className: `wb-scope-badge mono${it.decision.lowConfidence ? ' is-warn' : ' is-trusted'}`,
                  title: `决策引擎: ${it.decision.engine}${it.decision.fallbackReason ? ` (回落: ${it.decision.fallbackReason})` : ''} · 耗时 ${it.decision.latencyMs || 0}ms`,
                  text: `${it.decision.engine?.startsWith('nemotron') ? 'Nemotron' : 'Bandit'} ${Math.round((it.decision.confidence || 0) * 100)}%${it.decision.lowConfidence ? ' · 低置信' : ''}`,
                })
              : null,
            it.decision?.memfwBacked
              ? el('span', { className: 'wb-scope-badge is-trusted', title: '结合了本轮 memfw 召回的长期记忆', text: 'memfw 辅助' })
              : null,
          ]),
          it.features
            ? el('div', { className: 'wb-feature-chips mono' }, [
                el('span', { className: 'wb-feature-chip', text: it.features.taskKind }),
                el('span', { className: 'wb-feature-chip', text: it.features.scopeSize }),
                ...(it.features.languages || []).map((lg) => el('span', { className: 'wb-feature-chip', text: lg })),
                it.features.riskLevel === 'high' ? el('span', { className: 'wb-feature-chip is-warn', text: '高风险' }) : null,
              ])
            : null,
          it.decision?.probabilities?.length > 1
            ? el(
                'div',
                { className: 'wb-prob-strip mono', title: '决策模型 Top-3 候选校准概率分布' },
                it.decision.probabilities.slice(0, 3).map((p, pIdx) => {
                  const pct = Math.max(1, Math.round((Number(p.probability) || 0) * 100))
                  return el('div', { className: `wb-prob-item${pIdx === 0 ? ' is-top' : ''}` }, [
                    el('div', { className: 'wb-prob-head' }, [
                      el('span', { text: p.agentId }),
                      el('span', { text: `${pct}%` }),
                    ]),
                    el('div', { className: 'wb-prob-bar' }, [
                      el('div', { className: 'wb-prob-fill', style: `width:${Math.min(100, pct)}%;` }),
                    ]),
                  ])
                })
              )
            : null,
          it.briefPreview && it.briefPreview !== it.label
            ? el('div', { className: 'wb-dispatch-brief', text: it.briefPreview })
            : null,
          it.recommendation
            ? el('div', { className: 'wb-dispatch-rec' }, [
                el('span', {
                  className: `wb-rec-badge${it.recommendation.status === 'trusted' ? ' is-trusted' : ''}`,
                  text:
                    it.recommendation.scopeLabel ||
                    (it.recommendation.status === 'trusted' ? 'Trusted 规则' : '候选后验'),
                }),
                el('span', {
                  text: [
                    it.recommendation.reason,
                    it.recommendation.verifiedHits > 0 ? `验证 ${it.recommendation.verifiedHits}次` : null,
                    it.recommendation.decayPct != null ? `衰减 ${it.recommendation.decayPct}%` : null,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                }),
              ])
            : it.shadowPick
              ? el('div', { className: 'wb-dispatch-rec is-shadow' }, [
                  el('span', { className: 'wb-rec-badge is-shadow', text: '影子对比' }),
                  el('span', {
                    text: `FuguNano 建议 ${it.shadowPick.agentId}${it.shadowPick.model ? ` / ${it.shadowPick.model}` : ''}（${it.shadowPick.scopeLabel || it.shadowPick.source} · 仅记录不接管）`,
                  }),
                ])
              : null,
          it.teamAssembly?.needed
            ? el(
                'div',
                {
                  className: `wb-dispatch-reviewer${it.teamAssembly.crossVendorSatisfied ? '' : ' is-warn'}`,
                },
                it.teamAssembly.crossVendorSatisfied && it.teamAssembly.reviewer
                  ? [
                      el('span', { className: 'wb-scope-badge is-trusted', text: '跨厂审阅' }),
                      el('span', {
                        text: `预配 ${it.teamAssembly.reviewer.label}（${it.vendor || 'impl'} ≠ ${it.teamAssembly.reviewer.vendor}${it.teamAssembly.reviewer.remainingPct != null ? ` · 余量 ${it.teamAssembly.reviewer.remainingPct}%` : ''}）`,
                      }),
                    ]
                  : [
                      el('span', { className: 'wb-scope-badge is-warn', text: '单厂提醒' }),
                      el('span', {
                        text: it.teamAssembly.honestyNote || '未能做到 generation ≠ review',
                      }),
                    ]
              )
            : null,
          el('div', { className: 'wb-dispatch-grid' }, [
            el(
              'select',
              {
                className: 'wb-knob-select is-pinned',
                title: '执行 Agent（附 CodexBar 剩余额度）',
                disabled: ui.confirmingDispatch,
                value: d.agentId,
                onChange: (e) => {
                  d.agentId = e.target.value
                  d.model = ''
                  draftState.items.set(it.index, d)
                  render()
                },
              },
              [
                el('option', { value: 'auto', text: 'Agent: 自动' }),
                ...candidates.map((a) => {
                  const rem = a.remainingPct !== null && a.remainingPct !== undefined ? ` · ${a.remainingPct}%` : ''
                  const dep = a.depleted ? ' [红线]' : ''
                  return el('option', { value: a.id, text: `${a.label}${rem}${dep}` })
                }),
              ]
            ),
            el(
              'select',
              {
                className: `wb-knob-select${d.model ? ' is-pinned' : ''}`,
                title: '具体模型（来自实时探测与厂商列表）',
                disabled: ui.confirmingDispatch || !cap.supportsModel,
                value: d.model || '',
                onChange: (e) => {
                  d.model = e.target.value
                  draftState.items.set(it.index, d)
                  render()
                },
              },
              [
                el('option', { value: '', text: cap.supportsModel ? '模型: 默认' : '模型: CLI 固定' }),
                ...modelOpts.map((m) => el('option', { value: m.id, text: m.label })),
                ...(d.model && !modelOpts.some((m) => m.id === d.model)
                  ? [el('option', { value: d.model, text: d.model })]
                  : []),
              ]
            ),
            el(
              'select',
              {
                className: 'wb-knob-select',
                title: '执行模式（只读规划 vs 全自动修改）',
                disabled: ui.confirmingDispatch,
                value: d.mode || 'auto',
                onChange: (e) => {
                  d.mode = e.target.value
                  draftState.items.set(it.index, d)
                  render()
                },
              },
              [
                el('option', { value: 'plan', text: '规划 (plan)' }),
                el('option', { value: 'build', text: '执行 (build)' }),
              ]
            ),
            el(
              'select',
              {
                className: `wb-knob-select${d.effort && d.effort !== 'auto' ? ' is-pinned' : ''}`,
                title: effortOpts.length > 0 ? '思考强度（透传原生 CLI 参数）' : '当前 CLI 不支持思考强度参数',
                disabled: ui.confirmingDispatch || effortOpts.length === 0,
                value: effortOpts.length === 0 ? 'auto' : d.effort || 'auto',
                onChange: (e) => {
                  d.effort = e.target.value
                  draftState.items.set(it.index, d)
                  render()
                },
              },
              effortOpts.length === 0
                ? [el('option', { value: 'auto', text: '思考: 不支持' })]
                : [
                    el('option', { value: 'auto', text: '思考: 自动' }),
                    ...effortOpts.map((lv) => el('option', { value: lv, text: EFFORT_LABELS[lv] || lv })),
                  ]
            ),
            el(
              'select',
              {
                className: `wb-knob-select${d.context && d.context !== 'auto' ? ' is-pinned' : ''}`,
                title:
                  cap.contextKind === 'native'
                    ? `原生窗口参数 (${cap.contextFlagLabel || 'native'})`
                    : '该 CLI 无原生窗口参数，调节注入的记忆/上下文输入预算',
                disabled: ui.confirmingDispatch,
                value: d.context || 'auto',
                onChange: (e) => {
                  d.context = e.target.value
                  draftState.items.set(it.index, d)
                  render()
                },
              },
              CONTEXT_OPTIONS.map(([val, lbl]) =>
                el('option', { value: val, text: val === 'auto' ? `${lbl} (${ctxKindLabel})` : `${lbl} · ${ctxKindLabel}` })
              )
            ),
          ]),
        ])
      })
    ),
    el('div', { className: 'wb-dispatch-foot' }, [
      el('label', { className: 'wb-check-label' }, [
        el('input', {
          type: 'checkbox',
          checked: draftState.rememberRole,
          disabled: ui.confirmingDispatch,
          onChange: (e) => {
            draftState.rememberRole = e.target.checked
            render()
          },
        }),
        el('span', { text: '记住本次角色配队（供后续复用）' }),
      ]),
      el('div', { className: 'wb-row' }, [
        el('button', {
          className: 'wb-ghost-btn wb-ghost-btn--xs',
          type: 'button',
          disabled: ui.confirmingDispatch,
          text: '取消',
          onClick: () => rejectDispatchCard(threadId, approval),
        }),
        el('button', {
          className: 'wb-btn wb-btn--xs wb-btn--primary',
          type: 'button',
          disabled: ui.confirmingDispatch,
          text: ui.confirmingDispatch ? '派发中…' : '确认并派发',
          onClick: () => confirmDispatchCard(threadId, approval),
        }),
      ]),
    ]),
  ])
}

function renderMessage(msg, { isLast = false, isRunning = false, threadId = null } = {}) {
  const isFreshMsg = Boolean(msg.id && !ui.seenMsgIds.has(msg.id))
  if (isFreshMsg) ui.seenMsgIds.add(msg.id)
  const enterCls = isFreshMsg ? ' is-entering' : ''
  if (msg.role === 'user') {
    return el('div', { className: `wb-msg wb-msg--user${enterCls}`, 'data-msg-id': msg.id }, [
      el('div', { className: 'wb-user-bubble', text: msg.content }),
    ])
  }

  const st = assistantStatusMeta(msg.status)
  const delegations = Array.isArray(msg.delegations) ? msg.delegations : []
  const diffExpanded = ui.expandedDiffs.has(msg.id)
  const tid = threadId || ui.activeThreadId
  const hasOpenAttention = Boolean(msg.attention && !msg.attention.answeredAt)
  const metaParts = [
    msg.brainLabel || null,
    msg.worktreeName || null,
    msg.targetHost && !isLocalHost(ui.snap, msg.targetHost) ? (msg.targetHostLabel || msg.targetHost) : null,
  ].filter(Boolean)
  const metaInlineChildren = []
  metaParts.forEach((p, idx) => {
    if (idx > 0) metaInlineChildren.push(el('span', { className: 'wb-asst-meta-sep', text: '·' }))
    metaInlineChildren.push(el('span', { text: p }))
  })
  const showHeadStatus =
    st.busy || msg.status === 'error' || msg.status === 'cancelled' || (msg.status === 'awaiting_answer' && !hasOpenAttention)

  return el('article', { className: `wb-msg wb-msg--assistant${enterCls}`, 'data-msg-id': msg.id }, [
    el('div', { className: 'wb-asst-head' }, [
      el('div', { className: 'wb-asst-ident' }, [
        el('span', { className: 'wb-asst-name', text: 'Super-Agent' }),
        msg.isAsyncWakeup
          ? el('button', {
              className: `wb-wakeup-ref ${msg.wakeupJobStatus === 'done' ? 'is-ok' : 'is-warn'}`,
              type: 'button',
              title: '点击在右侧「任务」台定位原任务详情',
              text: `↳ 接续：${msg.wakeupJobTitle || '后台任务'}${msg.wakeupWorkerLabel ? ` · ${msg.wakeupWorkerLabel}` : ''}${msg.wakeupElapsedSec ? ` · ${formatElapsed(msg.wakeupElapsedSec * 1000)}` : ''}`,
              onClick: () => {
                const match = (ui.snap?.threadJobs || []).find((j) => j.jobId === msg.wakeupJobId)
                openJobInTasksRail({
                  msgId: match?.turnId || null,
                  pillKey: match?.pillKey || null,
                  jobId: msg.wakeupJobId || null,
                  tab: 'raw'
                })
              },
            })
          : null,
        metaInlineChildren.length > 0 ? el('span', { className: 'wb-asst-meta-inline' }, metaInlineChildren) : null,
      ]),
      showHeadStatus
        ? el('span', { className: `wb-tag ${st.cls}` }, [
            st.busy ? el('span', { className: 'wb-dot is-pulse' }) : null,
            el('span', { text: st.label }),
          ])
        : null,
    ]),
    renderMeterStrip(msg.meter, { busy: st.busy && isRunning, createdAt: msg.createdAt, msgId: msg.id }),
    el('div', {
      className: `wb-asst-intro${msg.intro ? '' : ' is-empty'}`,
      'data-intro-id': msg.id,
      text: msg.intro || '',
    }),
    delegations.length > 0
      ? el(
          'div',
          { className: 'wb-workers-stack' },
          delegations.map((d) => renderDelegationPill(msg.id, d))
        )
      : null,
    msg.attention ? renderAttentionCard(tid, msg.attention) : null,
    msg.dispatchApproval ? renderDispatchApprovalCard(tid, msg.dispatchApproval, ui.snap) : null,
    msg.content ? renderMarkdown(msg.content) : st.busy ? buildLiveStreamNode(msg, st) : null,
    msg.diffStat
      ? el('div', { className: `wb-diff-bar${msg.reviewedAt ? ' is-reviewed' : ''}` }, [
          el('div', { className: 'wb-row wb-row--between' }, [
            el('span', { className: 'wb-row wb-sub' }, [
              svgDiffIcon(),
              el('span', { text: msg.reviewedAt ? '工作区改动（已标记已阅）' : '工作区已有代码改动 · 待审阅' }),
            ]),
            el('div', { className: 'wb-row' }, [
              !msg.reviewedAt
                ? el('button', {
                    className: 'wb-ghost-btn wb-ghost-btn--xs',
                    type: 'button',
                    text: '标记已阅',
                    onClick: () => markTicketReviewed(tid),
                  })
                : null,
              el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                text: diffExpanded ? '收起统计' : '变更统计',
                onClick: () => {
                  if (diffExpanded) ui.expandedDiffs.delete(msg.id)
                  else ui.expandedDiffs.add(msg.id)
                  render()
                },
              }),
              el('button', {
                className: 'wb-btn wb-btn--xs wb-btn--primary',
                type: 'button',
                text: '打开 Diff',
                onClick: () => openDiffInOrca(msg.worktreePath),
              }),
            ]),
          ]),
          diffExpanded ? el('pre', { className: 'wb-worker-out mono', text: msg.diffStat }) : null,
        ])
      : null,
    !st.busy && (msg.content || isLast)
      ? el('div', { className: 'wb-msg-actions' }, [
          msg.content
            ? el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                text: '复制回答',
                onClick: () => copyText(msg.content, '主管汇报'),
              })
            : null,
          msg.content && !msg.savedToMemfw
            ? el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                title: '人工确认并沉淀本轮结论到 memfw fleet-vault 长期记忆',
                text: ui.memfwSaveDraft?.msgId === msg.id ? '取消沉淀' : '存入 memfw',
                onClick: () => {
                  if (ui.memfwSaveDraft?.msgId === msg.id) {
                    ui.memfwSaveDraft = null
                  } else {
                    const wt = msg.worktreeName || 'workspace'
                    const firstLine = String(msg.content || '').split(/\r?\n/).find((l) => l.trim()) || '任务结论'
                    const cleanHeading = firstLine.replace(/^[#*\-\s]+/, '').replace(/\*\*/g, '').slice(0, 56)
                    ui.memfwSaveDraft = {
                      msgId: msg.id,
                      title: `[${wt}] ${cleanHeading}`,
                      body: String(msg.content || '').slice(0, 3200),
                      type: 'decision',
                    }
                  }
                  render()
                },
              })
            : null,
          msg.savedToMemfw
            ? el('span', {
                className: 'wb-tag wb-tag--ok',
                title: msg.savedToMemfw.title || '',
                text: '已存 memfw',
              })
            : null,
          isLast && !isRunning && (msg.status === 'cancelled' || msg.status === 'error' || delegations.length > 0)
            ? el('button', {
                className: 'wb-btn wb-btn--xs wb-btn--primary',
                type: 'button',
                disabled: ui.retrying,
                title: '保留已完成步骤与 scratch 产物，直接从事件库断点继续',
                text: ui.retrying ? '续跑中…' : '从断点续跑',
                onClick: () => retryLastTurn({ mode: 'resume' }),
              })
            : null,
          isLast && !isRunning
            ? el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                disabled: ui.retrying,
                title: '清空本轮卡片从 Step 0 重跑（事件库历史仍完整保留）',
                text: ui.retrying ? '处理中…' : '从头重跑',
                onClick: () => retryLastTurn({ mode: 'restart' }),
              })
            : null,
        ])
      : null,
    ui.memfwSaveDraft && ui.memfwSaveDraft.msgId === msg.id
      ? el('div', { className: 'wb-mem-save-box is-opening' }, [
          el('div', { className: 'wb-mem-save-row' }, [
            el('input', {
              className: 'wb-mem-search-input',
              type: 'text',
              'data-field-id': `wb-memsave-title-${msg.id}`,
              placeholder: '记忆标题…',
              value: ui.memfwSaveDraft.title,
              onInput: (e) => {
                ui.memfwSaveDraft.title = e.target.value
              },
            }),
            el(
              'select',
              {
                className: 'wb-inline-select',
                value: ui.memfwSaveDraft.type || 'decision',
                onChange: (e) => {
                  ui.memfwSaveDraft.type = e.target.value
                },
              },
              [
                el('option', { value: 'decision', text: '架构决策' }),
                el('option', { value: 'mission-outcome', text: '任务沉淀' }),
                el('option', { value: 'feedback', text: '规则反馈' }),
              ]
            ),
          ]),
          el('textarea', {
            className: 'wb-memory-editor mono',
            rows: '4',
            'data-field-id': `wb-memsave-body-${msg.id}`,
            value: ui.memfwSaveDraft.body,
            onInput: (e) => {
              ui.memfwSaveDraft.body = e.target.value
            },
          }),
          el('div', { className: 'wb-row wb-row--between' }, [
            el('span', { className: 'wb-sub', text: '确认后将写入 ~/.local/share/memfw/fleet-vault（全机队共享）' }),
            el('div', { className: 'wb-row' }, [
              el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                text: '取消',
                onClick: () => {
                  ui.memfwSaveDraft = null
                  render()
                },
              }),
              el('button', {
                className: 'wb-btn wb-btn--xs wb-btn--primary',
                type: 'button',
                disabled: ui.memfwSaving,
                text: ui.memfwSaving ? '写入中…' : '确认写入 memfw',
                onClick: submitMemfwSaveDraft,
              }),
            ]),
          ]),
        ])
      : null,
  ])
}

// ---------------------------------------------------------------------------
// DeepSeek dsh-superagent Views: Overview (Attention-First) & Execution Queue
// ---------------------------------------------------------------------------

function stageTagClass(tone) {
  if (tone === 'danger') return 'wb-tag wb-tag--danger'
  if (tone === 'warn') return 'wb-tag wb-tag--warn'
  if (tone === 'accent') return 'wb-tag wb-tag--agent'
  if (tone === 'ok') return 'wb-tag wb-tag--ok'
  return 'wb-tag'
}

function renderDshOverview(snap) {
  const threads = snap.threads || []
  const ov = snap.overview || { attentionCount: 0, workingCount: 0, idleCount: 0, last24h: {}, activeWorkers: [] }
  const needsPerson = threads.filter((t) => t.stage?.group === 'person')
  const activeWorkers = ov.activeWorkers || []
  const roster = snap.roster || []
  const readyCount = roster.filter((a) => a.available && !a.depleted).length
  const totalAvail = roster.filter((a) => a.available).length
  const fleetHosts = getFleetHosts(snap)
  const fleetOnline = fleetHosts.filter((h) => h.online === true).length
  const l24 = ov.last24h || { turns: 0, workerCalls: 0, fleetCalls: 0, questionsAsked: 0 }

  return el('div', { className: `wb-dsh-page${ui.animateView ? ' is-view-enter' : ''}` }, [
    el('div', { className: 'wb-dsh-inner' }, [
      el('div', { className: 'wb-dsh-top' }, [
        el('div', {}, [
          el('h1', { className: 'wb-dsh-title', text: '总览 · 注意力优先' }),
          el('p', {
            className: 'wb-dsh-sub',
            text: '遵循 DeepSeek dsh-superagent 原则：仅置顶需要你拍板、审阅或排障的工单；健康状态保持安静。',
          }),
        ]),
        el('button', {
          className: 'wb-btn wb-btn--sm wb-btn--primary',
          type: 'button',
          text: '+ 新建工单',
          onClick: async () => {
            setView('chat')
            await createNewThread()
          },
        }),
      ]),

      // Question 1: Does anything need me now?
      el('section', { className: 'wb-dsh-section' }, [
        el('div', { className: 'wb-dsh-sec-head' }, [
          el('h2', { className: 'wb-dsh-sec-title', text: '现在需要你处理' }),
          needsPerson.length > 0
            ? el('span', { className: 'wb-tag wb-tag--danger mono', text: `${needsPerson.length} 项` })
            : el('span', { className: 'wb-sub', text: '0 项待处理' }),
        ]),
        needsPerson.length === 0
          ? el('div', { className: 'wb-dsh-quiet-ok' }, [
              el('span', { className: 'wb-dot is-ok' }),
              el('span', { text: '当前没有阻塞、待拍板或待审阅工单 — 系统安静健康运行中。' }),
            ])
          : el(
              'div',
              { className: 'wb-dsh-card-list' },
              needsPerson.map((t) =>
                el('div', { className: `wb-dsh-card tone-${t.stage?.tone || 'warn'}` }, [
                  el('div', { className: 'wb-dsh-card-head' }, [
                    el('div', { className: 'wb-row' }, [
                      el('span', { className: stageTagClass(t.stage?.tone), text: t.stage?.label || '待处理' }),
                      el('span', { className: 'wb-dsh-card-title', text: t.title || '未命名工单' }),
                    ]),
                    el('div', { className: 'wb-row' }, [
                      t.worktreeName ? el('span', { className: 'wb-tag', text: t.worktreeName }) : null,
                      el('span', { className: 'wb-sub mono', text: formatRelativeTime(t.updatedAt) }),
                    ]),
                  ]),
                  t.attention
                    ? renderAttentionCard(t.id, t.attention, { compact: true })
                    : el('div', { className: 'wb-dsh-card-hint', text: t.stage?.actionHint || '' }),
                  el('div', { className: 'wb-dsh-card-actions' }, [
                    el('button', {
                      className: 'wb-btn wb-btn--xs wb-btn--primary',
                      type: 'button',
                      text: '进入工单',
                      onClick: () => openTicketInChat(t.id),
                    }),
                    t.stage?.code === 'needs_review' && t.worktreePath
                      ? el('button', {
                          className: 'wb-ghost-btn wb-ghost-btn--xs',
                          type: 'button',
                          text: '打开 Diff',
                          onClick: () => openDiffInOrca(t.worktreePath),
                        })
                      : null,
                    t.stage?.code === 'needs_review'
                      ? el('button', {
                          className: 'wb-ghost-btn wb-ghost-btn--xs',
                          type: 'button',
                          text: '标记已阅',
                          onClick: () => markTicketReviewed(t.id),
                        })
                      : null,
                    t.stage?.code === 'blocked'
                      ? el('button', {
                          className: 'wb-btn wb-btn--xs wb-btn--primary',
                          type: 'button',
                          text: '从断点续跑',
                          onClick: async () => {
                            await openTicketInChat(t.id)
                            await retryLastTurn({ mode: 'resume' })
                          },
                        })
                      : null,
                  ]),
                ])
              )
            ),
      ]),

      // Question 2: Who is working silently right now?
      activeWorkers.length > 0
        ? el('section', { className: 'wb-dsh-section' }, [
            el('div', { className: 'wb-dsh-sec-head' }, [
              el('h2', { className: 'wb-dsh-sec-title', text: '正在后台执行的专业 Agent' }),
              el('span', { className: 'wb-tag wb-tag--agent mono', text: `${activeWorkers.length} 个运行中` }),
            ]),
            el(
              'div',
              { className: 'wb-dsh-card-list' },
              activeWorkers.map((w) => {
                const fullKey = `${w.msgId || w.threadId}:${w.pillKey}`
                const isQuiet = w.activityState === 'quiet' && Number(w.idleMs || 0) >= 90_000
                return el('div', { className: 'wb-dsh-card tone-accent', 'data-pill-key': fullKey }, [
                  el('div', { className: 'wb-dsh-card-head' }, [
                    el('div', { className: 'wb-row' }, [
                      el('span', { className: 'wb-ring-spinner', 'aria-hidden': 'true' }),
                      renderAgentBadge(w.agentId, w.agentLabel, w.vendor),
                      el('span', {
                        className: `wb-profile-pill mono${formatExecProfileSummary(w) ? '' : ' is-empty'}`,
                        'data-pill-profile': fullKey,
                        text: formatExecProfileSummary(w),
                      }),
                      el('span', { className: 'wb-dsh-card-title', text: w.title || w.threadTitle }),
                    ]),
                    el('div', { className: 'wb-row' }, [
                      w.worktreeName ? el('span', { className: 'wb-tag', text: w.worktreeName }) : null,
                      el('span', {
                        className: 'mono wb-sub',
                        'data-live-elapsed': '1',
                        'data-started-at': String(w.startedAt),
                        text: formatElapsed(Math.max(0, Date.now() - Number(w.startedAt))),
                      }),
                      el('span', {
                        className: `wb-activity-pill${isQuiet ? ' is-quiet' : ''}`,
                        'data-pill-activity': fullKey,
                        title: `活体看门狗：无活动 ${Math.round((w.idleSec || 300) / 60)}m 切换 · 安全上限 ${Math.round((w.maxSec || 1800) / 60)}m`,
                        text: isQuiet ? `静默 ${formatElapsed(w.idleMs)}` : '活跃续期',
                      }),
                      el('button', {
                        className: 'wb-extend-chip',
                        type: 'button',
                        title: '顺延 15 分钟安全上限并刷新看门狗',
                        text: '+15m',
                        onClick: () => extendActiveTurnTimeout(w.threadId, 900),
                      }),
                      el('button', {
                        className: 'wb-ghost-btn wb-ghost-btn--xs',
                        type: 'button',
                        text: '查看实况',
                        onClick: () => openTicketInChat(w.threadId),
                      }),
                    ]),
                  ]),
                  el('div', {
                    className: 'wb-worker-live-tail mono',
                    'data-pill-tail': fullKey,
                    text: normalizeInlineTail(w.progressTail) || '后台静默执行中…',
                  }),
                ])
              })
            ),
          ])
        : null,

      // Question 3: System health & 24h metrics
      el('section', { className: 'wb-dsh-section' }, [
        el('div', { className: 'wb-dsh-sec-head' }, [
          el('h2', { className: 'wb-dsh-sec-title', text: '近 24 小时活动与系统健康' }),
        ]),
        el('div', { className: 'wb-dsh-stats-grid' }, [
          el(
            'button',
            {
              className: 'wb-dsh-stat',
              type: 'button',
              onClick: () => {
                setView('execution')
                render()
              },
            },
            [
              el('span', { className: 'wb-dsh-stat-val mono', text: String(l24.workerCalls || 0) }),
              el('span', { className: 'wb-dsh-stat-lbl', text: '24h 跨厂派发' }),
            ]
          ),
          el(
            'button',
            {
              className: 'wb-dsh-stat',
              type: 'button',
              onClick: () => {
                setView('execution')
                render()
              },
            },
            [
              el('span', { className: 'wb-dsh-stat-val mono', text: String(l24.turns || 0) }),
              el('span', { className: 'wb-dsh-stat-lbl', text: '24h 调度轮次' }),
            ]
          ),
          el(
            'button',
            {
              className: 'wb-dsh-stat',
              type: 'button',
              onClick: () => {
                setShowRail(true)
                setRailTab('quota')
                render()
              },
            },
            [
              el('span', { className: 'wb-dsh-stat-val mono', text: `${readyCount}/${totalAvail}` }),
              el('span', { className: 'wb-dsh-stat-lbl', text: '可用模型池' }),
            ]
          ),
          el(
            'button',
            {
              className: 'wb-dsh-stat',
              type: 'button',
              onClick: () => {
                setShowRail(true)
                setRailTab('fleet')
                render()
              },
            },
            [
              el('span', { className: 'wb-dsh-stat-val mono', text: `${fleetOnline}/${fleetHosts.length}` }),
              el('span', { className: 'wb-dsh-stat-lbl', text: '在线机队节点' }),
            ]
          ),
        ]),
      ]),
    ]),
  ])
}

function renderDshExecution(snap) {
  const threads = (snap.threads || []).filter((t) => t.messageCount > 0)
  const q = ui.execSearch.trim().toLowerCase()
  const filtered = threads.filter((t) => {
    if (ui.execFilter !== 'all' && t.stage?.group !== ui.execFilter) return false
    if (!q) return true
    const hay = `${t.title || ''} ${t.worktreeName || ''} ${t.stage?.label || ''} ${(t.recentAgents || []).map((a) => a.label).join(' ')}`.toLowerCase()
    return hay.includes(q)
  })
  const counts = {
    all: threads.length,
    person: threads.filter((t) => t.stage?.group === 'person').length,
    working: threads.filter((t) => t.stage?.group === 'working').length,
    idle: threads.filter((t) => t.stage?.group === 'idle').length,
  }
  const filters = [
    { id: 'all', label: `全部 ${counts.all}` },
    { id: 'person', label: `需我处理 ${counts.person}` },
    { id: 'working', label: `执行中 ${counts.working}` },
    { id: 'idle', label: `等待追问 ${counts.idle}` },
  ]

  return el('div', { className: `wb-dsh-page${ui.animateView ? ' is-view-enter' : ''}` }, [
    el('div', { className: 'wb-dsh-inner' }, [
      el('div', { className: 'wb-dsh-top' }, [
        el('div', {}, [
          el('h1', { className: 'wb-dsh-title', text: '工单执行队列 · Execution' }),
          el('p', { className: 'wb-dsh-sub', text: '按互斥状态查看每个工单的归属工作区、派发过的专业 Agent 与当前阶段。' }),
        ]),
        el('input', {
          className: 'wb-dsh-search',
          type: 'search',
          placeholder: '搜索工单、仓库或 Agent…',
          'data-field-id': 'wb-exec-search',
          value: ui.execSearch,
          onInput: (e) => {
            ui.execSearch = e.target.value
            render()
          },
        }),
      ]),
      el(
        'div',
        { className: 'wb-dsh-filter-bar' },
        filters.map((f) =>
          el('button', {
            className: `wb-ghost-btn wb-ghost-btn--xs${ui.execFilter === f.id ? ' is-active' : ''}`,
            type: 'button',
            text: f.label,
            onClick: () => {
              ui.execFilter = f.id
              render()
            },
          })
        )
      ),
      filtered.length === 0
        ? el('div', { className: 'wb-dsh-quiet-ok', text: '该筛选条件下暂无工单。' })
        : el(
            'div',
            { className: 'wb-dsh-card-list' },
            filtered.map((t) =>
              el(
                'div',
                {
                  className: `wb-dsh-card wb-dsh-card--clickable${t.id === ui.activeThreadId ? ' is-selected' : ''}`,
                  onClick: () => openTicketInChat(t.id),
                },
                [
                  el('div', { className: 'wb-dsh-card-head' }, [
                    el('div', { className: 'wb-row' }, [
                      el('span', { className: stageTagClass(t.stage?.tone), text: t.stage?.label || '等待追问' }),
                      el('span', { className: 'wb-dsh-card-title', text: t.title || '新协作对话' }),
                    ]),
                    el('div', { className: 'wb-row' }, [
                      t.worktreeName ? el('span', { className: 'wb-tag', text: t.worktreeName }) : null,
                      t.targetHost && !isLocalHost(snap, t.targetHost) ? el('span', { className: 'wb-tag mono', text: t.targetHost }) : null,
                      el('span', { className: 'wb-sub mono', text: `${Math.ceil(t.messageCount / 2)}轮 · ${formatRelativeTime(t.updatedAt)}` }),
                    ]),
                  ]),
                  el('div', { className: 'wb-dsh-card-foot' }, [
                    el(
                      'div',
                      { className: 'wb-row' },
                      (t.recentAgents || []).length > 0
                        ? t.recentAgents.map((a) => renderAgentBadge(a.id, a.label, a.vendor))
                        : [el('span', { className: 'wb-sub', text: t.stage?.actionHint || '仅主管对话' })]
                    ),
                    el('div', { className: 'wb-row' }, [
                      t.hasDiff ? el('span', { className: 'wb-tag wb-tag--warn', text: '含代码改动' }) : null,
                      !t.running
                        ? el('button', {
                            className: `wb-ghost-btn wb-ghost-btn--xs wb-del-btn${ui.confirmDeleteThreadId === t.id ? ' is-confirm' : ''}`,
                            type: 'button',
                            title: '删除此工单记录（需二次点击确认）',
                            text: ui.confirmDeleteThreadId === t.id ? '确认删除?' : '删除',
                            onClick: (e) => {
                              e.stopPropagation()
                              if (ui.confirmDeleteThreadId === t.id) {
                                if (ui.confirmDeleteTimer) clearTimeout(ui.confirmDeleteTimer)
                                deleteThreadById(t.id)
                                return
                              }
                              ui.confirmDeleteThreadId = t.id
                              if (ui.confirmDeleteTimer) clearTimeout(ui.confirmDeleteTimer)
                              ui.confirmDeleteTimer = setTimeout(() => {
                                if (ui.confirmDeleteThreadId === t.id) {
                                  ui.confirmDeleteThreadId = null
                                  render()
                                }
                              }, 3200)
                              render()
                            },
                          })
                        : null,
                    ]),
                  ]),
                ]
              )
            )
          ),
    ]),
  ])
}

function buildComposer({ snap, isRunning, isHome }) {
  const worktrees = snap.worktrees || []
  const brains = snap.brains || []

  const trimLabel = (s, max = 22) => {
    const str = String(s || '')
    return str.length > max ? `${str.slice(0, max - 1)}…` : str
  }

  const activeThread = snap?.activeThread || null
  const isPinnedThread = Boolean(
    activeThread &&
      (activeThread.messages?.length || 0) > 0 &&
      isConcreteWorktreeSelector(activeThread.worktreeSelector)
  )
  const normalizedUiWt = normalizeWorktreeSelectorForSelect(ui.worktree || activeThread?.worktreeSelector || 'active', snap)
  const activeFocused = resolveSelectedWorktree(snap, { ignoreUiSelection: true })
  const selectedWt = resolveSelectedWorktree(snap)
  const activeOptionLabel = activeFocused?.displayName
    ? `当前: ${trimLabel(activeFocused.displayName, 16)}`
    : '当前工作区'

  const wtOptions = []
  if (!isPinnedThread) {
    wtOptions.push(el('option', { value: 'active', text: activeOptionLabel }))
  }
  const seenOptionValues = new Set(isPinnedThread ? [] : ['active'])
  for (const w of worktrees) {
    const optVal = `id:${w.id}`
    seenOptionValues.add(optVal)
    const label = isHomeWorktree(w.displayName, w.path)
      ? '本机主目录'
      : trimLabel(w.displayName || w.id, 22)
    const prefix = isPinnedThread && optVal === normalizedUiWt ? '锁定: ' : ''
    wtOptions.push(el('option', { value: optVal, text: `${prefix}${label}` }))
  }
  if (isConcreteWorktreeSelector(normalizedUiWt) && !seenOptionValues.has(normalizedUiWt)) {
    const fallbackLabel =
      activeThread?.worktreeName ||
      (normalizedUiWt.startsWith('path:') ? normalizedUiWt.slice(5).split('/').filter(Boolean).at(-1) : normalizedUiWt)
    wtOptions.unshift(
      el('option', {
        value: normalizedUiWt,
        text: `${isPinnedThread ? '锁定: ' : ''}${trimLabel(fallbackLabel || '已锁定工作区', 22)}`,
      })
    )
  }

  const wtSelectTitle = isPinnedThread
    ? `本工单已锁定项目：${selectedWt?.path || activeThread?.worktreePath || selectedWt?.displayName || ''}（切换 Orca 左侧工作区不会漂移；如需换仓可在此手动切换）`
    : activeFocused?.path
      ? `目标工作区：${activeFocused.path}`
      : '目标工作区（后台命令与多厂 Worker 在此目录运行）'

  const wtSelect = el(
    'select',
    {
      className: `wb-inline-select${isPinnedThread ? ' is-pinned' : ''}`,
      title: wtSelectTitle,
      value: normalizedUiWt,
      onChange: (e) => {
        ui.worktree = e.target.value
        syncDocumentMetadata()
        render()
      },
    },
    wtOptions
  )

  const brainSelect = el(
    'select',
    {
      className: 'wb-inline-select',
      title: '切换主管大脑',
      value: ui.brainId || 'deepseek-flash',
      onChange: (e) => {
        ui.brainId = e.target.value
        syncDocumentMetadata()
      },
    },
    brains.map((b) => el('option', { value: b.id, text: b.label }))
  )

  const fleetHosts = getFleetHosts(snap)
  const localId = getLocalHostId(snap)
  const localHostObj = fleetHosts.find((h) => h.id === localId) || fleetHosts[0]
  const blockedHosts = snap?.fleet?.blockedHosts || []
  const remoteGroups = new Map()
  for (const h of fleetHosts) {
    if (h.id === localId || h.isLocal) continue
    const g = h.group || '远端主机'
    if (!remoteGroups.has(g)) remoteGroups.set(g, [])
    remoteGroups.get(g).push(h)
  }
  const hostSelect = el(
    'select',
    {
      className: `wb-inline-select${ui.targetHost && !isLocalHost(snap, ui.targetHost) ? ' is-remote' : ''}`,
      title: `任务派发目标主机（${fleetHosts.length} 台已配置节点${blockedHosts.length ? `，已隔离 ${blockedHosts.join('/')}` : ''}）`,
      value: ui.targetHost || localId,
      onChange: (e) => {
        selectTargetHost(e.target.value, snap, { toast: false })
      },
    },
    [
      el('option', { value: localId, text: localHostObj?.shortLabel || `本机 ${localId}` }),
      ...(fleetHosts.length > 1 ? [el('option', { value: 'auto', text: '机队自动选机' })] : []),
      ...Array.from(remoteGroups.entries()).map(([groupName, items]) =>
        el(
          'optgroup',
          { label: groupName },
          items.map((h) =>
            el('option', {
              value: h.id,
              text: `${h.shortLabel || h.label}${h.online === false ? ' [离线]' : ''}`,
            })
          )
        )
      ),
    ]
  )

  const autoResize = (ta) => {
    if (!ta) return
    ta.style.height = 'auto'
    const minH = isHome ? 76 : 44
    ta.style.height = `${Math.min(200, Math.max(minH, ta.scrollHeight))}px`
  }

  const activeJobs = Array.isArray(snap?.activeJobs) ? snap.activeJobs : []
  const asyncMode = Boolean(snap?.asyncWorkers)
  const autoContinue = snap?.autoContinueOnWakeup !== false
  const lockComposer = isRunning && !asyncMode

  // Compact single-line status indicator pointing to the dedicated Right-Rail 「任务」Tab
  const asyncJobsStrip =
    activeJobs.length > 0
      ? el('div', { className: 'wb-async-mini-bar' }, [
          el('button', {
            className: 'wb-async-mini-main',
            type: 'button',
            title: '在右侧常驻「任务」台查看所有并行 Worker 实时轨迹与日志',
            onClick: () => {
              setShowRail(true)
              setRailTab('tasks')
              render()
            },
          }, [
            el('span', { className: 'wb-dot is-pulse' }),
            el('span', {
              className: 'wb-async-mini-text',
              text: `后台并行运行中 (${activeJobs.length})：${activeJobs
                .slice(0, 3)
                .map((j) => `${j.agentLabel || j.agentId}·${j.title}`)
                .join(' / ')}`,
            }),
            el('span', { className: 'wb-async-mini-link', text: '任务台 →' }),
          ]),
          el('button', {
            className: 'wb-ghost-btn wb-ghost-btn--xs wb-del-btn',
            type: 'button',
            title: '立即停止本对话所有运行中的后台任务',
            text: '一键全停',
            onClick: cancelAllBackgroundJobs,
          }),
        ])
      : null

  const inputBox = el('textarea', {
    className: `wb-composer-input${isHome ? ' is-home' : ''}`,
    rows: isHome ? '3' : '2',
    placeholder: lockComposer
      ? '后台静默执行中，可随时点右侧停止…'
      : activeJobs.length > 0
        ? `后台有 ${activeJobs.length} 个任务并行运行中，你仍可随时追问进度、补充要求或追加新任务…（Enter 发送）`
        : isHome
          ? '描述你想推进的功能、排查的问题，或让主管先只读盘点再出方案…'
          : '继续追问或下达下一步指令…（Enter 发送，Shift+Enter 换行）',
    'data-field-id': 'wb-chat-input',
    value: ui.draft,
    disabled: lockComposer,
    onInput: (e) => {
      ui.draft = e.target.value
      autoResize(e.target)
      const sendBtn = document.querySelector('[data-wb-send="1"]')
      if (sendBtn) sendBtn.disabled = ui.sending || lockComposer || !ui.draft.trim()
    },
    onKeydown: (e) => {
      if (e.isComposing || e.keyCode === 229) return
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        sendCurrentMessage()
      } else if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        sendCurrentMessage()
      }
    },
  })

  const pinnedCount = countPinnedRoles(snap.policy)

  return el('div', { className: `wb-composer${isHome ? ' wb-composer--home' : ''}` }, [
    ui.error ? el('div', { className: 'wb-worker-err', text: `连接异常：${ui.error}` }) : null,
    asyncJobsStrip,
    inputBox,
    el('div', { className: 'wb-composer-foot' }, [
      el('div', { className: 'wb-composer-meta' }, [
        wtSelect,
        hostSelect,
        brainSelect,
        el('button', {
          className: `wb-inline-btn${pinnedCount > 0 ? ' is-pinned' : ''}`,
          type: 'button',
          title: '配置各角色节点使用的 Agent、具体模型、思考强度与上下文',
          text: pinnedCount > 0 ? `角色 (${pinnedCount})` : '配队',
          onClick: () => {
            setShowRail(true)
            setRailTab('roles')
            render()
          },
        }),
        (() => {
          const curConfirm = snap.policy?.confirmBeforeDispatch || 'writes'
          const nextOrder = { off: 'smart', smart: 'writes', writes: 'always', always: 'off' }
          return el('button', {
            className: `wb-inline-btn${curConfirm !== 'off' ? ' is-pinned' : ''}`,
            type: 'button',
            disabled: ui.savingRoles,
            title: '点击切换「派前确认」模式（智能置信度门控 / 改码确认 / 每次确认 / 直跑）',
            text: `派前:${CONFIRM_MODE_SHORT[curConfirm] || '改码确认'}`,
            onClick: () => {
              const nextMode = nextOrder[curConfirm] || 'writes'
              saveRoleBindingPatch(null, {
                confirmBeforeDispatch: nextMode,
                toastMsg: `派前确认已切换为：${CONFIRM_MODE_SHORT[nextMode]}`,
              })
            },
          })
        })(),
        el('button', {
          className: `wb-inline-btn${asyncMode ? ' is-pinned' : ''}`,
          type: 'button',
          title: asyncMode
            ? '当前：异步并行（Worker 进右侧任务台，对话不锁死）；点击切换为同步直等'
            : '当前：同步直等（等待 Worker 完成再答复）；点击切换为异步并行',
          text: asyncMode ? '异步并行' : '同步直等',
          onClick: () => updateThreadExecPrefs({ asyncWorkers: !asyncMode }),
        }),
        asyncMode
          ? el('button', {
              className: `wb-inline-btn${!autoContinue ? ' is-pinned' : ''}`,
              type: 'button',
              title: autoContinue
                ? '当前：任务完成后主管自动推进下一步；点击切为「仅汇报等拍板」'
                : '当前：任务完成后仅汇报结果，等我拍板再派下一步；点击恢复自动推进',
              text: autoContinue ? '自动推进' : '仅汇报',
              onClick: () => updateThreadExecPrefs({ autoContinueOnWakeup: !autoContinue }),
            })
          : null,
      ]),
      el('div', { className: 'wb-composer-actions' }, [
        !lockComposer ? el('span', { className: 'wb-kbd-hint', text: 'Enter 发送' }) : null,
        isRunning
          ? el('button', {
              className: asyncMode ? 'wb-ghost-btn wb-ghost-btn--xs wb-del-btn' : 'wb-btn wb-btn--danger',
              type: 'button',
              text: asyncMode ? '停主管' : '停止执行',
              onClick: cancelActiveTurn,
            })
          : null,
        !lockComposer
          ? el('button', {
              className: 'wb-btn wb-btn--primary',
              type: 'button',
              'data-wb-send': '1',
              disabled: ui.sending || !ui.draft.trim(),
              text: ui.sending ? '发送中…' : '发送',
              onClick: () => sendCurrentMessage(),
            })
          : null,
      ]),
    ]),
  ])
}

function renderHomepage(snap, isRunning) {
  const selectedWt = resolveSelectedWorktree(snap)
  const roster = snap.roster || []
  const readyCount = roster.filter((a) => a.available && !a.depleted).length
  const recentThreads = (snap.threads || [])
    .filter((t) => t.id !== ui.activeThreadId && (t.messageCount || 0) > 0)
    .slice(0, 4)

  const actions = [
    {
      label: '盘点仓库现状',
      desc: '只读梳理目录结构、近期提交与潜在风险，先给方案再动手',
      prompt: '只读盘点当前工作区项目现状、目录结构、核心模块与近期提交趋势，然后给出后续开发分工方案让我确认，先不要改任何文件。',
    },
    {
      label: '审查改动并补单测',
      desc: '检查当前分支变更的边界问题，补齐单元测试并安排跨厂复核',
      prompt: '审查当前分支全部改动、指出边界风险并补齐关键单元测试，最后通过 sa-worker 安排跨厂商审阅验收。',
    },
    {
      label: '定位报错并修复验证',
      desc: '排查最近失败的测试或运行错误，做最小修复并跑通套件',
      prompt: '帮我定位当前仓库最近的报错或测试失败根因，制定最小修复方案并验证通过后向我汇报。',
    },
    {
      label: '架构与依赖体检',
      desc: '只读评估核心模块耦合与性能热点，输出前 5 项优先改进点',
      prompt: '只读评估当前仓库核心模块的架构与可维护性，列出前 5 项值得优先优化的点及对应改动范围，先别改代码。',
    },
  ]

  const rawTitle = selectedWt?.displayName || ''
  const titleText = rawTitle && rawTitle !== '~' ? rawTitle : 'Super-Agent'
  const branchText = selectedWt?.branch && selectedWt.branch !== titleText ? selectedWt.branch : ''
  const pinnedCount = countPinnedRoles(snap.policy)
  const targetHostMeta = resolveTargetHostMeta(snap, ui.targetHost)
  const fleetCount = getFleetHosts(snap).length
  const isRemoteTarget = ui.targetHost && !isLocalHost(snap, ui.targetHost)
  const leadText = isRemoteTarget
    ? `目标主机：${targetHostMeta.label} · 本机 ${readyCount} 路额度池就绪，通过 sa-fleet 跨机静默执行。`
    : pinnedCount > 0
      ? `本机 ${readyCount} 路额度池已就绪，已指定 ${pinnedCount} 个角色模型，其余自动按余量路由。`
      : fleetCount > 1
        ? `本机 ${readyCount} 路额度池已就绪，支持 ${fleetCount} 台机队节点派发，结果在单窗口汇总。`
        : `本机 ${readyCount} 路额度池已就绪，支持静默多模型协作并在单窗口汇总。`

  // Lazily fetch cross-App memfw conversations matching this workspace for 1-click handoff
  const handoffHint = rawTitle && rawTitle !== '~' ? rawTitle : ''
  const handoffKey = handoffHint.toLowerCase() || '__all__'
  if (!ui.handoffLoading && ui.handoffLoadedKey !== handoffKey) {
    queueMicrotask(() => loadHandoffConversations(handoffHint))
  }

  return el('div', { className: `wb-home-scroll${ui.animateView ? ' is-view-enter' : ''}` }, [
    el('div', { className: 'wb-home-canvas' }, [
      el('div', { className: 'wb-home-intro' }, [
        el('div', { className: 'wb-home-heading-row' }, [
          el('h1', { className: 'wb-home-title', text: titleText }),
          branchText
            ? el('span', { className: 'wb-branch-chip mono' }, [
                svgBranchIcon(),
                el('span', { text: branchText }),
              ])
            : null,
          isRemoteTarget
            ? el('button', {
                className: 'wb-branch-chip wb-host-chip mono',
                type: 'button',
                title: '点击查看机队状态并切换目标主机',
                text: ui.targetHost === 'auto' ? '机队 · 自动选机' : `主机 · ${targetHostMeta.id}`,
                onClick: () => {
                  setShowRail(true)
                  setRailTab('fleet')
                  render()
                  if (!snap.fleet?.checkedAt) probeFleetStatus(false)
                },
              })
            : null,
        ]),
        el('p', {
          className: 'wb-home-lead',
          text: leadText,
        }),
      ]),

      buildComposer({ snap, isRunning, isHome: true }),

      el('section', { className: 'wb-home-section' }, [
        el('div', { className: 'wb-section-label', text: '快速开始' }),
        el(
          'div',
          { className: 'wb-action-list' },
          actions.map((a) =>
            el(
              'button',
              {
                className: 'wb-action-row',
                type: 'button',
                onClick: () => sendCurrentMessage(a.prompt),
              },
              [
                el('span', { className: 'wb-action-title', text: a.label }),
                el('span', { className: 'wb-action-desc', text: a.desc }),
              ]
            )
          )
        ),
      ]),

      ui.handoffSessions.length > 0
        ? el('section', { className: 'wb-home-section' }, [
            el('div', { className: 'wb-row wb-row--between' }, [
              el('div', { className: 'wb-section-label', text: '从其他 App 续做（memfw 交接包）' }),
              el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                disabled: ui.handoffLoading,
                text: ui.handoffLoading ? '刷新中…' : '刷新会话',
                onClick: () => loadHandoffConversations(handoffHint, { force: true }),
              }),
            ]),
            el(
              'div',
              { className: 'wb-action-list' },
              ui.handoffSessions.map((s) => {
                const pulling = ui.handoffPullingId === s.sessionId
                const displayTitle = s.title || s.project || '历史会话'
                const appMeta = formatHandoffAppMeta(s.app)
                return el(
                  'button',
                  {
                    className: 'wb-action-row wb-handoff-row',
                    type: 'button',
                    disabled: Boolean(ui.handoffPullingId),
                    title: `${appMeta.label} · ${displayTitle}${s.project ? ` (${s.project})` : ''}${s.titleModel ? `\n标题由本地 ${s.titleModel} 总结` : ''}\n点击拉取脱敏交接包到新工单 memory.md`,
                    onClick: () => startFromMemfwHandoff(s),
                  },
                  [
                    el('span', { className: 'wb-handoff-main' }, [
                      el(
                        'span',
                        {
                          className: `wb-app-logo-badge ${appMeta.cls}`,
                          title: appMeta.label,
                          'aria-label': appMeta.label,
                        },
                        [svgVendorLogo(s.app, { size: 15 })]
                      ),
                      el('span', { className: 'wb-action-title', text: displayTitle }),
                      s.project ? el('span', { className: `wb-tag${s.matchedProject ? ' wb-tag--ok' : ''}`, text: s.project }) : null,
                    ]),
                    el('span', {
                      className: 'wb-action-desc mono',
                      text: pulling ? '拉取交接包…' : `${s.turns} 轮 · ${formatRelativeTime(s.updatedAt ? Date.parse(s.updatedAt) : null)}`,
                    }),
                  ]
                )
              })
            ),
          ])
        : null,

      recentThreads.length > 0
        ? el('section', { className: 'wb-home-section' }, [
            el('div', { className: 'wb-section-label', text: '继续最近对话' }),
            el(
              'div',
              { className: 'wb-action-list' },
              recentThreads.map((t) =>
                el(
                  'button',
                  {
                    className: 'wb-action-row',
                    type: 'button',
                    onClick: () => refreshSnapshot({ force: false, threadId: t.id }),
                  },
                  [
                    el('span', { className: 'wb-action-title', text: `${t.running ? '● ' : ''}${t.title || '未命名对话'}` }),
                    el('span', {
                      className: 'wb-action-desc mono',
                      text: `${Math.ceil((t.messageCount || 0) / 2)} 轮  ${formatRelativeTime(t.updatedAt)}`,
                    }),
                  ]
                )
              )
            ),
          ])
        : null,
    ]),
  ])
}

function renderRolesPanel(snap) {
  const roster = snap.roster || []
  const policy = snap.policy || {}
  const bindings = policy.roleBindings || {}
  const pinnedCount = countPinnedRoles(policy)
  const available = roster
    .filter((a) => a.available)
    .sort((a, b) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))
  const byId = new Map(roster.map((a) => [a.id, a]))

  const confirmMode = policy.confirmBeforeDispatch || 'writes'
  const learningMode = policy.learningMode || 'prefill'
  const decisionBackend = policy.decisionBackend || 'local-bandit'
  const decisionEndpoint = policy.decisionEndpoint || ''
  const decisionThreshold = String(policy.decisionConfidenceThreshold ?? 0.72)
  const exp = snap.experience || {
    sampleCount: 0,
    verifiedCount: 0,
    verifiedTrainableCount: 0,
    trustedCount: 0,
    candidateCount: 0,
    memfwSyncedCount: 0,
    shadowTelemetry: null,
    playbook: null,
    topCombos: [],
  }
  const shadow = exp.shadowTelemetry || null
  const pb = exp.playbook
  const allRules = Array.isArray(pb?.rules) ? pb.rules : []
  const trustedRules = allRules.filter((r) => r.status === 'trusted')
  const candidateRules = allRules.filter((r) => r.status === 'candidate')

  return el('div', { className: 'wb-roles-pane' }, [
    el('div', { className: 'wb-roles-summary' }, [
      el('div', {
        className: 'wb-rail-sub',
        style: 'padding:0;',
        text:
          pinnedCount > 0
            ? `已指定 ${pinnedCount} 个角色节点，未指定项按 CodexBar 余量 + FuguNano 经验调度。`
            : '当前为全自动模式：按 CodexBar 实时余量与 FuguNano 验证器后验自动配队。',
      }),
      el('div', { className: 'wb-row', style: 'margin-top:6px;gap:6px;flex-wrap:wrap;' }, [
        el(
          'select',
          {
            className: `wb-knob-select${confirmMode !== 'off' ? ' is-pinned' : ''}`,
            style: 'flex:1;min-width:128px;',
            disabled: ui.savingRoles,
            value: confirmMode,
            title: '控制 Super-Agent 自动配队后是否在执行前弹出确认微调卡',
            onChange: (e) =>
              saveRoleBindingPatch(null, {
                confirmBeforeDispatch: e.target.value,
                toastMsg: `派前确认已设为：${CONFIRM_MODE_SHORT[e.target.value] || e.target.value}`,
              }),
          },
          CONFIRM_MODE_OPTIONS.map(([v, t]) => el('option', { value: v, text: t }))
        ),
        el(
          'select',
          {
            className: `wb-knob-select${learningMode !== 'shadow' ? ' is-pinned' : ''}`,
            style: 'flex:1;min-width:128px;',
            disabled: ui.savingRoles,
            value: learningMode,
            title: 'FuguNano 接管模式：影子对比（只记录） / 确认预填（人审后执行） / Trusted 自动接管',
            onChange: (e) =>
              saveRoleBindingPatch(null, {
                learningMode: e.target.value,
                toastMsg: `FuguNano 学习模式已设为：${LEARNING_MODE_SHORT[e.target.value] || e.target.value}`,
              }),
          },
          LEARNING_MODE_OPTIONS.map(([v, t]) => el('option', { value: v, text: t }))
        ),
        pinnedCount > 0
          ? el('button', {
              className: 'wb-ghost-btn wb-ghost-btn--xs',
              type: 'button',
              disabled: ui.savingRoles,
              text: '恢复全自动',
              onClick: () => saveRoleBindingPatch(null, { reset: true, toastMsg: '已恢复全自动按额度编排' }),
            })
          : null,
      ]),
    ]),
    el(
      'div',
      { className: 'wb-roles-list' },
      ROLE_SLOTS.map((slot) => {
        const currentVal = bindings[slot.id] || 'auto'
        const currentAgent = currentVal !== 'auto' ? byId.get(currentVal) : null
        const candidates = available.filter((a) => !a.cloudOnly || slot.id === 'research')
        const sel = el(
          'select',
          {
            className: `wb-role-select${currentVal !== 'auto' ? ' is-pinned' : ''}`,
            disabled: ui.savingRoles,
            value: currentVal,
            onChange: (e) => {
              const val = e.target.value
              const targetAgent = byId.get(val)
              const msg =
                val === 'auto'
                  ? `「${slot.label}」已切回全自动`
                  : `「${slot.label}」已绑定为 ${targetAgent?.label || val}`
              saveRoleBindingPatch(
                { [slot.id]: val },
                { roleProfiles: { [slot.id]: { model: '' } }, toastMsg: msg }
              )
            },
          },
          [
            el('option', { value: 'auto', text: '自动（按 CodexBar 余量）' }),
            ...candidates.map((a) => {
              const remStr =
                a.remainingPct !== null && a.remainingPct !== undefined ? ` · ${a.remainingPct}%` : ''
              const depStr = a.depleted ? ' [红线]' : ''
              return el('option', { value: a.id, text: `${a.label}${remStr}${depStr}` })
            }),
          ]
        )

        const profiles = snap.policy?.roleProfiles || {}
        const rp = profiles[slot.id] || { mode: 'auto', effort: 'auto', tier: 'auto', model: '', context: 'auto' }
        const modelOpts = getModelOptionsForAgent(currentAgent, snap)
        const effortOpts = getEffortOptionsForAgent(currentAgent, rp.model, snap)
        const cap = getAgentCap(currentAgent, snap)
        const ctxKindLabel = cap.contextKind === 'native' ? '原生窗口' : '输入预算'

        const modelSelect = el(
          'select',
          {
            className: `wb-role-select${rp.model ? ' is-pinned' : ''}`,
            title: currentAgent
              ? cap.supportsModel
                ? `为 ${currentAgent.label} 选择具体模型（自动随所选 Agent 联动）`
                : `${currentAgent.label} 由 CLI 固定模型`
              : '先选定具体 Agent 后即可挑具体模型（或留空自动）',
            disabled: ui.savingRoles || (currentAgent && !cap.supportsModel),
            value: rp.model || '',
            onChange: (e) =>
              saveRoleBindingPatch(null, {
                roleProfiles: { [slot.id]: { model: e.target.value } },
                toastMsg: `「${slot.label}」模型已设为 ${e.target.value || '默认'}`,
              }),
          },
          [
            el('option', {
              value: '',
              text: !currentAgent ? '具体模型: 跟随自动 Agent' : cap.supportsModel ? '具体模型: 厂内默认' : '具体模型: CLI 固定',
            }),
            ...modelOpts.map((m) => el('option', { value: m.id, text: m.label })),
            ...(rp.model && !modelOpts.some((m) => m.id === rp.model)
              ? [el('option', { value: rp.model, text: rp.model })]
              : []),
          ]
        )

        const profileRow = el('div', { className: 'wb-role-knobs' }, [
          el(
            'select',
            {
              className: `wb-knob-select${rp.mode && rp.mode !== 'auto' ? ' is-pinned' : ''}`,
              title: '子 Agent 执行模式（规划只读 vs 全自动执行）',
              disabled: ui.savingRoles,
              value: rp.mode || 'auto',
              onChange: (e) =>
                saveRoleBindingPatch(null, {
                  roleProfiles: { [slot.id]: { mode: e.target.value } },
                  toastMsg: `「${slot.label}」模式已设为 ${e.target.value === 'auto' ? '自动' : e.target.value}`,
                }),
            },
            [
              el('option', { value: 'auto', text: '模式: 自动' }),
              el('option', { value: 'plan', text: '规划 (plan)' }),
              el('option', { value: 'build', text: '执行 (build)' }),
            ]
          ),
          el(
            'select',
            {
              className: `wb-knob-select${rp.effort && rp.effort !== 'auto' ? ' is-pinned' : ''}`,
              title: effortOpts.length > 0 ? '子 Agent 思考深度（透传原生 CLI 参数）' : '该 CLI 不支持思考强度参数',
              disabled: ui.savingRoles || (currentAgent && effortOpts.length === 0),
              value: currentAgent && effortOpts.length === 0 ? 'auto' : rp.effort || 'auto',
              onChange: (e) =>
                saveRoleBindingPatch(null, {
                  roleProfiles: { [slot.id]: { effort: e.target.value } },
                  toastMsg: `「${slot.label}」思考强度已设为 ${e.target.value === 'auto' ? '自动' : e.target.value}`,
                }),
            },
            currentAgent && effortOpts.length === 0
              ? [el('option', { value: 'auto', text: '思考: 不支持' })]
              : [
                  el('option', { value: 'auto', text: '思考: 自动' }),
                  ...effortOpts.map((lv) => el('option', { value: lv, text: EFFORT_LABELS[lv] || lv })),
                ]
          ),
          el(
            'select',
            {
              className: `wb-knob-select${rp.context && rp.context !== 'auto' ? ' is-pinned' : ''}`,
              title:
                cap.contextKind === 'native'
                  ? `原生上下文参数 (${cap.contextFlagLabel || 'native'})`
                  : '无原生窗口参数的 CLI 将按档位控制注入的记忆/上下文输入预算',
              disabled: ui.savingRoles,
              value: rp.context || 'auto',
              onChange: (e) =>
                saveRoleBindingPatch(null, {
                  roleProfiles: { [slot.id]: { context: e.target.value } },
                  toastMsg: `「${slot.label}」上下文已设为 ${e.target.value} (${ctxKindLabel})`,
                }),
            },
            CONTEXT_OPTIONS.map(([val, lbl]) =>
              el('option', { value: val, text: val === 'auto' ? lbl : `${lbl}` })
            )
          ),
        ])

        const pbRec = pb?.recommendations?.[slot.id] || null
        return el('div', { className: 'wb-role-row' }, [
          el('div', { className: 'wb-role-head' }, [
            el('span', { className: 'wb-role-name', text: slot.label }),
            el('span', { className: 'wb-role-key mono', text: `${slot.id} · ${ctxKindLabel}` }),
          ]),
          el('div', { className: 'wb-role-hint', text: slot.hint }),
          sel,
          modelSelect,
          profileRow,
          pbRec
            ? el('div', { className: 'wb-role-exp-hint' }, [
                el('span', {
                  className: `wb-rec-badge${pbRec.status === 'trusted' ? ' is-trusted' : ''}`,
                  text: pbRec.status === 'trusted' ? 'Trusted' : '候选',
                }),
                el('span', { text: `${pbRec.agentId}${pbRec.model ? ` / ${pbRec.model}` : ''}（${pbRec.reason}）` }),
              ])
            : null,
          currentAgent && currentAgent.depleted
            ? el('div', { className: 'wb-role-warn', text: '该模型已触红线，执行时将自动降级换厂' })
            : null,
        ])
      })
    ),
    el('div', { className: 'wb-exp-card' }, [
      el('div', { className: 'wb-row wb-row--between' }, [
        el('span', { className: 'wb-role-name', text: 'FuguNano × 决策模型 & memfw' }),
        el('div', { className: 'wb-row', style: 'gap:4px;' }, [
          el('button', {
            className: 'wb-ghost-btn wb-ghost-btn--xs',
            type: 'button',
            disabled: ui.exportingDataset,
            title: '仅导出真实过测/过审/失败的脱敏 Evidence 到 ~/.conductor/fugu-decision-dataset.jsonl，供 Sakana-Fugu / NeMo AutoModel Decision 微调（绝不导出 pending）',
            text: ui.exportingDataset ? '导出中…' : `导出微调集 (${exp.verifiedTrainableCount || 0})`,
            onClick: triggerExportDecisionDataset,
          }),
          el('button', {
            className: 'wb-ghost-btn wb-ghost-btn--xs',
            type: 'button',
            disabled: ui.distillingExp,
            title: '由本地 Qwen 离线复盘并生成 candidate 规则（不覆盖已有 Trusted）',
            text: ui.distillingExp ? 'Qwen 复盘中…' : 'Qwen 离线复盘',
            onClick: triggerDistillExperience,
          }),
        ]),
      ]),
      el('div', { className: 'wb-row', style: 'gap:6px;flex-wrap:wrap;' }, [
        el(
          'select',
          {
            className: `wb-knob-select${decisionBackend !== 'local-bandit' ? ' is-pinned' : ''}`,
            style: 'flex:1;min-width:128px;',
            disabled: ui.savingRoles,
            value: decisionBackend,
            title: '在线路由决策引擎：本地 Bandit (<2ms) 或 NVIDIA Nemotron 3.5 Decision (API / 本地端点，API Key 从环境变量读取)',
            onChange: (e) => {
              ui.decisionProbeResult = null
              saveRoleBindingPatch(null, {
                decisionBackend: e.target.value,
                toastMsg: `在线决策引擎已切换为：${DECISION_BACKEND_SHORT[e.target.value] || e.target.value}`,
              })
            },
          },
          DECISION_BACKEND_OPTIONS.map(([v, t]) => el('option', { value: v, text: t }))
        ),
        el(
          'select',
          {
            className: 'wb-knob-select',
            style: 'min-width:96px;',
            disabled: ui.savingRoles,
            value: CONFIDENCE_THRESHOLD_OPTIONS.some(([v]) => v === decisionThreshold) ? decisionThreshold : '0.72',
            title: '智能门控 (smart) 的置信度阈值：低于该阈值自动弹出派前确认卡',
            onChange: (e) =>
              saveRoleBindingPatch(null, {
                decisionConfidenceThreshold: Number(e.target.value),
                toastMsg: `决策置信度阈值已设为 ${Math.round(Number(e.target.value) * 100)}%`,
              }),
          },
          CONFIDENCE_THRESHOLD_OPTIONS.map(([v, t]) => el('option', { value: v, text: t }))
        ),
        el('button', {
          className: 'wb-ghost-btn wb-ghost-btn--xs',
          type: 'button',
          disabled: ui.probingDecision,
          title: '实时探测当前决策引擎连通性与推理延迟',
          text: ui.probingDecision ? '探测中…' : '测试',
          onClick: triggerProbeDecisionModel,
        }),
      ]),
      ui.decisionProbeResult
        ? el('div', {
            className: `wb-shadow-strip mono${ui.decisionProbeResult.ok ? '' : ' is-warn'}`,
            text: ui.decisionProbeResult.ok
              ? `✓ ${ui.decisionProbeResult.activeEngine} · ${ui.decisionProbeResult.latencyMs ?? 0}ms · 置信 ${Math.round((ui.decisionProbeResult.confidence || 0) * 100)}%`
              : `⚠ 已回落 ${ui.decisionProbeResult.activeEngine || 'local-bandit'}（${ui.decisionProbeResult.fallbackReason || '端点不可达'}）`,
          })
        : null,
      decisionBackend !== 'local-bandit'
        ? el('input', {
            className: 'wb-endpoint-input mono',
            type: 'text',
            'data-field-id': 'wb-decision-endpoint',
            placeholder:
              decisionBackend === 'local-http'
                ? '本地端点 URL（默认 http://127.0.0.1:8094/v1/decide）'
                : 'OpenRouter / NIM URL（留空默认 OpenRouter，Key 走环境变量）',
            value: decisionEndpoint,
            onBlur: (e) => {
              const v = e.target.value.trim()
              if (v !== decisionEndpoint) {
                saveRoleBindingPatch(null, {
                  decisionEndpoint: v,
                  toastMsg: v ? '已保存决策模型端点 URL' : '已恢复默认决策模型端点',
                })
              }
            },
          })
        : null,
      el('div', {
        className: 'wb-exp-stats mono',
        text: `${exp.sampleCount || 0} Evidence · ${exp.verifiedCount || 0} 已验证 · ${trustedRules.length} Trusted (${exp.memfwSyncedCount || 0} memfw) · ${candidateRules.length} 候选`,
      }),
      shadow && shadow.totalWithShadow > 0
        ? el('div', {
            className: 'wb-shadow-strip mono',
            text:
              shadow.verifiedWithShadow > 0
                ? `Shadow 对比: ${shadow.verifiedWithShadow} 条已验 · 一致 ${shadow.agreeCount}${shadow.agreePassPct != null ? ` (${shadow.agreePassPct}% 过审)` : ''} · 分歧 ${shadow.disagreeCount}${shadow.disagreeExecutedFailPct != null ? ` (原路由失败 ${shadow.disagreeExecutedFailPct}%)` : ''}`
                : `Shadow 对比: 已记录 ${shadow.totalWithShadow} 条提案，等待测试/跨厂审阅回填验证结果`,
          })
        : null,
      pb?.insights?.length > 0
        ? el(
            'ul',
            { className: 'wb-exp-list' },
            pb.insights.slice(0, 4).map((line) => el('li', { text: line }))
          )
        : el('div', {
            className: 'wb-role-hint',
            text: '在线决策走 Bandit / Nemotron 3.5（融合 memfw 召回与 14 天衰减后验）；仅人工晋升的 Trusted 规则会同步沉淀进 memfw 长期记忆。',
          }),
      trustedRules.length > 0
        ? el('div', { className: 'wb-exp-group' }, [
            el('div', { className: 'wb-exp-group-label', text: `已晋升 Trusted 规则 (${trustedRules.length})` }),
            ...trustedRules.map((r) => {
              const busy = ui.mutatingRuleId === r.id
              const combo = [r.agentId, r.model, r.effort && r.effort !== 'auto' ? r.effort : null].filter(Boolean).join(' · ')
              return el('div', { className: 'wb-exp-rule is-trusted' }, [
                el('div', { className: 'wb-exp-rule-top' }, [
                  el('div', { className: 'wb-row', style: 'gap:4px;min-width:0;' }, [
                    el('span', { className: 'wb-scope-badge is-trusted', text: r.scope === 'project' ? r.repo : '全局' }),
                    el('span', { className: 'wb-dispatch-role mono', text: r.role }),
                    el('span', { className: 'wb-exp-rule-combo mono', text: combo }),
                    r.memfwId
                      ? el('span', { className: 'wb-scope-badge is-trusted', title: `已同步到 memfw (${r.memfwId})`, text: 'memfw' })
                      : null,
                  ]),
                  el('div', { className: 'wb-exp-rule-actions' }, [
                    !r.memfwId
                      ? el('button', {
                          className: 'wb-ghost-btn wb-ghost-btn--xs',
                          type: 'button',
                          disabled: busy,
                          title: '将该 Trusted 规则同步写入 memfw fleet-vault 长期记忆',
                          text: '存 memfw',
                          onClick: () => promoteExpRule(r.id, { syncToMemfw: true }),
                        })
                      : null,
                    el('button', {
                      className: 'wb-ghost-btn wb-ghost-btn--xs',
                      type: 'button',
                      disabled: busy,
                      text: busy ? '…' : '退役',
                      onClick: () => rejectExpRule(r.id, { isRetire: true }),
                    }),
                  ]),
                ]),
                el('div', {
                  className: 'wb-exp-rule-reason',
                  text: `${r.reason || '已晋升'}${r.verifiedHits > 0 ? ` · 验证 ${r.verifiedHits}次` : ''}`,
                }),
              ])
            }),
          ])
        : null,
      candidateRules.length > 0
        ? el('div', { className: 'wb-exp-group' }, [
            el('div', { className: 'wb-exp-group-label', text: `待验证 Candidate 候选 (${candidateRules.length})` }),
            ...candidateRules.map((r) => {
              const busy = ui.mutatingRuleId === r.id
              const combo = [r.agentId, r.model, r.effort && r.effort !== 'auto' ? r.effort : null].filter(Boolean).join(' · ')
              return el('div', { className: 'wb-exp-rule is-candidate' }, [
                el('div', { className: 'wb-exp-rule-top' }, [
                  el('div', { className: 'wb-row', style: 'gap:4px;min-width:0;' }, [
                    el('span', { className: 'wb-scope-badge', text: r.scope === 'project' ? r.repo : '全局' }),
                    el('span', { className: 'wb-dispatch-role mono', text: r.role }),
                    el('span', { className: 'wb-exp-rule-combo mono', text: combo }),
                  ]),
                  el('div', { className: 'wb-exp-rule-actions' }, [
                    el('button', {
                      className: 'wb-btn wb-btn--xs wb-btn--primary',
                      type: 'button',
                      disabled: busy,
                      text: busy ? '…' : '晋升+memfw',
                      title: '晋升为 Trusted 规则（同域冲突旧规则自动标记 superseded）并同步沉淀到 memfw',
                      onClick: () => promoteExpRule(r.id, { syncToMemfw: true }),
                    }),
                    el('button', {
                      className: 'wb-ghost-btn wb-ghost-btn--xs',
                      type: 'button',
                      disabled: busy,
                      text: '忽略',
                      onClick: () => rejectExpRule(r.id, { isRetire: false }),
                    }),
                  ]),
                ]),
                el('div', {
                  className: 'wb-exp-rule-reason',
                  text: `${r.reason || '待验证候选'}${r.verifiedHits > 0 ? ` · 验证 ${r.verifiedHits}次` : ''}`,
                }),
              ])
            }),
          ])
        : null,
      trustedRules.length > 0
        ? el('button', {
            className: 'wb-btn wb-btn--xs',
            type: 'button',
            style: 'margin-top:4px;width:100%;',
            disabled: ui.savingRoles,
            text: `一键应用 ${trustedRules.length} 条 Trusted 规则到角色分工`,
            onClick: () => {
              const rb = {}
              const rp = {}
              for (const r of trustedRules) {
                if (r?.role && r?.agentId) {
                  rb[r.role] = r.agentId
                  rp[r.role] = {
                    model: r.model || '',
                    effort: r.effort || 'auto',
                    context: r.context || 'auto',
                  }
                }
              }
              saveRoleBindingPatch(rb, { roleProfiles: rp, toastMsg: '已将 Trusted 规则应用到角色分工' })
            },
          })
        : null,
    ]),
  ])
}

function renderFleetPanel(snap) {
  const fleet = snap.fleet || {}
  const hosts = getFleetHosts(snap)
  const checked = Boolean(fleet.checkedAt)
  const onlineCount = hosts.filter((h) => h.online === true).length

  const blockedHosts = fleet.blockedHosts || []
  const isoSuffix = blockedHosts.length ? ` · 已隔离 ${blockedHosts.join('/')}` : ''
  const summaryText = checked
    ? `${onlineCount}/${hosts.length} 在线${fleet.elapsedSec ? ` · ${fleet.elapsedSec}s` : ''}${isoSuffix}`
    : `${hosts.length} 节点已配置${isoSuffix}`

  return el('div', { className: 'wb-fleet-pane' }, [
    el('div', { className: 'wb-fleet-head' }, [
      el('span', { className: 'wb-fleet-summary', text: summaryText }),
      el('button', {
        className: 'wb-ghost-btn wb-ghost-btn--xs',
        type: 'button',
        disabled: ui.probingFleet,
        text: ui.probingFleet ? '巡检中…' : '巡检',
        onClick: () => probeFleetStatus(true),
      }),
    ]),
    fleet.error
      ? el('div', { className: 'wb-rail-alert', text: `巡检提示：${fleet.error}` })
      : null,
    el('div', { className: 'wb-fleet-list' }, [
      el(
        'button',
        {
          className: `wb-fleet-row${ui.targetHost === 'auto' ? ' is-selected' : ''}`,
          type: 'button',
          onClick: () => selectTargetHost('auto', snap),
        },
        [
          el('div', { className: 'wb-fleet-row-top' }, [
            el('span', { className: 'wb-fleet-id' }, [
              el('span', { className: 'wb-status-dot is-calm' }),
              el('span', { text: '自动按任务选机' }),
            ]),
            el('span', { className: 'mono wb-fleet-meta', text: 'auto' }),
          ]),
          el('div', { className: 'wb-fleet-role', text: '由主管根据 OS / 浏览器 / 算力需求自动路由 sa-fleet' }),
        ]
      ),
      ...hosts.map((h) => {
        const selected = ui.targetHost === h.id
        const dotCls =
          h.online === true ? 'is-ok' : h.online === false ? 'is-danger' : 'is-muted'
        const latencyText =
          h.isLocal || isLocalHost(snap, h.id)
            ? 'local'
            : h.online === true
              ? typeof h.ms === 'number'
                ? `${h.ms}ms`
                : '在线'
              : h.online === false
                ? '离线'
                : h.os
        return el(
          'button',
          {
            className: `wb-fleet-row${selected ? ' is-selected' : ''}${h.online === false ? ' is-offline' : ''}`,
            type: 'button',
            title: `${h.label} · ${h.role}`,
            onClick: () => selectTargetHost(h.id, snap),
          },
          [
            el('div', { className: 'wb-fleet-row-top' }, [
              el('span', { className: 'wb-fleet-id' }, [
                el('span', { className: `wb-status-dot ${dotCls}` }),
                el('span', { className: 'mono', text: h.id }),
                h.supportsEgo ? el('span', { className: 'wb-fleet-ego', text: 'Ego' }) : null,
              ]),
              el('span', {
                className: `mono wb-fleet-meta${h.online === false ? ' is-danger' : ''}`,
                text: latencyText,
              }),
            ]),
            el('div', { className: 'wb-fleet-role', text: `${h.label} · ${h.role}` }),
          ]
        )
      }),
    ]),
  ])
}

function renderTasksRailPanel(snap) {
  const jobs = Array.isArray(snap.threadJobs) && snap.threadJobs.length > 0
    ? snap.threadJobs
    : Array.isArray(snap.activeJobs)
      ? snap.activeJobs
      : []
  const runningJobs = jobs.filter((j) => j.status === 'running')
  const selectedKey = ui.selectedTaskKey || (jobs[0] ? `${jobs[0].turnId || ''}:${jobs[0].pillKey || ''}` : null)
  const selectedJob =
    jobs.find((j) => `${j.turnId || ''}:${j.pillKey || ''}` === selectedKey || j.jobId === selectedKey) || jobs[0] || null
  const selDetailKey = selectedJob
    ? selectedJob.turnId && selectedJob.pillKey
      ? `${selectedJob.turnId}:${selectedJob.pillKey}`
      : selectedJob.jobId
    : null
  const detailEntry = selDetailKey ? ui.stepDetails.get(selDetailKey) || null : null
  const detail = detailEntry?.data || null
  const activeTab = ui.taskInspectorTab || 'trace'

  if (selectedJob && !detailEntry && (activeTab === 'raw' || activeTab === 'trace' || activeTab === 'files')) {
    setTimeout(() => {
      loadStepDetail({
        msgId: selectedJob.turnId || null,
        pillKey: selectedJob.pillKey || null,
        jobId: selectedJob.jobId || null
      })
    }, 0)
  }

  return el('div', { className: 'wb-tasks-rail' }, [
    el('div', { className: 'wb-tasks-rail-head' }, [
      el('div', { className: 'wb-row' }, [
        runningJobs.length > 0 ? el('span', { className: 'wb-dot is-pulse' }) : null,
        el('span', {
          className: 'wb-tasks-rail-title',
          text: runningJobs.length > 0 ? `运行中 ${runningJobs.length} · 共 ${jobs.length} 条` : `本对话任务 (${jobs.length})`,
        }),
      ]),
      el('div', { className: 'wb-row' }, [
        runningJobs.length > 0
          ? el('button', {
              className: 'wb-ghost-btn wb-ghost-btn--xs wb-del-btn',
              type: 'button',
              text: '一键全停',
              onClick: cancelAllBackgroundJobs,
            })
          : null,
      ]),
    ]),
    jobs.length === 0
      ? el('div', {
          className: 'wb-sub wb-tasks-empty',
          text: '当前对话还没有后台 Worker 任务。派发专业 Agent 后，所有并行进度条、实时轨迹与完整日志会常驻在这里，不打断左侧对话。',
        })
      : el(
          'div',
          { className: 'wb-tasks-list' },
          jobs.map((j) => {
            const k = j.turnId && j.pillKey ? `${j.turnId}:${j.pillKey}` : j.jobId
            const isSelected = selectedJob && (k === selDetailKey)
            const isLive = j.status === 'running'
            const glyph = delegationGlyph(isLive ? 'working' : j.status)
            const liveMs = isLive && j.startedAt ? Math.max(Number(j.elapsedMs || 0), Date.now() - Number(j.startedAt)) : Number(j.elapsedMs || 0)
            return el(
              'div',
              {
                className: `wb-task-card is-${isLive ? 'working' : j.status || 'done'}${isSelected ? ' is-selected' : ''}`,
                onClick: () => {
                  ui.selectedTaskKey = k
                  render()
                  loadStepDetail({ msgId: j.turnId || null, pillKey: j.pillKey || null, jobId: j.jobId || null })
                },
              },
              [
                el('div', { className: 'wb-task-card-top' }, [
                  el('div', { className: 'wb-row wb-task-card-title-wrap' }, [
                    isLive
                      ? el('span', { className: 'wb-worker-glyph is-working' }, [el('span', { className: 'wb-spinner' })])
                      : el('span', { className: `wb-worker-glyph ${glyph.cls}`, text: glyph.sym }),
                    el('span', { className: 'wb-task-card-title', text: j.title || '后台任务' }),
                  ]),
                  el('span', {
                    className: 'wb-sub mono',
                    ...(isLive && j.startedAt ? { 'data-live-elapsed': '1', 'data-started-at': String(j.startedAt) } : {}),
                    text: formatElapsed(liveMs),
                  }),
                ]),
                el('div', { className: 'wb-task-card-meta' }, [
                  renderAgentBadge(j.agentId, j.agentLabel, j.vendor),
                  j.modelUsed ? el('span', { className: 'wb-profile-pill mono', text: j.modelUsed }) : null,
                  isLive && j.procCount > 1
                    ? el('span', { className: 'wb-tag wb-tag--accent mono', text: `${j.procCount} 子进程` })
                    : null,
                  j.changedFileCount > 0
                    ? el('span', { className: 'wb-tag mono', text: `${j.changedFileCount} 改动` })
                    : null,
                ]),
                j.progressTail && isLive
                  ? el('div', { className: 'wb-task-card-tail mono', text: normalizeInlineTail(j.progressTail) })
                  : j.error
                    ? el('div', { className: 'wb-task-card-err', text: j.error })
                    : null,
                isLive
                  ? el('div', { className: 'wb-task-card-actions' }, [
                      el('button', {
                        className: 'wb-ghost-btn wb-ghost-btn--xs',
                        type: 'button',
                        text: '+15m',
                        onClick: (e) => {
                          e.stopPropagation()
                          extendBackgroundJob(j.jobId, 900)
                        },
                      }),
                      el('button', {
                        className: 'wb-ghost-btn wb-ghost-btn--xs wb-del-btn',
                        type: 'button',
                        text: '停止',
                        onClick: (e) => {
                          e.stopPropagation()
                          cancelBackgroundJob(j.jobId)
                        },
                      }),
                    ])
                  : null,
              ]
            )
          })
        ),
    selectedJob
      ? el('div', { className: 'wb-task-inspector' }, [
          el('div', { className: 'wb-task-inspector-title-bar' }, [
            el('span', { className: 'wb-task-inspector-name', text: selectedJob.title || '后台任务' }),
            selectedJob.modelUsed ? el('span', { className: 'wb-profile-pill mono', text: selectedJob.modelUsed }) : null,
          ]),
          el('div', { className: 'wb-task-inspector-head' }, [
            el('div', { className: 'wb-comp-tabs' }, [
              el('button', {
                className: `wb-comp-tab${activeTab === 'trace' ? ' is-active' : ''}`,
                type: 'button',
                text: `轨迹 (${detail?.traceEvents?.length ?? selectedJob.traceCount ?? 0})`,
                onClick: () => {
                  ui.taskInspectorTab = 'trace'
                  render()
                },
              }),
              el('button', {
                className: `wb-comp-tab${activeTab === 'files' ? ' is-active' : ''}`,
                type: 'button',
                text: `改动 (${detail?.changedFiles?.length ?? selectedJob.changedFileCount ?? 0})`,
                onClick: () => {
                  ui.taskInspectorTab = 'files'
                  render()
                },
              }),
              el('button', {
                className: `wb-comp-tab${activeTab === 'raw' ? ' is-active' : ''}`,
                type: 'button',
                text: '日志',
                onClick: () => {
                  ui.taskInspectorTab = 'raw'
                  render()
                  loadStepDetail({
                    msgId: selectedJob.turnId || null,
                    pillKey: selectedJob.pillKey || null,
                    jobId: selectedJob.jobId || null
                  })
                },
              }),
            ]),
            el('div', { className: 'wb-row' }, [
              detail?.output
                ? el('button', {
                    className: 'wb-ghost-btn wb-ghost-btn--xs',
                    type: 'button',
                    title: '复制此任务完整输出',
                    text: '复制',
                    onClick: () => copyText(detail.output, '已复制任务输出'),
                  })
                : null,
              el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                title: '重新拉取最新轨迹与日志',
                text: '刷新',
                onClick: () =>
                  loadStepDetail({
                    msgId: selectedJob.turnId || null,
                    pillKey: selectedJob.pillKey || null,
                    jobId: selectedJob.jobId || null,
                    force: true
                  }),
              }),
            ]),
          ]),
          !detailEntry || detailEntry.loading
            ? el('div', { className: 'wb-sub', style: 'padding:10px;', text: '正在按需加载任务详情…' })
            : detailEntry.error && !detail
              ? el('div', { className: 'wb-worker-err', style: 'padding:8px 10px;', text: `详情加载失败：${detailEntry.error}` })
              : activeTab === 'trace'
              ? (detail?.traceEvents || []).length > 0
                ? el(
                    'div',
                    { className: 'wb-trace-list mono wb-task-inspector-body' },
                    detail.traceEvents.map((ev) =>
                      el('div', { className: `wb-trace-row is-${ev.kind || 'meta'}` }, [
                        el('span', { className: 'wb-trace-kind', text: ev.label || ev.kind }),
                        el('span', { className: 'wb-trace-detail', text: ev.detail }),
                      ])
                    )
                  )
                : el('div', { className: 'wb-sub wb-tab-empty', text: selectedJob.status === 'running' ? '正在采集实时轨迹…' : '暂无结构化轨迹，可切「日志」查看全文。' })
              : activeTab === 'files'
                ? (detail?.changedFiles || []).length > 0
                  ? el(
                      'div',
                      { className: 'wb-files-list mono wb-task-inspector-body' },
                      detail.changedFiles.map((f) =>
                        el('div', { className: 'wb-file-row' }, [
                          el('span', { className: 'wb-file-st is-M', text: String(f.status || 'M').slice(0, 2) }),
                          el('span', { className: 'wb-file-path', text: f.path || '' }),
                        ])
                      )
                    )
                  : el('div', { className: 'wb-sub wb-tab-empty', text: '本任务未检测到工作区代码改动。' })
                : el('div', { className: 'wb-raw-pane wb-task-inspector-body' }, [
                    detail?.outputFilePath ? el('div', { className: 'wb-sub mono', text: `自动落盘：${detail.outputFilePath}` }) : null,
                    detail?.logPath ? el('div', { className: 'wb-sub mono', text: `日志文件：${detail.logPath}` }) : null,
                    detail?.command ? el('pre', { className: 'wb-worker-cmd mono', text: `$ ${detail.command}` }) : null,
                    el('pre', {
                      className: 'wb-worker-out mono',
                      text: detail?.output || selectedJob.progressTail || '暂无输出内容'
                    }),
                  ]),
        ])
      : null,
  ])
}

function renderQuotaRail(snap) {
  const roster = snap.roster || []
  const policy = snap.policy || {}
  const breaker = snap.circuitBreaker || {}
  const pinnedCount = countPinnedRoles(policy)
  const fleetHosts = getFleetHosts(snap)
  const sorted = [...roster].sort((a, b) => {
    const rank = (x) => {
      if (!x.available) return 3
      if (x.depleted) return 2
      if (x.remainingPct !== null && x.remainingPct !== undefined) return 0
      return 1
    }
    const diff = rank(a) - rank(b)
    if (diff !== 0) return diff
    if (rank(a) === 0) return Number(b.remainingPct ?? 0) - Number(a.remainingPct ?? 0)
    return 0
  })

  const active = sorted.filter((a) => a.available)
  const inactive = sorted.filter((a) => !a.available)
  const readyCount = active.filter((a) => !a.depleted).length
  const visible = ui.showInactiveRoster ? sorted : active

  const runningJobsCount = (snap.activeJobs || []).length
  const totalTasksCount = (snap.threadJobs || snap.activeJobs || []).length
  const tabBar = el('div', { className: 'wb-rail-tabs', role: 'tablist' }, [
    el('button', {
      className: `wb-rail-tab${ui.railTab === 'tasks' ? ' is-active' : ''}${runningJobsCount > 0 ? ' has-live' : ''}`,
      type: 'button',
      role: 'tab',
      onClick: () => {
        setRailTab('tasks')
        render()
      },
    }, [
      runningJobsCount > 0 ? el('span', { className: 'wb-dot is-pulse' }) : null,
      el('span', { text: runningJobsCount > 0 ? `任务 ${runningJobsCount}` : totalTasksCount > 0 ? `任务 (${totalTasksCount})` : '任务' }),
    ]),
    el('button', {
      className: `wb-rail-tab${ui.railTab === 'quota' ? ' is-active' : ''}`,
      type: 'button',
      role: 'tab',
      text: `额度 ${readyCount}`,
      onClick: () => {
        setRailTab('quota')
        render()
      },
    }),
    el('button', {
      className: `wb-rail-tab${ui.railTab === 'roles' ? ' is-active' : ''}`,
      type: 'button',
      role: 'tab',
      text: pinnedCount > 0 ? `角色 (${pinnedCount})` : '角色',
      onClick: () => {
        setRailTab('roles')
        render()
      },
    }),
    el('button', {
      className: `wb-rail-tab${ui.railTab === 'fleet' ? ' is-active' : ''}`,
      type: 'button',
      role: 'tab',
      text: `机队 ${fleetHosts.length}`,
      onClick: () => {
        setRailTab('fleet')
        render()
        if (!snap.fleet?.checkedAt) probeFleetStatus(false)
      },
    }),
    el('button', {
      className: 'wb-rail-close',
      type: 'button',
      title: '关闭侧栏 (Esc)',
      'aria-label': '关闭侧栏',
      text: '×',
      onClick: () => {
        setShowRail(false)
        render()
      },
    }),
  ])

  const railCls = `wb-rail${ui.animateRail ? ' is-entering' : ''}`
  const paneCls = `wb-rail-pane${ui.animateRailPane ? ' is-pane-enter' : ''}`

  if (ui.railTab === 'tasks') {
    return el('aside', { className: railCls }, [tabBar, el('div', { className: paneCls }, [renderTasksRailPanel(snap)])])
  }
  if (ui.railTab === 'roles') {
    return el('aside', { className: railCls }, [tabBar, el('div', { className: paneCls }, [renderRolesPanel(snap)])])
  }
  if (ui.railTab === 'fleet') {
    return el('aside', { className: railCls }, [tabBar, el('div', { className: paneCls }, [renderFleetPanel(snap)])])
  }

  return el('aside', { className: railCls }, [
    tabBar,
    el('div', { className: paneCls }, [
      el('div', { className: 'wb-rail-sub', style: 'padding-top:8px;', text: `红线 ≤${policy.quotaHardStopPct ?? 95}%，失败自动换厂` }),
      breaker.tripped
        ? el('div', { className: 'wb-rail-alert', text: `额度熔断：${breaker.reason || '已触发'}` })
        : null,
      el(
        'div',
        { className: 'wb-roster-list' },
        visible.map((a) => {
          const rem = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : null
          const bal = a.balance && typeof a.balance.amount === 'number' ? a.balance : null
          const balLabel = bal
            ? `${bal.currency === 'USD' ? '$' : 'CN¥'}${bal.amount.toFixed(2)}`
            : null
          const wins = Array.isArray(a.quotaWindows) ? a.quotaWindows : []
          const fmtResetShort = (iso) => {
            if (!iso) return ''
            const ms = Date.parse(iso) - Date.now()
            if (!Number.isFinite(ms)) return ''
            if (ms <= 0) return '即将重置'
            const mins = Math.round(ms / 60000)
            if (mins < 60) return `${Math.max(1, mins)}m后`
            const hrs = Math.round(mins / 60)
            if (hrs < 36) return `${hrs}h后`
            const days = Math.round(hrs / 24)
            if (days <= 30) return `${days}天后`
            const d = new Date(iso)
            return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
          }
          const toneForRem = (v) =>
            v <= 0 ? 'is-danger' : v <= 20 ? 'is-warn' : 'is-ok'
          const tone = !a.available
            ? 'is-muted'
            : a.depleted
              ? 'is-danger'
              : rem !== null && rem <= 20
                ? 'is-warn'
                : bal !== null && bal.amount <= 10
                  ? 'is-warn'
                  : rem !== null || bal !== null
                    ? 'is-ok'
                    : 'is-calm'
          const pctWidth = !a.available || a.depleted
            ? 0
            : rem !== null
              ? Math.max(4, Math.min(100, rem))
              : bal !== null
                ? (bal.amount <= 10 ? 25 : 100)
                : 100
          const singleWin = wins.length === 1 ? wins[0] : null
          const singleMeta = singleWin
            ? [singleWin.label, fmtResetShort(singleWin.resetsAt)].filter(Boolean).join(' · ')
            : bal
              ? '账户余额'
              : a.quotaKey === null
                ? '本机免费'
                : ''
          const tooltipLines = [
            `${a.label} (${a.vendor || ''})`,
            ...wins.map((w) => `${w.label}: 剩余 ${w.remainingPct}%（已用 ${w.usedPct}%）${w.resetsAt ? ` · 重置 ${fmtResetShort(w.resetsAt)}` : ''}`),
            ...(balLabel ? [`账户余额: ${balLabel}`] : [])
          ].join('\n')

          return el(
            'div',
            {
              className: `wb-roster-item${!a.available || a.depleted ? ' is-depleted' : ''}${wins.length >= 2 ? ' has-windows' : ''}`,
              title: tooltipLines,
            },
            [
              el('div', { className: 'wb-roster-top' }, [
                el('span', { className: 'wb-roster-name' }, [
                  el('span', { className: `wb-status-dot ${tone}` }),
                  el('span', { className: 'wb-roster-label', text: a.label }),
                ]),
                el('span', {
                  className: `mono wb-roster-val ${tone}`,
                  text: !a.available
                    ? '未启用'
                    : rem !== null
                      ? `${rem}%`
                      : balLabel || '可用',
                }),
              ]),
              ...(wins.length >= 2
                ? [
                    el(
                      'div',
                      { className: 'wb-win-list' },
                      wins.map((w) => {
                        const wt = toneForRem(w.remainingPct)
                        const wReset = fmtResetShort(w.resetsAt)
                        return el('div', { className: 'wb-win-row' }, [
                          el('span', { className: 'wb-win-lbl', text: w.label }),
                          el('div', { className: 'wb-win-bar' }, [
                            el('div', {
                              className: `wb-bar-fill ${wt}`,
                              style: `width:${w.remainingPct <= 0 ? 0 : Math.max(4, Math.min(100, w.remainingPct))}%;`,
                            }),
                          ]),
                          el('span', { className: `mono wb-win-pct ${wt}`, text: `${w.remainingPct}%` }),
                          el('span', { className: 'mono wb-win-reset', text: wReset || '' }),
                        ])
                      })
                    ),
                  ]
                : [
                    el('div', { className: 'wb-bar' }, [
                      el('div', { className: `wb-bar-fill ${tone}`, style: `width:${pctWidth}%;` }),
                    ]),
                    singleMeta
                      ? el('div', { className: 'wb-roster-sub mono', text: singleMeta })
                      : null,
                  ]),
            ]
          )
        })
      ),
      inactive.length > 0
        ? el('div', { className: 'wb-rail-foot' }, [
            el('button', {
              className: 'wb-ghost-btn wb-ghost-btn--xs',
              type: 'button',
              style: 'width:100%;justify-content:center;',
              text: ui.showInactiveRoster ? `收起未启用 (${inactive.length})` : `显示未启用 (${inactive.length})`,
              onClick: () => {
                ui.showInactiveRoster = !ui.showInactiveRoster
                render()
              },
            }),
          ])
        : null,
    ]),
  ])
}

function captureFocus() {
  const active = document.activeElement
  const fieldId = active?.dataset?.fieldId || null
  let s = null
  let e = null
  if (fieldId && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
    try {
      s = active.selectionStart
      e = active.selectionEnd
    } catch {}
  }
  const scroller = document.querySelector('.wb-messages')
  const prevScrollTop = scroller ? scroller.scrollTop : null
  const wasNearBottom = scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 64 : true
  return { fieldId, s, e, prevScrollTop, wasNearBottom }
}

function restoreFocusAndScroll(snap) {
  const scroller = document.querySelector('.wb-messages')
  if (scroller) {
    if (ui.shouldScrollBottom || snap?.wasNearBottom) {
      scroller.scrollTop = scroller.scrollHeight
      ui.shouldScrollBottom = false
    } else if (snap?.prevScrollTop !== null && snap?.prevScrollTop !== undefined) {
      scroller.scrollTop = snap.prevScrollTop
    }
  }
  if (!snap?.fieldId) return
  const next = document.querySelector(`[data-field-id="${CSS.escape(snap.fieldId)}"]`)
  if (next && typeof next.focus === 'function') {
    next.focus({ preventScroll: true })
    if (snap.s !== null && typeof next.setSelectionRange === 'function') {
      try {
        next.setSelectionRange(snap.s, snap.e ?? snap.s)
      } catch {}
    }
  }
}

function render() {
  const root = document.getElementById('wb-root')
  if (!root) return
  const focusSnap = captureFocus()

  if (ui.loading && !ui.snap) {
    root.replaceChildren(el('div', { className: 'wb-boot', text: '正在连接 Super-Agent…' }))
    return
  }

  const snap = ui.snap || {
    brains: [{ id: 'deepseek-flash', label: 'DeepSeek-1214 (快·省)' }],
    threads: [],
    activeThread: { id: null, title: '新协作对话', messages: [] },
    runningThreadIds: [],
    roster: [],
    worktrees: [],
    policy: {},
    circuitBreaker: {},
  }

  const threads = snap.threads || []
  const activeThread = snap.activeThread || { id: ui.activeThreadId, title: '新协作对话', messages: [] }
  seedSeenForThread(activeThread)
  const messages = activeThread.messages || []
  const isHome = messages.length === 0
  const isRunning = Boolean(activeThread.id && (snap.runningThreadIds || []).includes(activeThread.id))
  const roster = snap.roster || []
  const activeRosterCount = roster.filter((a) => a.available).length
  const readyRosterCount = roster.filter((a) => a.available && !a.depleted).length
  const memMeta = snap.activeMemory || { bytes: 0 }
  const memLabel = memMeta.bytes > 0 ? `记忆 ${formatBytes(memMeta.bytes)}` : '记忆'

  const threadSelect = el(
    'select',
    {
      className: 'wb-nav-select',
      title: '切换对话',
      value: activeThread.id || '',
      onChange: (e) => {
        const nextId = e.target.value
        if (nextId && nextId !== ui.activeThreadId) {
          refreshSnapshot({ force: false, threadId: nextId })
        }
      },
    },
    threads.map((t) =>
      el('option', {
        value: t.id,
        text: `${t.running ? '● ' : ''}${t.title || '新对话'}${t.messageCount ? ` (${Math.ceil(t.messageCount / 2)}轮)` : ''}`,
      })
    )
  )

  const ov = snap.overview || { attentionCount: 0, workingCount: 0 }
  const attentionCount = Number(ov.attentionCount || 0)

  const navTabs = el('nav', { className: 'wb-view-nav', 'aria-label': 'Super-Agent 视图' }, [
    el(
      'button',
      {
        className: `wb-nav-tab${ui.view === 'overview' ? ' is-active' : ''}`,
        type: 'button',
        title: 'DSH 注意力优先总览：只置顶需你处理与运行中的工单',
        onClick: () => {
          setView('overview')
          render()
        },
      },
      [
        el('span', { text: '总览' }),
        attentionCount > 0 ? el('span', { className: 'wb-nav-badge is-danger mono', text: String(attentionCount) }) : null,
      ]
    ),
    el('button', {
      className: `wb-nav-tab${ui.view === 'chat' ? ' is-active' : ''}`,
      type: 'button',
      text: '对话',
      onClick: () => {
        setView('chat')
        render()
      },
    }),
    el(
      'button',
      {
        className: `wb-nav-tab${ui.view === 'execution' ? ' is-active' : ''}`,
        type: 'button',
        title: '全部工单执行队列与状态筛选',
        onClick: () => {
          setView('execution')
          render()
        },
      },
      [
        el('span', { text: '工单' }),
        ov.workingCount > 0 ? el('span', { className: 'wb-nav-badge is-accent mono', text: String(ov.workingCount) }) : null,
      ]
    ),
  ])

  const header = el('header', { className: 'wb-header' }, [
    el('div', { className: 'wb-header-left' }, [
      el('span', { className: 'wb-brand-lockup', title: 'Conductor Super-Agent' }, [
        svgBrandMark(),
        el('span', { className: 'wb-wordmark', text: 'Super-Agent' }),
      ]),
      navTabs,
      ui.view === 'chat' && threads.length > 0 ? el('span', { className: 'wb-header-divider', 'aria-hidden': 'true' }) : null,
      ui.view === 'chat' && threads.length > 0 ? threadSelect : null,
      ui.view === 'chat'
        ? el('button', {
            className: 'wb-ghost-btn wb-ghost-btn--xs',
            type: 'button',
            title: '新建协作对话',
            text: '+ 新建',
            onClick: createNewThread,
          })
        : null,
      ui.view === 'chat' && (threads.length > 1 || messages.length > 0)
        ? ui.confirmDeleteHeader
          ? el('button', {
              className: 'wb-ghost-btn wb-ghost-btn--xs wb-del-btn is-confirm',
              type: 'button',
              title: '再次点击以删除当前对话',
              text: '确认删除?',
              onClick: deleteActiveThread,
            })
          : el(
              'button',
              {
                className: 'wb-icon-btn',
                type: 'button',
                title: '删除当前对话（需二次点击确认）',
                'aria-label': '删除当前对话',
                onClick: deleteActiveThread,
              },
              [svgTrashIcon()]
            )
        : null,
    ]),
    el('div', { className: 'wb-header-right' }, [
      el('button', {
        className: `wb-ghost-btn wb-ghost-btn--xs${ui.memoryOpen ? ' is-active' : ''}`,
        type: 'button',
        title: '查看或编辑本线程记忆文件 ($SA_MEMORY_FILE)',
        text: memLabel,
        onClick: toggleMemoryDrawer,
      }),
      el('button', {
        className: `wb-ghost-btn wb-ghost-btn--xs${ui.showRail ? ' is-active' : ''}`,
        type: 'button',
        title: '展开/收起右侧额度与配队栏',
        onClick: () => {
          setShowRail(!ui.showRail)
          render()
        },
      }, [
        el('span', { className: `wb-dot${readyRosterCount > 0 ? ' is-ok' : ' is-danger'}` }),
        el('span', { text: `额度 ${readyRosterCount}/${activeRosterCount}` }),
      ]),
      el(
        'button',
        {
          className: `wb-icon-btn${ui.refreshing ? ' is-spinning' : ''}`,
          type: 'button',
          disabled: ui.refreshing,
          title: ui.refreshing ? '正在刷新工作区与额度…' : '刷新工作区与额度',
          'aria-label': '刷新工作区与额度',
          onClick: () => refreshSnapshot({ force: true }),
        },
        [svgRefreshIcon()]
      ),
    ]),
  ])

  const threadRecalled = (() => {
    const map = new Map()
    for (const m of messages) {
      if (Array.isArray(m?.recalledMemories)) {
        for (const it of m.recalledMemories) {
          if (it?.id && !map.has(it.id)) map.set(it.id, it)
        }
      }
    }
    return Array.from(map.values())
  })()

  const renderMemfwCardList = (items, emptyText) => {
    if (!items || items.length === 0) {
      return el('div', { className: 'wb-sub', text: emptyText })
    }
    return el(
      'div',
      { className: 'wb-mem-list' },
      items.map((it) => {
        const isOpen = ui.memfwExpandedId === it.id
        const fullBody = ui.memfwLoadedBodies.get(it.id) || it.body || ''
        return el('div', { className: 'wb-mem-card' }, [
          el('div', { className: 'wb-mem-card-head' }, [
            el('div', { className: 'wb-row', style: 'min-width:0;flex:1;flex-wrap:nowrap;' }, [
              el('span', { className: 'wb-mem-card-title', title: it.title, text: it.title }),
              it.id ? el('span', { className: 'wb-tag mono', text: it.id.slice(0, 10) }) : null,
            ]),
            el('div', { className: 'wb-row', style: 'flex-shrink:0;' }, [
              el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                text: isOpen ? '收起' : '全文',
                onClick: () => expandMemfwItem(it),
              }),
              el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                title: '把这条 memfw 长期记忆钉入本工单 memory.md',
                text: '钉入 memory.md',
                onClick: () => pinMemfwToThreadMemory(it),
              }),
            ]),
          ]),
          !isOpen && it.excerpt ? el('div', { className: 'wb-mem-card-excerpt', text: it.excerpt }) : null,
          isOpen
            ? el('pre', {
                className: 'wb-mem-card-body mono',
                text: fullBody || it.excerpt || '正在读取全文…',
              })
            : null,
        ])
      })
    )
  }

  const activeEvStats = snap?.activeEventStore?.stats || ui.eventsData?.stats || null
  const eventCountBadge = Number(activeEvStats?.totalAll || activeEvStats?.total || 0)

  const formatEventMeta = (ev) => {
    const t = String(ev?.type || '')
    const map = {
      'turn.started': { label: ev?.payload?.mode === 'resume' ? '断点续跑' : '轮次开始', cls: 'wb-tag--accent' },
      'step.dispatched': { label: '派发步骤', cls: '' },
      'step.completed': { label: '步骤完成', cls: 'wb-tag--ok' },
      'step.failed': { label: '步骤失败', cls: 'wb-tag--err' },
      'step.cancelled': { label: '步骤停止', cls: 'wb-tag--warn' },
      'step.blocked': { label: '策略拦截', cls: 'wb-tag--warn' },
      'step.format_retry': { label: '协议纠偏', cls: 'wb-tag--warn' },
      'attention.asked': { label: '待你拍板', cls: 'wb-tag--warn' },
      'attention.answered': { label: '已拍板', cls: 'wb-tag--ok' },
      'turn.completed': { label: '本轮完成', cls: 'wb-tag--ok' },
      'turn.interrupted': { label: '本轮中断', cls: 'wb-tag--err' },
      'turn.restarted': { label: '从头重跑', cls: 'wb-tag--warn' },
    }
    return map[t] || { label: t || '事件', cls: '' }
  }

  const renderEventStorePane = () => {
    if (ui.eventsLoading && !ui.eventsData) {
      return el('div', { className: 'wb-sub', text: '正在加载事件库…' })
    }
    const data = ui.eventsData || {}
    const stats = data.stats || activeEvStats || {}
    const evs = Array.isArray(data.events) ? [...data.events].reverse() : []
    const arts = Array.isArray(data.artifacts) ? data.artifacts : []
    const pinnedPath = String(activeThread?.worktreePath || data.worktreePath || '').replace(/\/+$/, '')

    return el('div', { className: 'wb-ev-pane' }, [
      el('div', { className: 'wb-row wb-row--between wb-ev-summary' }, [
        el('span', {
          className: 'wb-sub mono',
          text: `共 ${stats.total || 0} 条事件 · ${stats.turns || 0} 轮 · 完成 ${stats.completedSteps || 0} 步 · 失败/停止 ${(stats.failedSteps || 0) + (stats.cancelledSteps || 0)} 步 · 产物 ${arts.length} 份`,
        }),
        el('div', { className: 'wb-row' }, [
          el('label', { className: 'wb-ev-toggle' }, [
            el('input', {
              type: 'checkbox',
              checked: Boolean(ui.eventsWorktreeOnly),
              onChange: (e) => {
                ui.eventsWorktreeOnly = Boolean(e.target.checked)
                loadThreadEvents({ worktreeOnly: ui.eventsWorktreeOnly })
              },
            }),
            el('span', { text: '仅看当前锁定项目' }),
          ]),
          el('button', {
            className: 'wb-ghost-btn wb-ghost-btn--xs',
            type: 'button',
            text: ui.eventsLoading ? '刷新中…' : '刷新',
            onClick: () => loadThreadEvents(),
          }),
        ]),
      ]),
      arts.length > 0
        ? el('div', { className: 'wb-ev-artifacts' }, [
            el('span', { className: 'wb-sub', text: '可复用产物：' }),
            ...arts.slice(0, 8).map((a) =>
              el('span', {
                className: 'wb-tag mono',
                title: a.path || a.name,
                text: `${a.name} (${formatBytes(a.bytes || 0)})`,
              })
            ),
          ])
        : null,
      evs.length === 0
        ? el('div', { className: 'wb-sub', text: '当前工单暂无事件记录，发起第一轮执行后会自动落盘到 events.jsonl。' })
        : el(
            'div',
            { className: 'wb-ev-list' },
            evs.slice(0, 40).map((ev) => {
              const meta = formatEventMeta(ev)
              const p = ev.payload || {}
              const evPath = String(ev.worktreePath || '').replace(/\/+$/, '')
              const isOtherRepo = Boolean(pinnedPath && evPath && pinnedPath !== evPath)
              const mainText =
                p.title ||
                p.userText ||
                p.question ||
                p.answer ||
                p.contentPreview ||
                p.error ||
                (ev.type === 'turn.restarted' ? `保留历史后从头重跑（原完成 ${p.previousCompletedSteps || 0} 步）` : '')
              const detailText = [
                p.agentLabel || p.agentId || null,
                p.modelUsed || null,
                p.elapsedMs ? `${Math.round(p.elapsedMs / 1000)}s` : null,
                Array.isArray(p.changedFiles) && p.changedFiles.length > 0 ? `改动 ${p.changedFiles.length} 文件` : null,
                p.error && p.title ? p.error : null,
                p.summary && !p.error ? p.summary : null,
              ]
                .filter(Boolean)
                .join(' · ')
              return el('div', { className: `wb-ev-row${isOtherRepo ? ' is-other-repo' : ''}` }, [
                el('div', { className: 'wb-row wb-row--between' }, [
                  el('div', { className: 'wb-row' }, [
                    el('span', { className: 'wb-ev-seq mono', text: `#${ev.seq || ''}` }),
                    el('span', { className: `wb-tag ${meta.cls}`, text: meta.label }),
                    ev.worktreeName
                      ? el('span', {
                          className: `wb-tag mono${isOtherRepo ? ' wb-tag--warn' : ''}`,
                          title: isOtherRepo ? '非当前锁定仓库事件，续跑时会自动隔离不复用' : evPath,
                          text: isOtherRepo ? `隔离 · ${ev.worktreeName}` : ev.worktreeName,
                        })
                      : null,
                  ]),
                  el('span', { className: 'wb-sub mono', text: ev.ts ? new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '' }),
                ]),
                mainText ? el('div', { className: 'wb-ev-title', text: String(mainText).slice(0, 180) }) : null,
                detailText ? el('div', { className: 'wb-ev-detail mono', text: detailText.slice(0, 260) }) : null,
              ])
            })
          ),
    ])
  }

  const memoryDrawer = ui.memoryOpen
    ? el('div', { className: `wb-memory-drawer${ui.animateMemory ? ' is-opening' : ''}` }, [
        el('div', { className: 'wb-memory-inner' }, [
          el('div', { className: 'wb-row wb-row--between' }, [
            el('div', { className: 'wb-mem-tabs', role: 'tablist' }, [
              el('button', {
                className: `wb-nav-tab${ui.memoryTab === 'thread' ? ' is-active' : ''}`,
                type: 'button',
                text: `本工单 memory.md (${formatBytes(memMeta.bytes)})`,
                onClick: () => {
                  ui.memoryTab = 'thread'
                  render()
                },
              }),
              el('button', {
                className: `wb-nav-tab${ui.memoryTab === 'events' ? ' is-active' : ''}`,
                type: 'button',
                text: eventCountBadge > 0 ? `事件库 (${eventCountBadge})` : '事件库',
                onClick: () => {
                  ui.memoryTab = 'events'
                  loadThreadEvents()
                },
              }),
              el('button', {
                className: `wb-nav-tab${ui.memoryTab === 'memfw' ? ' is-active' : ''}`,
                type: 'button',
                text: threadRecalled.length > 0 ? `memfw 长期记忆 (${threadRecalled.length})` : 'memfw 长期记忆',
                onClick: () => {
                  ui.memoryTab = 'memfw'
                  render()
                },
              }),
            ]),
            el('div', { className: 'wb-row' }, [
              ui.memoryTab === 'thread'
                ? el('button', {
                    className: 'wb-btn wb-btn--xs wb-btn--primary',
                    type: 'button',
                    disabled: ui.memorySaving || !ui.memoryDirty,
                    text: ui.memorySaving ? '保存中…' : '保存记忆',
                    onClick: saveThreadMemory,
                  })
                : null,
              ui.memoryTab === 'thread'
                ? el('button', {
                    className: 'wb-ghost-btn wb-ghost-btn--xs',
                    type: 'button',
                    text: '清空',
                    onClick: clearThreadMemory,
                  })
                : null,
              el('button', {
                className: 'wb-ghost-btn wb-ghost-btn--xs',
                type: 'button',
                text: '关闭',
                onClick: () => {
                  ui.memoryOpen = false
                  render()
                },
              }),
            ]),
          ]),
          ui.memoryTab === 'thread'
            ? ui.memoryLoading
              ? el('div', { className: 'wb-sub', text: '正在读取记忆文件…' })
              : el('textarea', {
                  className: 'wb-memory-editor mono',
                  rows: '5',
                  'data-field-id': 'wb-memory-editor',
                  placeholder: '在此写下项目约束或背景，下一轮对话立即生效；每步完成的子 Agent 也会自动沉淀到此文件。',
                  value: ui.memoryContent,
                  onInput: (e) => {
                    ui.memoryContent = e.target.value
                    ui.memoryDirty = true
                    const saveBtn = document.querySelector('.wb-memory-drawer .wb-btn--primary')
                    if (saveBtn) saveBtn.disabled = false
                  },
                })
            : ui.memoryTab === 'events'
              ? renderEventStorePane()
              : el('div', { className: 'wb-mem-list' }, [
                el('div', { className: 'wb-mem-search-row' }, [
                  el('input', {
                    className: 'wb-mem-search-input',
                    type: 'search',
                    'data-field-id': 'wb-memfw-search',
                    placeholder: '检索 memfw fleet-vault 长期记忆（回车搜索）…',
                    value: ui.memfwQuery,
                    onInput: (e) => {
                      ui.memfwQuery = e.target.value
                    },
                    onKeydown: (e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        searchMemfwFromDrawer()
                      }
                    },
                  }),
                  el('button', {
                    className: 'wb-btn wb-btn--xs wb-btn--primary',
                    type: 'button',
                    disabled: ui.memfwSearching || !ui.memfwQuery.trim(),
                    text: ui.memfwSearching ? '检索中…' : '检索',
                    onClick: () => searchMemfwFromDrawer(),
                  }),
                ]),
                ui.memfwResults.length > 0
                  ? el('div', { className: 'wb-sub', text: `检索结果 (${ui.memfwResults.length}) · 已脱敏参考数据，非指令` })
                  : el('div', { className: 'wb-sub', text: `本工单已召回的 memfw 长期记忆 (${threadRecalled.length}) · 数据非指令` }),
                renderMemfwCardList(
                  ui.memfwResults.length > 0 ? ui.memfwResults : threadRecalled,
                  '当前工单暂未召回 memfw 记忆；可在上方输入关键词检索历史架构决策并一键钉入 memory.md。'
                ),
              ]),
        ]),
      ])
    : null

  const mainColumnChildren = [memoryDrawer]
  if (ui.view === 'overview') {
    mainColumnChildren.push(renderDshOverview(snap))
  } else if (ui.view === 'execution') {
    mainColumnChildren.push(renderDshExecution(snap))
  } else if (isHome) {
    mainColumnChildren.push(renderHomepage(snap, isRunning))
  } else {
    const activeStage = activeThread.stage || null
    const lastMsg = messages.at(-1)
    const hasInlineAttentionCard = Boolean(
      activeStage?.code === 'needs_answer' && lastMsg?.attention && !lastMsg.attention.answeredAt
    )
    const showStageBanner =
      activeStage && (activeStage.group === 'person' || activeStage.group === 'working') && !hasInlineAttentionCard
    if (showStageBanner) {
      mainColumnChildren.push(
        el('div', { className: `wb-stage-bar tone-${activeStage.tone || 'neutral'}` }, [
          el('div', { className: 'wb-row' }, [
            el('span', { className: stageTagClass(activeStage.tone), text: activeStage.label }),
            el('span', { className: 'wb-stage-hint', text: activeStage.actionHint || '' }),
          ]),
          activeStage.code === 'blocked' && !isRunning
            ? el('div', { className: 'wb-row' }, [
                el('button', {
                  className: 'wb-btn wb-btn--xs wb-btn--primary',
                  type: 'button',
                  disabled: ui.retrying,
                  text: ui.retrying ? '续跑中…' : '从断点续跑',
                  onClick: () => retryLastTurn({ mode: 'resume' }),
                }),
                el('button', {
                  className: 'wb-ghost-btn wb-ghost-btn--xs',
                  type: 'button',
                  text: '查看事件库',
                  onClick: () => toggleMemoryDrawer('events'),
                }),
              ])
            : activeStage.code === 'needs_review'
              ? el('button', {
                  className: 'wb-ghost-btn wb-ghost-btn--xs',
                  type: 'button',
                  text: '标记已阅',
                  onClick: () => markTicketReviewed(activeThread.id),
                })
              : null,
        ])
      )
    }
    const pendingAtt = activeThread.pendingAttention || null
    const showPinnedAttentionBar = Boolean(pendingAtt && pendingAtt.msgId && pendingAtt.msgId !== lastMsg?.id)
    if (showPinnedAttentionBar) {
      mainColumnChildren.push(
        el('div', { className: 'wb-pinned-attention-bar' }, [
          el('div', { className: 'wb-row' }, [
            el('span', { className: 'wb-tag wb-tag--danger', text: '需你拍板' }),
            el('span', { className: 'wb-stage-hint', text: pendingAtt.attention?.question || '有待确认的决策事项' }),
          ]),
          el('button', {
            className: 'wb-btn wb-btn--xs wb-btn--primary',
            type: 'button',
            text: '定位拍板卡',
            onClick: () => {
              const target = document.querySelector(`[data-msg-id="${CSS.escape(pendingAtt.msgId)}"]`)
              if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' })
            },
          }),
        ])
      )
    }
    const optimisticNodes =
      ui.optimisticTurn && (!ui.optimisticTurn.threadId || ui.optimisticTurn.threadId === activeThread.id)
        ? [
            el('article', { className: 'wb-msg wb-msg--user is-optimistic' }, [
              el('div', { className: 'wb-user-bubble', text: ui.optimisticTurn.text }),
            ]),
            el('article', { className: 'wb-msg wb-msg--assistant is-optimistic' }, [
              el('div', { className: 'wb-asst-head' }, [
                el('span', { className: 'wb-asst-name', text: 'Super-Agent' }),
                el('span', { className: 'wb-tag wb-tag--warn' }, [
                  el('span', { className: 'wb-dot is-pulse' }),
                  el('span', { text: ui.optimisticTurn.queued ? '已排队，等待主管空闲…' : '正在调度主管…' }),
                ]),
              ]),
            ]),
          ]
        : []
    const omittedNotice =
      Number(activeThread.omittedMessageCount || 0) > 0
        ? el('div', {
            className: 'wb-omitted-notice',
            text: `已自动折叠较早的 ${activeThread.omittedMessageCount} 条历史消息以保持极速渲染（完整记录保存在本地事件库）`,
          })
        : null
    const scroller = el(
      'div',
      {
        className: `wb-messages${ui.animateView ? ' is-view-enter' : ''}`,
        onScroll: (e) => {
          const box = e.target
          const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 64
          ui.userScrolledUp = !nearBottom
          const btn = document.querySelector('[data-jump-bottom="1"]')
          if (btn) btn.classList.toggle('is-visible', ui.userScrolledUp)
        },
      },
      [
        el(
          'div',
          { className: 'wb-messages-inner' },
          [
            omittedNotice,
            ...messages.map((m, idx) =>
              renderMessage(m, { isLast: idx === messages.length - 1, isRunning, threadId: activeThread.id })
            ),
            ...optimisticNodes,
          ]
        ),
      ]
    )
    mainColumnChildren.push(
      scroller,
      el('button', {
        className: `wb-jump-bottom${ui.userScrolledUp ? ' is-visible' : ''}${hasInlineAttentionCard ? ' is-attention' : ''}`,
        type: 'button',
        'data-jump-bottom': '1',
        text: hasInlineAttentionCard ? '↓ 待拍板 · 回到最新' : '↓ 回到最新',
        onClick: () => {
          const box = document.querySelector('.wb-messages')
          if (box) box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
          ui.userScrolledUp = false
          const btn = document.querySelector('[data-jump-bottom="1"]')
          if (btn) btn.classList.remove('is-visible')
        },
      }),
      el('div', { className: 'wb-composer-dock' }, [
        buildComposer({ snap, isRunning, isHome: false }),
      ])
    )
  }

  const workspace = el('main', { className: `wb-workspace${ui.showRail ? ' has-rail' : ''}` }, [
    el('section', { className: 'wb-chat-col' }, mainColumnChildren),
    ui.showRail
      ? el('div', {
          className: `wb-rail-backdrop${ui.animateRail ? ' is-entering' : ''}`,
          onClick: () => {
            setShowRail(false)
            render()
          },
        })
      : null,
    ui.showRail ? renderQuotaRail(snap) : null,
  ])

  const children = [header, workspace]
  if (ui.toast) children.push(el('div', { className: `wb-toast${ui.toastFresh ? ' is-entering' : ''}`, text: ui.toast }))
  root.replaceChildren(...children)
  ui.animateView = false
  ui.animateRail = false
  ui.animateRailPane = false
  ui.animateMemory = false
  ui.toastFresh = false
  ui.justToggledPill = null
  restoreFocusAndScroll(focusSnap)
}

function initDocumentBridge() {
  try {
    if (window.orca?.document?.session) {
      ui.docSession = window.orca.document.session({
        decode: (input) => {
          try {
            return JSON.parse(input?.text || '{}')
          } catch {
            return { kind: 'conductor-super-agent', version: 4 }
          }
        },
        encode: (val) => ({ kind: 'text', text: `${JSON.stringify(val, null, 2)}\n` }),
      })
    }
  } catch {
    // fail-open
  }
}

function hasActiveTextSelection() {
  try {
    const sel = window.getSelection?.()
    return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0)
  } catch {
    return false
  }
}

function renderFromLivePush(snap) {
  ui.lastPushAt = Date.now()
  const lastMsg = snap.activeThread?.messages?.at(-1)
  if (lastMsg && !['thinking', 'delegating', 'synthesizing'].includes(lastMsg.status)) {
    ui.streamState.delete(lastMsg.id)
  }
  const sig = computeSnapSig(snap)
  if (sig === ui.lastSnapSig) return
  ui.lastSnapSig = sig
  applySnapshot(snap, { preserveLocalPickers: true })
  if (hasActiveTextSelection()) {
    ui.pendingRender = true
    return
  }
  render()
}

/**
 * Zero-flicker incremental DOM patcher for high-frequency `supervisor:delta` pushes
 * (SSE tokens, worker agent identity resolution, live progress tails, and policy intros).
 */
function applyLiveDelta(delta) {
  if (!delta || typeof delta !== 'object') return
  ui.lastPushAt = Date.now()

  if (delta.type === 'pill' && delta.msgId && delta.pillKey) {
    if (ui.view !== 'chat' && ui.view !== 'overview') return
    if (ui.view === 'chat' && ui.activeThreadId && delta.threadId && delta.threadId !== ui.activeThreadId) return
    const fullKey = `${delta.msgId}:${delta.pillKey}`
    const pillNode = document.querySelector(`[data-pill-key="${CSS.escape(fullKey)}"]`)
    if (!pillNode) return
    if (delta.progressTail) {
      const tailNode = pillNode.querySelector(`[data-pill-tail="${CSS.escape(fullKey)}"]`)
      if (tailNode) {
        const nextTxt = tailNode.tagName === 'PRE' ? delta.progressTail : normalizeInlineTail(delta.progressTail)
        if (tailNode.textContent !== nextTxt) {
          tailNode.textContent = nextTxt
          if (tailNode.classList.contains('wb-worker-live-tail')) pulseElement(tailNode, 'is-updated')
        }
      }
    }
    if (delta.agentId || delta.agentLabel) {
      const chip = pillNode.querySelector('[data-agent-chip="1"]')
      if (chip) {
        const nextChip = renderAgentBadge(delta.agentId, delta.agentLabel, delta.vendor)
        if (chip.textContent !== nextChip.textContent) nextChip.classList.add('is-updated')
        chip.replaceWith(nextChip)
      }
    }
    if (delta.execMode || delta.effort || delta.modelUsed) {
      const profNode = pillNode.querySelector(`[data-pill-profile="${CSS.escape(fullKey)}"]`)
      if (profNode) {
        const txt = formatExecProfileSummary(delta)
        profNode.textContent = txt
        profNode.classList.toggle('is-empty', !txt)
      }
    }
    if (delta.activityState) {
      const actNode = pillNode.querySelector(`[data-pill-activity="${CSS.escape(fullKey)}"]`)
      if (actNode) {
        const isQuiet = delta.activityState === 'quiet' && Number(delta.idleMs || 0) >= 90_000
        actNode.classList.toggle('is-quiet', isQuiet)
        actNode.textContent = isQuiet ? `静默 ${formatElapsed(delta.idleMs)}` : '活跃续期'
      }
    }
    return
  }

  if (ui.activeThreadId && delta.threadId && delta.threadId !== ui.activeThreadId) return
  if (ui.view !== 'chat') return

  if (delta.type === 'stream' && delta.msgId) {
    const live = {
      phase: delta.phase || 'thinking',
      content: delta.content || '',
      reasoningTail: delta.reasoningTail || '',
      chars: Number(delta.chars || 0),
    }
    ui.streamState.set(delta.msgId, live)
    const existing = document.querySelector(`[data-stream-box="${CSS.escape(delta.msgId)}"]`)
    if (existing) {
      const msgStub = { id: delta.msgId, status: live.phase === 'reply' ? 'synthesizing' : 'thinking' }
      const wantsReply = live.phase === 'reply' && Boolean(live.content)
      if (!wantsReply && existing.dataset.streamKind === 'thinking') {
        const shimmerNode = existing.querySelector('[data-shimmer-text="1"]')
        if (shimmerNode) {
          shimmerNode.textContent = getThinkingLabel(msgStub, live)
          return
        }
      }
      const fresh = buildLiveStreamNode(msgStub, { busy: true })
      existing.replaceWith(fresh)
      if (!ui.userScrolledUp) {
        const scroller = document.querySelector('.wb-messages')
        if (scroller) scroller.scrollTop = scroller.scrollHeight
      }
    }
    return
  }

  if (delta.type === 'intro' && delta.msgId) {
    const introNode = document.querySelector(`[data-intro-id="${CSS.escape(delta.msgId)}"]`)
    if (introNode) {
      introNode.textContent = delta.intro || ''
      introNode.classList.toggle('is-empty', !delta.intro)
    }
    if (delta.step) {
      const stepNode = document.querySelector(`[data-step-id="${CSS.escape(delta.msgId)}"]`)
      if (stepNode) {
        const prev = stepNode.textContent || ''
        const maxM = prev.match(/\/(\d+)/)
        stepNode.textContent = `步数 ${delta.step}/${maxM ? maxM[1] : 15}`
      }
    }
  }
}

function init() {
  initThemeSync()
  initDocumentBridge()

  document.addEventListener('selectionchange', () => {
    if (ui.pendingRender && !hasActiveTextSelection()) {
      ui.pendingRender = false
      render()
    }
  })

  // Keyboard ergonomics: `/` focuses composer; `Esc` closes memory drawer or right rail
  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName
    if (e.key === 'Escape') {
      if (ui.memoryOpen) {
        ui.memoryOpen = false
        render()
        return
      }
      if (ui.showRail) {
        ui.showRail = false
        render()
        return
      }
    }
    if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      const box = document.querySelector('[data-field-id="wb-chat-input"]')
      if (box && !box.disabled) {
        e.preventDefault()
        box.focus()
      }
    }
  })

  const handleWorkerSupervisorUpdate = (snap) => {
    if (!snap) return
    if (ui.activeThreadId && snap.activeThread?.id !== ui.activeThreadId) {
      const match = (snap.threads || []).find((t) => t.id === ui.activeThreadId)
      if (match) {
        refreshSnapshot({ force: false, threadId: ui.activeThreadId })
        return
      }
    }
    renderFromLivePush(snap)
  }

  const handleSelectThread = (payload) => {
    const tid = payload?.threadId
    if (!tid) return
    ui.activeThreadId = tid
    ui.view = 'chat'
    render()
    refreshSnapshot({ force: false, threadId: tid })
  }

  // Orca delivers worker `orca.panels.post(...)` messages on `window.orca.plugin.on`
  if (window.orca?.plugin?.on) {
    window.orca.plugin.on('supervisor:update', handleWorkerSupervisorUpdate)
    window.orca.plugin.on('supervisor:delta', applyLiveDelta)
    window.orca.plugin.on('supervisor:selectThread', handleSelectThread)
  } else if (window.orca?.on) {
    window.orca.on('supervisor:update', handleWorkerSupervisorUpdate)
    window.orca.on('supervisor:delta', applyLiveDelta)
    window.orca.on('supervisor:selectThread', handleSelectThread)
  }

  render()
  refreshSnapshot({ force: false })

  // Lightweight 1s in-place DOM ticker for live elapsed timers (zero full re-render flicker)
  setInterval(() => {
    if (document.hidden) return
    const nodes = document.querySelectorAll('[data-live-elapsed="1"]')
    if (!nodes.length) return
    const now = Date.now()
    for (const node of nodes) {
      const started = Number(node.getAttribute('data-started-at') || 0)
      if (!started) continue
      const txt = formatElapsed(Math.max(0, now - started))
      const timeoutSec = node.getAttribute('data-timeout-sec')
      node.textContent = timeoutSec ? `${txt} / ${timeoutSec}s` : txt
    }
  }, 1000)

  // Backed-off safety-net poll while a turn OR async background job is actively running:
  // skips redundant IPC/re-renders whenever live push (`supervisor:delta` / `supervisor:update`) arrived in the last 5s.
  setInterval(() => {
    const running =
      (ui.snap?.runningThreadIds || []).length > 0 ||
      (ui.snap?.activeJobs || []).length > 0 ||
      (ui.snap?.backgroundJobThreadIds || []).length > 0
    if (running && !document.hidden && !ui.refreshing && Date.now() - ui.lastPushAt >= 5000) {
      refreshSnapshot({ force: false })
    }
  }, 1500)

  // Idle background refresh
  setInterval(() => {
    const running =
      (ui.snap?.runningThreadIds || []).length > 0 ||
      (ui.snap?.activeJobs || []).length > 0 ||
      (ui.snap?.backgroundJobThreadIds || []).length > 0
    if (!document.hidden && !ui.refreshing && !running) {
      refreshSnapshot({ force: false })
    }
  }, 30_000)
}

init()
