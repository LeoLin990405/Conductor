// DSH Super-Agent Companion Sidebar (v6.0.0) — Pure Orca Native (Zero :8000 / Zero innerHTML)

const state = {
  tab: 'overview', // 'overview' | 'auto' | 'pool'
  loading: true,
  refreshing: false,
  sending: false,
  probingFleet: false,
  sup: null,
  sched: null,
  draft: '',
  schedGoal: '',
  schedKind: 'interval',
  schedValue: '60',
  toast: null,
  toastTimer: null,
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
    } else if (k === 'disabled' || k === 'checked') {
      node[k] = Boolean(v)
    } else {
      node.setAttribute(k, String(v))
    }
  }
  const list = Array.isArray(children) ? children : [children]
  for (const c of list) {
    if (c === null || c === undefined || c === false) continue
    node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c)
  }
  if (deferredValue !== undefined) node.value = deferredValue
  return node
}

function detectTheme() {
  const html = document.documentElement
  if (html.classList.contains('light') || html.dataset.theme === 'light') return 'light'
  if (html.classList.contains('dark') || html.dataset.theme === 'dark') return 'dark'
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

function initThemeSync() {
  const apply = () => {
    document.documentElement.dataset.theme = detectTheme()
  }
  apply()
  window.orca?.on?.('theme', apply)
  new MutationObserver(apply).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
}

function showToast(msg) {
  state.toast = msg
  if (state.toastTimer) clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => {
    state.toast = null
    render()
  }, 2800)
  render()
}

async function callWorker(name, input = {}, timeoutMs = 15000) {
  const api = window.orca
  if (api?.plugin?.request) {
    const res = await api.plugin.request(name, input, { timeoutMs })
    return res && typeof res === 'object' && 'output' in res ? res.output : res
  }
  if (api?.host?.call) {
    const res = await api.host.call('plugin.request', { name, input, timeoutMs })
    return res && typeof res === 'object' && 'output' in res ? res.output : res
  }
  throw new Error('缺少 Orca plugin.request 接口')
}

async function refreshAll(force = false) {
  if (state.refreshing) return
  state.refreshing = true
  if (force) render()
  try {
    const [sup, sched] = await Promise.all([
      callWorker('supervisor.snapshot', { refresh: force }, 15000).catch(() => null),
      callWorker('sched.snapshot', {}, 10000).catch(() => null),
    ])
    if (sup) state.sup = sup
    if (sched) state.sched = sched
  } finally {
    state.loading = false
    state.refreshing = false
    render()
  }
}

async function openWorkbench(threadId = null) {
  try {
    const res = await callWorker('conductor.workbench.open', threadId ? { threadId } : {}, 8000)
    if (res && res.opened === false) {
      showToast('请点中间标签栏「+」→「新建 Super-Agent 协作」打开工作台')
    }
  } catch (err) {
    showToast(`打开工作台失败：${err?.message || err}`)
  }
}

async function sendQuickTask() {
  const text = String(state.draft || '').trim()
  if (!text || state.sending) return
  state.sending = true
  render()
  try {
    const res = await callWorker('supervisor.send', { text, worktreeSelector: 'active' }, 20000)
    if (res?.snapshot) state.sup = res.snapshot
    state.draft = ''
    showToast('已派发给 Super-Agent（可点右上角「工作台」查看实时轨迹）')
  } catch (err) {
    showToast(`派发失败：${err?.message || err}`)
  } finally {
    state.sending = false
    render()
  }
}

async function toggleGlobalPause() {
  try {
    const res = await callWorker('super.togglePause', {}, 10000)
    await refreshAll(false)
    showToast(res?.autoPaused ? '已暂停定时与 Blurt 自动调度' : '已恢复自动调度')
  } catch (err) {
    showToast(`操作失败：${err?.message || err}`)
  }
}

