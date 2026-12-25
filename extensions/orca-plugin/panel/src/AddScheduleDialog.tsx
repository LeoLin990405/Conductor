import React, { useState } from 'react'
import { Dialog } from 'radix-ui'
import { X } from 'lucide-react'

interface AddScheduleDialogProps {
  open: boolean
  onOpenChange: (v: boolean) => void
  onSubmit: (payload: { goal: string; kind: 'interval' | 'daily'; timeOfDay?: string; intervalMinutes?: number }) => Promise<boolean>
}

export function AddScheduleDialog({ open, onOpenChange, onSubmit }: AddScheduleDialogProps) {
  const [goal, setGoal] = useState('')
  const [kind, setKind] = useState<'interval' | 'daily'>('interval')
  const [value, setValue] = useState('60')

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const clean = goal.trim()
    if (!clean) return
    const payload =
      kind === 'daily'
        ? { goal: clean, kind: 'daily' as const, timeOfDay: value || '09:00' }
        : { goal: clean, kind: 'interval' as const, intervalMinutes: Math.max(5, Number(value) || 60) }
    const ok = await onSubmit(payload)
    if (ok) {
      setGoal('')
      onOpenChange(false)
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="sp-overlay" />
        <Dialog.Content className="sp-dialog" aria-describedby={undefined}>
          <div className="sp-dialog-head">
            <Dialog.Title className="sp-dialog-title">新建定时任务</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="sp-ibtn">
                <X size={14} />
              </button>
            </Dialog.Close>
          </div>
          <form className="sp-form" onSubmit={handleSubmit}>
            <label className="sp-field">
              <span>任务目标</span>
              <input
                className="sp-input"
                autoFocus
                placeholder="例如：每日检查单测并汇报失败原因"
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
              />
            </label>
            <div className="sp-form-row">
              <label className="sp-field" style={{ flex: 1 }}>
                <span>周期类型</span>
                <select
                  className="sp-input"
                  value={kind}
                  onChange={(e) => {
                    const k = e.target.value as 'interval' | 'daily'
                    setKind(k)
                    setValue(k === 'daily' ? '09:00' : '60')
                  }}
                >
                  <option value="interval">间隔（分钟）</option>
                  <option value="daily">每日（HH:MM）</option>
                </select>
              </label>
              <label className="sp-field" style={{ width: 92 }}>
                <span>数值</span>
                <input className="sp-input mono" value={value} onChange={(e) => setValue(e.target.value)} />
              </label>
            </div>
            <div className="sp-dialog-foot">
              <button type="button" className="sp-btn-ghost" onClick={() => onOpenChange(false)}>取消</button>
              <button type="submit" className="sp-btn-primary" disabled={!goal.trim()}>添加任务</button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
