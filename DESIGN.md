# Claude.app Editorial — Orca Workstation Suite Design System (v9.6)

> **Aesthetic Direction**: **Claude.app Editorial Alignment × macOS Native**
> Unified across all four personal Orca Desktop plugins (`local.conductor`, `local.workspace-views`, `local.agent-toolkit` including `.memhub`, and `local.codexbar-status`) so every sidebar, editor workbench, and status bar item reads as one cohesive warm native workstation.

---

## 1. Core Principles

1. **Warm Paper & Warm Charcoal Quietude, Single Terracotta Signal**: Warm alabaster (`#FAF9F5`) in Light Mode and warm charcoal (`#262624`) in Dark Mode carry 95% of the visual field; color is reserved strictly for semantic state (`ok`, `warn`, `danger`) and a single signature brand accent (**Claude Terracotta** `#C6613F` / `#D97757` / `#E2886A`). No competing cold cobalt (`#2563EB`) or stray legacy brand greens across sibling plugins.
2. **Seamless Canvas Chrome & Hairline Architecture**: Topbars (`38px` in sidebar panels / `.memhub`, `42px` in `.superagent` workbench) and underline tab strips (`34px`) blend directly into `--bg-canvas` separated by `1px` warm hairlines (`--line-1`). Hierarchy uses restrained surface stepping (`--bg-canvas` → `--bg-surface` → `--bg-recessed`) rather than stacked card-in-card borders.
3. **Dual-Gate Dark Mode & WCAG AA Contrast**: Every plugin supports explicit theme switching (`:root[data-theme="dark"], html.dark`) AND OS dark fallback protected by `:root:not([data-theme="light"]):not(.light)` so macOS system dark mode never overrides an explicit Orca Light theme. Text, interactive controls, solid danger buttons (`--danger-solid`), inputs, and project monograms are audited for WCAG AA legibility in both Light and Dark modes.
4. **Zero-Latency Direct Manipulation**: High-frequency actions (tab switching, thread selection, streaming deltas, keyboard shortcuts) respond in `0ms` with no decorative fade. Every pressable button/chip responds immediately on pointer-down (`:active:not(:disabled) { transform: scale(0.97) }`).
5. **Origin-Aware, Interruptible Motion**: Popovers and tooltips animate strictly from their Radix trigger origin (`transform-origin: var(--radix-popover-content-transform-origin)`) using `scale(0.96) → scale(1)` with strong ease-out (`cubic-bezier(0.23, 1, 0.32, 1)`), never `scale(0)`, never `ease-in`, and **never `transition: all`**.
6. **Defensive Layout Resilience (`break-ui`)**: Every narrow sidebar down to `260px` and long CJK / branch / host strings (`repo · feat/very-long-branch-name`) stay single-line truncated (`min-width: 0; overflow: hidden; text-overflow: ellipsis`) or cleanly wrapped (`overflow-wrap: anywhere`) with container-query progressive disclosure (`@container (max-width: 268px)`) and zero horizontal overflow.

---

## 2. Shared Token Architecture (`extensions/shared-ui/tokens.css`)

Injected automatically into `local.conductor` (editor + panel), `local.workspace-views` (panel), and `local.agent-toolkit` (panel) via `scripts/build-panels.mjs`, and mirrored 1:1 in standalone `extensions/orca-toolkit/editor/styles.css` (`.memhub`). `local.codexbar-status` emits native Orca statusBar semantic tones (`neutral`, `warning`, `danger`) with zero hardcoded colors.

### Surfaces & Hairlines

| Token | Light Mode (`:root`) | Dark Mode (`dark`) | Usage |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#FAF9F5` | `#262624` | Primary warm canvas, seamless topbars & tab strips |
| `--bg-surface` | `#FFFFFF` | `#30302E` | Grouped lists, floating cards, composer, panels |
| `--bg-recessed` | `#F0EEE6` | `#1F1F1D` | Segmented tracks, chips, recessed inputs in dark mode |
| `--bg-rail` | `#F5F4EE` | `#1F1F1D` | Workbench left rail & warm secondary navigation |
| `--bg-elevated` | `#FFFFFF` | `#343431` | Popovers, menus, dialogs, slide-over sheets, toasts |
| `--bg-code` | `#F5F4EE` | `#1B1B19` | Code blocks, candidate raw preview, monospace strips |
| `--bg-hover` | `rgba(20, 20, 19, 0.048)` | `rgba(255, 255, 255, 0.06)` | Borderless row & button hover wash |
| `--bg-active` | `rgba(20, 20, 19, 0.085)` | `rgba(255, 255, 255, 0.10)` | Active row / pressed state |
| `--line-1` | `rgba(31, 30, 29, 0.09)` | `rgba(255, 255, 255, 0.085)` | Default `1px` structural warm hairline |
| `--line-2` | `rgba(31, 30, 29, 0.16)` | `rgba(255, 255, 255, 0.15)` | Control borders, popovers, inputs, scrollbar thumb |
| `--line-focus` | `rgba(217, 119, 87, 0.54)` | `rgba(217, 119, 87, 0.62)` | Focused input / search box border |

