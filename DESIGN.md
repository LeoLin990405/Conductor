# Quiet Instrument — Orca Workstation Suite Design System

> **Aesthetic Direction**: **Linear × macOS Native ("Quiet Instrument")**
> Applied across all four personal Orca Desktop plugins (`local.conductor`, `local.workspace-views`, `local.agent-toolkit`, `local.codexbar-status`) so they read as one cohesive native workstation on top of Orca's shell.

---

## 1. Core Principles

1. **Surface Quietude, Signal Precision**: Neutral zinc surfaces carry 95% of the visual field; color is reserved exclusively for semantic state (running, healthy, warning, blocked) and a single signature brand accent (**Signal Cobalt**).
2. **Hairline Architecture, Zero Card-in-Card Clutter**: Separate hierarchy with `1px` hairlines (`--line-1`) and subtle surface stepping (`--bg-canvas` → `--bg-surface` → `--bg-recessed`) rather than stacking rounded boxes inside rounded boxes. Grouped lists live in a single clean container divided by `1px` hairlines with hover wash (`--bg-hover`).
3. **Zero-Latency Direct Manipulation**: High-frequency actions (tab switching, thread selection, streaming deltas, keyboard shortcuts) respond in `0ms` with no decorative fade. Every pressable button/chip responds immediately on pointer-down (`:active:not(:disabled) { transform: scale(0.97) }`).
4. **Origin-Aware, Interruptible Motion**: Popovers and tooltips animate strictly from their Radix trigger origin (`transform-origin: var(--radix-popover-content-transform-origin)`) using `scale(0.96) → scale(1)` with strong ease-out (`cubic-bezier(0.23, 1, 0.32, 1)`), never `scale(0)`, never `ease-in`, and **never `transition: all`**.
5. **Defensive Layout Resilience (`break-ui`)**: Every narrow sidebar (`260px`) and long branch/path string (`repo · feat/very-long-branch-name`) must stay single-line truncated (`min-width: 0; overflow: hidden; text-overflow: ellipsis`) or cleanly wrapped (`overflow-wrap: anywhere`) with zero horizontal overflow or layout shift.

---

## 2. Token Architecture (`extensions/shared-ui/tokens.css`)

### Surfaces & Ink

| Token | Light Mode | Dark Mode | Usage |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#FAFAFA` | `#0B0C0E` | Primary recessed canvas behind content |
| `--bg-surface` | `#FFFFFF` | `#111316` | Elevated panels, topbars, composer, grouped lists |
| `--bg-recessed` | `#F4F4F5` | `#181B20` | Segmented tracks, inline code, subtle chips |
| `--bg-elevated` | `#FFFFFF` | `#1C1F25` | Popovers, menus, dialogs, slide-over sheets |
| `--bg-hover` | `rgba(9, 9, 11, 0.04)` | `rgba(255, 255, 255, 0.045)` | Borderless row & button hover wash |
| `--bg-active` | `rgba(9, 9, 11, 0.075)` | `rgba(255, 255, 255, 0.08)` | Active row / pressed state |
| `--line-1` | `rgba(9, 9, 11, 0.08)` | `rgba(255, 255, 255, 0.08)` | Default `1px` structural hairline |
| `--line-2` | `rgba(9, 9, 11, 0.14)` | `rgba(255, 255, 255, 0.14)` | Control borders, hover edges, composer edge |
| `--ink-1` | `#09090B` | `#F4F4F5` | Primary headings & body text |
| `--ink-2` | `#52525B` | `#A1A1AA` | Secondary labels & metadata |
| `--ink-3` | `#8E8E93` | `#71717A` | Tertiary timestamps, hints, subtle icons |

### Single Signature Accent & Semantics

