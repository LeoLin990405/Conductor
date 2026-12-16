const state = {
  module: 'cli', // 'cli' | 'memory' | 'blurt'
  // Memory & Project Hub module (pure memfw + cross-agent project grouping + non-dev topics)
  memTab: 'projects', // 'projects' | 'topics' | 'search' | 'vault'
  topicLib: null,
  topicBucket: 'all', // 'all' | 'study' | 'research' | 'personal' | 'noise'
  topicQuery: '',
  loadingTopics: false,
  runningTopicArchive: false,
  movingTopicId: null,
  query: '',
  scope: 'memfw',
  agent: '',
  searching: false,
  searchResult: null,
  overview: null,
  sessions: [],
  loadingSessions: false,
  handoff: null,
  loadingHandoff: false,
  dispatchingHandoff: false,
  // Project Hub state
  projectHub: null,
  loadingProjects: false,
  selectedProjectId: null,
  selectedSessionKeys: new Set(),
  showAddProject: false,
  newProjectName: '',
  newProjectKeywords: '',
  projectBundle: null,
  buildingBundle: false,
  triaging: false,
  triagePlan: null, // { source, suggestions: [...] }
  applyingTriage: false,
  exportingDigest: false,
  projectDigest: null, // { source, projectName, sessionCount, agents, markdown, saved }
  savingDigest: false,
  mountingSidebarId: null,
  syncingSidebar: false,
  expandedCandidate: null,
  candidatePreviews: {},
  loadingCandidate: null,
  // Authoritative memfw Candidate Human Review state
  candData: null, // { ok, items, stats, error }
  candLoading: false,
  candFilter: 'all', // 'all' | 'remember' | 'imports'
  candQuery: '',
  candExpandedId: null,
  candBodies: {}, // id -> { body, outer, source }
  candBodyLoadingId: null,
  candDecidingId: null,
  candReasons: {}, // id -> string
  // Visual Memory Catalog & Center-Pane Hub state
  memCatalog: null,
  memCatalogCat: 'curated',
  loadingMemCatalog: false,
  expandedMemId: null,
  memItemBodies: {},
  loadingMemItemId: null,
  openingHub: false,
  // CLI Updater module
  cliDiscovery: null,
  cliRun: null,
  cliLogs: [],
  cliFilter: 'all',
  skipBusy: true,
  cliChecking: false,
  showCliLogs: false,
  // Blurt (口喷机) module
  blurtData: null,
  blurtState: 'open',
  blurtProject: '',
  blurtQuery: '',
  blurtLoading: false,
  blurtDispatchingUid: null,
  blurtLastReply: null,
  // Local Agent Bridge (StepFun OAuth + Custom CLI)
  bridgeStatus: null,
  bridgeLoading: false,
  // Homelab & Ego-lite Browser Fleet module (4 browser nodes only — avoids duplicating Orca Remote Hosts)
  homelabData: null,
  homelabLoading: false,
  homelabCheckingNode: null,
  homelabEgoChecks: {}, // node -> { ok, locked, output, error, checkedAt }
  homelabDispatching: false
}

const CHANNEL_LABEL = {
  'brew-cask': 'cask',
  'brew-formula': 'brew',
  npm: 'npm',
  native: '原生'
}

function applyTheme(t) {
  const html = document.documentElement
  const mode = t?.colorScheme === 'light' || html.classList.contains('light') ? 'light' : 'dark'
  if (html.getAttribute('data-theme') !== mode) {
    html.setAttribute('data-theme', mode)
  }
}

function syncOrcaTheme() {
  applyTheme(window.orca?.theme)
  window.orca?.on?.('theme', (t) => applyTheme(t))
  const mo = new MutationObserver(() => applyTheme(window.orca?.theme))
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
}

function toast(msg, ms = 4200) {
  const box = document.getElementById('toast')
  if (!box) return
  const node = document.createElement('div')
  node.className = 'toast'
  node.textContent = msg
  box.appendChild(node)
  setTimeout(() => node.remove(), ms)
}

async function copyText(text, label = '已复制') {
  try {
    await navigator.clipboard.writeText(text)
    toast(label)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
    toast(label)
  }
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue
    if (k === 'className') node.className = v
    else if (k === 'text') node.textContent = String(v)
    else if (k === 'checked') node.checked = Boolean(v)
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v)
    else node.setAttribute(k, String(v))
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue
    node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c)
  }
  return node
}

function fmtDate(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16)
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function fmtTime(ts) {
  if (!ts) return ''
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
}

// --- Local Agent Bridge actions ---
async function loadBridgeStatus(refreshAuth = false) {
  state.bridgeLoading = true
  render()
  try {
    state.bridgeStatus = await window.orca.plugin.request(
      'bridge.status',
      { refreshAuth },
      { timeoutMs: 15_000 }
    )
  } catch (err) {
    state.bridgeStatus = { ok: false, running: false, error: err?.message || String(err) }
  } finally {
    state.bridgeLoading = false
    render()
  }
}

