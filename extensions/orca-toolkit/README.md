# Agent Toolkit & Workspace Views (`local.agent-toolkit` v4.0)

Unified companion plugin for Orca Desktop combining **Workspace Views** (`项目导航`) and **Agent Toolkit** (`工具箱` + `.memhub` Memory Hub) in one single trusted-worker process:

- **Workspace Views Panel (`项目导航`, `⌘⌥V`)**: Compact right-side workspace navigator replacing Orca's flat left sidebar — one-click Focus Views (`All`, `Active / Running`, `Dirty`, custom groups) via `project.setHidden` without interrupting running agents, running-agent protection, color-coded project groups, create worktree/repo, terminal quick-focus, built-in Automations control, and Agent Session resume. Local config lives at `~/.conductor/workspace-views.json` (`0600`, see [`workspace-views.example.json`](./workspace-views.example.json)).
- **Agent Toolkit Panel (`工具箱`) & Memory Hub (`.memhub`)**: Busy-session-safe batch Agent CLI updater, 5-provider local loopback OpenAI-compatible bridge (`:8093`), visual Memory Hub & candidate review, Project Hub, Blurt voice-to-issue queue, and Homelab browser fleet checks.

## Install & Validate

```bash
orca plugin validate extensions/orca-toolkit --json
orca plugin install extensions/orca-toolkit --json
```

## Tests

```bash
node --test extensions/orca-toolkit/tests/*.test.mjs
```
