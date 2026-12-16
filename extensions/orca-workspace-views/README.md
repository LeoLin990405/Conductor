# Workspace Views (`local.workspace-views` v2.0)

A full right-side workspace navigator and native left-sidebar replacement for Orca Desktop:

- **One-Click Native Sidebar Collapse + Full Parity**: Collapse Orca's native left sidebar (`折左侧` / `sidebar.left.toggle`) and enable auto-hide nav rail, then run your entire daily workflow from this compact right-side navigator (`←` `→` worktree history, `任务` / `看板` native jumps, `+ 项目` mount, `+ 新建工作树` with optional agent launch, terminal list/focus/create, inline rename, and safe two-step worktree removal).
- **One-Click Focus Views (`⌘⌥V`)**: Switch between dynamic views (`All`, `Active / Running`, `Dirty`) and custom project groups from the panel or bottom status bar via minimal `project.setHidden` diffs — **view-only, never interrupting running terminals, agents, or automations**.
- **Running-Agent Protection**: Enabled by default so any project with a `working` or `permission` agent stays visible across scene switches, with live `agent.status.changed` updates.
- **Collapsible Color-Coded Project Groups**: Deterministic color monograms (fixing identical GitHub avatars and `?` home-folder icons), remote host pills, cached local git branch & dirty counts, pin/archive controls, and one-click idle auto-tidy.
- **Built-in Automations & Recent Sessions Tabs**: Inspect and toggle Orca scheduled automations (`automation.list` / `automation.update`) and browse/resume recent cross-repo agent sessions (`agent.listSessions` / `agent.resume`).
- **100% Local Config**: All personal groups, pins, badges, and archived exclusions live in `~/.conductor/workspace-views.json` (`0600`). See [`workspace-views.example.json`](./workspace-views.example.json).

## Install & Validate

```bash
orca plugin validate extensions/orca-workspace-views --json
orca plugin install extensions/orca-workspace-views --json
```

## Tests

```bash
node --test extensions/orca-workspace-views/tests/*.test.mjs
```