async function initCustomCliTemplate() {
  try {
    const res = await window.orca.plugin.request('bridge.initTemplate', {}, { timeoutMs: 10_000 })
    if (res?.ok) {
      if (res.status) state.bridgeStatus = res.status
      await copyText(res.path, res.created ? `已创建并复制路径：${res.path}` : `已复制配置路径：${res.path}`)
      render()
    } else {
      toast(`初始化失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    toast(`初始化失败：${err?.message || err}`)
  }
}

function bridgePill(label, auth, { autoRefreshOk = false, fallbackLabel = '未配置', title = '' } = {}) {
  const ready = Boolean(auth?.ready)
  const autoRefresh = auth?.status === 'expired_auto_refresh'
  const unauth = auth?.status === 'unauthenticated' || auth?.status === 'needs_login'
  const cls = ready
    ? 'pill pill--ok'
    : autoRefresh
      ? (autoRefreshOk ? 'pill' : 'pill pill--warn')
      : unauth
        ? 'pill pill--warn'
        : 'pill'
  const text = ready
    ? `${label} 就绪`
    : autoRefresh
      ? `${label} 自动续期`
      : unauth
        ? `${label} 需登录`
        : `${label} ${fallbackLabel}`
  return el('span', { className: cls, title: title || text, text })
}

function renderBridgeCard() {
  const b = state.bridgeStatus
  const running = Boolean(b?.running)
  const port = b?.port || 8093
  const dsAuth = b?.deepseek?.auth
  const stepAuth = b?.stepfun?.auth
  const mmAuth = b?.minimax?.auth
  const kimiAuth = b?.kimi?.auth
  const manusAuth = b?.manus?.auth
  const customCount = b?.customCli?.agents?.length || 0

  const totalModels =
    (b?.deepseek?.models?.length || 2) +
    (b?.stepfun?.models?.length || 6) +
    (b?.minimax?.models?.length || 3) +
    (b?.kimi?.models?.length || 4) +
    (b?.manus?.models?.length || 2)

  return el('div', { className: 'card bridge-card' }, [
    el('div', { className: 'bridge-head' }, [
      el('div', { className: 'cli-name-wrap' }, [
        el('span', { className: 'hero-title', text: '本地模型桥接' }),
        el('span', {
          className: `pill mono ${running ? 'pill--ok' : 'pill--err'}`,
          text: running ? `:${port}` : '未运行'
        })
      ]),
      el('div', { style: 'display:flex;gap:4px;flex-shrink:0' }, [
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          disabled: state.bridgeLoading,
          text: state.bridgeLoading ? '检测中…' : '检测',
          onClick: () => loadBridgeStatus(true)
        }),
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          title: '打开或初始化自定义 CLI 桥接配置',
          text: '自定义 CLI',
          onClick: initCustomCliTemplate
        })
      ])
    ]),
    running
      ? el('div', { className: 'bridge-pills' }, [
          bridgePill('DeepSeek-1214', dsAuth, {
            title: dsAuth?.ready
              ? 'DeepSeek-V4.1-Flash-1214 已就绪（Super-Agent 默认编排模型）'
              : `配置文件：${b?.deepseek?.envPath || '~/.config/deepseek/env'}`
          }),
          bridgePill('阶跃', stepAuth, {
            fallbackLabel: stepAuth ? '需登录' : '检测中',
            title: stepAuth?.ready ? 'StepFun OAuth 已就绪' : '点击检测或执行 step login'
          }),
          bridgePill('MiniMax', mmAuth, {
            autoRefreshOk: true,
            title: mmAuth?.status === 'expired_auto_refresh'
              ? 'MiniMax OAuth 令牌将在下次请求时自动续期'
              : 'MiniMax OAuth 桥接'
          }),
          bridgePill('Kimi', kimiAuth, {
            autoRefreshOk: true,
            title: kimiAuth?.status === 'expired_auto_refresh'
              ? 'Kimi OAuth 令牌将在下次请求时自动续期'
              : 'Kimi K3.1 Pro OAuth 桥接'
          }),
          el('span', {
            className: `pill ${
              manusAuth?.ready ? 'pill--ok' : manusAuth?.status === 'unauthenticated' ? 'pill--warn' : ''
            }`,
            title: manusAuth?.ready
              ? 'Manus 云端调研已就绪'
              : `配置文件：${b?.manus?.envPath || '~/.config/manus/env'}${manusAuth?.error ? ` · ${manusAuth.error}` : ''}`,
            text: manusAuth?.ready
              ? `Manus 就绪${typeof manusAuth?.credits === 'number' ? ` (${manusAuth.credits})` : ''}`
              : manusAuth?.status === 'unauthenticated'
                ? 'Manus Key 失效'
                : 'Manus 未配置'
          })
        ])
      : null,
    el('div', {
      className: 'hero-sub',
      text: running
        ? `本机 API 桥接就绪（共 ${totalModels} 模型 · Pi / OMP / Super-Agent 直连）${customCount > 0 ? ` · 自定义 CLI ${customCount} 个` : ''}`
        : b?.error || '等待桥接网关启动…'
    })
  ])
}

// --- Ego-lite Browser Fleet actions (focused on the 4 browser nodes + CrossDesk unlock) ---
async function loadHomelabStatus(force = false) {
  state.homelabLoading = true
  render()
  try {
    state.homelabData = await window.orca.plugin.request(
      'homelab.status',
      { scope: 'browser', force },
      { timeoutMs: 25_000 }
    )
  } catch (err) {
    state.homelabData = { ok: false, error: err?.message || String(err), hosts: [] }
  } finally {
    state.homelabLoading = false
    render()
  }
}

async function checkHomelabEgo(node) {
  if (state.homelabCheckingNode) return
  state.homelabCheckingNode = node
  render()
  try {
    const res = await window.orca.plugin.request('homelab.checkEgo', { node }, { timeoutMs: 25_000 })
    state.homelabEgoChecks[node] = res
    if (res?.ok) {
      toast(`${node} Ego-lite 就绪`)
    } else if (res?.locked) {
      toast(`${node} 当前锁屏（LOCKED），可点「CrossDesk 解锁」`, 5000)
    } else {
      toast(`${node} 验证异常：${res?.error || '未知错误'}`, 5000)
    }
  } catch (err) {
    state.homelabEgoChecks[node] = { ok: false, node, error: err?.message || String(err) }
    toast(`验证 ${node} 失败：${err?.message || err}`)
  } finally {
    state.homelabCheckingNode = null
    render()
  }
}

async function dispatchHomelabPrompt(prompt, label = '任务') {
  if (state.homelabDispatching) return
  state.homelabDispatching = true
  render()
  try {
    const res = await window.orca.plugin.request('homelab.dispatch', { prompt }, { timeoutMs: 25_000 })
    if (res?.ok) {
      toast(`已派发「${label}」给 Super-Agent`)
    } else {
      toast(`派发失败：${res?.error || 'Conductor 网关未就绪'}`, 5000)
    }
  } catch (err) {
    toast(`派发失败：${err?.message || err}`, 5000)
  } finally {
    state.homelabDispatching = false
    render()
  }
}

function renderHomelabModule() {
  const data = state.homelabData
  const hosts = Array.isArray(data?.hosts) ? data.hosts : []
  const okCount = hosts.filter((h) => h.ok).length
  const lockedCount = hosts.filter((h) => h.locked).length

  const hero = el('section', { className: 'card hero-card' }, [
    el('div', { className: 'hero-top' }, [
      el('div', { className: 'hero-title' }, [
        el('div', { className: 'hero-name', text: 'Ego-lite 4 机浏览器分身' }),
        el('div', {
          className: 'hero-sub',
          text: state.homelabLoading
            ? '正在检测 4 台浏览器节点的 Ego-lite 与 CrossDesk 状态…'
            : data?.ok
              ? `${okCount}/${hosts.length} 就绪${lockedCount > 0 ? ` · ${lockedCount} 台锁屏` : ''}${typeof data.elapsedSec === 'number' ? ` · ${data.elapsedSec}s` : ''}${(data.blockedHosts || []).length ? ` · 已隔离 ${data.blockedHosts.join('/')}` : ''}`
              : data?.error || '仅管 Orca 原生覆盖不到的浏览器分身与锁屏解锁（主机/SSH 请用底栏「远程主机」）'
        })
      ]),
      el('div', { className: 'row-actions' }, [
        el('button', {
          className: 'btn btn--primary btn--sm',
          type: 'button',
          disabled: state.homelabLoading,
          text: state.homelabLoading ? '检测中…' : '刷新状态',
          onClick: () => loadHomelabStatus(true)
        })
      ])
    ])
  ])

  const listCard = el('section', { className: 'card' }, [
    hosts.length === 0
      ? el('div', {
          className: 'empty',
          text: state.homelabLoading ? '正在探测 4 台浏览器分身…' : '点击上方「刷新状态」检测 Ego-lite 与 CrossDesk。'
        })
      : el(
          'div',
          { className: 'cli-list' },
          hosts.map((h) => {
            const checkRes = state.homelabEgoChecks[h.name]
            const isChecking = state.homelabCheckingNode === h.name
            const isLocked = h.locked || checkRes?.locked
            const nodeHealthy = !isLocked && h.ok
            return el('div', { className: 'cli-row', style: 'flex-direction:column;align-items:stretch;gap:6px;padding:10px 12px;' }, [
              el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;' }, [
                el('div', { style: 'display:flex;align-items:center;gap:6px;min-width:0;' }, [
                  el('span', { className: 'mono', style: 'font-weight:600;', text: h.name }),
                  el('span', { className: 'tag', text: h.os }),
                  el('span', { className: 'hero-sub', style: 'margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;', text: h.role })
                ]),
                el('span', {
                  className: `pill ${isLocked ? 'pill--warn' : nodeHealthy ? 'pill--ok' : 'pill--warn'}`,
                  text: isLocked ? '锁屏' : nodeHealthy ? '就绪' : '需检查'
                })
              ]),
              el('div', { className: 'bridge-pills', style: 'margin:0;' }, [
                el('span', {
                  className: `pill ${isLocked ? 'pill--warn' : h.egoReady ? 'pill--ok' : 'pill--warn'}`,
                  text: isLocked ? 'Ego 锁屏阻塞' : `Ego ${h.ego}`
                }),
                el('span', {
                  className: `pill ${h.crossdeskUp ? 'pill--ok' : 'pill--warn'}`,
                  title: h.crossdeskId ? `CrossDesk ID: ${h.crossdeskId} (${h.crossdesk})` : h.crossdesk,
                  text: h.crossdeskLabel || `CD ${h.crossdesk}`
                })
              ]),
              el('div', { className: 'row-actions', style: 'justify-content:flex-start;flex-wrap:wrap;gap:6px;' }, [
                el('button', {
                  className: 'btn btn--xs',
                  type: 'button',
                  disabled: Boolean(state.homelabCheckingNode),
                  text: isChecking ? '验证中…' : '验证 Ego',
                  onClick: () => checkHomelabEgo(h.name)
                }),
                el('button', {
                  className: 'btn btn--xs',
                  type: 'button',
                  text: '复制 fleet-ego',
                  onClick: () => copyText(`~/bin/fleet-ego run ${h.name} -e "console.log(await page.title())"`, `已复制 ${h.name} 派发命令`)
                }),
                isLocked && h.crossdeskId
                  ? el('button', {
                      className: 'btn btn--xs btn--primary',
                      type: 'button',
                      disabled: state.homelabDispatching,
                      text: 'CrossDesk 解锁',
                      onClick: () =>
                        dispatchHomelabPrompt(
                          `使用 crossdesk MCP 连接 ${h.name}（${h.crossdeskId}），先截屏确认锁屏状态并完成解锁，验证 ~/bin/fleet-ego check ${h.name} 通过后立刻 crossdesk_disconnect。`,
                          `${h.name} CrossDesk 解锁`
                        )
                    })
                  : null
              ]),
              checkRes
                ? el('div', {
                    className: 'hero-sub mono',
                    style: 'margin:0;font-size:11px;opacity:0.85;',
                    text: checkRes.ok
                      ? `✓ ${checkRes.output || 'ego-browser nodejs 端到端通过'}`
                      : `✗ ${checkRes.error || checkRes.output || '探测失败'}`
                  })
                : null
            ])
          })
        )
  ])

  const quickCard = el('section', { className: 'card' }, [
    el('div', { className: 'hero-name', style: 'margin-bottom:6px;', text: '浏览器协同快捷派发' }),
    el('div', { className: 'hero-sub', style: 'margin-bottom:8px;', text: '直连 Super-Agent：不碰用户自有 TaskSpace、Windows 锁屏自动切 CrossDesk、遵守已配置隔离规则' }),
    el('div', { className: 'row-actions', style: 'justify-content:flex-start;flex-wrap:wrap;gap:6px;' }, [
      el('button', {
        className: 'btn btn--xs',
        type: 'button',
        disabled: state.homelabDispatching,
        text: 'Ego-lite 前端验收',
        onClick: () =>
          dispatchHomelabPrompt(
            '对当前 Orca 活跃工作区的前端页面执行真实交互验收：使用本机 ego-browser nodejs 打开页面（严禁触碰用户自有 TaskSpace），检查 console/network 报错与关键交互并输出验收报告。',
            'Ego-lite 前端验收'
          )
      }),
      el('button', {
        className: 'btn btn--xs',
        type: 'button',
        disabled: state.homelabDispatching,
        text: '巡检全部 Ego-lite 节点',
        onClick: () => {
          const names = hosts.map((h) => h.name).join('、') || '本机'
          dispatchHomelabPrompt(
            `依次执行 ~/bin/fleet-ego check 检查已配置浏览器节点（${names}，遵守 ~/.conductor/fleet.json 隔离规则）；若 Windows 节点返回 LOCKED 则走 crossdesk MCP 解锁并在结束后 crossdesk_disconnect。`,
            'Ego-lite 巡检'
          )
        }
      })
    ])
  ])

  return [hero, listCard, quickCard]
}

// --- Memory actions ---
async function loadMemoryOverview() {
  try {
    state.overview = await window.orca.plugin.request('memory.overview', {}, { timeoutMs: 15_000 })
  } catch (err) {
    toast(`读取记忆状态失败：${err?.message || err}`)
  }
  render()
}

async function openMemoryHub(tab = null) {
  if (state.openingHub) return
  state.openingHub = true
  render()
  try {
    const res = await window.orca.plugin.request('memory.openHub', { tab }, { timeoutMs: 12_000 })
    if (res?.opened) {
      toast('已打开「记忆全景大屏」')
    } else {
      toast('请在中间标签栏点「+」→「打开记忆全景大屏」', 5000)
    }
  } catch (err) {
    toast(`打开全景大屏失败：${err?.message || err}`, 5000)
  } finally {
    state.openingHub = false
    render()
  }
}

async function loadMemoryCatalog(category = state.memCatalogCat) {
  state.memCatalogCat = category
  state.loadingMemCatalog = true
  render()
  try {
    const res = await window.orca.plugin.request(
      'memory.catalog',
      { category, query: '', limit: 30 },
      { timeoutMs: 15_000 }
    )
    if (res?.ok) state.memCatalog = res
  } catch (err) {
    toast(`读取记忆目录失败：${err?.message || err}`)
  } finally {
    state.loadingMemCatalog = false
    render()
  }
}

async function toggleMemoryItemDetail(id) {
  if (state.expandedMemId === id) {
    state.expandedMemId = null
    render()
    return
  }
  state.expandedMemId = id
  if (state.memItemBodies[id]) {
    render()
    return
  }
  state.loadingMemItemId = id
  render()
  try {
    const res = await window.orca.plugin.request('memory.item', { id }, { timeoutMs: 12_000 })
    state.memItemBodies[id] = res?.ok && res.item ? res.item : { body: res?.error || '读取失败' }
  } catch (err) {
    state.memItemBodies[id] = { body: `读取失败：${err?.message || err}` }
  } finally {
    if (state.loadingMemItemId === id) state.loadingMemItemId = null
    render()
  }
}

async function runSearch() {
  if (!state.query.trim()) return
  state.searching = true
  render()
  try {
    state.searchResult = await window.orca.plugin.request(
      'memory.search',
      { query: state.query, scope: state.scope, agent: state.agent },
      { timeoutMs: 25_000 }
    )
  } catch (err) {
    toast(`检索失败：${err?.message || err}`)
  } finally {
    state.searching = false
    render()
  }
}

async function loadSessions() {
  state.loadingSessions = true
  render()
  try {
    const res = await window.orca.plugin.request('memory.sessions', { limit: 20 }, { timeoutMs: 12_000 })
    state.sessions = res?.sessions || []
  } catch (err) {
    toast(`读取会话列表失败：${err?.message || err}`)
  } finally {
    state.loadingSessions = false
    render()
  }
}

async function generateHandoff(sessionId) {
  state.loadingHandoff = true
  state.handoff = null
  render()
  try {
    const res = await window.orca.plugin.request('memory.handoff', { sessionId }, { timeoutMs: 15_000 })
    if (res?.ok && res.text) {
      state.handoff = res
      toast('脱敏交接包已生成')
    } else {
      toast(`生成失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    toast(`生成交接包失败：${err?.message || err}`)
  } finally {
    state.loadingHandoff = false
    render()
  }
}

async function toggleCandidatePreview(file) {
  if (state.expandedCandidate === file) {
    state.expandedCandidate = null
    render()
    return
  }
  state.expandedCandidate = file
  if (state.candidatePreviews[file]) {
    render()
    return
  }
  state.loadingCandidate = file
  render()
  try {
    const res = await window.orca.plugin.request('memory.candidateRead', { file }, { timeoutMs: 12_000 })
    if (res?.ok) {
      state.candidatePreviews[file] = res.text || '(空文件)'
    } else {
      state.candidatePreviews[file] = `读取失败：${res?.error || '未知错误'}`
    }
  } catch (err) {
    state.candidatePreviews[file] = `读取失败：${err?.message || err}`
  } finally {
    state.loadingCandidate = null
    render()
  }
}

// --- CLI Updater actions ---
let cliPollTimer = null

function syncCliPolling() {
  if (state.cliRun?.running) {
    if (!cliPollTimer) {
      cliPollTimer = setInterval(async () => {
        try {
          const snap = await window.orca.plugin.request('cli.state', {}, { timeoutMs: 10_000 })
          if (snap) {
            if (snap.discovery) state.cliDiscovery = snap.discovery
            if (snap.run !== undefined) state.cliRun = snap.run
            if (Array.isArray(snap.logs)) state.cliLogs = snap.logs
            render()
            if (!state.cliRun?.running) syncCliPolling()
          }
        } catch {
          // ignore transient poll error
        }
      }, 1400)
    }
  } else if (cliPollTimer) {
    clearInterval(cliPollTimer)
    cliPollTimer = null
  }
}

async function loadCliState() {
  state.cliChecking = true
  render()
  try {
    const snap = await window.orca.plugin.request('cli.state', {}, { timeoutMs: 25_000 })
    if (snap) {
      state.cliDiscovery = snap.discovery || null
      state.cliRun = snap.run || null
      state.cliLogs = Array.isArray(snap.logs) ? snap.logs : []
      if (state.cliRun?.running || state.cliLogs.length > 0) state.showCliLogs = true
      syncCliPolling()
    }
  } catch (err) {
    toast(`扫描 CLI 失败：${err?.message || err}`, 6000)
  } finally {
    state.cliChecking = false
    render()
  }
}

async function checkClis(refreshBrew = false) {
  state.cliChecking = true
  render()
  try {
    const res = await window.orca.plugin.request('cli.check', { refreshBrew }, { timeoutMs: 55_000 })
    if (res?.discovery) state.cliDiscovery = res.discovery
    if (res?.run !== undefined) state.cliRun = res.run
    toast(refreshBrew ? '已同步 Brew 索引并刷新' : '已刷新全部 CLI 版本')
  } catch (err) {
    toast(`检查失败：${err?.message || err}`)
  } finally {
    state.cliChecking = false
    render()
  }
}

async function triggerCliUpgrade({ ids = null, forceBusy = false } = {}) {
  state.showCliLogs = true
  render()
  try {
    const res = await window.orca.plugin.request(
      'cli.upgradeAll',
      { ids, forceBusy, skipBusy: state.skipBusy },
      { timeoutMs: 15_000 }
    )
    if (res?.run) {
      state.cliRun = res.run
      syncCliPolling()
      render()
    }
    if (res?.error) {
      toast(res.error, 6000)
    } else if (res?.started) {
      toast(`已启动升级（共 ${res.run?.total || 1} 项）`)
    } else if (res?.message) {
      toast(res.message)
    }
  } catch (err) {
    toast(`启动升级失败：${err?.message || err}`, 6000)
  }
}

async function cancelCliUpgrade() {
  try {
    await window.orca.plugin.request('cli.cancel', {}, { timeoutMs: 5000 })
    toast('已发送取消指令')
  } catch (err) {
    toast(`取消失败：${err?.message || err}`)
  }
}

async function clearCliLogs() {
  try {
    await window.orca.plugin.request('cli.clearLogs', {}, { timeoutMs: 5000 })
  } catch {
    // ignore
  }
  state.cliLogs = []
  render()
}

// --- Blurt (口喷机) actions ---
async function loadBlurtItems() {
  state.blurtLoading = true
  render()
  try {
    state.blurtData = await window.orca.plugin.request(
      'blurt.list',
      { state: state.blurtState, projectId: state.blurtProject, query: state.blurtQuery, limit: 30 },
      { timeoutMs: 12_000 }
    )
  } catch (err) {
    toast(`读取 Blurt 待办失败：${err?.message || err}`, 5000)
  } finally {
    state.blurtLoading = false
    render()
  }
}

async function launchBlurt(action) {
  try {
    const res = await window.orca.plugin.request('blurt.launch', { action }, { timeoutMs: 8000 })
    if (res?.ok) {
      toast(action === 'record' ? '已唤起 Blurt 录屏口喷（⌥R）' : '已打开 Blurt 主窗口')
    } else {
      toast(`唤起失败：${res?.error || '未知错误'}`, 5000)
    }
  } catch (err) {
    toast(`唤起 Blurt 失败：${err?.message || err}`, 5000)
  }
}

async function dispatchBlurtToConductor(item) {
  state.blurtDispatchingUid = item.uid
  state.blurtLastReply = null
  render()
  try {
    const res = await window.orca.plugin.request('blurt.dispatchConductor', { item }, { timeoutMs: 20_000 })
    if (res?.ok) {
      state.blurtLastReply = { ok: true, title: item.title, text: res.reply || '已派发至 Conductor' }
      toast('已派发至 Conductor Super-Agent')
    } else {
      state.blurtLastReply = { ok: false, title: item.title, text: res?.error || '派发失败' }
      toast(`派发失败：${res?.error || '未知错误'}`, 5000)
    }
  } catch (err) {
    state.blurtLastReply = { ok: false, title: item.title, text: String(err?.message || err) }
    toast(`派发异常：${err?.message || err}`, 5000)
  } finally {
    state.blurtDispatchingUid = null
    render()
  }
}

async function loadProjectHub() {
  state.loadingProjects = true
  render()
  try {
    state.projectHub = await window.orca.plugin.request('projects.snapshot', { limit: 90 }, { timeoutMs: 20_000 })
    if (!state.selectedProjectId && state.projectHub?.projects?.length > 0) {
      const firstNonEmpty = state.projectHub.projects.find((p) => p.sessionCount > 0) || state.projectHub.projects[0]
      state.selectedProjectId = firstNonEmpty?.id || null
    }
  } catch (err) {
    toast(`读取项目聚合失败：${err?.message || err}`, 5000)
  } finally {
    state.loadingProjects = false
    render()
  }
}

async function assignSessionProject(sessionKey, projectId) {
  try {
    const res = await window.orca.plugin.request('projects.assign', { sessionKey, projectId }, { timeoutMs: 15_000 })
    if (res?.snapshot) state.projectHub = res.snapshot
    toast('已更新会话归属项目')
    render()
  } catch (err) {
    toast(`归类失败：${err?.message || err}`, 5000)
  }
}

async function submitNewProject() {
  const name = state.newProjectName.trim()
  if (!name) return
  try {
    const res = await window.orca.plugin.request(
      'projects.add',
      { name, keywords: state.newProjectKeywords },
      { timeoutMs: 15_000 }
    )
    if (res?.snapshot) state.projectHub = res.snapshot
    if (res?.projectId) state.selectedProjectId = res.projectId
    state.newProjectName = ''
    state.newProjectKeywords = ''
    state.showAddProject = false
    toast(`已新增项目「${name}」并重新归类`)
    render()
  } catch (err) {
    toast(`创建项目失败：${err?.message || err}`, 5000)
  }
}

async function generateProjectBundle(project, { dispatch = false } = {}) {
  if (!project || state.buildingBundle) return
  const checked = project.sessions.filter((s) => state.selectedSessionKeys.has(s.key))
  const targets = checked.length > 0 ? checked.slice(0, 4) : project.sessions.slice(0, 3)
  if (targets.length === 0) {
    toast('该项目暂无可合并的会话')
    return
  }
  state.buildingBundle = true
  render()
  try {
    const res = await window.orca.plugin.request(
      'projects.bundle',
      { projectName: project.name, sessions: targets },
      { timeoutMs: 25_000 }
    )
    if (res?.ok && res.text) {
      state.projectBundle = { projectName: project.name, count: res.count, text: res.text }
      if (dispatch) {
        const dRes = await window.orca.plugin.request(
          'memory.handoffToConductor',
          { sessionId: `项目:${project.name}`, text: res.text },
          { timeoutMs: 25_000 }
        )
        if (dRes?.ok) {
          toast(`已将「${project.name}」${res.count} 条跨 Agent 上下文送入 Conductor Super-Agent`)
        } else {
          toast(`交接包已生成，但派发 Conductor 失败：${dRes?.error || '未知错误'}`, 5000)
        }
      } else {
        toast(`已合并「${project.name}」${res.count} 条跨 Agent 脱敏上下文`)
      }
    } else {
      toast(`合并失败：${res?.error || '未知错误'}`, 5000)
    }
  } catch (err) {
    toast(`合并异常：${err?.message || err}`, 5000)
  } finally {
    state.buildingBundle = false
    render()
  }
}

async function runAiTriage() {
  if (state.triaging) return
  state.triaging = true
  render()
  try {
    const res = await window.orca.plugin.request('projects.triage', { limit: 120 }, { timeoutMs: 35_000 })
    if (res?.ok) {
      state.triagePlan = { source: res.source || 'heuristic', suggestions: res.suggestions || [] }
      if ((res.suggestions || []).length === 0) {
        toast('当前没有待归类的历史会话')
      } else {
        toast(`已完成 ${res.suggestions.length} 条待归类分拣（${res.source === 'llm' ? 'AI 智能' : '规则兜底'}）`)
      }
    } else {
      toast(`分拣失败：${res?.error || '未知错误'}`, 5000)
    }
  } catch (err) {
    toast(`分拣异常：${err?.message || err}`, 5000)
  } finally {
    state.triaging = false
    render()
  }
}

async function applyAiTriage() {
  if (!state.triagePlan || state.applyingTriage) return
  const picked = (state.triagePlan.suggestions || []).filter((x) => x.selected && x.action !== 'keep')
  if (picked.length === 0) {
    toast('请至少勾选 1 条建议')
    return
  }
  state.applyingTriage = true
  render()
  try {
    const res = await window.orca.plugin.request(
      'projects.applyTriage',
      { items: picked },
      { timeoutMs: 20_000 }
    )
    if (res?.snapshot) state.projectHub = res.snapshot
    state.triagePlan = null
    toast(`已应用分拣：归入项目 ${res?.assigned || 0} 条 · 归档非开发 ${res?.archived || 0} 条${res?.createdProjects ? ` · 新建 ${res.createdProjects} 项目` : ''}`)
  } catch (err) {
    toast(`应用分拣失败：${err?.message || err}`, 5000)
  } finally {
    state.applyingTriage = false
    render()
  }
}

async function generateProjectDigest(project) {
  if (!project || state.exportingDigest) return
  const checked = project.sessions.filter((s) => state.selectedSessionKeys.has(s.key))
  const targets = checked.length > 0 ? checked.slice(0, 8) : project.sessions.slice(0, 8)
  if (targets.length === 0) {
    toast('该项目暂无可整理的会话')
    return
  }
  state.exportingDigest = true
  render()
  try {
    const res = await window.orca.plugin.request(
      'projects.digest',
      { projectName: project.name, sessions: targets },
      { timeoutMs: 35_000 }
    )
    if (res?.ok && res.markdown) {
      state.projectDigest = { ...res, saved: false }
      toast(`已生成「${project.name}」跨 Agent 历史总览（${res.sessionCount} 条）`)
    } else {
      toast(`生成总览失败：${res?.error || '未知错误'}`, 5000)
    }
  } catch (err) {
    toast(`生成总览异常：${err?.message || err}`, 5000)
  } finally {
    state.exportingDigest = false
    render()
  }
}

async function saveProjectDigestToMemfw() {
  if (!state.projectDigest?.markdown || state.savingDigest) return
  state.savingDigest = true
  render()
  try {
    const res = await window.orca.plugin.request(
      'projects.saveDigest',
      { projectName: state.projectDigest.projectName, markdown: state.projectDigest.markdown },
      { timeoutMs: 20_000 }
    )
    if (res?.ok) {
      state.projectDigest.saved = true
      toast(`已沉淀至 memfw 长期记忆：${res.title || ''}`)
    } else {
      toast(`沉淀失败：${res?.error || '未知错误'}`, 5000)
    }
  } catch (err) {
    toast(`沉淀异常：${err?.message || err}`, 5000)
  } finally {
    state.savingDigest = false
    render()
  }
}

async function mountProjectToSidebar(project) {
  if (!project || state.mountingSidebarId === project.id) return
  state.mountingSidebarId = project.id
  render()
  try {
    const res = await window.orca.plugin.request(
      'projects.mountSidebar',
      { project, sessions: project.sessions || [] },
      { timeoutMs: 25_000 }
    )
    if (res?.snapshot) state.projectHub = res.snapshot
    if (res?.ok) {
      toast(`已挂载「${project.name}」到 Orca 左侧项目栏 (${res.kind}${res.managed ? ' · 已同步简报/索引' : ''})`)
    } else {
      toast(`挂载失败：${res?.error || '未知错误'}`, 5000)
    }
  } catch (err) {
    toast(`挂载异常：${err?.message || err}`, 5000)
  } finally {
    state.mountingSidebarId = null
    render()
  }
}

async function syncAllToOrcaSidebar() {
  if (state.syncingSidebar) return
  state.syncingSidebar = true
  render()
  try {
    const res = await window.orca.plugin.request('projects.syncSidebar', {}, { timeoutMs: 45_000 })
    if (res?.snapshot) state.projectHub = res.snapshot
    toast(`已将 ${res?.mountedCount || 0}/${res?.total || 0} 个整理好的项目同步到 Orca 左侧项目栏`)
  } catch (err) {
    toast(`批量同步左侧栏失败：${err?.message || err}`, 5000)
  } finally {
    state.syncingSidebar = false
    render()
  }
}

function renderProjectHub() {
  const hub = state.projectHub
  const projects = hub?.projects || []
  const activeProj = projects.find((p) => p.id === state.selectedProjectId) || projects[0] || null
  const unassignedCount = Number(hub?.unassignedCount || 0)
  const archivedCount = Number(hub?.archivedCount || 0)
  const nodes = []

  // Top summary + AI Triage + New Project button
  nodes.push(el('div', { className: 'card' }, [
    el('div', { className: 'hero-top' }, [
      el('div', { className: 'hero-meta' }, [
        el('div', {
          className: 'hero-title',
          text: hub ? `跨 Agent 项目聚合 (${hub.totalSessions} 会话)` : '正在按项目聚合跨 Agent 会话…'
        }),
        el('div', {
          className: 'hero-sub',
          text: hub
            ? `已归拢 ${hub.rescuedCount} · 待归类 ${unassignedCount} · 已归档 ${archivedCount}`
            : '正在合并 Git 同仓 Worktree 与 memfw 记忆库…'
        })
      ]),
      el('div', { style: 'display:flex;gap:4px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end' }, [
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          disabled: state.syncingSidebar,
          title: '将所有已整理的开发/专题项目一键同步挂载到 Orca 左侧原生「项目」栏',
          text: state.syncingSidebar ? '同步中…' : '同步到左侧',
          onClick: syncAllToOrcaSidebar
        }),
        el('button', {
          className: `btn btn--xs${unassignedCount > 0 ? ' btn--primary' : ''}`,
          type: 'button',
          disabled: state.triaging || unassignedCount === 0,
          title: '用本地 DeepSeek-1214 / AI 模型批量分拣「待归类」会话（归入项目 / 新建项目 / 归档非开发）',
          text: state.triaging ? '分拣中…' : `AI 分拣${unassignedCount > 0 ? ` (${unassignedCount})` : ''}`,
          onClick: runAiTriage
        }),
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          text: state.showAddProject ? '取消' : '+ 新项目',
          onClick: () => { state.showAddProject = !state.showAddProject; render() }
        }),
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          disabled: state.loadingProjects,
          text: state.loadingProjects ? '刷新中…' : '刷新',
          onClick: loadProjectHub
        })
      ])
    ]),
    state.showAddProject
      ? el('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-top:8px;padding-top:8px;border-top:1px solid var(--border-subtle)' }, [
          el('input', {
            className: 'input',
            type: 'text',
            placeholder: '项目名（如：PhD 申请、SOAS ANT7511）',
            value: state.newProjectName,
            onInput: (e) => { state.newProjectName = e.target.value }
          }),
          el('div', { className: 'search-row' }, [
            el('input', {
              className: 'input',
              type: 'text',
              placeholder: '自动归类关键词（逗号分隔，如 phd, lancaster）',
              value: state.newProjectKeywords,
              onInput: (e) => { state.newProjectKeywords = e.target.value },
              onKeydown: (e) => { if (e.key === 'Enter') submitNewProject() }
            }),
            el('button', {
              className: 'btn btn--xs btn--primary',
              type: 'button',
              text: '添加',
              onClick: submitNewProject
            })
          ])
        ])
      : null
  ]))

  // AI Batch Triage Review Card
  if (state.triagePlan && state.triagePlan.suggestions.length > 0) {
    const sugs = state.triagePlan.suggestions
    const selectedCount = sugs.filter((x) => x.selected && x.action !== 'keep').length
    const projNameById = new Map(projects.map((p) => [p.id, p.name]))
    nodes.push(el('div', { className: 'card' }, [
      el('div', { className: 'hit-top', style: 'margin-bottom:6px' }, [
        el('span', {
          className: 'hit-title',
          text: `批量分拣建议 (${sugs.length} 条 · ${state.triagePlan.source === 'llm' ? 'AI' : '规则'})`
        }),
        el('div', { style: 'display:flex;gap:4px' }, [
          el('button', {
            className: 'btn btn--xs btn--primary',
            type: 'button',
            disabled: state.applyingTriage || selectedCount === 0,
            text: state.applyingTriage ? '应用中…' : `应用已选 (${selectedCount})`,
            onClick: applyAiTriage
          }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '关闭',
            onClick: () => { state.triagePlan = null; render() }
          })
        ])
      ]),
      el('div', { style: 'display:flex;flex-direction:column;gap:4px;max-height:240px;overflow-y:auto' }, sugs.map((item) => {
        const badgeText =
          item.action === 'archive'
            ? '归档非开发'
            : item.action === 'new_project'
              ? `+ 新项目: ${item.newProjectName}`
              : item.action === 'assign'
                ? `→ ${projNameById.get(item.projectId) || item.projectId}`
                : '保留待归类'
        const badgeCls = item.action === 'archive' ? 'pill' : item.action === 'keep' ? 'pill' : 'pill pill--ok'
        return el('label', {
          style: 'display:flex;align-items:flex-start;gap:6px;padding:4px 6px;border:1px solid var(--border-subtle);border-radius:6px;cursor:pointer;font-size:11px'
        }, [
          el('input', {
            type: 'checkbox',
            checked: Boolean(item.selected && item.action !== 'keep'),
            disabled: item.action === 'keep',
            style: 'margin-top:2px',
            onChange: (e) => {
              item.selected = Boolean(e.target.checked)
              render()
            }
          }),
          el('div', { style: 'min-width:0;flex:1' }, [
            el('div', { style: 'display:flex;justify-content:space-between;gap:4px;align-items:center' }, [
              el('span', { style: 'font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', text: `[${item.app}] ${item.title}` }),
              el('span', { className: badgeCls, style: 'flex-shrink:0', text: badgeText })
            ]),
            el('div', { className: 'section-sub', text: item.reason })
          ])
        ])
      }))
    ]))
  }

  // Project Selector Pills
  if (projects.length > 0) {
    nodes.push(el('div', { style: 'display:flex;flex-wrap:wrap;gap:5px' }, projects.map((p) =>
      el('button', {
        className: `btn btn--xs${activeProj?.id === p.id ? ' btn--primary' : ''}`,
        style: p.id === '__archived__' ? 'opacity:0.75' : '',
        type: 'button',
        onClick: () => {
          state.selectedProjectId = p.id
          state.projectBundle = null
          state.projectDigest = null
          render()
        }
      }, [
        `${p.id === 'unassigned' ? '无项目·纯对话' : p.id === '__archived__' ? '已归档' : p.name} (${p.sessionCount})`
      ])
    )))
  }

  // Generated Cross-Agent Project Digest (Markdown Progress Review) Card
  if (state.projectDigest) {
    const dig = state.projectDigest
    nodes.push(el('div', { className: 'card' }, [
      el('div', { className: 'hit-top' }, [
        el('span', { className: 'hit-title', text: `${dig.projectName} · 过往任务总览 (${dig.sessionCount} 条)` }),
        el('div', { style: 'display:flex;gap:4px;flex-wrap:wrap' }, [
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '复制 MD',
            onClick: () => copyText(dig.markdown, '项目总览 Markdown 已复制')
          }),
          dig.saved
            ? el('span', { className: 'pill pill--ok', text: '已入记忆' })
            : el('button', {
                className: 'btn btn--xs btn--primary',
                type: 'button',
                disabled: state.savingDigest,
                text: state.savingDigest ? '沉淀中…' : '沉淀 memfw',
                onClick: saveProjectDigestToMemfw
              }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '关闭',
            onClick: () => { state.projectDigest = null; render() }
          })
        ])
      ]),
      el('div', { className: 'handoff-box', text: dig.markdown })
    ]))
  }

  // Generated Cross-Agent Project Bundle Card
  if (state.projectBundle) {
    nodes.push(el('div', { className: 'card' }, [
      el('div', { className: 'hit-top' }, [
        el('span', { className: 'hit-title', text: `${state.projectBundle.projectName} · ${state.projectBundle.count} 条跨 Agent 脱敏合集` }),
        el('div', { style: 'display:flex;gap:4px' }, [
          el('button', {
            className: 'btn btn--xs btn--primary',
            type: 'button',
            text: '复制',
            onClick: () => copyText(state.projectBundle.text, '项目脱敏上下文已复制')
          }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '关闭',
            onClick: () => { state.projectBundle = null; render() }
          })
        ])
      ]),
      el('div', { className: 'handoff-box', text: state.projectBundle.text })
    ]))
  }

  // Selected Project Detail & Cross-Agent Sessions
  if (activeProj) {
    const checkedCount = activeProj.sessions.filter((s) => state.selectedSessionKeys.has(s.key)).length
    const realProjects = projects.filter((p) => p.id !== 'unassigned' && p.id !== '__archived__')
    const isArchivedView = activeProj.id === '__archived__'
    const isRealProject = activeProj.id !== 'unassigned' && !isArchivedView
    nodes.push(el('div', { className: 'section-head' }, [
      el('div', { style: 'display:flex;align-items:center;gap:5px;min-width:0;flex-wrap:wrap' }, [
        el('span', { text: `${activeProj.name} · ${activeProj.agents.join(' / ') || '暂无 Agent'}` }),
        isRealProject && activeProj.inOrcaSidebar
          ? el('span', { className: 'pill pill--ok', title: activeProj.sidebarPath || '', text: '已在左侧 ✓' })
          : null
      ]),
      el('div', { style: 'display:flex;gap:4px;flex-wrap:wrap' }, [
        isRealProject
          ? el('button', {
              className: 'btn btn--xs',
              type: 'button',
              disabled: state.mountingSidebarId === activeProj.id,
              title: activeProj.inOrcaSidebar
                ? '重新同步简报/过往任务索引到左侧项目目录'
                : '将该整理好的项目直接挂载到 Orca 左侧原生「项目」栏',
              text: state.mountingSidebarId === activeProj.id
                ? '挂载中…'
                : activeProj.inOrcaSidebar
                  ? '同步索引'
                  : '挂到左侧栏',
              onClick: () => mountProjectToSidebar(activeProj)
            })
          : null,
        activeProj.sessionCount > 0 && !isArchivedView
          ? el('button', {
              className: 'btn btn--xs',
              type: 'button',
              disabled: state.exportingDigest,
              title: '浓缩该项目跨所有 Agent 的过往任务为 Markdown 复盘总览，并可一键存入 memfw',
              text: state.exportingDigest ? '整理中…' : '总览复盘',
              onClick: () => generateProjectDigest(activeProj)
            })
          : null,
        activeProj.sessionCount > 0 && !isArchivedView
          ? el('button', {
              className: 'btn btn--xs',
              type: 'button',
              disabled: state.buildingBundle,
              text: state.buildingBundle ? '合并中…' : (checkedCount > 0 ? `合并已选 (${checkedCount})` : '合并前 3 条'),
              onClick: () => generateProjectBundle(activeProj, { dispatch: false })
            })
          : null,
        activeProj.sessionCount > 0 && !isArchivedView
          ? el('button', {
              className: 'btn btn--xs btn--primary',
              type: 'button',
              disabled: state.buildingBundle,
              text: '送进 Conductor',
              onClick: () => generateProjectBundle(activeProj, { dispatch: true })
            })
          : null
      ])
    ]))

    if (activeProj.sessions.length === 0) {
      nodes.push(el('div', {
        className: 'empty',
        text: isArchivedView
          ? '暂无已归档的非开发对话'
          : '该项目暂无已归类会话（可在「待归类」里用 AI 分拣或手动归入）'
      }))
    } else {
      const ATTR_LABEL = { manual: '手动', path: '同仓', keyword: '智能', archived: '已归档', none: '未归类' }
      for (const s of activeProj.sessions.slice(0, 30)) {
        const isChecked = state.selectedSessionKeys.has(s.key)
        const moveSelect = el('select', {
          className: 'select',
          style: 'font-size:10.5px;padding:1px 4px;max-width:104px',
          onChange: (e) => assignSessionProject(s.key, e.target.value)
        }, [
          el('option', { value: 'unassigned', text: '无项目 · 纯对话', selected: s.projectId === 'unassigned' }),
          ...realProjects.map((p) => el('option', { value: p.id, text: `→ ${p.name}`, selected: s.projectId === p.id })),
          el('option', { value: '__archived__', text: '归档/非开发', selected: s.projectId === '__archived__' })
        ])

        nodes.push(el('div', { className: 'hit-card' }, [
          el('div', { className: 'hit-top' }, [
            el('label', { style: 'display:flex;align-items:center;gap:6px;min-width:0;cursor:pointer' }, [
              el('input', {
                type: 'checkbox',
                checked: isChecked,
                onChange: (e) => {
                  if (e.target.checked) state.selectedSessionKeys.add(s.key)
                  else state.selectedSessionKeys.delete(s.key)
                  render()
                }
              }),
              el('span', { className: 'hit-title', text: s.title })
            ]),
            el('div', { style: 'display:flex;gap:4px;flex-shrink:0;align-items:center' }, [
              el('span', { className: 'pill', text: s.app }),
              el('span', { className: `pill${s.attribution === 'manual' ? ' pill--ok' : ''}`, text: ATTR_LABEL[s.attribution] || '' })
            ])
          ]),
          s.snippet ? el('div', { className: 'hit-snippet', text: s.snippet }) : null,
          el('div', { className: 'hit-meta' }, [
            el('span', { className: 'section-sub mono', text: `${fmtDate(s.updatedAt)}${s.turnCount ? ` · ${s.turnCount} turns` : ''}` }),
            el('div', { style: 'display:flex;gap:4px;align-items:center' }, [
              el('button', {
                className: 'btn btn--xs',
                type: 'button',
                title: isArchivedView ? '恢复到待归类列表' : '标记为非开发/已归档，移出主项目视图',
                text: isArchivedView ? '恢复' : '归档',
                onClick: () => assignSessionProject(s.key, isArchivedView ? 'unassigned' : '__archived__')
              }),
              moveSelect
            ])
          ])
        ]))
      }
    }
  }

  return nodes
}