async function addQuickSchedule() {
  const goal = String(state.schedGoal || '').trim()
  if (!goal) return showToast('请输入定时任务目标')
  try {
    const payload =
      state.schedKind === 'daily'
        ? { goal, kind: 'daily', timeOfDay: state.schedValue || '09:00' }
        : { goal, kind: 'interval', intervalMinutes: Math.max(5, Number(state.schedValue) || 60) }
    const res = await callWorker('sched.add', payload, 10000)
    if (res?.ok) {
      state.schedGoal = ''
      await refreshAll(false)
      showToast('已添加定时任务')
    } else {
      showToast(`添加失败：${res?.error || '未知错误'}`)
    }
  } catch (err) {
    showToast(`添加失败：${err?.message || err}`)
  }
}

async function probeFleet() {
  if (state.probingFleet) return
  state.probingFleet = true
  render()
  try {
    const res = await callWorker('supervisor.probeFleet', { force: true }, 20000)
    if (res?.snapshot) state.sup = res.snapshot
    showToast('机队巡检完成')
  } catch (err) {
    showToast(`巡检失败：${err?.message || err}`)
  } finally {
    state.probingFleet = false
    render()
  }
}

function renderOverviewTab(sup) {
  const ov = sup?.overview || {}
  const threads = sup?.threads || []
  const focused = sup?.focusedWorkspace || null
  const policy = sup?.policy || {}
  const attentionThreads = threads.filter((t) => t.stage?.group === 'person')
  const runningThreads = threads.filter((t) => t.running || t.stage?.group === 'working')
  const recentThreads = threads.slice(0, 6)

  const confirmLabels = { off: '直跑', smart: '智能确认', writes: '改码确认', always: '每次确认' }
  const modeLabels = { shadow: '影子对比', prefill: '确认预填', auto_trusted: 'Trusted 自动' }
  const isGenericBranch = (n) => /^(main|master|head|dev|develop|default)$/i.test(String(n || '').trim())
  const repoFromPath = (p) => {
    const parts = String(p || '').replace(/\/+$/, '').split('/').filter(Boolean)
    const last = parts.at(-1) || ''
    return isGenericBranch(last) && parts.length >= 2 ? parts.at(-2) || last : last
  }
  const matchedWt = (sup.worktrees || []).find(
    (w) => (focused?.path && w.path === focused.path) || (focused?.workspaceId && w.id === focused.workspaceId)
  )
  const rawWsName =
    (matchedWt?.remoteRepoName && matchedWt?.folderName && matchedWt.remoteRepoName.toLowerCase() !== matchedWt.folderName.toLowerCase() && !isGenericBranch(matchedWt.folderName)
      ? `${matchedWt.remoteRepoName} · ${matchedWt.folderName}`
      : matchedWt?.remoteRepoName || (!isGenericBranch(matchedWt?.displayName) ? matchedWt?.displayName : '')) ||
    (!isGenericBranch(focused?.project) ? focused?.project : '') ||
    repoFromPath(focused?.path || matchedWt?.path) ||
    (!isGenericBranch(focused?.displayName) ? focused?.displayName : '')
  const wsName = rawWsName || '当前活跃工作区'

  return el('div', { className: 'dsh-body' }, [
    attentionThreads.length > 0
      ? el('section', { className: 'dsh-card is-attention' }, [
          el('div', { className: 'dsh-row dsh-row--between' }, [
            el('span', { className: 'dsh-section-title', text: `需你处理 (${attentionThreads.length})` }),
            el('button', {
              className: 'dsh-btn dsh-btn--primary',
              type: 'button',
              text: '打开工作台处理',
              onClick: () => openWorkbench(attentionThreads[0]?.id || null),
            }),
          ]),
          el(
            'div',
            { className: 'dsh-list' },
            attentionThreads.slice(0, 4).map((t) =>
              el(
                'div',
                {
                  className: 'dsh-item is-clickable',
                  role: 'button',
                  tabindex: '0',
                  onClick: () => openWorkbench(t.id),
                },
                [
                el('div', { className: 'dsh-row dsh-row--between' }, [
                  el('span', { className: 'dsh-item-title', text: t.title || '待决工单' }),
                  el('span', {
                    className: `dsh-pill ${t.stage?.code === 'needs_answer' ? 'is-danger' : 'is-warn'}`,
                    text: t.stage?.label || '待处理',
                  }),
                ]),
                t.attention?.question
                  ? el('div', { className: 'dsh-sub', text: t.attention.question.slice(0, 90) })
                  : null,
              ])
            )
          ),
        ])
      : null,

    el('section', { className: 'dsh-card' }, [
      el('div', { className: 'dsh-row dsh-row--between' }, [
        el('span', { className: 'dsh-section-title', text: '快捷发单' }),
        el('span', { className: 'dsh-pill mono', text: wsName }),
      ]),
      el('textarea', {
        className: 'dsh-textarea',
        placeholder: '描述目标（⌘↵ 立即派发）…',
        value: state.draft,
        disabled: state.sending,
        onInput: (e) => {
          state.draft = e.target.value
        },
        onKeydown: (e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            sendQuickTask()
          }
        },
      }),
      el('div', { className: 'dsh-row dsh-row--between' }, [
        el('span', {
          className: 'dsh-muted mono',
          text: `${confirmLabels[policy.confirmBeforeDispatch] || '改码确认'} · ${modeLabels[policy.learningMode] || '确认预填'}`,
        }),
        el('button', {
          className: 'dsh-btn dsh-btn--primary',
          type: 'button',
          disabled: state.sending,
          text: state.sending ? '派发中…' : '发单 ⌘↵',
          onClick: sendQuickTask,
        }),
      ]),
    ]),

    el('section', { className: 'dsh-card' }, [
      el('div', { className: 'dsh-row dsh-row--between' }, [
        el('span', { className: 'dsh-section-title', text: `工单动态 (${runningThreads.length} 运行中)` }),
        el('button', { className: 'dsh-btn dsh-btn--ghost', type: 'button', text: '大屏查看 →', onClick: () => openWorkbench() }),
      ]),
      recentThreads.length === 0
        ? el('div', { className: 'dsh-muted', text: '暂无工单。在上方输入目标或打开大屏工作台即可开始。' })
        : el(
            'div',
            { className: 'dsh-list' },
            recentThreads.map((t) =>
              el(
                'div',
                {
                  className: 'dsh-item is-clickable',
                  role: 'button',
                  tabindex: '0',
                  onClick: () => openWorkbench(t.id),
                },
                [
                el('div', { className: 'dsh-row dsh-row--between' }, [
                  el('span', { className: 'dsh-item-title', text: t.title || '新协作对话' }),
                  el('span', {
                    className: `dsh-pill ${
                      t.running ? 'is-accent' : t.stage?.group === 'person' ? 'is-danger' : 'is-ok'
                    }`,
                  }, [
                    t.running ? el('span', { className: 'dsh-dot is-pulse' }) : null,
                    el('span', { text: t.stage?.label || (t.running ? '运行中' : '就绪') }),
                  ]),
                ]),
                el('div', {
                  className: 'dsh-muted mono',
                  text: [t.worktreeName || wsName, `${Math.ceil((t.messageCount || 0) / 2)} 轮`].filter(Boolean).join(' · '),
                }),
              ])
            )
          ),
    ]),
  ])
}

