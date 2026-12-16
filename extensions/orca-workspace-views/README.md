# Workspace Views (`local.workspace-views`)

A lightweight native Orca Desktop plugin for organizing large multi-repo project lists:

- **One-Click Native Left-Sidebar Focus Views**: Switch between dynamic views (`All`, `Active / Running`, `Dirty`) and custom project groups from the bottom status bar (`⌘⌥V`) or the side panel. Under the hood it computes minimal `project.setHidden` diffs — **view-only, never interrupting running terminals, agents, or automations**.
- **Running-Agent Protection**: Enabled by default so any project with a `working` or `permission` agent stays visible in your native left sidebar across scene switches.
- **Collapsible Color-Coded Project Groups**: Distinct deterministic color monograms (fixing identical GitHub avatars and `?` folder icons), remote host badges, live git branch + dirty counts, one-click worktree jump (`workspace.open`), and inline worktree rename (`workspace.rename`).
- **Auto-Tidy Idle Projects**: Hide clean, idle, unpinned projects with one click without closing any sessions.
- **100% Local Config**: All personal groups, pins, badges, and archived exclusions live in `~/.conductor/workspace-views.json` (`0600`). See [`workspace-views.example.json`](./workspace-views.example.json) for the schema.

## Install & Validate

```bash
orca plugin validate extensions/orca-workspace-views --json
orca plugin install extensions/orca-workspace-views --json
```

## Tests

```bash
node --test extensions/orca-workspace-views/tests/*.test.mjs
```