async function dispatchHandoffToConductor() {
  if (!state.handoff?.text || state.dispatchingHandoff) return
  state.dispatchingHandoff = true
  render()
  try {
    const res = await window.orca.plugin.request(
      'memory.handoffToConductor',
      { sessionId: state.handoff.sessionId, text: state.handoff.text },
      { timeoutMs: 25_000 }
    )
    if (res?.ok) {
      toast('已带入脱敏交接包并交由 Conductor Super-Agent 续跑')
    } else {
      toast(`派发失败：${res?.error || '未知错误'}`, 5000)
    }
  } catch (err) {
    toast(`派发异常：${err?.message || err}`, 5000)
  } finally {
    state.dispatchingHandoff = false
    render()
  }
}

// --- Memory views (focused on memfw unique capabilities; raw history is in Orca native panel) ---
function renderMemorySearch() {
  const controls = el('div', { className: 'card' }, [
    el('div', { className: 'search-row' }, [
      el('input', {
        className: 'input',
        type: 'text',
        placeholder: '检索 memfw 长期记忆、决策记录与跨机脱敏摘要…',
        value: state.query,
        onInput: (e) => { state.query = e.target.value },
        onKeydown: (e) => { if (e.key === 'Enter') runSearch() }
      }),
      el('button', {
        className: 'btn btn--primary',
        type: 'button',
        disabled: state.searching,
        text: state.searching ? '检索中…' : '检索',
        onClick: runSearch
      })
    ]),
    el('div', {
      className: 'section-sub',
      style: 'margin-top:6px',
      text: '原始聊天记录请直接看右侧第 2 个 Orca 原生「智能体会话历史」面板；此处专注 memfw 长期记忆与跨厂脱敏交接。'
    })
  ])

  const nodes = [controls]
  const res = state.searchResult
  if (!res) {
    const cat = state.memCatalog
    const cats = (cat?.categories || []).filter((c) => c.count > 0 && c.id !== 'other')
    if (cats.length > 0) {
      nodes.push(el('div', { className: 'mem-cat-bar' }, cats.map((c) =>
        el('button', {
          className: `btn btn--xs${state.memCatalogCat === c.id ? ' btn--primary' : ''}`,
          type: 'button',
          text: `${c.label} ${c.count}`,
          onClick: () => loadMemoryCatalog(c.id)
        })
      )))
    }
    const items = cat?.items || []
    if (!cat && state.loadingMemCatalog) {
      nodes.push(el('div', { className: 'empty', text: '正在加载 fleet-vault 长期记忆目录…' }))
      return nodes
    }
    if (items.length === 0) {
      nodes.push(el('div', { className: 'empty', text: '当前分类下暂无长期记忆，可点击上方「全景大屏」浏览全库' }))
      return nodes
    }
    const CAT_ZH = { project: '项目', reference: '参考', feedback: '规范', decision: '决策', user: '偏好', change: '变更', other: '其他' }
    nodes.push(el('div', { className: 'section-head' }, [
      el('span', { text: `最近记忆 (${cat.matchedTotal ?? items.length})` }),
      el('button', {
        className: 'btn btn--xs',
        type: 'button',
        text: '大屏阅读 →',
        onClick: openMemoryHub
      })
    ]))
    for (const m of items.slice(0, 20)) {
      const isOpen = state.expandedMemId === m.id
      const detail = state.memItemBodies[m.id]
      const loadingBody = state.loadingMemItemId === m.id
      nodes.push(el('div', { className: 'hit-card' }, [
        el('div', {
          className: 'hit-top',
          style: 'cursor:pointer',
          onClick: () => toggleMemoryItemDetail(m.id)
        }, [
          el('span', { className: 'hit-title', text: `${isOpen ? '▾ ' : '▸ '}${m.title}` }),
          el('span', { className: 'pill', text: CAT_ZH[m.category] || m.category })
        ]),
        m.summary && !isOpen ? el('div', { className: 'hit-snippet', text: m.summary }) : null,
        isOpen
          ? el('div', { className: 'cand-preview', text: loadingBody ? '正在脱敏读取全文…' : (detail?.body || m.summary || '(正文为空)') })
          : null,
        el('div', { className: 'hit-meta' }, [
          el('span', { className: 'section-sub mono', text: fmtDate(m.updatedAt) }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '复制喂 Agent',
            onClick: () => copyText(`# ${m.title}\n\n${detail?.body || m.summary || ''}`.trim(), '已复制脱敏长期记忆')
          })
        ])
      ]))
    }
    return nodes
  }

  nodes.push(el('div', { className: 'section-head' }, [
    el('span', { text: `memfw 长期记忆与摘要 (${res.memoryHits.length + res.convHits.length})` }),
    el('span', { className: 'section-sub', text: `fleet-vault · ${res.elapsedMs}ms` })
  ]))

  if (res.memoryHits.length === 0 && res.convHits.length === 0) {
    nodes.push(el('div', { className: 'empty', text: res.memfwError || 'memfw 记忆库无命中' }))
  } else {
    for (const m of res.memoryHits) {
      const metaParts = [m.source, m.tier, m.why, fmtDate(m.updatedAt)].filter(Boolean).join(' · ')
      nodes.push(el('div', { className: 'hit-card' }, [
        el('div', { className: 'hit-top' }, [
          el('span', { className: 'hit-title', text: m.title }),
          el('span', { className: 'pill pill--ok', text: m.layer })
        ]),
        m.snippet ? el('div', { className: 'hit-snippet', text: m.snippet }) : null,
        el('div', { className: 'hit-meta' }, [
          el('span', { className: 'section-sub mono', text: metaParts || m.id }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '复制喂给 Agent',
            onClick: () => copyText(`${m.title}\n${m.snippet || ''}`.trim(), '已复制长期记忆')
          })
        ])
      ]))
    }
    for (const c of res.convHits) {
      nodes.push(el('div', { className: 'hit-card' }, [
        el('div', { className: 'hit-top' }, [
          el('span', { className: 'hit-title', text: c.title }),
          el('span', { className: 'pill', text: c.app })
        ]),
        c.snippet ? el('div', { className: 'hit-snippet', text: c.snippet }) : null,
        c.sessionId
          ? el('div', { className: 'hit-meta' }, [
              el('span', { className: 'section-sub mono', text: fmtDate(c.updatedAt) }),
              el('button', {
                className: 'btn btn--xs',
                type: 'button',
                text: '生成脱敏交接包',
                onClick: () => {
                  state.memTab = 'sessions'
                  generateHandoff(c.sessionId)
                }
              })
            ])
          : null
      ]))
    }
  }
  return nodes
}

