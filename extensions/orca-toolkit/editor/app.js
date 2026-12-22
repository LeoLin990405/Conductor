// Orca Center-Pane Visual Memory Hub (.memhub Custom Editor)
// Communicates directly with local.agent-toolkit worker via window.orca.plugin.request

const CAT_COLORS = {
  curated: 'var(--primary)',
  project: 'var(--cat-project)',
  reference: 'var(--cat-reference)',
  feedback: 'var(--cat-feedback)',
  decision: 'var(--cat-decision)',
  user: 'var(--cat-user)',
  change: 'var(--cat-change)',
  other: 'var(--muted)'
}

const CAT_LABELS = {
  curated: '核心记忆',
  project: '项目',
  reference: '技术参考',
  feedback: '规范纠偏',
  decision: '故障决策',
  user: '个人偏好',
  change: '变更日志',
  other: '其他'
}

const AGENT_COLORS = {
  codex: 'var(--ag-codex)',
  antigravity: 'var(--ag-antigravity)',
  claude: 'var(--ag-claude)',
  opencode: 'var(--ag-opencode)',
  grok: 'var(--ag-grok)',
  gemini: 'var(--ag-gemini)',
  dsh: 'var(--ag-dsh)',
  deepseek: 'var(--ag-dsh)',
  cursor: 'var(--cat-feedback)',
  stepfun: 'var(--cat-feedback)',
  step: 'var(--cat-feedback)',
  kimi: 'var(--ag-opencode)',
  zcode: 'var(--ag-dsh)',
  'qwen-code': 'var(--cat-reference)',
  'mimo-code': 'var(--cat-decision)',
  'minimax-code': 'var(--cat-user)'
}

const AGENT_LABELS = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude',
  opencode: 'OpenCode',
  grok: 'Grok',
  gemini: 'Gemini',
  dsh: 'DeepSeek',
  deepseek: 'DeepSeek',
  cursor: 'Cursor',
  'qwen-code': 'Qwen',
  'mimo-code': 'MiMo',
  'minimax-code': 'MiniMax',
  zcode: 'ZCode',
  kimi: 'Kimi',
  stepfun: '阶跃',
  step: '阶跃',
  typeless: '语音输入'
}

function agentColor(app) {
  return AGENT_COLORS[String(app || '').toLowerCase()] || 'var(--ag-other)'
}

function agentLabel(app) {
  const k = String(app || 'agent').toLowerCase()
  return AGENT_LABELS[k] || app || 'Agent'
}

const ui = {
  loading: true,
  refreshing: false,
  tab: 'projects', // 'projects' | 'knowledge' | 'candidates' | 'topics'
  overview: null,
  catalog: null,
  candidates: null,
  projectHub: null,
  // Non-dev Topics state (consolidated here from sidebar)
  topicLib: null,
  loadingTopics: false,
  runningTopicArchive: false,
  topicBucket: 'all', // 'all' | 'study' | 'research' | 'personal' | 'noise'
  topicQuery: '',
  selectedTopicId: null,
  // Project Attribution state
  selectedProjectId: null,
  projAgentFilter: 'all',
  projQuery: '',
  mountingProjId: null,
  dispatchingProjId: null,
  triagingProj: false,
  triagePlan: null,
  applyingTriage: false,
  // Knowledge Explorer state
  category: 'curated',
  query: '',
  loadingCatalog: false,
  selectedMemId: null,
  memDetails: {}, // id -> item
  loadingMemId: null,
  dispatchingMemId: null,
  // Candidate Review state
  candFilter: 'all', // 'all' | 'remember' | 'imports'
  candQuery: '',
  selectedCandId: null,
  selectedCandIds: new Set(),
  candBodies: {}, // id -> { body, outer, source }
  loadingCandId: null,
  decidingCandId: null,
  batchDecidingCand: false,
  batchCandReason: '',
  candReasons: {}, // id -> string
  toast: null,
  toastTimer: null
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue
    if (k === 'className') node.className = v
    else if (k === 'text') node.textContent = String(v)
    else if (k === 'style') node.setAttribute('style', v)
    else if (k === 'value') node.value = String(v)
    else if (k === 'disabled' || k === 'checked') node[k] = Boolean(v)
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
    else node.setAttribute(k, String(v))
  }
  const arr = Array.isArray(children) ? children : [children]
  for (const c of arr) {
    if (c === null || c === undefined || c === false) continue
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c)
  }
  return node
}

function showToast(msg) {
  ui.toast = msg
  if (ui.toastTimer) clearTimeout(ui.toastTimer)
  ui.toastTimer = setTimeout(() => {
    ui.toast = null
    render()
  }, 3200)
  render()
}

async function copyText(text, label = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text)
    showToast(label)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
    showToast(label)
  }
}

function fmtDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10)
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function fmtBytes(n) {
  const b = Number(n || 0)
  if (b < 1024) return `${b} B`
  return `${(b / 1024).toFixed(1)} KB`
}

function syncTheme() {
  const apply = () => {
    const html = document.documentElement
    const cs = window.orca?.theme?.colorScheme
    let mode
    if (cs === 'light' || cs === 'dark') {
      mode = cs
    } else if (html.classList.contains('dark')) {
      mode = 'dark'
    } else if (html.classList.contains('light')) {
      mode = 'light'
    } else {
      const existing = html.getAttribute('data-theme')
      if (existing === 'light' || existing === 'dark') {
        mode = existing
      } else {
        mode = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
      }
    }
    if (html.getAttribute('data-theme') !== mode) {
      html.setAttribute('data-theme', mode)
    }
  }
  apply()
  window.orca?.on?.('theme', apply)
  new MutationObserver(apply).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class']
  })
}

async function rpc(method, params = {}, timeoutMs = 15_000) {
  return window.orca.plugin.request(method, params, { timeoutMs })
}

function ensureInitialSelections() {
  const projs = ui.projectHub?.projects || []
  if (projs.length > 0 && !projs.some((p) => p.id === ui.selectedProjectId)) {
    const first = projs.find((p) => p.id !== 'unassigned' && p.id !== '__archived__' && p.sessionCount > 0) || projs[0]
    ui.selectedProjectId = first?.id || null
  }
  const memItems = ui.catalog?.items || []
  if (memItems.length > 0 && !memItems.some((m) => m.id === ui.selectedMemId)) {
    selectMemory(memItems[0].id)
  }
  const candItems = getFilteredCandidates()
  if (candItems.length > 0 && !candItems.some((c) => c.id === ui.selectedCandId)) {
    ui.selectedCandId = candItems[0].id
    if (ui.tab === 'candidates') loadCandidateBody(candItems[0].id)
  }
}

async function loadHubSnapshot(refresh = false) {
  if (refresh) ui.refreshing = true
  render()
  try {
    const snap = await rpc('memory.hubSnapshot', { refresh }, 25_000)
    if (snap) {
      if (snap.overview) ui.overview = snap.overview
      if (snap.catalog && (!ui.query && ui.category === 'curated')) ui.catalog = snap.catalog
      if (snap.candidates) ui.candidates = snap.candidates
      if (snap.projectHub) ui.projectHub = snap.projectHub
    }
    if (!ui.projectHub) {
      rpc('projects.snapshot', { limit: 150 }, 20_000)
        .then((hub) => {
          if (hub) {
            ui.projectHub = hub
            ensureInitialSelections()
            render()
          }
        })
        .catch(() => {})
    }
    if (!ui.catalog) {
      await loadCatalog()
    } else {
      ensureInitialSelections()
    }
  } catch (err) {
    showToast(`加载记忆全景失败：${err?.message || err}`)
  } finally {
    ui.loading = false
    ui.refreshing = false
    render()
  }
}

async function assignHubSessionProject(sessionKey, projectId) {
  try {
    const res = await rpc('projects.assign', { sessionKey, projectId }, 15_000)
    if (res?.snapshot) ui.projectHub = res.snapshot
    showToast(projectId === 'unassigned' ? '已移至「无项目 · 纯对话」' : projectId === '__archived__' ? '已归档' : '已更新所属项目')
    render()
  } catch (err) {
    showToast(`调整归属失败：${err?.message || err}`)
  }
}