### Warm Charcoal Ink

| Token | Light Mode (`:root`) | Dark Mode (`dark`) | Usage |
| :--- | :--- | :--- | :--- |
| `--ink-1` | `#141413` | `#ECEBE6` | Primary headings & body text (`17.5:1` Light / `12.7:1` Dark) |
| `--ink-2` | `#5E5D59` | `#B4B3AC` | Secondary labels & metadata (`6.26:1` Light / `7.21:1` Dark) |
| `--ink-3` | `#87867F` | `#85847D` | Tertiary timestamps, placeholders, subtle icons |

### Single Signature Brand Accent — Claude Terracotta

| Token | Light Mode (`:root`) | Dark Mode (`dark`) | Usage |
| :--- | :--- | :--- | :--- |
| `--accent` | `#C6613F` | `#E2886A` | Text links, active tab indicator, selected labels |
| `--accent-solid` | `#D97757` | `#D97757` | Primary buttons, checked switches, send CTA |
| `--accent-solid-hover` | `#C96442` | `#E2886A` | Primary button hover fill |
| `--accent-on` | `#FFFFFF` | `#FFFFFF` | Text / icon color on `--accent-solid` & switch thumbs |
| `--accent-soft` | `rgba(217, 119, 87, 0.11)` | `rgba(217, 119, 87, 0.16)` | Selected row / pill background tint |
| `--accent-border` | `rgba(217, 119, 87, 0.28)` | `rgba(217, 119, 87, 0.36)` | Active pill / badge hairline |
| `--accent-ring` | `rgba(217, 119, 87, 0.16)` | `rgba(217, 119, 87, 0.24)` | Focus ring halo (`2.5px`) |

### Harmonized Semantic Status Signals

| Token | Light Mode (`:root`) | Dark Mode (`dark`) | Usage |
| :--- | :--- | :--- | :--- |
| `--ok` | `#2B6E47` | `#52C488` | Healthy, verified, running agent dot, quota ample |
| `--ok-soft` | `rgba(43, 110, 71, 0.09)` | `rgba(82, 196, 136, 0.14)` | Healthy pill / status chip fill |
| `--ok-border` | `rgba(43, 110, 71, 0.24)` | `rgba(82, 196, 136, 0.30)` | Healthy badge hairline |
| `--warn` | `#A95D14` | `#F0B44C` | Caution, dirty git count, pending approval, cooldown |
| `--warn-soft` | `rgba(169, 93, 20, 0.10)` | `rgba(240, 180, 76, 0.14)` | Warning pill / outdated CLI row wash |
| `--warn-border` | `rgba(169, 93, 20, 0.26)` | `rgba(240, 180, 76, 0.32)` | Warning banner border |
| `--danger` | `#B9382C` | `#F0796D` | Error text, blocked state, danger ghost button |
| `--danger-solid` | `#B9382C` | `#C84337` | Solid destructive CTA (`≥ 4.88:1` WCAG AA with `#FFFFFF`) |
| `--danger-solid-hover` | `#A02E23` | `#D65044` | Solid destructive CTA hover |
| `--danger-on` | `#FFFFFF` | `#FFFFFF` | Text on `--danger-solid` |
| `--danger-soft` | `rgba(185, 56, 44, 0.09)` | `rgba(240, 121, 109, 0.14)` | Error chip & danger ghost hover fill |
| `--danger-border` | `rgba(185, 56, 44, 0.26)` | `rgba(240, 121, 109, 0.34)` | Error toast & alert hairline |

### Warm Elevation & Scrim