function renderMemorySessions() {
  const nodes = []
  if (state.loadingHandoff) {
    nodes.push(el('div', { className: 'card', text: '正在生成脱敏交接包…' }))
  } else if (state.handoff) {
    nodes.push(el('div', { className: 'card' }, [
      el('div', { className: 'hit-top' }, [
        el('span', { className: 'hit-title', text: `脱敏交接包 · ${state.handoff.sessionId.slice(0, 14)}` }),
        el('div', { style: 'display:flex;gap:4px;flex-wrap:wrap' }, [
          el('button', {
            className: 'btn btn--xs btn--primary',
            type: 'button',
            disabled: state.dispatchingHandoff,
            text: state.dispatchingHandoff ? '派发中…' : '派给 Conductor 续跑',
            onClick: dispatchHandoffToConductor
          }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '复制',
            onClick: () => copyText(state.handoff.text, '脱敏交接包已复制')
          }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '关闭',
            onClick: () => { state.handoff = null; render() }
          })
        ])
      ]),
      el('div', { className: 'handoff-box', text: state.handoff.text })
    ]))
  }

  nodes.push(el('div', { className: 'section-head' }, [
    el('span', { text: `跨机/跨应用可交接会话 (${state.sessions.length})` }),
    el('button', {
      className: 'btn btn--xs',
      type: 'button',
      text: state.loadingSessions ? '刷新中…' : '刷新',
      onClick: loadSessions
    })
  ]))

  if (state.sessions.length === 0) {
    nodes.push(el('div', { className: 'empty', text: state.loadingSessions ? '正在读取近期会话…' : '暂无会话记录' }))
  } else {
    for (const s of state.sessions) {
      nodes.push(el('div', { className: 'hit-card' }, [
        el('div', { className: 'hit-top' }, [
          el('span', { className: 'hit-title', text: s.title }),
          el('span', { className: 'pill', text: s.app })
        ]),
        el('div', { className: 'hit-meta' }, [
          el('span', { className: 'section-sub mono', text: `${fmtDate(s.updatedAt)}${s.turnCount ? ` · ${s.turnCount} turns` : ''}` }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '生成交接包',
            onClick: () => generateHandoff(s.sessionId)
          })
        ])
      ]))
    }
  }
  return nodes
}