function renderAutoTab(sup, sched) {
  const paused = Boolean(sup?.policy?.autoPaused)
  const schedules = sched?.schedules || []
  const blurt = sched?.blurtAuto || { enabled: false }
  const failedBlurt = sched?.failedBlurtItems || []

  return el('div', { className: 'dsh-body' }, [
    el('section', { className: `dsh-card${paused ? ' is-warn' : ''}` }, [
      el('div', { className: 'dsh-row dsh-row--between' }, [
        el('span', { className: 'dsh-section-title', text: paused ? '自动调度已暂停' : '自动调度运行中' }),
        el('button', {
          className: 'dsh-btn',
          type: 'button',
          text: paused ? '恢复调度' : '暂停全部',
          onClick: toggleGlobalPause,
        }),
      ]),
      el('div', { className: 'dsh-sub', text: '管理定时任务与 Blurt #auto 自动接单，受 CodexBar 红线熔断保护。' }),
    ]),

    el('section', { className: 'dsh-card' }, [
      el('div', { className: 'dsh-row dsh-row--between' }, [
        el('span', { className: 'dsh-section-title', text: `定时任务 (${schedules.length})` }),
      ]),
      el('input', {
        className: 'dsh-input',
        type: 'text',
        placeholder: '新建定时任务目标…',
        value: state.schedGoal,
        onInput: (e) => {
          state.schedGoal = e.target.value
        },
      }),
      el('div', { className: 'dsh-row' }, [
        el(
          'select',
          {
            className: 'dsh-select',
            value: state.schedKind,
            onChange: (e) => {
              state.schedKind = e.target.value
              state.schedValue = state.schedKind === 'daily' ? '09:00' : '60'
              render()
            },
          },
          [
            el('option', { value: 'interval', text: '间隔(分钟)' }),
            el('option', { value: 'daily', text: '每日(HH:MM)' }),
          ]
        ),
        el('input', {
          className: 'dsh-input mono',
          type: 'text',
          style: 'width:90px;',
          value: state.schedValue,
          onInput: (e) => {
            state.schedValue = e.target.value
          },
        }),
        el('button', { className: 'dsh-btn dsh-btn--primary', type: 'button', text: '添加', onClick: addQuickSchedule }),
      ]),
      schedules.length === 0
        ? el('div', { className: 'dsh-muted', text: '暂无定时任务。' })
        : el(
            'div',
            { className: 'dsh-list' },
            schedules.map((s) =>
              el('div', { className: 'dsh-item' }, [
                el('div', { className: 'dsh-row dsh-row--between' }, [
                  el('span', { className: 'dsh-item-title', text: s.goal || s.id }),
                  el('span', { className: `dsh-pill ${s.enabled ? 'is-ok' : ''}`, text: s.enabled ? '开启' : '停用' }),
                ]),
                el('div', { className: 'dsh-row dsh-row--between' }, [
                  el('span', {
                    className: 'dsh-muted mono',
                    text: s.kind === 'daily' ? `每日 ${s.timeOfDay}` : `每 ${s.intervalMinutes}m`,
                  }),
                  el('div', { className: 'dsh-row' }, [
                    el('button', {
                      className: 'dsh-btn dsh-btn--ghost',
                      type: 'button',
                      text: '立即跑',
                      onClick: async () => {
                        await callWorker('sched.runNow', { id: s.id })
                        showToast('已触发定时任务')
                        refreshAll(false)
                      },
                    }),
                    el('button', {
                      className: 'dsh-btn dsh-btn--ghost',
                      type: 'button',
                      text: s.enabled ? '停用' : '启用',
                      onClick: async () => {
                        await callWorker('sched.toggle', { id: s.id, enabled: !s.enabled })
                        refreshAll(false)
                      },
                    }),
                    el('button', {
                      className: 'dsh-btn dsh-btn--ghost',
                      type: 'button',
                      text: '删',
                      onClick: async () => {
                        await callWorker('sched.delete', { id: s.id })
                        refreshAll(false)
                      },
                    }),
                  ]),
                ]),
              ])
            )
          ),
    ]),

    el('section', { className: 'dsh-card' }, [
      el('div', { className: 'dsh-row dsh-row--between' }, [
        el('span', { className: 'dsh-section-title', text: 'Blurt #auto 自动接单' }),
        el('button', {
          className: `dsh-btn ${blurt.enabled ? 'dsh-btn--primary' : ''}`,
          type: 'button',
          text: blurt.enabled ? '已开启' : '未开启',
          onClick: async () => {
            await callWorker('sched.blurtConfig', { enabled: !blurt.enabled })
            refreshAll(false)
          },
        }),
      ]),
      failedBlurt.length > 0
        ? el(
            'div',
            { className: 'dsh-list' },
            failedBlurt.map((it) =>
              el('div', { className: 'dsh-item' }, [
                el('span', { className: 'dsh-item-title', text: it.text || it.uid }),
                el('div', { className: 'dsh-row dsh-row--between' }, [
                  el('span', { className: 'dsh-muted', text: (it.error || '派发失败').slice(0, 40) }),
                  el('div', { className: 'dsh-row' }, [
                    el('button', {
                      className: 'dsh-btn',
                      type: 'button',
                      text: '重试',
                      onClick: async () => {
                        await callWorker('sched.retryBlurt', { uid: it.uid })
                        refreshAll(false)
                      },
                    }),
                    el('button', {
                      className: 'dsh-btn dsh-btn--ghost',
                      type: 'button',
                      text: '忽略',
                      onClick: async () => {
                        await callWorker('sched.dismissBlurt', { uid: it.uid })
                        refreshAll(false)
                      },
                    }),
                  ]),
                ]),
              ])
            )
          )
        : el('div', { className: 'dsh-muted', text: '带 #auto 标签的 Blurt 语音记录将自动进入队列。' }),
    ]),
  ])
}