async function mountHubProjectToSidebar(project) {
  if (!project || ui.mountingProjId) return
  ui.mountingProjId = project.id
  render()
  try {
    const res = await rpc('projects.mountSidebar', { project, sessions: project.sessions || [] }, 25_000)
    if (res?.snapshot) ui.projectHub = res.snapshot
    if (res?.ok) {
      showToast(`已挂载「${project.name}」到 Orca 左侧项目栏`)
    } else {
      showToast(`挂载失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`挂载异常：${err?.message || err}`)
  } finally {
    ui.mountingProjId = null
    render()
  }
}

async function dispatchHubProjectToSuperAgent(project, singleSession = null) {
  if (!project || ui.dispatchingProjId) return
  const targets = singleSession ? [singleSession] : (project.sessions || []).slice(0, 4)
  if (targets.length === 0) return
  ui.dispatchingProjId = singleSession ? singleSession.key : project.id
  render()
  try {
    const bundle = await rpc('projects.bundle', { projectName: project.name, sessions: targets }, 25_000)
    if (bundle?.ok && bundle.text) {
      const sent = await rpc('memory.handoffToConductor', {
        sessionId: singleSession ? `${singleSession.app}:${singleSession.sessionId.slice(0, 10)}` : `项目:${project.name}`,
        text: bundle.text
      }, 25_000)
      if (sent?.ok) {
        showToast(`已将脱敏上下文送入 Conductor Super-Agent`)
      } else {
        showToast(`派发失败：${sent?.error || '未知错误'}`)
      }
    } else {
      showToast(`构建上下文失败：${bundle?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`派发异常：${err?.message || err}`)
  } finally {
    ui.dispatchingProjId = null
    render()
  }
}

async function runHubAiTriage() {
  if (ui.triagingProj) return
  ui.triagingProj = true
  render()
  try {
    const res = await rpc('projects.triage', { limit: 150 }, 35_000)
    if (res?.ok) {
      ui.triagePlan = { source: res.source || 'heuristic', suggestions: res.suggestions || [] }
      showToast(res.suggestions?.length ? `已生成 ${res.suggestions.length} 条归类建议` : '当前暂无待归类建议')
    } else {
      showToast(`AI 归类失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`AI 归类异常：${err?.message || err}`)
  } finally {
    ui.triagingProj = false
    render()
  }
}

async function applyHubAiTriage() {
  if (!ui.triagePlan || ui.applyingTriage) return
  const picked = (ui.triagePlan.suggestions || []).filter((x) => x.selected && x.action !== 'keep')
  if (picked.length === 0) return
  ui.applyingTriage = true
  render()
  try {
    const res = await rpc('projects.applyTriage', { items: picked }, 20_000)
    if (res?.snapshot) ui.projectHub = res.snapshot
    ui.triagePlan = null
    showToast(`已归入项目 ${res?.assigned || 0} 条 · 归档 ${res?.archived || 0} 条`)
  } catch (err) {
    showToast(`应用建议失败：${err?.message || err}`)
  } finally {
    ui.applyingTriage = false
    render()
  }
}

async function loadCatalog() {
  ui.loadingCatalog = true
  render()
  try {
    const res = await rpc('memory.catalog', {
      category: ui.category,
      query: ui.query,
      limit: 100
    }, 15_000)
    if (res?.ok) {
      ui.catalog = res
      const items = res.items || []
      if (items.length > 0) {
        if (!items.some((x) => x.id === ui.selectedMemId)) {
          selectMemory(items[0].id)
        }
      } else {
        ui.selectedMemId = null
      }
    } else if (res?.error) {
      showToast(res.error)
    }
  } catch (err) {
    showToast(`查询记忆目录失败：${err?.message || err}`)
  } finally {
    ui.loadingCatalog = false
    render()
  }
}

async function selectMemory(id) {
  if (!id) return
  ui.selectedMemId = id
  if (ui.memDetails[id]) {
    render()
    return
  }
  ui.loadingMemId = id
  render()
  try {
    const res = await rpc('memory.item', { id }, 12_000)
    if (res?.ok && res.item) {
      ui.memDetails[id] = res.item
    } else {
      ui.memDetails[id] = { id, title: id, body: res?.error || '读取失败' }
    }
  } catch (err) {
    ui.memDetails[id] = { id, title: id, body: `读取异常：${err?.message || err}` }
  } finally {
    if (ui.loadingMemId === id) ui.loadingMemId = null
    render()
  }
}

async function dispatchMemoryToSuperAgent(item) {
  if (!item || ui.dispatchingMemId) return
  ui.dispatchingMemId = item.id
  render()
  try {
    const payload = `# ${item.title}\n\n${item.body || item.summary || ''}`.trim()
    const res = await rpc('memory.handoffToConductor', {
      sessionId: `mem:${item.id.slice(0, 10)}`,
      text: payload
    }, 25_000)
    if (res?.ok) {
      showToast('已将脱敏记忆送入 Conductor Super-Agent')
    } else {
      showToast(`派发失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`派发异常：${err?.message || err}`)
  } finally {
    ui.dispatchingMemId = null
    render()
  }
}

function getFilteredCandidates() {
  const items = ui.candidates?.items || []
  const q = ui.candQuery.trim().toLowerCase()
  return items.filter((c) => {
    if (ui.candFilter === 'remember' && c.source !== 'remember') return false
    if (ui.candFilter === 'imports' && !String(c.source || '').startsWith('imports')) return false
    if (q) {
      const hay = `${c.title || ''} ${c.source || ''} ${c.type || ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

async function loadCandidateBody(id) {
  if (!id) return
  ui.selectedCandId = id
  if (ui.candBodies[id]) {
    render()
    return
  }
  ui.loadingCandId = id
  render()
  try {
    const res = await rpc('candidates.show', { id }, 20_000)
    if (res?.ok) {
      ui.candBodies[id] = res
    } else {
      ui.candBodies[id] = { body: `读取失败：${res?.error || '未知错误'}` }
    }
  } catch (err) {
    ui.candBodies[id] = { body: `读取异常：${err?.message || err}` }
  } finally {
    if (ui.loadingCandId === id) ui.loadingCandId = null
    render()
  }
}

async function decideCandidate(id, decision, { overrideTombstone = false } = {}) {
  if (!id || ui.decidingCandId || ui.batchDecidingCand) return
  ui.decidingCandId = id
  render()
  try {
    const reason = (ui.candReasons[id] || '').trim()
    const res = await rpc('candidates.decide', { id, decision, reason, overrideTombstone }, 30_000)
    if (res?.ok) {
      ui.selectedCandIds.delete(id)
      delete ui.candBodies[id]
      delete ui.candReasons[id]
      if (res.list) ui.candidates = res.list
      const nextList = getFilteredCandidates()
      ui.selectedCandId = nextList[0]?.id || null
      if (ui.selectedCandId) loadCandidateBody(ui.selectedCandId)
      showToast(decision === 'approve' ? '已写入远端权威库并触发本机同步' : '已拒绝该候选并同步权威库')
    } else {
      if (res?.tombstoned && ui.candBodies[id]) {
        ui.candBodies[id].tombstoned = true
      }
      showToast(`提交失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`提交异常：${err?.message || err}`)
  } finally {
    ui.decidingCandId = null
    render()
  }
}

async function decideCandidatesBatch(decision, { overrideTombstone = false } = {}) {
  if (ui.batchDecidingCand || ui.decidingCandId) return
  const filtered = getFilteredCandidates()
  const filteredSet = new Set(filtered.map((c) => c.id))
  const ids = Array.from(ui.selectedCandIds).filter((id) => filteredSet.has(id))
  if (ids.length === 0) {
    showToast('请先勾选至少 1 条待审候选')
    return
  }
  ui.batchDecidingCand = true
  render()
  try {
    const res = await rpc(
      'candidates.decideBatch',
      {
        ids,
        decision,
        reason: (ui.batchCandReason || '').trim(),
        overrideTombstone
      },
      90_000
    )
    for (const row of res?.results || []) {
      if (row?.ok && row?.id) {
        ui.selectedCandIds.delete(row.id)
        delete ui.candBodies[row.id]
        delete ui.candReasons[row.id]
      }
    }
    if (res?.list) ui.candidates = res.list
    const nextList = getFilteredCandidates()
    if (!nextList.some((x) => x.id === ui.selectedCandId)) {
      ui.selectedCandId = nextList[0]?.id || null
      if (ui.selectedCandId) loadCandidateBody(ui.selectedCandId)
    }
    if (res?.succeeded > 0) {
      const verb = decision === 'approve' ? '批量同意入库' : '批量拒绝'
      const parts = [`${verb} ${res.succeeded}/${res.total} 项`]
      if (res.tombstonedCount > 0) parts.push(`墓碑拦截 ${res.tombstonedCount} 项`)
      else if (res.failed > 0) parts.push(`失败 ${res.failed} 项`)
      showToast(parts.join(' · '))
    } else {
      showToast(`批量提交失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`批量提交异常：${err?.message || err}`)
  } finally {
    ui.batchDecidingCand = false
    render()
  }
}

function renderFunnelStrip() {
  const ov = ui.overview
  const oi = ov?.orcaIndex
  const cs = ov?.convStatus
  const ms = ov?.memfwStatus
  const candStats = ui.candidates?.stats

  // Stage 1: Orca live sessions across agents
  const agentEntries = Object.entries(oi?.sessionsByAgent || {}).sort((a, b) => b[1] - a[1])
  const totalSessions = agentEntries.reduce((s, [, v]) => s + Number(v || 0), 0)
  const topAgents = agentEntries.slice(0, 4)
  const agentColors = ['var(--primary)', 'var(--ok)', 'var(--cat-feedback)', 'var(--warn)']

  // Stage 2: Pipeline summary & episodes
  const sDone = cs?.jobs?.['session_summary:done'] || 0
  const sPend = cs?.jobs?.['session_summary:pending'] || 0
  const sFail = cs?.jobs?.['session_summary:failed'] || 0
  const sTot = sDone + sPend + sFail
  const sPct = sTot > 0 ? Math.round((sDone / sTot) * 100) : 0
  const eDone = cs?.episodes?.done || 0
  const ePend = cs?.episodes?.pending || 0
  const eTot = eDone + ePend
  const ePct = eTot > 0 ? Math.round((eDone / eTot) * 100) : 0
  const s24 = Object.values(cs?.summaries_24h || {}).reduce((acc, v) => acc + (Number(v) || 0), 0)

  // Stage 3: Authoritative Pending Candidates
  const pendingTotal = candStats?.pendingTotal ?? ov?.pendingCounts?.total ?? 0
  const pendingRem = candStats?.pendingRemember ?? ov?.pendingCounts?.remember ?? 0
  const pendingImp = Math.max(0, pendingTotal - pendingRem)

  // Stage 4: Curated Long-Term Memories
  const curatedTotal = ui.catalog?.curatedTotal ?? ms?.memory_documents ?? 0
  const changeTotal = ui.catalog?.changeTotal ?? ms?.change_event_documents ?? 0
  const cats = (ui.catalog?.categories || []).filter((c) => !['curated', 'change'].includes(c.id) && c.count > 0)
  const catSum = cats.reduce((s, c) => s + c.count, 0) || 1

  return el('section', { className: 'funnel-grid' }, [
    // Stage 1
    el('div', {
      className: `stage-card${ui.tab === 'projects' ? ' is-selected' : ''}`,
      onClick: () => { ui.tab = 'projects'; render() }
    }, [
      el('div', { className: 'stage-top' }, [
        el('span', { className: 'stage-step' }, [el('span', { className: 'stage-num mono', text: '1' }), '跨 Agent 项目归因']),
        el('span', { className: 'pill mono', text: `${agentEntries.length || 0} Agents` })
      ]),
      el('div', { className: 'stage-metric-row' }, [
        el('span', { className: 'stage-val mono', text: totalSessions ? totalSessions.toLocaleString() : '—' }),
        el('span', { className: 'stage-sub mono', text: oi ? `${oi.messagesIndexed.toLocaleString()} 消息` : '索引就绪中' })
      ]),
      el('div', { className: 'mini-bar' }, topAgents.map(([, cnt], idx) =>
        el('div', {
          className: 'mini-seg',
          style: `width:${Math.max(4, (cnt / (totalSessions || 1)) * 100).toFixed(1)}%;background:${agentColors[idx % agentColors.length]}`
        })
      )),
      el('div', { className: 'stage-foot' }, [
        el('span', { className: 'stage-sub', text: topAgents.map(([k, v]) => `${k} ${v}`).join(' · ') || '等待索引' })
      ])
    ]),

    // Stage 2
    el('div', { className: 'stage-card', onClick: () => { ui.tab = 'knowledge'; render() } }, [
      el('div', { className: 'stage-top' }, [
        el('span', { className: 'stage-step' }, [el('span', { className: 'stage-num mono', text: '2' }), '摘要与情节流水线']),
        el('span', {
          className: `pill ${cs?.last_run?.status === 'ok' ? 'pill--ok' : 'pill--warn'}`,
          text: cs?.last_run?.status === 'ok' ? '运行正常' : '状态检查'
        })
      ]),
      el('div', { className: 'stage-metric-row' }, [
        el('span', { className: 'stage-val mono', text: sTot ? `${sPct}%` : '—' }),
        el('span', { className: 'stage-sub mono', text: `情节 ${ePct}% · 24h +${s24}` })
      ]),
      el('div', { className: 'mini-bar' }, [
        sDone > 0 ? el('div', { className: 'mini-seg', style: `width:${((sDone / (sTot || 1)) * 100).toFixed(1)}%;background:var(--ok)` }) : null,
        sPend > 0 ? el('div', { className: 'mini-seg', style: `width:${((sPend / (sTot || 1)) * 100).toFixed(1)}%;background:var(--warn)` }) : null,
        sFail > 0 ? el('div', { className: 'mini-seg', style: `width:${((sFail / (sTot || 1)) * 100).toFixed(1)}%;background:var(--err)` }) : null
      ]),
      el('div', { className: 'stage-foot mono' }, [
        el('span', { text: `完成 ${sDone.toLocaleString()} · 待跑 ${sPend}` }),
        el('span', { text: sFail > 0 ? `失败 ${sFail}` : '0 失败' })
      ])
    ]),

    // Stage 3
    el('div', {
      className: `stage-card${pendingTotal > 0 ? ' stage-card--attention' : ''}${ui.tab === 'candidates' ? ' is-selected' : ''}`,
      onClick: () => {
        ui.tab = 'candidates'
        const list = getFilteredCandidates()
        if (list.length > 0 && !ui.selectedCandId) loadCandidateBody(list[0].id)
        render()
      }
    }, [
      el('div', { className: 'stage-top' }, [
        el('span', { className: 'stage-step' }, [el('span', { className: 'stage-num mono', text: '3' }), '权威库待审候选']),
        el('span', {
          className: `pill ${pendingTotal > 0 ? 'pill--warn' : 'pill--ok'}`,
          text: pendingTotal > 0 ? '点击快审 →' : '已清空'
        })
      ]),
      el('div', { className: 'stage-metric-row' }, [
        el('span', { className: 'stage-val mono', text: String(pendingTotal) }),
        el('span', { className: 'stage-sub mono', text: `记住 ${pendingRem} · 导入 ${pendingImp}` })
      ]),
      el('div', { className: 'mini-bar' }, [
        el('div', {
          className: 'mini-seg',
          style: `width:${Math.min(100, pendingTotal > 0 ? Math.max(12, (pendingRem / Math.max(1, pendingTotal)) * 100) : 0).toFixed(1)}%;background:var(--warn)`
        }),
        pendingImp > 0
          ? el('div', {
              className: 'mini-seg',
              style: `width:${((pendingImp / Math.max(1, pendingTotal)) * 100).toFixed(1)}%;background:var(--cat-project)`
            })
          : null
      ]),
      el('div', { className: 'stage-foot mono' }, [
        el('span', { text: candStats ? `已通过 ${candStats.approved} · 已拒绝 ${candStats.rejected}` : '直连远端权威库' })
      ])
    ]),

    // Stage 4
    el('div', {
      className: `stage-card${ui.tab === 'knowledge' ? ' is-selected' : ''}`,
      onClick: () => { ui.tab = 'knowledge'; render() }
    }, [
      el('div', { className: 'stage-top' }, [
        el('span', { className: 'stage-step' }, [el('span', { className: 'stage-num mono', text: '4' }), '正式长期记忆']),
        el('span', { className: 'pill pill--ok', text: '强制脱敏' })
      ]),
      el('div', { className: 'stage-metric-row' }, [
        el('span', { className: 'stage-val mono', text: curatedTotal ? curatedTotal.toLocaleString() : '—' }),
        el('span', { className: 'stage-sub mono', text: `+ ${changeTotal.toLocaleString()} 变更日志` })
      ]),
      el('div', { className: 'mini-bar' }, cats.map((c) =>
        el('div', {
          className: 'mini-seg',
          title: `${c.label}: ${c.count}`,
          style: `width:${Math.max(2, (c.count / catSum) * 100).toFixed(1)}%;background:${CAT_COLORS[c.id] || 'var(--muted)'}`
        })
      )),
      el('div', { className: 'stage-foot' }, [
        el('span', {
          className: 'stage-sub',
          text: cats.slice(0, 4).map((c) => `${c.label} ${c.count}`).join(' · ') || 'fleet-vault'
        })
      ])
    ])
  ])
}

function renderAgentBadge(app, count = null) {
  return el('span', { className: 'agent-badge' }, [
    el('span', { className: 'agent-dot', style: `background:${agentColor(app)}` }),
    el('span', { text: agentLabel(app) }),
    count !== null ? el('span', { className: 'mono', style: 'opacity:0.75', text: String(count) }) : null
  ])
}

function renderProjectsAttributionView() {
  const hub = ui.projectHub
  if (!hub) {
    return [el('div', { className: 'toolbar-card' }, [
      el('div', { className: 'empty-box', text: '正在聚合全机 Agent 项目与对话归因（memfw × Orca × Codex）…' })
    ])]
  }

  const allProjects = hub.projects || []
  const realProjects = allProjects.filter((p) => p.id !== 'unassigned' && p.id !== '__archived__')
  const activeRealProjects = realProjects.filter((p) => p.sessionCount > 0)
  const emptyRealProjects = realProjects.filter((p) => p.sessionCount === 0)
  const standaloneProj = allProjects.find((p) => p.id === 'unassigned') || null
  const archivedProj = allProjects.find((p) => p.id === '__archived__') || null
  const activeProj = allProjects.find((p) => p.id === ui.selectedProjectId) || activeRealProjects[0] || standaloneProj || null

  const renderProjRow = (p) => {
    const breakdown = p.agentBreakdown || (p.agents || []).map((a) => ({ agent: a, count: 1, pct: 100 }))
    const isSelected = activeProj?.id === p.id
    return el('div', {
      className: `proj-row${isSelected ? ' is-selected' : ''}`,
      onClick: () => {
        ui.selectedProjectId = p.id
        ui.projAgentFilter = 'all'
        render()
      }
    }, [
      el('div', { className: 'proj-row-top' }, [
        el('div', { className: 'proj-name-wrap' }, [
          el('span', { className: 'proj-name', text: p.id === 'unassigned' ? '无项目 · 纯对话' : p.name }),
          p.inOrcaSidebar
            ? el('span', { className: 'pill pill--ok', style: 'padding:0 5px;font-size:10px', text: '左侧 ✓' })
            : p.autoDiscoveredFrom === 'codex'
              ? el('span', { className: 'pill pill--warn', style: 'padding:0 5px;font-size:10px', text: 'Codex 未挂' })
              : null
        ]),
        el('span', { className: 'mono', style: 'font-size:11px;color:var(--muted);flex-shrink:0', text: String(p.sessionCount) })
      ]),
      p.sessionCount > 0
        ? el('div', { className: 'mini-bar' }, breakdown.slice(0, 5).map((b) =>
            el('div', {
              className: 'mini-seg',
              title: `${agentLabel(b.agent)}: ${b.count} (${b.pct}%)`,
              style: `width:${Math.max(4, b.pct)}%;background:${agentColor(b.agent)}`
            })
          ))
        : null,
      breakdown.length > 0
        ? el('div', { className: 'proj-agents-inline' }, breakdown.slice(0, 4).map((b) =>
            el('span', { style: 'display:inline-flex;align-items:center;gap:3px' }, [
              el('span', { className: 'agent-dot', style: `background:${agentColor(b.agent)}` }),
              el('span', { text: `${agentLabel(b.agent)} ${b.count}` })
            ])
          ))
        : el('div', { className: 'proj-agents-inline', text: '暂无对话' })
    ])
  }

  const rail = el('div', { className: 'proj-rail' }, [
    el('div', { className: 'pane-head' }, [
      el('span', { text: `按项目归因 (${activeRealProjects.length} 活跃)` }),
      el('span', { className: 'mono', style: 'color:var(--muted);font-weight:400', text: `${hub.totalSessions} 会话` })
    ]),
    el('div', { className: 'proj-rail-scroll', style: 'max-height:390px' }, [
      ...activeRealProjects.map(renderProjRow),
      emptyRealProjects.length > 0
        ? el('div', {
            className: 'proj-rail-divider',
            text: `其他已挂项目 (${emptyRealProjects.length} · 暂无近期会话)`
          })
        : null,
      ...emptyRealProjects.slice(0, 8).map(renderProjRow)
    ]),
    el('div', { className: 'proj-rail-pinned' }, [
      el('div', { className: 'proj-rail-divider', text: '无项目 / 独立对话归属' }),
      standaloneProj ? renderProjRow(standaloneProj) : null,
      archivedProj && archivedProj.sessionCount > 0 ? renderProjRow(archivedProj) : null
    ])
  ])

  const detailNodes = []
  if (activeProj) {
    const isStandalone = activeProj.id === 'unassigned'
    const isArchived = activeProj.id === '__archived__'
    const isReal = !isStandalone && !isArchived
    const breakdown = activeProj.agentBreakdown || []
    const q = ui.projQuery.trim().toLowerCase()
    const visibleSessions = (activeProj.sessions || []).filter((s) => {
      if (ui.projAgentFilter !== 'all' && s.app !== ui.projAgentFilter) return false
      if (q) {
        const hay = `${s.title || ''} ${s.snippet || ''} ${s.app || ''} ${s.cwd || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    const ATTR_ZH = { path: '同仓归因', keyword: '智能归因', manual: '手动归因', archived: '已归档', none: '纯对话' }

    detailNodes.push(el('div', { className: 'attr-head' }, [
      el('div', { className: 'attr-head-top' }, [
        el('div', { style: 'min-width:0;flex:1' }, [
          el('div', { style: 'display:flex;align-items:center;gap:7px;flex-wrap:wrap' }, [
            el('span', { className: 'detail-title', text: isStandalone ? '无项目 · 纯对话' : activeProj.name }),
            isReal && activeProj.inOrcaSidebar
              ? el('span', { className: 'pill pill--ok', text: '已挂载 Orca 左侧栏' })
              : isReal
                ? el('span', { className: 'pill pill--warn', text: activeProj.autoDiscoveredFrom === 'codex' ? 'Codex 发现 · 未挂载' : '未挂载左侧栏' })
                : el('span', { className: 'pill', text: isStandalone ? '每条对话旁标注来源 Agent' : '非开发归档' })
          ]),
          activeProj.repoPaths?.[0]
            ? el('div', { className: 'stage-sub mono', style: 'margin-top:3px', text: activeProj.repoPaths[0] })
            : isStandalone
              ? el('div', { className: 'stage-sub', style: 'margin-top:3px', text: '所有未归属到具体项目的独立对话集中于此，右侧可直接指定来源 Agent 过滤或一键归入项目。' })
              : null
        ]),
        el('div', { className: 'detail-actions' }, [
          isReal
            ? el('button', {
                className: `btn btn--sm${activeProj.inOrcaSidebar ? '' : ' btn--primary'}`,
                type: 'button',
                disabled: ui.mountingProjId === activeProj.id,
                text: ui.mountingProjId === activeProj.id ? '挂载中…' : activeProj.inOrcaSidebar ? '同步索引' : '挂到左侧栏',
                onClick: () => mountHubProjectToSidebar(activeProj)
              })
            : null,
          isStandalone
            ? el('button', {
                className: 'btn btn--sm btn--primary',
                type: 'button',
                disabled: ui.triagingProj || activeProj.sessionCount === 0,
                text: ui.triagingProj ? 'AI 归类中…' : 'DeepSeek 智能归类',
                onClick: runHubAiTriage
              })
            : null,
          isReal && activeProj.sessionCount > 0
            ? el('button', {
                className: 'btn btn--sm',
                type: 'button',
                disabled: Boolean(ui.dispatchingProjId),
                text: ui.dispatchingProjId === activeProj.id ? '派发中…' : '合并派 Super-Agent',
                onClick: () => dispatchHubProjectToSuperAgent(activeProj)
              })
            : null
        ])
      ]),

      // Multi-agent stacked attribution bar + clickable agent filter chips + search
      breakdown.length > 0
        ? el('div', { className: 'mini-bar', style: 'height:6px' }, breakdown.map((b) =>
            el('div', {
              className: 'mini-seg',
              title: `${agentLabel(b.agent)}: ${b.count} 条 (${b.pct}%)`,
              style: `width:${Math.max(3, b.pct)}%;background:${agentColor(b.agent)}`
            })
          ))
        : null,

      el('div', { className: 'toolbar-row' }, [
        el('div', { className: 'cat-chips' }, [
          el('button', {
            className: `cat-chip${ui.projAgentFilter === 'all' ? ' is-active' : ''}`,
            type: 'button',
            onClick: () => { ui.projAgentFilter = 'all'; render() }
          }, ['全部 Agent', el('span', { className: 'mono', style: 'opacity:0.75', text: String(activeProj.sessionCount) })]),
          ...breakdown.map((b) =>
            el('button', {
              className: `cat-chip${ui.projAgentFilter === b.agent ? ' is-active' : ''}`,
              type: 'button',
              onClick: () => { ui.projAgentFilter = ui.projAgentFilter === b.agent ? 'all' : b.agent; render() }
            }, [
              el('span', { className: 'agent-dot', style: `background:${agentColor(b.agent)}` }),
              el('span', { text: agentLabel(b.agent) }),
              el('span', { className: 'mono', style: 'opacity:0.75', text: `${b.count} (${b.pct}%)` })
            ])
          )
        ]),
        el('div', { className: 'search-box', style: 'max-width:240px;min-width:170px' }, [
          el('input', {
            className: 'input',
            type: 'text',
            placeholder: '筛选本组对话标题…',
            value: ui.projQuery,
            onInput: (e) => { ui.projQuery = e.target.value; render() }
          })
        ])
      ])
    ]))

    // AI Triage suggestion review bar when active
    if (isStandalone && ui.triagePlan && ui.triagePlan.suggestions?.length > 0) {
      const sugs = ui.triagePlan.suggestions
      const picked = sugs.filter((x) => x.selected && x.action !== 'keep').length
      detailNodes.push(el('div', { className: 'attr-head', style: 'background:var(--tray)' }, [
        el('div', { className: 'attr-head-top' }, [
          el('span', { style: 'font-weight:600;font-size:12px', text: `AI 归类建议 (${sugs.length} 条 · ${ui.triagePlan.source === 'llm' ? 'DeepSeek-1214' : '规则兜底'})` }),
          el('div', { className: 'detail-actions' }, [
            el('button', {
              className: 'btn btn--sm btn--primary',
              type: 'button',
              disabled: ui.applyingTriage || picked === 0,
              text: ui.applyingTriage ? '应用中…' : `应用已选 (${picked})`,
              onClick: applyHubAiTriage
            }),
            el('button', {
              className: 'btn btn--sm',
              type: 'button',
              text: '关闭',
              onClick: () => { ui.triagePlan = null; render() }
            })
          ])
        ]),
        el('div', { style: 'display:flex;flex-direction:column;gap:4px;max-height:150px;overflow-y:auto' }, sugs.slice(0, 15).map((item) =>
          el('label', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;cursor:pointer' }, [
            el('span', { style: 'display:flex;align-items:center;gap:6px;min-width:0' }, [
              el('input', {
                type: 'checkbox',
                checked: Boolean(item.selected && item.action !== 'keep'),
                disabled: item.action === 'keep',
                onChange: (e) => { item.selected = Boolean(e.target.checked); render() }
              }),
              renderAgentBadge(item.app),
              el('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap', text: item.title })
            ]),
            el('span', {
              className: 'pill',
              text: item.action === 'archive' ? '归档' : item.action === 'new_project' ? `+ ${item.newProjectName}` : item.action === 'assign' ? `→ ${item.projectId}` : '保留纯对话'
            })
          ])
        ))
      ]))
    }

    // Sessions list with clear source-Agent badge beside every conversation
    detailNodes.push(
      visibleSessions.length === 0
        ? el('div', { className: 'empty-box', text: '当前筛选条件下暂无对话记录' })
        : el('div', { className: 'attr-sessions' }, visibleSessions.slice(0, 60).map((s) =>
            el('div', { className: 'sess-row' }, [
              el('div', { className: 'sess-top' }, [
                el('div', { className: 'sess-title-group' }, [
                  renderAgentBadge(s.app),
                  el('span', { className: 'sess-title', text: s.title || s.sessionId?.slice(0, 12) })
                ]),
                el('span', { className: 'pill', text: ATTR_ZH[s.attribution] || '归因' })
              ]),
              s.snippet ? el('div', { className: 'list-row-snippet', text: s.snippet }) : null,
              el('div', { className: 'sess-foot' }, [
                el('span', {
                  className: 'list-row-meta mono',
                  text: [fmtDate(s.updatedAt), s.turnCount ? `${s.turnCount} 轮` : null, s.gitBranch ? `⎇ ${s.gitBranch}` : null].filter(Boolean).join(' · ')
                }),
                el('div', { style: 'display:flex;align-items:center;gap:5px;flex-wrap:wrap' }, [
                  s.resumeCommand
                    ? el('button', {
                        className: 'btn btn--sm',
                        type: 'button',
                        title: s.resumeCommand,
                        text: '复制续接',
                        onClick: () => copyText(s.resumeCommand, `已复制 ${agentLabel(s.app)} 原生续接命令`)
                      })
                    : null,
                  el('button', {
                    className: 'btn btn--sm',
                    type: 'button',
                    disabled: Boolean(ui.dispatchingProjId),
                    text: ui.dispatchingProjId === s.key ? '派发中…' : '派 Super-Agent',
                    onClick: () => dispatchHubProjectToSuperAgent(activeProj, s)
                  }),
                  el('select', {
                    className: 'select-sm',
                    onChange: (e) => assignHubSessionProject(s.key, e.target.value)
                  }, [
                    el('option', { value: 'unassigned', text: '无项目 · 纯对话', selected: s.projectId === 'unassigned' }),
                    ...realProjects.map((p) => el('option', { value: p.id, text: `→ ${p.name}`, selected: s.projectId === p.id })),
                    el('option', { value: '__archived__', text: '已归档 / 非开发', selected: s.projectId === '__archived__' })
                  ])
                ])
              ])
            ])
          ))
    )
  }

  return [el('div', { className: 'attr-grid' }, [rail, el('div', { className: 'attr-detail' }, detailNodes)])]
}

let searchDebounce = null

function renderKnowledgeView() {
  const catData = ui.catalog
  const categories = catData?.categories || []
  const items = catData?.items || []
  const selectedRow = items.find((m) => m.id === ui.selectedMemId) || null
  const detail = ui.selectedMemId ? ui.memDetails[ui.selectedMemId] : null
  const loadingDetail = ui.loadingMemId && ui.loadingMemId === ui.selectedMemId

  const toolbar = el('div', { className: 'toolbar-card' }, [
    el('div', { className: 'toolbar-row' }, [
      el('div', { className: 'cat-chips' }, categories
        .filter((c) => c.count > 0 || c.id === ui.category)
        .map((c) =>
          el('button', {
            className: `cat-chip${ui.category === c.id ? ' is-active' : ''}`,
            type: 'button',
            onClick: () => {
              if (ui.category === c.id) return
              ui.category = c.id
              loadCatalog()
            }
          }, [
            el('span', { className: 'cat-dot', style: `background:${CAT_COLORS[c.id] || 'var(--muted)'}` }),
            el('span', { text: c.label }),
            el('span', { className: 'mono', style: 'opacity:0.75;font-size:11px', text: String(c.count) })
          ])
        )
      ),
      el('div', { className: 'search-box' }, [
        el('input', {
          className: 'input',
          type: 'text',
          placeholder: '搜索记忆标题、标签或正文…',
          value: ui.query,
          onInput: (e) => {
            ui.query = e.target.value
            if (searchDebounce) clearTimeout(searchDebounce)
            searchDebounce = setTimeout(() => loadCatalog(), 260)
          },
          onKeydown: (e) => {
            if (e.key === 'Enter') {
              if (searchDebounce) clearTimeout(searchDebounce)
              loadCatalog()
            }
          }
        }),
        ui.query
          ? el('button', {
              className: 'btn btn--sm',
              type: 'button',
              text: '清空',
              onClick: () => { ui.query = ''; loadCatalog() }
            })
          : null
      ])
    ])
  ])

  const listPane = el('div', { className: 'list-pane' }, [
    el('div', { className: 'pane-head' }, [
      el('span', { text: `${CAT_LABELS[ui.category] || '记忆目录'} (${catData?.matchedTotal ?? items.length})` }),
      el('span', { className: 'mono', style: 'color:var(--muted);font-weight:400', text: ui.loadingCatalog ? '查询中…' : `${catData?.elapsedMs || 0}ms` })
    ]),
    items.length === 0
      ? el('div', { className: 'empty-box', text: ui.loadingCatalog ? '正在读取 fleet-vault 索引…' : '当前分类/搜索条件下暂无记忆' })
      : el('div', { className: 'list-scroll' }, items.map((m) =>
          el('div', {
            className: `list-row${ui.selectedMemId === m.id ? ' is-selected' : ''}`,
            onClick: () => selectMemory(m.id)
          }, [
            el('div', { className: 'list-row-top' }, [
              el('span', { className: 'list-row-title', text: m.title }),
              el('span', {
                className: 'cat-dot',
                title: CAT_LABELS[m.category] || m.category,
                style: `background:${CAT_COLORS[m.category] || 'var(--muted)'}`
              })
            ]),
            m.summary ? el('div', { className: 'list-row-snippet', text: m.summary }) : null,
            el('div', { className: 'list-row-meta mono' }, [
              el('span', { text: CAT_LABELS[m.category] || m.category }),
              el('span', { text: `${fmtDate(m.updatedAt)} · ${fmtBytes(m.bodyLen)}` })
            ])
          ])
        ))
  ])

  const detailPane = el('div', { className: 'detail-pane' }, [
    !selectedRow
      ? el('div', { className: 'empty-box', style: 'margin:auto', text: '点击左侧任意一条长期记忆，即可在此查看脱敏全文并一键喂给 Agent 或 Super-Agent。' })
      : el('div', { style: 'display:flex;flex-direction:column;flex:1' }, [
          el('div', { className: 'detail-head' }, [
            el('div', { className: 'detail-title-row' }, [
              el('div', { className: 'detail-title', text: detail?.title || selectedRow.title }),
              el('div', { className: 'detail-actions' }, [
                el('button', {
                  className: 'btn btn--sm',
                  type: 'button',
                  disabled: Boolean(loadingDetail),
                  text: '复制喂 Agent',
                  onClick: () => copyText(`# ${detail?.title || selectedRow.title}\n\n${detail?.body || selectedRow.summary || ''}`.trim(), '已复制脱敏记忆全文')
                }),
                el('button', {
                  className: 'btn btn--sm btn--primary',
                  type: 'button',
                  disabled: Boolean(loadingDetail) || Boolean(ui.dispatchingMemId),
                  text: ui.dispatchingMemId === selectedRow.id ? '派发中…' : '派 Super-Agent',
                  onClick: () => dispatchMemoryToSuperAgent(detail || selectedRow)
                })
              ])
            ]),
            el('div', { className: 'detail-meta' }, [
              el('span', { className: 'pill', text: CAT_LABELS[selectedRow.category] || selectedRow.category }),
              el('span', { className: 'mono', text: `更新 ${fmtDate(selectedRow.updatedAt)}` }),
              el('span', { className: 'mono', text: fmtBytes(selectedRow.bodyLen) }),
              ...(detail?.tags || selectedRow.tags || []).slice(0, 4).map((t) =>
                el('span', { className: 'pill mono', text: t.replace(/^fleet_path:/, '') })
              )
            ])
          ]),
          el('div', {
            className: 'detail-body',
            text: loadingDetail ? '正在经 memfw 脱敏读取全文…' : (detail?.body || selectedRow.summary || '(正文为空)')
          })
        ])
  ])

  return [toolbar, el('div', { className: 'split-grid' }, [listPane, detailPane])]
}

function renderCandidatesView() {
  const cd = ui.candidates
  const stats = cd?.stats
  const allItems = cd?.items || []
  const filtered = getFilteredCandidates()
  const selected = filtered.find((c) => c.id === ui.selectedCandId) || null
  const detail = selected ? ui.candBodies[selected.id] : null
  const loadingBody = selected && ui.loadingCandId === selected.id
  const deciding = selected && ui.decidingCandId === selected.id

  const toolbar = el('div', { className: 'toolbar-card' }, [
    el('div', { className: 'toolbar-row' }, [
      el('div', { className: 'seg' }, [
        ['all', `全部 (${allItems.length})`],
        ['remember', `记住 (${allItems.filter((x) => x.source === 'remember').length})`],
        ['imports', `导入 (${allItems.filter((x) => String(x.source || '').startsWith('imports')).length})`]
      ].map(([fid, label]) =>
        el('button', {
          className: `seg-btn${ui.candFilter === fid ? ' is-active' : ''}`,
          type: 'button',
          text: label,
          onClick: () => {
            ui.candFilter = fid
            const list = getFilteredCandidates()
            if (list.length > 0 && !list.some((x) => x.id === ui.selectedCandId)) {
              loadCandidateBody(list[0].id)
            }
            render()
          }
        })
      )),
      el('div', { className: 'search-box' }, [
        el('input', {
          className: 'input',
          type: 'text',
          placeholder: '筛选待审候选标题或来源…',
          value: ui.candQuery,
          onInput: (e) => { ui.candQuery = e.target.value; render() }
        })
      ])
    ]),
    stats
      ? el('div', {
          className: 'stage-sub mono',
          text: `远端权威库：待审 ${stats.pendingTotal} · 已通过 ${stats.approved} · 已拒绝 ${stats.rejected} · 点击通过或拒绝后立即写入权威库并自动同步本机`
        })
      : null
  ])

  const filteredIds = filtered.map((c) => c.id)
  const selectedInView = filteredIds.filter((id) => ui.selectedCandIds.has(id))
  const allCheckedInView = filteredIds.length > 0 && selectedInView.length === filteredIds.length

  const batchBar = filtered.length > 0
    ? el('div', { className: 'cand-batch-bar' }, [
        el('label', { className: 'cand-batch-check' }, [
          el('input', {
            type: 'checkbox',
            checked: allCheckedInView,
            disabled: ui.batchDecidingCand,
            onChange: () => {
              if (allCheckedInView) {
                for (const id of filteredIds) ui.selectedCandIds.delete(id)
              } else {
                for (const id of filteredIds) ui.selectedCandIds.add(id)
              }
              render()
            }
          }),
          el('span', { text: selectedInView.length > 0 ? `已选 ${selectedInView.length}/${filtered.length}` : `全选 (${filtered.length})` })
        ]),
        el('input', {
          className: 'input cand-batch-reason',
          type: 'text',
          value: ui.batchCandReason,
          disabled: ui.batchDecidingCand,
          placeholder: '可选：批量统一理由…',
          onInput: (e) => { ui.batchCandReason = e.target.value }
        }),
        el('button', {
          className: 'btn btn--ghost-danger btn--sm',
          type: 'button',
          disabled: ui.batchDecidingCand || selectedInView.length === 0,
          text: ui.batchDecidingCand ? '处理中…' : `批量拒绝 (${selectedInView.length})`,
          onClick: () => decideCandidatesBatch('reject')
        }),
        el('button', {
          className: 'btn btn--primary btn--sm',
          type: 'button',
          disabled: ui.batchDecidingCand || selectedInView.length === 0,
          text: ui.batchDecidingCand ? '处理中…' : `批量同意入库 (${selectedInView.length})`,
          onClick: () => decideCandidatesBatch('approve')
        })
      ])
    : null

  const listPane = el('div', { className: 'list-pane' }, [
    el('div', { className: 'pane-head' }, [
      el('span', { text: `待审候选队列 (${filtered.length})` }),
      el('span', { className: 'pill pill--ok', text: '远端权威源' })
    ]),
    batchBar,
    cd?.ok === false
      ? el('div', { className: 'empty-box', text: cd.error || '无法连接远端权威候选库' })
      : filtered.length === 0
        ? el('div', { className: 'empty-box', text: allItems.length === 0 ? '全部待审候选已清空' : '当前筛选条件下暂无候选' })
        : el('div', { className: 'list-scroll' }, filtered.map((c) => {
            const isChecked = ui.selectedCandIds.has(c.id)
            return el('div', {
              className: `list-row${ui.selectedCandId === c.id ? ' is-selected' : ''}${isChecked ? ' is-batch-checked' : ''}`,
              onClick: () => loadCandidateBody(c.id)
            }, [
              el('div', { className: 'list-row-top' }, [
                el('input', {
                  type: 'checkbox',
                  className: 'cand-row-check',
                  checked: isChecked,
                  disabled: ui.batchDecidingCand,
                  onClick: (e) => e.stopPropagation(),
                  onChange: (e) => {
                    if (e.target.checked) ui.selectedCandIds.add(c.id)
                    else ui.selectedCandIds.delete(c.id)
                    render()
                  }
                }),
                el('span', { className: 'list-row-title', text: c.title }),
                el('span', { className: 'pill', text: c.source })
              ]),
              el('div', { className: 'list-row-meta mono' }, [
                el('span', { text: c.type || 'candidate' }),
                el('span', { text: `${c.created ? fmtDate(c.created) : ''} ${c.bytes ? `· ${fmtBytes(c.bytes)}` : ''}` })
              ])
            ])
          }))
  ])

  const detailPane = el('div', { className: 'detail-pane' }, [
    !selected
      ? el('div', { className: 'empty-box', style: 'margin:auto', text: '选择左侧待审候选即可在此阅读脱敏全文并一键通过或拒绝。' })
      : el('div', { style: 'display:flex;flex-direction:column;flex:1' }, [
          el('div', { className: 'detail-head' }, [
              el('div', { className: 'detail-title-row' }, [
                el('div', { className: 'detail-title', text: selected.title }),
                el('span', { className: 'pill pill--warn', text: selected.source }),
                (selected.tombstoned || detail?.tombstoned)
                  ? el('span', { className: 'pill pill--warn', title: 'memfw 0.8.3 检测到正文命中已删除记忆墓碑', text: '墓碑受阻' })
                  : null
              ].filter(Boolean)),
            el('div', { className: 'detail-meta mono' }, [
              selected.type ? el('span', { text: selected.type }) : null,
              selected.created ? el('span', { text: `创建 ${fmtDate(selected.created)}` }) : null,
              selected.bytes ? el('span', { text: fmtBytes(selected.bytes) }) : null
            ])
          ]),
          el('div', {
            className: 'detail-body',
            text: loadingBody ? '正在脱敏读取全文…' : (detail?.body || '(点击加载正文)')
          }),
          el('div', { className: 'detail-decision-bar' }, [
            el('input', {
              className: 'input',
              type: 'text',
              value: ui.candReasons[selected.id] || '',
              placeholder: '可选：填写通过或拒绝理由…',
              onInput: (e) => { ui.candReasons[selected.id] = e.target.value }
            }),
            el('button', {
              className: 'btn btn--ghost-danger',
              type: 'button',
              disabled: Boolean(ui.decidingCandId),
              text: deciding ? '提交中…' : '拒绝',
              onClick: () => decideCandidate(selected.id, 'reject')
            }),
            el('button', {
              className: 'btn btn--primary',
              type: 'button',
              disabled: Boolean(ui.decidingCandId),
              text: deciding ? '提交中…' : ((selected.tombstoned || detail?.tombstoned) ? '覆盖墓碑并通过' : '通过入库'),
              onClick: () => decideCandidate(selected.id, 'approve', { overrideTombstone: Boolean(selected.tombstoned || detail?.tombstoned) })
            })
          ])
        ])
  ])

  return [toolbar, el('div', { className: 'split-grid' }, [listPane, detailPane])]
}

async function loadTopicsLib() {
  ui.loadingTopics = true
  render()
  try {
    const res = await window.orca.plugin.request('topics.list', {}, { timeoutMs: 15_000 })
    if (res) ui.topicLib = res
  } catch (err) {
    showToast(`加载非开发主题失败：${err?.message || err}`)
  } finally {
    ui.loadingTopics = false
    render()
  }
}

async function runTopicsArchive() {
  if (ui.runningTopicArchive) return
  ui.runningTopicArchive = true
  render()
  try {
    const res = await window.orca.plugin.request('topics.archive', {}, { timeoutMs: 120_000 })
    if (res?.library) ui.topicLib = res.library
    showToast(res?.ok ? '非开发主题增量归档完成' : `归档异常：${res?.error || ''}`)
  } catch (err) {
    showToast(`增量归档失败：${err?.message || err}`)
  } finally {
    ui.runningTopicArchive = false
    render()
  }
}

const TOPIC_BUCKETS = [
  ['all', '全部'],
  ['study', '课程学习'],
  ['research', '专项调研'],
  ['personal', '个人生活'],
  ['noise', '杂项']
]

function renderTopicsView() {
  const lib = ui.topicLib
  const allItems = Array.isArray(lib?.items) ? lib.items : []
  const q = ui.topicQuery.trim().toLowerCase()
  const filtered = allItems.filter((it) => {
    if (ui.topicBucket !== 'all' && it.bucket !== ui.topicBucket) return false
    if (!q) return true
    const hay = `${it.title || ''} ${it.summary || ''} ${it.bucket || ''} ${it.agent || ''}`.toLowerCase()
    return hay.includes(q)
  })
  const selected = filtered.find((x) => x.id === ui.selectedTopicId) || filtered[0] || null

  const toolbar = el('div', { className: 'toolbar' }, [
    el(
      'div',
      { className: 'seg' },
      TOPIC_BUCKETS.map(([id, label]) => {
        const cnt = id === 'all' ? allItems.length : allItems.filter((x) => x.bucket === id).length
        return el('button', {
          className: `seg-btn${ui.topicBucket === id ? ' is-active' : ''}`,
          type: 'button',
          text: `${label} (${cnt})`,
          onClick: () => { ui.topicBucket = id; render() }
        })
      })
    ),
    el('input', {
      className: 'input',
      type: 'text',
      placeholder: '搜索非开发主题、学习笔记或调研记录…',
      value: ui.topicQuery,
      onInput: (e) => { ui.topicQuery = e.target.value; render() }
    }),
    el('button', {
      className: 'btn btn--sm btn--primary',
      type: 'button',
      disabled: ui.runningTopicArchive,
      text: ui.runningTopicArchive ? '归档中…' : '增量归档',
      onClick: runTopicsArchive
    })
  ])

  const listPane = el('section', { className: 'pane list-pane' }, [
    ui.loadingTopics && allItems.length === 0
      ? el('div', { className: 'empty', text: '正在加载非开发主题库…' })
      : filtered.length === 0
        ? el('div', { className: 'empty', text: allItems.length === 0 ? '暂无已归档的非开发主题，点击右上角「增量归档」整理。' : '没有匹配的主题记录。' })
        : el(
            'div',
            { className: 'list' },
            filtered.slice(0, 120).map((it) =>
              el(
                'button',
                {
                  className: `list-row${selected?.id === it.id ? ' is-selected' : ''}`,
                  type: 'button',
                  onClick: () => { ui.selectedTopicId = it.id; render() }
                },
                [
                  el('div', { className: 'row-top' }, [
                    el('span', { className: 'row-title', text: it.title || it.id }),
                    el('span', { className: 'pill', text: it.bucket || 'topic' })
                  ]),
                  el('div', { className: 'row-sub mono', text: `${agentLabel(it.agent)} · ${fmtDate(it.updatedAt || it.createdAt)}` })
                ]
              )
            )
          )
  ])

  const detailPane = el('section', { className: 'pane detail-pane' }, [
    !selected
      ? el('div', { className: 'empty', text: '在左侧选择一条非开发主题查看摘要。' })
      : el('div', { className: 'detail-body' }, [
          el('div', { className: 'detail-head' }, [
            el('div', {}, [
              el('h3', { className: 'detail-title', text: selected.title || selected.id }),
              el('div', { className: 'detail-meta mono', text: `${agentLabel(selected.agent)} · 分类 ${selected.bucket || '未分类'} · ${fmtDate(selected.updatedAt || selected.createdAt)}` })
            ]),
            el('div', { style: 'display:flex;gap:6px' }, [
              el('button', {
                className: 'btn btn--sm',
                type: 'button',
                text: '复制摘要',
                onClick: () => copyText(`${selected.title}\n\n${selected.summary || selected.snippet || ''}`, '已复制主题摘要')
              })
            ])
          ]),
          el('pre', { className: 'preview-pre', text: selected.summary || selected.snippet || '（暂无更多正文摘要）' })
        ])
  ])

  return [toolbar, el('div', { className: 'split-grid' }, [listPane, detailPane])]
}

function render() {
  const root = document.getElementById('mh-root')
  if (!root) return
  const activeEl = document.activeElement
  const keepInput = activeEl?.classList?.contains('input')
  const selStart = keepInput ? activeEl.selectionStart : null
  const inputPlaceholder = keepInput ? activeEl.getAttribute('placeholder') : null

  if (ui.loading && !ui.overview && !ui.catalog) {
    root.replaceChildren(el('div', { className: 'mh-boot', text: '正在加载记忆全景大屏…' }))
    return
  }

  const pendingTotal = ui.candidates?.stats?.pendingTotal ?? ui.overview?.pendingCounts?.total ?? 0
  const ver = ui.overview?.memfwVersion || 'memfw'
  const pa = ui.overview?.privacyAudit
  const privacyPill = pa?.supported
    ? el('span', {
        className: `pill ${pa.affectedCount === 0 ? 'pill--ok' : 'pill--warn'} mono`,
        title: 'memfw 0.8.3 只读隐私审计（检查历史未标注记忆在统一 fail-closed 规则下的远端可见影响）',
        text: pa.affectedCount === 0 ? '隐私审计 0 影响' : `隐私待核 ${pa.affectedCount}`
      })
    : null

  const header = el('header', { className: 'mh-header' }, [
    el('div', { className: 'mh-header-left' }, [
      el('span', { className: 'mh-title', text: '记忆全景大屏' }),
      el('span', { className: 'pill pill--ok mono', text: `● ${ver}` }),
      privacyPill,
      el('span', { className: 'pill', text: 'fleet-vault · 权威记忆库' })
    ].filter(Boolean)),
    el('div', { className: 'mh-header-right' }, [
      el('div', { className: 'seg' }, [
        el('button', {
          className: `seg-btn${ui.tab === 'projects' ? ' is-active' : ''}`,
          type: 'button',
          onClick: () => { ui.tab = 'projects'; render() }
        }, [
          '项目归因',
          ui.projectHub?.projectCount ? el('span', { className: 'pill mono', style: 'padding:0 5px', text: String(ui.projectHub.projectCount) }) : null
        ]),
        el('button', {
          className: `seg-btn${ui.tab === 'knowledge' ? ' is-active' : ''}`,
          type: 'button',
          text: '知识地图',
          onClick: () => { ui.tab = 'knowledge'; render() }
        }),
        el('button', {
          className: `seg-btn${ui.tab === 'candidates' ? ' is-active' : ''}`,
          type: 'button',
          onClick: () => {
            ui.tab = 'candidates'
            const list = getFilteredCandidates()
            if (list.length > 0 && !ui.selectedCandId) loadCandidateBody(list[0].id)
            render()
          }
        }, [
          '候选快审',
          pendingTotal > 0 ? el('span', { className: 'pill pill--warn mono', style: 'padding:0 5px', text: String(pendingTotal) }) : null
        ]),
        el('button', {
          className: `seg-btn${ui.tab === 'topics' ? ' is-active' : ''}`,
          type: 'button',
          text: '非开发主题',
          onClick: () => {
            ui.tab = 'topics'
            if (!ui.topicLib) loadTopicsLib()
            render()
          }
        })
      ]),
      el('button', {
        className: 'btn btn--sm',
        type: 'button',
        disabled: ui.refreshing,
        text: ui.refreshing ? '刷新中…' : '刷新',
        onClick: () => loadHubSnapshot(true)
      })
    ])
  ])

  const content = [
    renderFunnelStrip(),
    ...(ui.tab === 'projects'
      ? renderProjectsAttributionView()
      : ui.tab === 'candidates'
        ? renderCandidatesView()
        : ui.tab === 'topics'
          ? renderTopicsView()
          : renderKnowledgeView())
  ]

  const bodyNodes = [header, el('main', { className: 'mh-body' }, content)]
  if (ui.toast) bodyNodes.push(el('div', { className: 'mh-toast', text: ui.toast }))
  root.replaceChildren(...bodyNodes)

  if (keepInput && inputPlaceholder) {
    const inp = root.querySelector(`input[placeholder="${inputPlaceholder}"]`)
    if (inp) {
      inp.focus()
      if (typeof selStart === 'number') inp.setSelectionRange(selStart, selStart)
    }
  }
}

function initDocumentBridge() {
  try {
    if (window.orca?.document?.session) {
      ui.docSession = window.orca.document.session({
        decode: (input) => {
          try {
            const parsed = JSON.parse(input?.text || '{}')
            if (parsed?.defaultTab === 'candidates') ui.tab = 'candidates'
            return parsed
          } catch {
            return { kind: 'orca-memory-hub', version: 1 }
          }
        },
        encode: (val) => ({ kind: 'text', text: `${JSON.stringify(val, null, 2)}\n` })
      })
    } else if (window.orca?.document?.get) {
      window.orca.document.get().catch(() => {})
    }
  } catch {
    // fail-open if document API is unavailable
  }
}

syncTheme()
initDocumentBridge()
render()

let projectHubHydrating = false

window.orca?.plugin?.on?.('memory:hubUpdate', (snap) => {
  if (!snap) return
  if (snap.overview) ui.overview = snap.overview
  if (snap.catalog && !ui.query && ui.category === 'curated') ui.catalog = snap.catalog
  if (snap.candidates) ui.candidates = snap.candidates
  if (snap.projectHub) ui.projectHub = snap.projectHub
  ui.loading = false
  ensureInitialSelections()
  render()

  if (snap.projectHubStale && !snap.projectHub && !projectHubHydrating && window.orca?.plugin?.request) {
    projectHubHydrating = true
    window.orca.plugin
      .request('projects.snapshot', { limit: 150, includeOrca: true, includeCodexDb: true }, { timeoutMs: 20_000 })
      .then((hub) => {
        if (hub) {
          ui.projectHub = hub
          ensureInitialSelections()
          render()
        }
      })
      .catch(() => {})
      .finally(() => {
        projectHubHydrating = false
      })
  }
})

window.orca?.plugin?.on?.('memory:hubTab', (payload) => {
  const next = payload?.tab
  if (!next || !['projects', 'knowledge', 'candidates', 'topics'].includes(next)) return
  ui.tab = next
  if (next === 'candidates') {
    const list = getFilteredCandidates()
    if (list.length > 0 && !ui.selectedCandId) loadCandidateBody(list[0].id)
  } else if (next === 'topics' && !ui.topicLib) {
    loadTopicsLib()
  }
  render()
})

loadHubSnapshot(false)