- **Brand Accent (Signal Cobalt)**: `--accent: #2563EB` (Light) / `#3B82F6` (Dark); `--accent-solid: #2563EB`; `--accent-ring: rgba(37, 99, 235, 0.16)`. Matches the Conductor orbital C logo. **No competing brand greens/purples across sibling plugins.**
- **Semantic Signals**:
  - `--ok`: `#15803D` (Light) / `#34D399` (Dark) — healthy, verified, quota ample
  - `--warn`: `#B45309` (Light) / `#FBBF24` (Dark) — running caution, pre-dispatch approval, cooldown
  - `--danger`: `#DC2626` (Light) / `#F87171` (Dark) — blocked, needs human decision, error

### Chrome Geometry (Unified Across All 4 Plugins)

| Constant | Value | Applies To |
| :--- | :--- | :--- |
| `--bar-h` | `38px` | Top header bar in every sidebar panel & custom editor |
| `--tab-h` | `34px` | Secondary underline tab strip in every panel & rail |
| `--control-h` | `26px` | Standard buttons, triggers, segmented controls |
| `--control-h-sm` | `22px` | Compact chips, inline pills, `xs` actions |
| `--radius-xs` | `6px` | Buttons, inputs, small chips |
| `--radius-sm` | `8px` | Grouped list containers, task chips, code blocks |
| `--radius-md` | `10px` | Composer box, popovers, KPI tiles |
| `--radius-lg` | `12px` | Modals, user bubbles, sheets |

---

## 3. Typography & Optical Rules

- **UI Sans**: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", sans-serif` with `-webkit-font-smoothing: antialiased`.
- **Mono**: `ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace`.
- **Tabular Figures**: Every counter, elapsed timer, quota percentage, badge count, and sequence ID carries `.tnum` (`font-variant-numeric: tabular-nums`) to prevent jitter during live updates.
- **Editorial Reading Width**: Conversation prose caps at `max-width: 72ch` with `1.64` line-height and `13.5px` body size.

---

## 4. Motion & Tactile Laws

- **Curves**:
  - `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)` (entrances, presses, drawers, switches)
  - `--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1)` (state morphs)
- **Tactile Press**: All interactive controls scale to `0.97` on `:active:not(:disabled)` over `100ms var(--ease-out)`.
- **Popovers / Tooltips**: Enter via `qi-pop-in` (`140ms var(--ease-out)`, `scale(0.96)` → `scale(1)`) anchored to `--radix-popover-content-transform-origin` / `--radix-tooltip-content-transform-origin`.
- **Slide-Over Sheets**: Enter via `qi-sheet-in` (`180ms var(--ease-out)`, `translateX(14px)` → `0`).
- **Prohibited**: `transition: all`, bounce/overshoot keyframes on utility controls, animations > `220ms` on interactive UI, and animating high-frequency tab switches.
- **Accessibility**: `@media (prefers-reduced-motion: reduce)` collapses all durations to `0.01ms` and removes non-essential transforms.

---

## 5. Rollout Architecture

- **Phase 0**: `DESIGN.md` + `extensions/shared-ui/tokens.css` + `extensions/shared-ui/primitives.css` + `scripts/build-panels.mjs` shared injection.
- **Phase 1**: `local.conductor` (`.superagent` editor workbench + sidebar panel) — full Quiet Instrument overhaul.
- **Phase 2**: `local.workspace-views` + `local.agent-toolkit` (panel + `.memhub` editor, removing forest-green drift) + `local.codexbar-status` (menu/status tokens).
- **Phase 3**: Cross-plugin `break-ui` stress pass (`260px` narrow panels, long CJK/branch strings, zero/overflow states) + Light/Dark visual regression check.
- **Phase 4 (`v9.4` Claude.app Editorial Alignment — scoped to `local.conductor`)**: Overrides tokens inside `extensions/orca-plugin/{editor,panel}/src/styles.css` with Claude.app's warm alabaster (`#FAF9F5` / Dark `#262624`), warm stone rail (`#F5F4EE` / `#1F1F1D`), terracotta accent (`#D97757` / `#C6613F`), borderless floating `18px` composer card (mirror-label native selects, right-aligned model picker, `32×32px` `↑` terracotta send button), seamless top bar, and warm rounded user bubbles, while leaving sibling plugins (`workspace-views`, `agent-toolkit`, `codexbar-status`) on Quiet Instrument.