function renderPipeBar(label, done, pending, failed = 0) {
  const total = done + pending + failed
  const pDone = total > 0 ? (done / total) * 100 : 0
  const pPending = total > 0 ? (pending / total) * 100 : 0
  const pFailed = total > 0 ? (failed / total) * 100 : 0
  const pct = total > 0 ? Math.round(pDone) : 0
  return el('div', { className: 'pipe-item' }, [
    el('div', { className: 'pipe-head' }, [
      el('span', { text: label }),
      el('span', {
        className: 'section-sub mono',
        text: `${pct}% · 完成 ${done.toLocaleString()} / 待处理 ${pending.toLocaleString()}${failed > 0 ? ` / 失败 ${failed}` : ''}`
      })
    ]),
    el('div', { className: 'pipe-track' }, [
      pDone > 0 ? el('div', { className: 'pipe-seg--ok', style: `width:${pDone.toFixed(2)}%` }) : null,
      pPending > 0 ? el('div', { className: 'pipe-seg--warn', style: `width:${pPending.toFixed(2)}%` }) : null,
      pFailed > 0 ? el('div', { className: 'pipe-seg--err', style: `width:${pFailed.toFixed(2)}%` }) : null
    ])
  ])
}

async function loadHa500Candidates() {
  if (state.candLoading) return
  state.candLoading = true
  render()
  try {
    const res = await request('candidates.list', { limit: 120 }, 20000)
    state.candData = res
    if (res?.ok === false && res?.error) {
      toast(res.error)
    }
  } catch (err) {
    state.candData = { ok: false, items: [], stats: null, error: err?.message || String(err) }
    toast(`加载权威库候选失败：${err?.message || err}`)
  } finally {
    state.candLoading = false
    render()
  }
}

async function toggleHa500CandidateDetail(id) {
  if (state.candExpandedId === id) {
    state.candExpandedId = null
    render()
    return
  }
  state.candExpandedId = id
  if (state.candBodies[id]) {
    render()
    return
  }
  state.candBodyLoadingId = id
  render()
  try {
    const res = await request('candidates.show', { id }, 20000)
    if (res?.ok) {
      state.candBodies[id] = res
    } else {
      state.candBodies[id] = { body: `读取失败：${res?.error || '未知错误'}` }
    }
  } catch (err) {
    state.candBodies[id] = { body: `读取失败：${err?.message || err}` }
  } finally {
    state.candBodyLoadingId = null
    render()
  }
}

async function submitHa500CandidateDecision(id, decision) {
  if (state.candDecidingId) return
  state.candDecidingId = id
  render()
  try {
    const reason = (state.candReasons[id] || '').trim()
    const res = await request('candidates.decide', { id, decision, reason }, 25000)
    if (res?.ok) {
      if (res.list?.ok) {
        state.candData = res.list
      } else if (state.candData?.items) {
        state.candData.items = state.candData.items.filter((x) => x.id !== id)
      }
      if (state.candExpandedId === id) state.candExpandedId = null
      delete state.candReasons[id]
      toast(decision === 'approve' ? '✓ 已人工确认入库到权威记忆库（已触发同步）' : '已拒绝并归档到 rejected（已触发同步）')
    } else {
      toast(res?.error || '提交审阅决定失败')
    }
  } catch (err) {
    toast(`审阅提交失败：${err?.message || err}`)
  } finally {
    state.candDecidingId = null
    render()
  }
}

function renderHa500CandidateReview() {
  const cd = state.candData
  const stats = cd?.stats
  const items = cd?.items || []
  const q = state.candQuery.trim().toLowerCase()
  const filtered = items.filter((item) => {
    if (state.candFilter === 'remember' && item.source !== 'remember') return false
    if (state.candFilter === 'imports' && !item.source.startsWith('imports')) return false
    if (!q) return true
    return (
      (item.title || '').toLowerCase().includes(q) ||
      (item.id || '').toLowerCase().includes(q) ||
      (item.source || '').toLowerCase().includes(q) ||
      (item.type || '').toLowerCase().includes(q)
    )
  })

  const nodes = [
    el('div', { className: 'card' }, [
      el('div', { className: 'section-head' }, [
        el('span', { text: 'memfw 记忆候选人工筛选（权威库）' }),
        el('div', { style: 'display:flex;gap:4px;' }, [
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            disabled: state.candLoading,
            text: state.candLoading ? '同步中…' : '刷新',
            onClick: loadHa500Candidates
          }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            title: '复制 memfw-ui 网页审阅台启动命令',
            text: 'Web 审阅台',
            onClick: () => copyText('~/.local/share/memfw/bin/memfw-review.sh', '已复制 Web 审阅台启动命令')
          })
        ])
      ]),
      el('div', {
        className: 'section-sub',
        text: stats
          ? `待审 ${stats.pendingTotal}（remember ${stats.pendingRemember} · imports ${Math.max(0, stats.pendingTotal - stats.pendingRemember)}）· 已通过 ${stats.approved} · 已拒绝 ${stats.rejected} · 决定直接写入远端权威库并自动同步本机`
          : (cd?.error || '直接连接 ~/.conductor/fleet.json 配置的权威记忆库筛选候选记忆。')
      }),
      el('div', { style: 'display:flex;gap:6px;align-items:center;margin-top:6px;' }, [
        el('input', {
          className: 'input',
          type: 'text',
          value: state.candQuery,
          placeholder: '搜索候选标题、来源或类型…',
          style: 'flex:1;',
          onInput: (e) => {
            state.candQuery = e.target.value
            render()
          }
        })
      ]),
      el('div', { className: 'seg', style: 'margin-top:6px;' }, [
        ...[
          ['all', `全部 (${items.length})`],
          ['remember', `记住 (${items.filter((x) => x.source === 'remember').length})`],
          ['imports', `导入 (${items.filter((x) => x.source.startsWith('imports')).length})`]
        ].map(([fid, label]) =>
          el('button', {
            className: `seg-btn${state.candFilter === fid ? ' is-active' : ''}`,
            type: 'button',
            text: label,
            onClick: () => {
              state.candFilter = fid
              render()
            }
          })
        )
      ])
    ])
  ]

  if (state.candLoading && !cd) {
    nodes.push(el('div', { className: 'empty', text: '正在连接权威记忆库拉取待审候选…' }))
    return nodes
  }

  if (cd?.ok === false) {
    nodes.push(el('div', { className: 'empty', text: cd.error || '无法连接权威候选库（可在 ~/.conductor/fleet.json 配置 reviewHost）' }))
    return nodes
  }

  if (filtered.length === 0) {
    nodes.push(el('div', { className: 'empty', text: items.length === 0 ? '全部待审候选已清空 🎉' : '没有匹配当前筛选条件的候选' }))
    return nodes
  }

  for (const c of filtered.slice(0, 60)) {
    const isOpen = state.candExpandedId === c.id
    const isLoadingBody = state.candBodyLoadingId === c.id
    const isDeciding = state.candDecidingId === c.id
    const detail = state.candBodies[c.id]
    const reasonVal = state.candReasons[c.id] || ''
    const sizeKb = c.bytes ? `${(c.bytes / 1024).toFixed(1)}KB` : ''

    nodes.push(el('div', { className: 'hit-card cand-row' }, [
      el('div', {
        className: 'hit-top',
        style: 'cursor:pointer;',
        onClick: () => toggleHa500CandidateDetail(c.id)
      }, [
        el('span', { className: 'hit-title', text: `${isOpen ? '▾ ' : '▸ '}${c.title}` }),
        el('span', { className: 'pill', text: c.source })
      ]),
      el('div', {
        className: 'section-sub mono',
        text: [c.type || null, c.created ? fmtDate(c.created) : null, sizeKb || null].filter(Boolean).join(' · ')
      }),
      isOpen
        ? el('div', { className: 'cand-preview' }, [
            el('div', {
              style: 'white-space:pre-wrap;word-break:break-word;',
              text: isLoadingBody ? '正在脱敏读取全文…' : (detail?.body || '(正文为空)')
            }),
            el('input', {
              className: 'input',
              type: 'text',
              value: reasonVal,
              placeholder: '可选：填写通过或拒绝理由…',
              style: 'width:100%;margin-top:8px;',
              onInput: (e) => { state.candReasons[c.id] = e.target.value }
            })
          ])
        : null,
      el('div', { className: 'cand-actions' }, [
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          text: isOpen ? '收起正文' : '查看全文',
          onClick: () => toggleHa500CandidateDetail(c.id)
        }),
        el('div', { style: 'display:flex;gap:5px;' }, [
          el('button', {
            className: 'btn btn--xs btn--ghost-danger',
            type: 'button',
            disabled: Boolean(state.candDecidingId),
            text: isDeciding ? '提交中…' : '拒绝',
            onClick: () => submitHa500CandidateDecision(c.id, 'reject')
          }),
          el('button', {
            className: 'btn btn--xs btn--primary',
            type: 'button',
            disabled: Boolean(state.candDecidingId),
            text: isDeciding ? '提交中…' : '通过入库',
            onClick: () => submitHa500CandidateDecision(c.id, 'approve')
          })
        ])
      ])
    ]))
  }

  return nodes
}

