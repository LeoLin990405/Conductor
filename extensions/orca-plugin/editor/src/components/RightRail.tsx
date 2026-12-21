import React from 'react'
import { Tabs } from 'radix-ui'
import { X } from 'lucide-react'
import { LivePillPatch, LogSearchMatch, StepDetailData, SupervisorSnapshot, ThreadJob } from '../lib/types'
import { FleetPanel, QuotaPanel, RolesPanel } from './rail/RailOpsTab'
import { RailTasksTab } from './rail/RailTasksTab'

export type RailTab = 'tasks' | 'quota' | 'roles' | 'fleet'

export interface RightRailProps {
  snap: SupervisorSnapshot
  tab: RailTab
  onTabChange: (t: RailTab) => void
  onClose: () => void
  selectedTaskKey: string | null
  onSelectTask: (key: string, job: ThreadJob) => void
  inspectorTab: 'trace' | 'files' | 'raw'
  onInspectorTabChange: (t: 'trace' | 'files' | 'raw') => void
  stepDetails: Record<string, { loading: boolean; data: StepDetailData | null; error: string | null }>
  livePills?: Record<string, LivePillPatch>
  onLoadStepDetail: (params: { msgId?: string | null; pillKey?: string | null; jobId?: string | null; force?: boolean }) => void
  onExtendJob: (jobId: string, sec: number) => void
  onCancelJob: (jobId: string) => void
  onCancelAllJobs: () => void
  onSavePolicy: (patch: Record<string, any>) => Promise<void>
  onProbeFleet: () => void
  probingFleet: boolean
  onDistillExperience: () => Promise<void> | void
  onPromoteRule: (ruleId: string) => Promise<void> | void
  onRejectRule: (ruleId: string) => Promise<void> | void
  onJumpToLogMatch?: (match: LogSearchMatch) => void
  onToast: (msg: string) => void
}

export function RightRail(props: RightRailProps) {
  const { snap, tab, onTabChange, onClose } = props
  const runningCount = (snap.activeJobs || []).length
  const totalTasks = (snap.threadJobs || snap.activeJobs || []).length
  const readyCount = (snap.roster || []).filter((a: any) => a.available && !a.depleted).length
  const hostsCount = (snap.fleet?.hosts || []).length

  return (
    <aside className="fd-rail">
      <Tabs.Root value={tab} onValueChange={(v) => onTabChange(v as RailTab)} className="fd-rail-tabs-root">
        <div className="fd-rail-tabbar">
          <Tabs.List className="fd-rail-tablist">
            <Tabs.Trigger value="tasks" className="fd-rail-tab">
              {runningCount > 0 && <span className="fd-live-dot tone-warn is-pulse" />}
              <span>{runningCount > 0 ? `任务 ${runningCount}` : totalTasks > 0 ? `任务 (${totalTasks})` : '任务'}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="quota" className="fd-rail-tab">
              <span>额度 {readyCount}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="roles" className="fd-rail-tab">
              <span>配队</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="fleet" className="fd-rail-tab">
              <span>机队 {hostsCount}</span>
            </Tabs.Trigger>
          </Tabs.List>
          <button type="button" className="fd-rail-close" onClick={onClose} title="收起侧栏 (Esc)">
            <X size={14} />
          </button>
        </div>

        <Tabs.Content value="tasks" className="fd-rail-content">
          <RailTasksTab
            snap={props.snap}
            selectedTaskKey={props.selectedTaskKey}
            onSelectTask={props.onSelectTask}
            inspectorTab={props.inspectorTab}
            onInspectorTabChange={props.onInspectorTabChange}
            stepDetails={props.stepDetails}
            livePills={props.livePills}
            onLoadStepDetail={props.onLoadStepDetail}
            onExtendJob={props.onExtendJob}
            onCancelJob={props.onCancelJob}
            onCancelAllJobs={props.onCancelAllJobs}
            onJumpToLogMatch={props.onJumpToLogMatch}
            onToast={props.onToast}
          />
        </Tabs.Content>
        <Tabs.Content value="quota" className="fd-rail-content">
          <QuotaPanel snap={props.snap} />
        </Tabs.Content>
        <Tabs.Content value="roles" className="fd-rail-content">
          <RolesPanel
            snap={props.snap}
            onSavePolicy={props.onSavePolicy}
            onDistillExperience={props.onDistillExperience}
            onPromoteRule={props.onPromoteRule}
            onRejectRule={props.onRejectRule}
            onToast={props.onToast}
          />
        </Tabs.Content>
        <Tabs.Content value="fleet" className="fd-rail-content">
          <FleetPanel snap={props.snap} probing={props.probingFleet} onProbe={props.onProbeFleet} />
        </Tabs.Content>
      </Tabs.Root>
    </aside>
  )
}