function renderPoolTab(sup) {
  const roster = (sup?.roster || []).filter((a) => a.available)
  const exp = sup?.experience || {}
  const policy = sup?.policy || {}
  const hosts = sup?.fleet?.hosts || []
  const onlineHosts = hosts.filter((h) => h.online === true).length

  return el('div', { className: 'dsh-body' }, [
    el('section', { className: 'dsh-card' }, [
      el('div', { className: 'dsh-row dsh-row--between' }, [
        el('span', { className: 'dsh-section-title', text: 'FuguNano × 决策模型' }),
        el('span', { className: 'dsh-pill is-accent mono', text: policy.decisionBackend || 'local-bandit' }),
      ]),
      el('div', {
        className: 'dsh-muted mono',
        text: `${exp.sampleCount || 0} Evidence · ${exp.trustedCount || 0} Trusted (${exp.memfwSyncedCount || 0} memfw) · ${exp.candidateCount || 0} 候选`,
      }),
    ]),

    el('section', { className: 'dsh-card' }, [
      el('div', { className: 'dsh-row dsh-row--between' }, [
        el('span', { className: 'dsh-section-title', text: `额度池 (${roster.filter((a) => !a.depleted).length}/${roster.length})` }),
        el('span', { className: 'dsh-muted mono', text: `红线 ≤${policy.quotaHardStopPct ?? 95}%` }),
      ]),
      el(
        'div',
        { className: 'dsh-list' },
        roster
          .sort((a, b) => Number(b.remainingPct ?? 65) - Number(a.remainingPct ?? 65))
          .map((a) => {
            const rem = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : null
            const cls = a.depleted ? 'is-danger' : rem !== null && rem <= 20 ? 'is-warn' : 'is-ok'
            return el('div', { className: 'dsh-item' }, [
              el('div', { className: 'dsh-row dsh-row--between' }, [
                el('span', { className: 'dsh-item-title', text: a.label }),
                el('span', { className: 'dsh-muted mono', text: rem !== null ? `${rem}%` : '可用' }),
              ]),
              el('div', { className: 'dsh-bar' }, [
                el('div', { className: `dsh-bar-fill ${cls}`, style: `width:${a.depleted ? 0 : rem ?? 100}%;` }),
              ]),
            ])
          })
      ),
    ]),

    el('section', { className: 'dsh-card' }, [
      el('div', { className: 'dsh-row dsh-row--between' }, [
        el('span', { className: 'dsh-section-title', text: `Homelab 机队 (${onlineHosts}/${hosts.length || 12})` }),
        el('button', {
          className: 'dsh-btn',
          type: 'button',
          disabled: state.probingFleet,
          text: state.probingFleet ? '巡检中…' : '巡检',
          onClick: probeFleet,
        }),
      ]),
      el('div', {
        className: 'dsh-muted',
        text: `已配置 ${fleetHosts.length} 节点${(sup.fleet?.blockedHosts || []).length ? `（已隔离 ${(sup.fleet.blockedHosts || []).join('/')}）` : ''}，通过 sa-fleet 跨机调度。`,
      }),
    ]),
  ])
}