function renderMemoryVault() {
  const ov = state.overview
  const oi = ov?.orcaIndex
  const ms = ov?.memfwStatus
  const cs = ov?.convStatus
  const pc = ov?.pendingCounts || { total: 0, remember: 0, nightly: 0, imports: 0 }
  const livePending = state.candData?.stats?.pendingTotal ?? pc.total

  const nodes = [
    ...renderHa500CandidateReview(),
    el('div', { className: 'kpi-grid' }, [
      el('div', { className: 'kpi' }, [
        el('div', { className: 'kpi-label', text: 'Orca 实时消息索引' }),
        el('div', { className: 'kpi-val mono', text: oi ? oi.messagesIndexed.toLocaleString() : '—' })
      ]),
      el('div', { className: 'kpi' }, [
        el('div', { className: 'kpi-label', text: 'memfw 长期记忆' }),
        el('div', { className: 'kpi-val mono', text: ms ? String(ms.memories) : '—' })
      ]),
      el('div', { className: 'kpi' }, [
        el('div', { className: 'kpi-label', text: '会话摘要 (done)' }),
        el('div', { className: 'kpi-val mono', text: cs?.jobs?.['session_summary:done']?.toLocaleString() || '—' })
      ]),
      el('div', { className: 'kpi' }, [
        el('div', { className: 'kpi-label', text: '待审候选记忆' }),
        el('div', { className: 'kpi-val mono', text: String(livePending) })
      ])
    ])
  ]

  // 1. Pipeline health segmented bars
  if (cs?.jobs || cs?.episodes) {
    const sDone = cs.jobs?.['session_summary:done'] || 0
    const sPend = cs.jobs?.['session_summary:pending'] || 0
    const sFail = cs.jobs?.['session_summary:failed'] || 0
    const eDone = cs.episodes?.done || 0
    const ePend = cs.episodes?.pending || 0
    const s24 = Object.values(cs.summaries_24h || {}).reduce((acc, v) => acc + (Number(v) || 0), 0)
    const badPct = typeof cs.bad_output_share === 'number' ? `${(cs.bad_output_share * 100).toFixed(2)}%` : '—'
    const lastOk = cs.last_run?.status === 'ok'

    nodes.push(el('div', { className: 'card' }, [
      el('div', { className: 'section-head' }, [
        el('span', { text: '记忆流水线健康' }),
        el('span', {
          className: `pill ${lastOk ? 'pill--ok' : 'pill--warn'}`,
          text: cs.last_run ? `${lastOk ? '运行正常' : cs.last_run.status} · ${fmtDate(cs.last_run.finished_at)}` : '状态未知'
        })
      ]),
      renderPipeBar('会话摘要', sDone, sPend, sFail),
      renderPipeBar('情节提取', eDone, ePend, 0),
      el('div', { className: 'pipe-foot' }, [
        el('span', { className: 'mono', text: `24h 摘要 ${s24.toLocaleString()} · 异常率 ${badPct}` }),
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          title: '复制本地 memfw-ui 大屏控制台启动命令',
          text: '复制大屏命令',
          onClick: () => copyText('~/.local/share/memfw/bin/memfw-local-console.sh', '已复制大屏控制台命令')
        })
      ])
    ]))
  }

  // 2. Agent session distribution horizontal proportion bars
  if (oi?.sessionsByAgent) {
    const entries = Object.entries(oi.sessionsByAgent).sort((a, b) => b[1] - a[1])
    const maxVal = entries[0]?.[1] || 1
    const totalVal = entries.reduce((acc, [, v]) => acc + v, 0) || 1
    nodes.push(el('div', { className: 'card' }, [
      el('div', { className: 'section-head' }, [
        el('span', { text: `Agent 会话分布 (${entries.length})` }),
        el('span', { className: 'section-sub mono', text: `共 ${totalVal.toLocaleString()} 会话` })
      ]),
      el('div', { className: 'bar-list' },
        entries.slice(0, 8).map(([name, count]) => {
          const w = Math.max(4, Math.round((count / maxVal) * 100))
          return el('div', { className: 'bar-row' }, [
            el('span', { className: 'bar-name mono', text: name }),
            el('div', { className: 'bar-track' }, [
              el('div', { className: 'bar-fill', style: `width:${w}%` })
            ]),
            el('span', { className: 'bar-val mono', text: count.toLocaleString() })
          ])
        })
      )
    ]))
  }

  return nodes
}

async function loadTopicLibrary() {
  state.loadingTopics = true
  render()
  try {
    state.topicLib = await window.orca.plugin.request('topics.state', {}, { timeoutMs: 12_000 })
  } catch (err) {
    toast(`读取非开发主题库失败：${err?.message || err}`)
  } finally {
    state.loadingTopics = false
    render()
  }
}

async function triggerTopicArchive(opts = {}) {
  state.runningTopicArchive = true
  render()
  try {
    const res = await window.orca.plugin.request(
      'topics.run',
      { days: opts.days ?? 30, limit: opts.limit ?? 120, writeMemfw: true, fullRescan: Boolean(opts.fullRescan) },
      { timeoutMs: 115_000 }
    )
    if (res?.library) state.topicLib = res.library
    if (res?.ok) {
      toast(`增量整理完成：新增/更新 ${res.newlyProcessed || 0} 条，LLM 精炼 ${res.llmRefined || 0} 条`)
    } else {
      toast(`整理失败：${res?.error || (res?.failures || []).join('；') || '未知错误'}`)
    }
  } catch (err) {
    toast(`整理失败：${err?.message || err}`)
  } finally {
    state.runningTopicArchive = false
    render()
  }
}

