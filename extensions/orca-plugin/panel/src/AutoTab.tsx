import React, { useEffect, useRef, useState } from 'react'
import { Switch } from 'radix-ui'
import { Play, Plus, RotateCcw, Trash2, X } from 'lucide-react'
import { callWorker } from '../../ui-shared/ipc'

interface AutoTabProps {
  paused: boolean
  blurt: any
  schedules: any[]
  failedBlurt: any[]
  onOpenAddSchedule: () => void
  onRefresh: () => Promise<void>
  onToast: (msg: string, err?: boolean) => void
}

export function AutoTab({
  paused,
  blurt,
  schedules,
  failedBlurt,
  onOpenAddSchedule,
  onRefresh,
  onToast
}: AutoTabProps) {
  const [confirmSchedDel, setConfirmSchedDel] = useState<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])

  return (
    <div className="sp-scroll">
      <section className="sp-sec">
        <div className="sp-switch-row">
          <div>
            <div className="sp-row-title">自动调度总开关</div>
            <div className="sp-row-sub">受 CodexBar 红线熔断保护</div>
          </div>
          <Switch.Root
            className="sp-switch"
            checked={!paused}
            onCheckedChange={async () => {
              try {
                const res = await callWorker('super.togglePause', {}, 10000)
                await onRefresh()
                onToast(res?.autoPaused ? '已暂停自动调度' : '已恢复自动调度')
              } catch (err: any) {
                onToast(`切换自动调度失败：${err?.message || err}`, true)
              }
            }}
          >
            <Switch.Thumb className="sp-switch-thumb" />
          </Switch.Root>
        </div>

        <div className="sp-switch-row">
          <div>
            <div className="sp-row-title">Blurt #auto 自动接单</div>
            <div className="sp-row-sub">带 #auto 标签的语音待办自动入队</div>
          </div>
          <Switch.Root
            className="sp-switch"
            checked={Boolean(blurt.enabled)}
            onCheckedChange={async (checked) => {
              try {
                await callWorker('sched.blurtConfig', { enabled: checked })
                await onRefresh()
                onToast(checked ? '已开启 Blurt 自动接单' : '已关闭 Blurt 自动接单')
              } catch (err: any) {
                onToast(`更新 Blurt 配置失败：${err?.message || err}`, true)
              }
            }}
          >
            <Switch.Thumb className="sp-switch-thumb" />
          </Switch.Root>
        </div>
      </section>

      <section className="sp-sec sp-sec--div">
        <div className="sp-sec-head">
          <span className="sp-sec-title">定时任务 ({schedules.length})</span>
          <button type="button" className="sp-link" onClick={onOpenAddSchedule}>
            <Plus size={12} /> 新建
          </button>
        </div>
        {schedules.length === 0 ? (
          <div className="sp-inline-empty">暂无定时任务</div>
        ) : (
          <div className="sp-list">
            {schedules.map((sc: any) => {
              const isConfirmDel = confirmSchedDel === sc.id
              return (
                <div key={sc.id} className="sp-row is-static">
                  <div className="sp-row-top">
                    <span className="sp-row-title">{sc.goal || sc.id}</span>
                    <div className="sp-inline-acts">
                      <button
                        type="button"
                        className="sp-ibtn sm"
                        title="立即执行"
                        onClick={async () => {
                          try {
                            await callWorker('sched.runNow', { id: sc.id })
                            onToast('已触发定时任务')
                            onRefresh()
                          } catch (err: any) {
                            onToast(`触发失败：${err?.message || err}`, true)
                          }
                        }}
                      >
                        <Play size={11} />
                      </button>
                      <Switch.Root
                        className="sp-switch sm"
                        checked={Boolean(sc.enabled)}
                        onCheckedChange={async (checked) => {
                          try {
                            await callWorker('sched.toggle', { id: sc.id, enabled: checked })
                            onRefresh()
                          } catch (err: any) {
                            onToast(`切换任务失败：${err?.message || err}`, true)
                          }
                        }}
                      >
                        <Switch.Thumb className="sp-switch-thumb" />
                      </Switch.Root>
                      <button
                        type="button"
                        className={`sp-ibtn sm is-danger${isConfirmDel ? ' is-confirm' : ''}`}
                        title={isConfirmDel ? '再点一次确认删除' : '删除定时任务'}
                        onClick={async () => {
                          if (confirmSchedDel !== sc.id) {
                            setConfirmSchedDel(sc.id)
                            if (timerRef.current) clearTimeout(timerRef.current)
                            timerRef.current = setTimeout(() => {
                              setConfirmSchedDel((cur) => (cur === sc.id ? null : cur))
                              timerRef.current = null
                            }, 3200)
                            return
                          }
                          if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null }
                          setConfirmSchedDel(null)
                          try {
                            await callWorker('sched.delete', { id: sc.id })
                            onToast('已删除定时任务')
                            onRefresh()
                          } catch (err: any) {
                            onToast(`删除失败：${err?.message || err}`, true)
                          }
                        }}
                      >
                        <Trash2 size={11} />
                        {isConfirmDel && <span>删？</span>}
                      </button>
                    </div>
                  </div>
                  <div className="sp-row-meta mono">
                    {sc.kind === 'daily' ? `每日 ${sc.timeOfDay}` : `每 ${sc.intervalMinutes} 分钟`}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {failedBlurt.length > 0 && (
        <section className="sp-sec sp-sec--div">
          <div className="sp-sec-head">
            <span className="sp-sec-title tone-danger">Blurt 失败队列 ({failedBlurt.length})</span>
          </div>
          <div className="sp-list">
            {failedBlurt.map((it: any) => (
              <div key={it.uid} className="sp-row is-static">
                <div className="sp-row-top">
                  <span className="sp-row-title">{it.text || it.uid}</span>
                  <div className="sp-inline-acts">
                    <button
                      type="button"
                      className="sp-ibtn sm"
                      title="重试"
                      onClick={async () => {
                        try {
                          await callWorker('sched.retryBlurt', { uid: it.uid })
                          onToast('已重新入队')
                          onRefresh()
                        } catch (err: any) {
                          onToast(`重试失败：${err?.message || err}`, true)
                        }
                      }}
                    >
                      <RotateCcw size={11} />
                    </button>
                    <button
                      type="button"
                      className="sp-ibtn sm"
                      title="忽略"
                      onClick={async () => {
                        try {
                          await callWorker('sched.dismissBlurt', { uid: it.uid })
                          onRefresh()
                        } catch (err: any) {
                          onToast(`忽略失败：${err?.message || err}`, true)
                        }
                      }}
                    >
                      <X size={11} />
                    </button>
                  </div>
                </div>
                <div className="sp-row-sub sp-clamp-2" title={it.error || '派发失败'}>
                  {it.error || '派发失败'}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