| Token | Light Mode (`:root`) | Dark Mode (`dark`) | Usage |
| :--- | :--- | :--- | :--- |
| `--shadow-sm` | `0 1px 2px rgba(20, 20, 19, 0.04)` | `0 1px 2px rgba(0, 0, 0, 0.32)` | Primary buttons, segmented active thumb |
| `--shadow-card` | `0 2px 10px rgba(20, 20, 19, 0.045), 0 1px 2px rgba(20, 20, 19, 0.03)` | `0 2px 10px rgba(0, 0, 0, 0.36)` | Editorial floating cards |
| `--shadow-pop` | `0 12px 32px -4px rgba(20, 20, 19, 0.14), 0 2px 8px rgba(20, 20, 19, 0.06)` | `0 16px 40px -4px rgba(0, 0, 0, 0.58), 0 0 0 1px rgba(255, 255, 255, 0.06)` | Popovers, dropdowns, modals, toasts |
| `--shadow-specular` | `inset 0 1px 0 rgba(255, 255, 255, 0.75)` | `inset 0 1px 0 rgba(255, 255, 255, 0.06)` | Subtle top specular highlight on floating layers |
| `--overlay-scrim` | `rgba(20, 20, 19, 0.28)` | `rgba(0, 0, 0, 0.54)` | Modal backdrop overlay |

### Chrome Geometry (Unified Across All 4 Plugins)

| Constant | Value | Applies To |
| :--- | :--- | :--- |
| `--bar-h` | `38px` (`42px` in `.superagent` editor) | Top header bar in every sidebar panel & custom editor |
| `--tab-h` | `34px` | Secondary underline tab strip in every panel & rail |
| `--control-h` | `26px` | Standard buttons, triggers, segmented controls |
| `--control-h-sm` | `22px` | Compact chips, inline pills, `xs` actions |
| `--radius-xs` | `6px` | Buttons, inputs, small chips |
| `--radius-sm` | `8px` (`10px` in `local.conductor`) | Grouped list containers, task chips, code blocks |
| `--radius-md` | `10px` (`12px` in `local.conductor`) | Popovers, modals, KPI tiles |
| `--radius-lg` | `12px` (`18px` composer in `.superagent`) | Modals, bubbles, floating composer card |

### Dark Mode Guard Contract

Every CSS bundle containing dark tokens MUST use both selectors verbatim:

```css
:root[data-theme="dark"],
html.dark { /* dark tokens */ }

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]):not(.light) { /* dark tokens */ }
}
```

---

## 3. Typography & Optical Rules

- **UI Sans**: `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", "Segoe UI", sans-serif` with `-webkit-font-smoothing: antialiased`.
- **Editorial Serif**: `"New York", "Iowan Old Style", Georgia, "Songti SC", "STSong", serif` for editorial welcome headings & long-form titles.
- **Mono**: `ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace`.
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
- **Phase 1**: `local.conductor` (`.superagent` editor workbench + sidebar panel) — Quiet Instrument foundation.
- **Phase 2**: `local.workspace-views` + `local.agent-toolkit` (panel + `.memhub` editor) + `local.codexbar-status`.
- **Phase 3**: Cross-plugin `break-ui` stress pass (`260px` narrow panels, long CJK/branch strings, zero/overflow states) + Light/Dark visual regression check.
- **Phase 4 (`v9.4` Claude.app Editorial Pilot — `local.conductor`)**: Introduced Claude.app warm alabaster (`#FAF9F5` / `#262624`), warm stone rail (`#F5F4EE` / `#1F1F1D`), terracotta accent (`#D97757` / `#C6613F`), borderless floating `18px` composer card, and seamless top bar inside `local.conductor`.
- **Phase 5 (`v9.6` Full-Suite Warm Unification & Dark-Mode Audit — all 4 plugins)**: Promoted the Claude.app Editorial Light & Dark token system into `extensions/shared-ui/tokens.css`; aligned `local.workspace-views` (seamless `--bg-canvas` topbar/tabs, warm palette defaults, dark-mode monogram contrast boost, `260px` narrow guards), `local.agent-toolkit` panel + standalone `.memhub` editor (full warm Light/Dark + `:root:not([data-theme="light"]):not(.light)` guard, hardened `syncTheme()`, WCAG AA `--danger-solid` buttons, zero `#2563EB` leaks), and verified `local.codexbar-status` uses pure Orca native semantic statusBar tones with zero hardcoded colors.