async function moveTopicSession(sessionId, bucket) {
  state.movingTopicId = sessionId
  render()
  try {
    const res = await window.orca.plugin.request('topics.move', { sessionId, bucket }, { timeoutMs: 30_000 })
    if (res?.library) state.topicLib = res.library
    if (res?.ok) {
      toast('已更新主题归属并同步本地归档')
    } else {
      toast(`移动失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    toast(`移动失败：${err?.message || err}`)
  } finally {
    state.movingTopicId = null
    render()
  }
}

function renderNonDevTopics() {
  const lib = state.topicLib
  const buckets = lib?.buckets || []
  const byId = Object.fromEntries(buckets.map((b) => [b.id, b]))
  const studyN = byId.study?.count || 0
  const researchN = byId.research?.count || 0
  const personalN = byId.personal?.count || 0
  const noiseN = byId.noise?.count || 0
  const nonDevTotal = studyN + researchN + personalN

  const nodes = [
    el('div', { className: 'card' }, [
      el('div', { className: 'hero-top' }, [
        el('div', { className: 'hero-meta' }, [
          el('div', { className: 'hero-title', text: '非开发对话主题库' }),
          el('div', {
            className: 'hero-sub',
            text: lib?.lastRunAt
              ? `隔离存放于 ~/Documents/Agent-Archive/（不进左侧开发栏）· 上次整理 ${fmtDate(lib.lastRunAt)}`
              : '点击「增量整理」按学习/研究/个人/噪音自动归档（不污染开发工作区）'
          })
        ]),
        el('div', { style: 'display:flex;gap:4px;flex-shrink:0' }, [
          el('button', {
            className: 'btn btn--xs btn--primary',
            type: 'button',
            disabled: state.runningTopicArchive,
            text: state.runningTopicArchive ? '整理中…' : '增量整理',
            onClick: () => triggerTopicArchive({ days: 30, limit: 120 })
          }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '复制路径',
            onClick: () => copyText(lib?.archiveDir || '~/Documents/Agent-Archive', '已复制归档目录路径')
          })
        ])
      ]),
      el('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;margin-top:8px' }, [
        el('span', { className: 'pill pill--ok', text: `有效主题 ${nonDevTotal}` }),
        el('span', { className: 'pill', text: `已过滤噪音 ${noiseN}` }),
        el('span', { className: 'pill', text: `已隔离开发会话 ${lib?.devSkipped || 0}` })
      ])
    ]),
    el('div', { className: 'seg' }, [
      ...([
        ['all', `全部 ${nonDevTotal}`],
        ['study', `学习 ${studyN}`],
        ['research', `研究 ${researchN}`],
        ['personal', `个人 ${personalN}`],
        ['noise', `噪音 ${noiseN}`]
      ]).map(([id, label]) =>
        el('button', {
          className: `seg-btn${state.topicBucket === id ? ' is-active' : ''}`,
          type: 'button',
          text: label,
          onClick: () => {
            state.topicBucket = id
            render()
          }
        })
      )
    ]),
    el('div', { className: 'search-row' }, [
      el('input', {
        className: 'input',
        type: 'text',
        placeholder: '筛选非开发主题标题或摘要…',
        value: state.topicQuery,
        onInput: (e) => {
          state.topicQuery = e.target.value
          render()
        }
      })
    ])
  ]

  if (state.handoff?.text) {
    nodes.push(el('div', { className: 'card' }, [
      el('div', { className: 'section-head' }, [
        el('span', { text: '脱敏交接包（可粘贴给任意 Agent 续接）' }),
        el('div', { style: 'display:flex;gap:4px' }, [
          el('button', {
            className: 'btn btn--xs btn--primary',
            type: 'button',
            text: '复制',
            onClick: () => copyText(state.handoff.text, '已复制脱敏交接包')
          }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '关闭',
            onClick: () => { state.handoff = null; render() }
          })
        ])
      ]),
      el('div', { className: 'cand-preview', text: state.handoff.text })
    ]))
  }

  let list = []
  if (state.topicBucket === 'all') {
    list = [
      ...(byId.study?.sessions || []),
      ...(byId.research?.sessions || []),
      ...(byId.personal?.sessions || [])
    ].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  } else {
    list = byId[state.topicBucket]?.sessions || []
  }

  const q = state.topicQuery.trim().toLowerCase()
  if (q) {
    list = list.filter((s) =>
      `${s.title || ''} ${s.summary || ''} ${s.app || ''}`.toLowerCase().includes(q)
    )
  }

  const BUCKET_NAME = {
    study: '学习',
    research: '研究',
    personal: '个人',
    noise: '噪音'
  }

  if (state.loadingTopics && !lib) {
    nodes.push(el('div', { className: 'empty', text: '正在加载非开发主题库…' }))
  } else if (list.length === 0) {
    nodes.push(el('div', {
      className: 'empty',
      text: lib?.lastRunAt ? '当前筛选条件下暂无对话' : '尚未执行过整理，点击上方「增量整理」开始扫描'
    }))
  } else {
    const cards = list.slice(0, 60).map((s) => {
      const busy = state.movingTopicId === s.sessionId
      return el('div', { className: 'card' }, [
        el('div', { className: 'cli-top' }, [
          el('div', { className: 'cli-name-wrap' }, [
            el('span', { className: 'pill', text: BUCKET_NAME[s.kind] || s.kind }),
            el('span', { className: 'pill mono', text: s.app || 'agent' }),
            el('span', { className: 'cli-name', text: s.title || s.sessionId?.slice(0, 12) })
          ]),
          el('span', { className: 'hero-sub mono', text: `${fmtDate(s.updatedAt)} · ${s.turns || 0}轮` })
        ]),
        s.summary && s.summary !== s.title
          ? el('div', { className: 'hero-sub', style: 'margin-top:4px', text: s.summary })
          : null,
        el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:8px' }, [
          el('select', {
            className: 'select',
            disabled: busy,
            onChange: (e) => moveTopicSession(s.sessionId, e.target.value)
          }, [
            ['study', '学习与课程'],
            ['research', '研究与规划'],
            ['personal', '个人事务与写作'],
            ['noise', '移入碎片噪音'],
            ['dev', '归入开发（移出本库）']
          ].map(([val, label]) => el('option', { value: val, selected: s.kind === val, text: label }))),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            disabled: state.loadingHandoff,
            text: state.loadingHandoff ? '生成中…' : '交接包',
            onClick: () => generateHandoff(s.sessionId)
          })
        ])
      ])
    })
    nodes.push(...cards)
  }
  return nodes
}

function renderMemoryModule() {
  const pendingTotal =
    state.overview?.ha500PendingTotal ??
    state.candData?.stats?.pendingTotal ??
    state.overview?.pendingCounts?.total ??
    0
  const curatedCount = state.memCatalog?.curatedTotal ?? state.overview?.memfwStatus?.memory_documents ?? '—'
  const totalSessions = state.overview?.convStatus?.sessions_total ?? '—'
  const s24 = Object.values(state.overview?.convStatus?.summaries_24h || {}).reduce((acc, v) => acc + (Number(v) || 0), 0)

  const hubStrip = el('section', { className: 'card hero-card' }, [
    el('div', { className: 'hero-top' }, [
      el('div', { className: 'hero-meta' }, [
        el('div', { className: 'hero-title', text: '记忆全景中心（宽屏主界面）' }),
        el('div', {
          className: 'hero-sub mono',
          text: `会话 ${totalSessions} · 记忆 ${curatedCount} · 待审 ${pendingTotal} · 24h +${s24}`
        })
      ]),
      el('button', {
        className: 'btn btn--xs btn--primary',
        type: 'button',
        disabled: state.openingHub,
        text: state.openingHub ? '打开中…' : '打开大屏',
        onClick: () => openMemoryHub('projects')
      })
    ]),
    el('div', { className: 'row-actions', style: 'justify-content:flex-start;flex-wrap:wrap;gap:6px;margin-top:8px;' }, [
      el('button', {
        className: 'btn btn--xs',
        type: 'button',
        disabled: state.openingHub,
        text: '项目归因',
        onClick: () => openMemoryHub('projects')
      }),
      el('button', {
        className: `btn btn--xs${pendingTotal > 0 ? ' btn--primary' : ''}`,
        type: 'button',
        disabled: state.openingHub,
        text: pendingTotal > 0 ? `候选快审 (${pendingTotal})` : '候选快审',
        onClick: () => openMemoryHub('candidates')
      }),
      el('button', {
        className: 'btn btn--xs',
        type: 'button',
        disabled: state.openingHub,
        text: '知识地图',
        onClick: () => openMemoryHub('knowledge')
      }),
      el('button', {
        className: 'btn btn--xs',
        type: 'button',
        disabled: state.openingHub,
        text: '非开发主题',
        onClick: () => openMemoryHub('topics')
      })
    ])
  ])

  // Compact sidebar stays focused on instant dual-engine search; heavy tables live in center-pane .memhub
  const searchNodes = renderMemorySearch()
  return [hubStrip, ...searchNodes]
}

// --- CLI Updater view ---
function filteredClis() {
  const items = state.cliDiscovery?.items || []
  if (state.cliFilter === 'outdated') return items.filter((x) => x.outdated)
  if (state.cliFilter === 'brew') return items.filter((x) => x.channel === 'brew-cask' || x.channel === 'brew-formula')
  if (state.cliFilter === 'npm') return items.filter((x) => x.channel === 'npm')
  if (state.cliFilter === 'native') return items.filter((x) => x.channel === 'native')
  return items
}

function renderCliBadge(item, runInfo) {
  if (runInfo) {
    if (runInfo.status === 'running') return el('span', { className: 'pill pill--warn', text: '升级中…' })
    if (runInfo.status === 'queued') return el('span', { className: 'pill', text: '排队中' })
    if (runInfo.status === 'done') return el('span', { className: 'pill pill--ok', text: '已升级' })
    if (runInfo.status === 'failed') return el('span', { className: 'pill pill--err', text: '失败' })
    if (runInfo.status === 'skipped') return el('span', { className: 'pill', text: runInfo.detail || '已跳过' })
  }
  if (item.outdated) return el('span', { className: 'pill pill--warn', text: '可更新' })
  return el('span', { className: 'pill pill--ok', text: '最新' })
}

function renderCliModule() {
  const items = state.cliDiscovery?.items || []
  const outdatedCount = state.cliDiscovery?.outdatedCount ?? 0
  const running = Boolean(state.cliRun?.running)
  const refreshing = running && state.cliRun?.phase === 'refreshing'
  const itemElapsedSec =
    running && state.cliRun?.itemStartedAt
      ? Math.max(0, Math.floor((Date.now() - state.cliRun.itemStartedAt) / 1000))
      : 0
  const pct = state.cliRun && state.cliRun.total > 0
    ? Math.round((state.cliRun.completed / state.cliRun.total) * 100)
    : 0

  const heroChildren = [
    el('div', { className: 'hero-top' }, [
      el('div', { className: 'hero-meta' }, [
        el('div', {
          className: 'hero-title',
          text: refreshing
            ? '正在校验 CLI 最新版本…'
            : running
              ? `正在升级 ${state.cliRun.currentLabel || 'CLI'}…${itemElapsedSec >= 2 ? ` (${itemElapsedSec}s)` : ''}`
              : outdatedCount > 0
                ? `发现 ${outdatedCount} 个过期 CLI`
                : state.cliDiscovery
                  ? `已纳管 ${items.length} 个 Agent CLI`
                  : '正在盘点本机 Agent CLI…'
        }),
        el('div', {
          className: 'hero-sub',
          text: state.cliDiscovery
            ? `Homebrew / npm / 原生自更新 · 上次检查 ${fmtTime(state.cliDiscovery.ts)}`
            : '正在并行读取 brew、npm 与本地二进制版本'
        })
      ]),
      running
        ? el('button', {
            className: 'btn btn--danger',
            type: 'button',
            text: '取消升级',
            onClick: cancelCliUpgrade
          })
        : el('button', {
            className: 'btn btn--primary',
            type: 'button',
            disabled: state.cliChecking || outdatedCount === 0,
            text: outdatedCount > 0 ? `一键升级全部 (${outdatedCount})` : '已全部最新',
            onClick: () => triggerCliUpgrade({})
          })
    ]),
    el('div', { className: 'hero-actions' }, [
      el('label', { className: 'toggle-label' }, [
        el('input', {
          type: 'checkbox',
          checked: state.skipBusy,
          disabled: running,
          onChange: (e) => { state.skipBusy = e.target.checked; render() }
        }),
        '跳过运行中的 CLI（防打断活跃会话）'
      ]),
      el('button', {
        className: 'btn btn--xs',
        type: 'button',
        text: state.showCliLogs ? '隐藏日志' : `日志 (${state.cliLogs.length})`,
        onClick: () => { state.showCliLogs = !state.showCliLogs; render() }
      })
    ])
  ]

  if (state.cliRun) {
    heroChildren.push(el('div', { className: 'progress-wrap' }, [
      el('div', { className: 'progress-track' }, [
        el('div', { className: 'progress-fill', style: `width:${pct}%` })
      ]),
      el('div', { className: 'progress-text mono' }, [
        el('span', {
          text: running
            ? `${state.cliRun.completed}/${state.cliRun.total} · 成功 ${state.cliRun.succeeded} · 失败 ${state.cliRun.failed}`
            : `上次批量升级：成功 ${state.cliRun.succeeded} · 失败 ${state.cliRun.failed} · 跳过 ${state.cliRun.skipped}`
        }),
        el('span', { text: `${pct}%` })
      ])
    ]))
  }

  const brewCount = items.filter((x) => x.channel === 'brew-cask' || x.channel === 'brew-formula').length
  const npmCount = items.filter((x) => x.channel === 'npm').length
  const nativeCount = items.filter((x) => x.channel === 'native').length

  const filters = el('div', { className: 'seg' }, [
    ...([
      ['all', `全部 ${items.length}`],
      ['outdated', `可更新 ${outdatedCount}`],
      ['brew', `Brew ${brewCount}`],
      ['npm', `npm ${npmCount}`],
      ['native', `原生 ${nativeCount}`]
    ]).map(([id, label]) =>
      el('button', {
        className: `seg-btn${state.cliFilter === id ? ' is-active' : ''}`,
        type: 'button',
        text: label,
        onClick: () => { state.cliFilter = id; render() }
      })
    )
  ])

  const nodes = [renderBridgeCard(), el('div', { className: 'card' }, heroChildren), filters]

  if (state.showCliLogs) {
    const logLines = state.cliLogs.length === 0
      ? [el('div', { className: 'log-line log-line--muted', text: '点击「一键升级全部」或单个 CLI 的「升级」后，此处将实时流式输出日志。' })]
      : state.cliLogs.map((entry) =>
          el('div', {
            className: `log-line${entry.stream === 'stderr' ? ' log-line--stderr' : ''}`,
            text: `[${fmtTime(entry.ts)}] [${entry.cliId}] ${entry.line}`
          })
        )
    nodes.push(el('div', { className: 'card' }, [
      el('div', { className: 'section-head' }, [
        el('span', { text: `实时升级日志 (${state.cliLogs.length})` }),
        el('div', { style: 'display:flex;gap:4px' }, [
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '复制',
            onClick: () => copyText(state.cliLogs.map((l) => `[${fmtTime(l.ts)}] [${l.cliId}] ${l.line}`).join('\n'), '已复制升级日志')
          }),
          el('button', { className: 'btn btn--xs', type: 'button', text: '清空', onClick: clearCliLogs })
        ])
      ]),
      el('div', { id: 'log-box', className: 'log-box' }, logLines)
    ]))
  }

  const visible = filteredClis()
  if (visible.length === 0) {
    nodes.push(el('div', {
      className: 'empty',
      text: state.cliChecking ? '正在扫描本机已安装的 Agent CLI…' : '当前筛选条件下没有 CLI'
    }))
  } else {
    const actionable = []
    const upToDate = []
    for (const item of visible) {
      const runInfo = state.cliRun?.results?.[item.id] || null
      if (item.outdated || (runInfo && runInfo.status !== 'done')) {
        actionable.push({ item, runInfo })
      } else {
        upToDate.push({ item, runInfo })
      }
    }

    if (actionable.length > 0) {
      nodes.push(el('div', { className: 'cli-list' }, actionable.map(({ item, runInfo }) => {
        const rowCls = [
          'cli-row',
          runInfo?.status === 'running' ? 'cli-row--running' : item.outdated ? 'cli-row--outdated' : ''
        ].filter(Boolean).join(' ')
        const verText = item.outdated ? `${item.installedVersion} → ${item.latestVersion}` : `${item.installedVersion}`

        return el('div', { className: rowCls }, [
          el('div', { className: 'cli-top' }, [
            el('div', { className: 'cli-name-wrap' }, [
              el('span', { className: 'cli-name', text: item.label }),
              el('span', { className: 'pill mono', text: CHANNEL_LABEL[item.channel] || item.channel }),
              item.busy
                ? el('span', {
                    className: 'pill pill--warn',
                    title: item.busyDetail
                      ? `活跃进程 PID ${item.busyDetail.pid}: ${item.busyDetail.sample}`
                      : '进程运行中',
                    text: '运行中'
                  })
                : null
            ]),
            renderCliBadge(item, runInfo)
          ]),
          el('div', { className: 'cli-bottom' }, [
            el('span', {
              className: 'cli-ver mono',
              text:
                runInfo?.status === 'running' && itemElapsedSec >= 2
                  ? `${verText} · 已耗时 ${itemElapsedSec}s`
                  : runInfo?.detail && runInfo.status !== 'done'
                    ? `${verText} · ${runInfo.detail}`
                    : verText
            }),
            el('button', {
              className: `btn btn--xs${item.outdated ? ' btn--primary' : ''}`,
              type: 'button',
              disabled: running,
              text:
                runInfo?.status === 'failed'
                  ? '重试'
                  : runInfo?.status === 'skipped' && item.outdated
                    ? '强制升级'
                    : item.outdated
                      ? '升级'
                      : '重装',
              onClick: () => triggerCliUpgrade({ ids: [item.id], forceBusy: true })
            })
          ]),
          item.outdated || runInfo?.status === 'failed'
            ? el('div', {
                className: 'cli-cmd mono',
                title: '点击复制命令',
                text: item.displayCmd,
                onClick: () => copyText(item.displayCmd, '已复制升级命令')
              })
            : null
        ])
      })))
    }

    if (upToDate.length > 0) {
      nodes.push(el('div', { className: 'cli-table' }, upToDate.map(({ item, runInfo }) =>
        el('div', { className: 'cli-compact-row' }, [
          el('div', { className: 'cli-compact-left' }, [
            el('span', { className: 'cli-compact-name', text: item.label }),
            el('span', { className: 'cli-ch mono', text: CHANNEL_LABEL[item.channel] || item.channel }),
            item.busy
              ? el('span', {
                  className: 'cli-busy-dot',
                  title: item.busyDetail
                    ? `活跃进程 PID ${item.busyDetail.pid}: ${item.busyDetail.sample}`
                    : '进程运行中'
                })
              : null,
            runInfo?.status === 'done' ? el('span', { className: 'pill pill--ok', text: '已升级' }) : null
          ]),
          el('div', { className: 'cli-compact-right' }, [
            el('span', { className: 'cli-compact-ver mono', text: item.installedVersion }),
            el('button', {
              className: 'cli-reinstall-btn',
              type: 'button',
              disabled: running,
              title: `重新安装或校验 ${item.label}（${item.displayCmd}）`,
              text: '↻',
              onClick: () => triggerCliUpgrade({ ids: [item.id], forceBusy: true })
            })
          ])
        ])
      )))
    }
  }
  return nodes
}

const BLURT_STATE_LABEL = {
  new: ['新建', 'pill--warn'],
  todo: ['待办', 'pill--warn'],
  handed_off: ['已转交', 'pill--warn'],
  in_progress: ['进行中', 'pill--warn'],
  to_verify: ['待验收', 'pill--ok'],
  done: ['已完结', 'pill--ok'],
  wontfix: ['不修复', '']
}

function renderBlurtModule() {
  const data = state.blurtData
  const counts = data?.counts || { open: 0, todo: 0, in_progress: 0, to_verify: 0, total: 0 }
  const projects = data?.projects || []
  const items = data?.items || []

  const heroCard = el('div', { className: 'card' }, [
    el('div', { className: 'hero-top' }, [
      el('div', { className: 'hero-meta' }, [
        el('div', { className: 'hero-title', text: '口喷机 Blurt 联动' }),
        el('div', { className: 'hero-sub', text: '⌥R 录屏口喷 · ⌥A 截图卡片已支持直拖进 Orca' })
      ]),
      el('button', {
        className: 'btn btn--primary',
        type: 'button',
        text: '开始录屏',
        onClick: () => launchBlurt('record')
      })
    ]),
    el('div', { className: 'hero-actions' }, [
      el('span', {
        className: 'section-sub mono',
        text: `未结单 ${counts.open} · 待验收 ${counts.to_verify} · 总计 ${counts.total}`
      }),
      el('button', {
        className: 'btn btn--xs',
        type: 'button',
        text: '打开 Blurt',
        onClick: () => launchBlurt('app')
      })
    ])
  ])

  const stateFilters = el('div', { className: 'seg' }, [
    ...([
      ['open', `未结单 ${counts.open}`],
      ['todo', '待办'],
      ['in_progress', '进行中'],
      ['to_verify', `待验收 ${counts.to_verify}`],
      ['all', '全部']
    ]).map(([id, label]) =>
      el('button', {
        className: `seg-btn${state.blurtState === id ? ' is-active' : ''}`,
        type: 'button',
        text: label,
        onClick: () => { state.blurtState = id; loadBlurtItems() }
      })
    )
  ])

  const searchBar = el('div', { className: 'card' }, [
    el('div', { className: 'search-row' }, [
      el('input', {
        className: 'input',
        type: 'text',
        placeholder: '筛选 Blurt 条目标题 / 原话…',
        value: state.blurtQuery,
        onInput: (e) => { state.blurtQuery = e.target.value },
        onKeydown: (e) => { if (e.key === 'Enter') loadBlurtItems() }
      }),
      el('select', {
        className: 'select',
        onChange: (e) => { state.blurtProject = e.target.value; loadBlurtItems() }
      }, [
        el('option', { value: '', text: '全部项目', selected: state.blurtProject === '' }),
        el('option', { value: 'inbox', text: 'Inbox', selected: state.blurtProject === 'inbox' }),
        ...projects.map((p) => el('option', { value: p.id, text: p.name || p.key || p.id, selected: state.blurtProject === p.id }))
      ])
    ])
  ])

  const nodes = [heroCard, stateFilters, searchBar]

  if (state.blurtLastReply) {
    nodes.push(el('div', { className: 'card' }, [
      el('div', { className: 'hit-top' }, [
        el('span', { className: 'hit-title', text: `Conductor 回执 · ${state.blurtLastReply.title}` }),
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          text: '关闭',
          onClick: () => { state.blurtLastReply = null; render() }
        })
      ]),
      el('div', { className: 'cand-preview', text: state.blurtLastReply.text })
    ]))
  }

  if (data?.error) {
    nodes.push(el('div', { className: 'empty', text: `读取 Blurt 索引出错：${data.error}` }))
    return nodes
  }

  if (items.length === 0) {
    nodes.push(el('div', { className: 'empty' }, [
      el('div', { style: 'font-weight:600;color:var(--fg);margin-bottom:4px', text: state.blurtLoading ? '正在读取 Blurt 待办…' : '当前没有符合条件的口喷条目' }),
      el('div', { text: '点击上方「开始录屏」或按 ⌥R 录屏口喷、⌥A 截图吐槽；生成后可直接一键喂给 Agent 或派给 Conductor。' })
    ]))
    return nodes
  }

  for (const item of items) {
    const [stLabel, stCls] = BLURT_STATE_LABEL[item.state] || [item.state, '']
    const dispatching = state.blurtDispatchingUid === item.uid
    const metaParts = [
      item.project_name || 'Inbox',
      item.kind || 'issue',
      item.frame_count > 0 ? `${item.frame_count} 截图` : null,
      item.updated ? fmtDate(new Date(item.updated * 1000).toISOString()) : null
    ].filter(Boolean).join(' · ')

    nodes.push(el('div', { className: 'hit-card' }, [
      el('div', { className: 'hit-top' }, [
        el('span', { className: 'hit-title', text: `${item.item_id ? `${item.item_id} · ` : ''}${item.title || '(无标题)'}` }),
        el('span', { className: `pill ${stCls}`, text: stLabel })
      ]),
      item.quote || item.body
        ? el('div', { className: 'hit-snippet', text: item.quote || item.body })
        : null,
      el('div', { className: 'hit-meta' }, [
        el('span', { className: 'section-sub mono', text: metaParts }),
        el('div', { style: 'display:flex;gap:4px' }, [
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '复制喂 Agent',
            onClick: () => copyText(item.agentPrompt || item.title, '已复制 Blurt MCP 处理指令')
          }),
          el('button', {
            className: 'btn btn--xs btn--primary',
            type: 'button',
            disabled: Boolean(state.blurtDispatchingUid),
            text: dispatching ? '派发中…' : '派 Conductor',
            onClick: () => dispatchBlurtToConductor(item)
          })
        ])
      ])
    ]))
  }

  return nodes
}

function render() {
  const root = document.getElementById('app')
  if (!root) return
  const focusEl = document.activeElement
  const keepInput = focusEl?.classList?.contains('input')
  const selStart = keepInput ? focusEl.selectionStart : null

  const outdatedCount = state.cliDiscovery?.outdatedCount ?? 0
  const cliRunning = Boolean(state.cliRun?.running)
  const memReady = Boolean(state.overview?.orcaIndex?.enabled)
  const memPending =
    state.overview?.ha500PendingTotal ??
    state.candData?.stats?.pendingTotal ??
    state.overview?.pendingCounts?.total ??
    0
  const blurtOpen = state.blurtData?.counts?.open ?? 0
  const fleetHosts = state.homelabData?.hosts || []
  const fleetOk = fleetHosts.filter((h) => h.ok && !h.locked).length

  const headerPill = state.module === 'cli'
    ? (cliRunning
        ? el('span', { className: 'pill pill--warn', text: `升级中 ${state.cliRun.completed}/${state.cliRun.total}` })
        : outdatedCount > 0
          ? el('span', { className: 'pill pill--warn', text: `可更新 ${outdatedCount}` })
          : state.cliDiscovery
            ? el('span', { className: 'pill pill--ok', text: '全部最新' })
            : el('span', { className: 'pill', text: '扫描中…' }))
    : state.module === 'memory'
      ? el('span', {
          className: `pill ${memReady ? 'pill--ok' : ''}`,
          text: memReady ? (state.overview?.memfwVersion || '双路就绪') : '初始化…'
        })
      : state.module === 'homelab'
        ? el('span', {
            className: `pill ${fleetHosts.length > 0 && fleetOk === fleetHosts.length ? 'pill--ok' : fleetHosts.length > 0 ? 'pill--warn' : ''}`,
            text: state.homelabLoading ? '检测中…' : fleetHosts.length > 0 ? `${fleetOk}/${fleetHosts.length} 就绪` : 'Ego-lite'
          })
        : el('span', {
            className: `pill ${blurtOpen > 0 ? 'pill--warn' : 'pill--ok'}`,
            text: state.blurtData ? (blurtOpen > 0 ? `未结单 ${blurtOpen}` : '已清空') : 'Blurt'
          })

  const headerActions = state.module === 'cli'
    ? el('div', { style: 'display:flex;gap:5px' }, [
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          disabled: state.cliChecking || cliRunning,
          text: state.cliChecking ? '检查中…' : '检查',
          onClick: () => checkClis(false)
        }),
        el('button', {
          className: 'btn btn--xs',
          type: 'button',
          disabled: state.cliChecking || cliRunning,
          title: '先运行 brew update 再全面检查',
          text: '同步 Brew',
          onClick: () => checkClis(true)
        })
      ])
    : state.module === 'memory'
      ? el('div', { style: 'display:flex;gap:5px' }, [
          el('button', {
            className: 'btn btn--xs btn--primary',
            type: 'button',
            disabled: state.openingHub,
            text: '全景大屏',
            onClick: openMemoryHub
          }),
          el('button', {
            className: 'btn btn--xs',
            type: 'button',
            text: '刷新',
            onClick: () => {
              loadMemoryOverview()
              if (state.memTab === 'search') loadMemoryCatalog(state.memCatalogCat)
              if (state.memTab === 'vault') loadHa500Candidates()
            }
          })
        ])
      : el('button', {
          className: 'btn btn--xs',
          type: 'button',
          disabled: state.blurtLoading,
          text: state.blurtLoading ? '刷新中…' : '刷新',
          onClick: loadBlurtItems
        })

  const header = el('header', { className: 'header' }, [
    el('div', { className: 'header-left' }, [
      el('span', { className: 'title', text: 'Orca 工具箱' }),
      headerPill
    ]),
    headerActions
  ])

  const moduleTabs = el('nav', { className: 'module-tabs' }, [
    el('button', {
      className: `module-btn${state.module === 'cli' ? ' is-active' : ''}`,
      type: 'button',
      onClick: () => { state.module = 'cli'; render() }
    }, [
      'CLI 更新',
      outdatedCount > 0 ? el('span', { className: 'badge-dot mono', text: String(outdatedCount) }) : null
    ]),
    el('button', {
      className: `module-btn${state.module === 'memory' ? ' is-active' : ''}`,
      type: 'button',
      onClick: () => {
        state.module = 'memory'
        if (!state.overview) loadMemoryOverview()
        if (!state.projectHub) loadProjectHub()
        render()
      }
    }, [
      '记忆检索',
      memPending > 0 ? el('span', { className: 'badge-dot badge-dot--subtle mono', text: String(memPending) }) : null
    ]),
    el('button', {
      className: `module-btn${state.module === 'blurt' ? ' is-active' : ''}`,
      type: 'button',
      onClick: () => {
        state.module = 'blurt'
        if (!state.blurtData) loadBlurtItems()
        render()
      }
    }, [
      '口喷待办',
      blurtOpen > 0 ? el('span', { className: 'badge-dot mono', text: String(blurtOpen) }) : null
    ]),
    el('button', {
      className: `module-btn${state.module === 'homelab' ? ' is-active' : ''}`,
      type: 'button',
      onClick: () => {
        state.module = 'homelab'
        if (!state.homelabData) loadHomelabStatus(false)
        render()
      }
    }, [
      '浏览器分身',
      (state.homelabData?.hosts || []).some((h) => h.locked || !h.ok)
        ? el('span', { className: 'badge-dot mono', text: '!' })
        : null
    ])
  ])

  const body = state.module === 'cli'
    ? renderCliModule()
    : state.module === 'memory'
      ? renderMemoryModule()
      : state.module === 'blurt'
        ? renderBlurtModule()
        : renderHomelabModule()
  root.replaceChildren(header, moduleTabs, el('main', { className: 'main' }, body))

  const logBox = document.getElementById('log-box')
  if (logBox) logBox.scrollTop = logBox.scrollHeight

  if (keepInput) {
    const inp = root.querySelector('.input')
    if (inp) {
      inp.focus()
      if (typeof selStart === 'number') inp.setSelectionRange(selStart, selStart)
    }
  }
}

syncOrcaTheme()
render()

window.orca?.plugin?.on?.('memory:overview', (ov) => { state.overview = ov; render() })
window.orca?.plugin?.on?.('toolkit:navigate', (nav) => {
  if (nav?.module) state.module = nav.module
  if (nav?.memTab) state.memTab = nav.memTab
  if (state.module === 'memory' && !state.overview) loadMemoryOverview()
  if (state.module === 'memory' && state.memTab === 'topics' && !state.topicLib) loadTopicLibrary()
  if (state.module === 'memory' && state.memTab === 'vault' && !state.candData) loadHa500Candidates()
  render()
})
window.orca?.plugin?.on?.('topics:state', (lib) => {
  if (lib) {
    state.topicLib = lib
    render()
  }
})
window.orca?.plugin?.on?.('cli:state', (snap) => {
  if (!snap) return
  if (snap.discovery) state.cliDiscovery = snap.discovery
  if (snap.run !== undefined) state.cliRun = snap.run
  if (Array.isArray(snap.logs)) state.cliLogs = snap.logs
  syncCliPolling()
  render()
})
function appendCliLogs(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return
  for (const entry of entries) {
    if (!entry) continue
    state.cliLogs.push(entry)
  }
  if (state.cliLogs.length > 400) state.cliLogs.splice(0, state.cliLogs.length - 400)
  const logBox = document.getElementById('log-box')
  if (logBox) {
    for (const entry of entries) {
      if (!entry) continue
      logBox.appendChild(
        el('div', {
          className: `log-line${entry.stream === 'stderr' ? ' log-line--stderr' : ''}`,
          text: `[${fmtTime(entry.ts)}] [${entry.cliId}] ${entry.line}`
        })
      )
    }
    logBox.scrollTop = logBox.scrollHeight
  }
}
window.orca?.plugin?.on?.('cli:logs', appendCliLogs)
window.orca?.plugin?.on?.('cli:log', (entry) => appendCliLogs([entry]))

loadCliState()
loadBridgeStatus(false)
loadMemoryOverview()
loadBlurtItems()