function render() {
  const root = document.getElementById('app')
  if (!root) return
  if (state.loading && !state.sup) {
    root.replaceChildren(el('div', { className: 'dsh-boot', text: '正在连接 DSH Super-Agent…' }))
    return
  }

  const sup = state.sup || {}
  const ov = sup.overview || {}
  const roster = (sup.roster || []).filter((a) => a.available)
  const ready = roster.filter((a) => !a.depleted).length
  const att = Number(ov.attentionCount || 0)
  const running = (sup.runningThreadIds || []).length

  const statusPill =
    att > 0
      ? el('span', { className: 'dsh-pill is-danger mono', text: `${att} 待决` })
      : running > 0
        ? el('span', { className: 'dsh-pill is-accent mono' }, [
            el('span', { className: 'dsh-dot is-pulse' }),
            el('span', { text: `${running} 运行中` }),
          ])
        : el('span', { className: 'dsh-pill is-ok mono', text: `就绪 ${ready}/${roster.length}` })

  const tabBtn = (id, label) =>
    el('button', {
      className: `dsh-tab${state.tab === id ? ' is-active' : ''}`,
      type: 'button',
      text: label,
      onClick: () => {
        state.tab = id
        render()
      },
    })

  const nodes = [
    el('header', { className: 'dsh-head' }, [
      el('div', { className: 'dsh-brand' }, [
        el('span', { className: 'dsh-title', text: 'Super-Agent' }),
        statusPill,
      ]),
      el('div', { className: 'dsh-head-actions' }, [
        el('button', {
          className: 'dsh-btn dsh-btn--primary',
          type: 'button',
          text: '工作台',
          onClick: () => openWorkbench(),
        }),
        el('button', {
          className: 'dsh-btn dsh-btn--ghost',
          type: 'button',
          disabled: state.refreshing,
          title: '刷新工作区与额度',
          text: state.refreshing ? '…' : '↻',
          onClick: () => refreshAll(true),
        }),
      ]),
    ]),
    el('nav', { className: 'dsh-tabs' }, [
      tabBtn('overview', att > 0 ? `总览 (${att})` : '总览'),
      tabBtn('auto', '自动调度'),
      tabBtn('pool', '额度 · 机队'),
    ]),
    state.tab === 'auto'
      ? renderAutoTab(sup, state.sched)
      : state.tab === 'pool'
        ? renderPoolTab(sup)
        : renderOverviewTab(sup),
  ]
  if (state.toast) {
    nodes.push(el('div', { className: 'dsh-toast', text: state.toast }))
  }
  root.replaceChildren(...nodes)
}

function boot() {
  initThemeSync()
  const onWorkerEvent = window.orca?.plugin?.on
    ? (ev, cb) => window.orca.plugin.on(ev, cb)
    : window.orca?.on
      ? (ev, cb) => window.orca.on(ev, cb)
      : () => {}
  onWorkerEvent('supervisor:update', (payload) => {
    if (payload) {
      state.sup = payload
      state.loading = false
      render()
    }
  })
  onWorkerEvent('sched:update', (payload) => {
    if (payload) {
      state.sched = payload
      render()
    }
  })
  refreshAll(false)
}

boot()
