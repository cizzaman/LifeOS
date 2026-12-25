# LifeOS Pulse Design System

This document defines the visual, typographic, chart, motion, and print contract for LifeOS Pulse (`LifeOS/install/LIFEOS/PULSE/Observability`), standalone ISA views (`TOOLS/ISARender/template.css`), and Markdown previews (`TOOLS/PreviewMarkdown.ts`).

## 1. The Six Canonical Themes

`light-green` (Lys grønn) is the `:root` default. `dark` and `paper` set both `data-theme` and `html.dark`. Theme preference is stored in `localStorage["shell-theme"]` (migrating legacy `pulse-theme`) and the last light choice in `localStorage["shell-light-theme"]`.

| Theme (`data-theme`) | Label | Polarity | Ground (`--bg` / `--surface`) | Ink (`--ink`) | Muted (`--muted`) | Border (`--border` / `--border-strong`) | Primary (`--primary` / `--on-primary`) | Accent (`--accent`) | Diverging midpoint (`--viz-mid`) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `light-green` (`:root`) | Lys grønn | `light` | `#f0f5ec` | `#1e2b22` | `#4d5a50` | `#cad1c8` / `#b5bcb3` | `#0e768e` / `#ffffff` | `#e0a94f` | `#e3ebdc` |
| `dark` (`html.dark`) | Mørk | `dark` | `#111111` | `#f0e8d8` | `#98a8b3` | `#393835` / `#4f4d49` | `#3fb2c9` / `#06232a` | `#f5c451` | `#2d2d2b` |
| `light` | Lys gul | `light` | `#fff7ed` | `#292524` | `#57534e` | `#d8d1c9` / `#c3bcb5` | `#9a5800` / `#fff7ed` | `#efaf5d` | `#f0e8df` |
| `light-pink` | Lys rosa | `light` | `#fcf2f5` | `#2c2127` | `#5e4f57` | `#d7ccd0` / `#c2b7bb` | `#8e3563` / `#fcf2f5` | `#e8a45c` | `#ede3e7` |
| `paper` (`html.dark`) | Papir | `dark` | `#191919` | `#e3e2e0` | `#9b9b9b` | `#3d3d3d` / `#525151` | `#ebebea` / `#191919` | `#ca9849` | `#272727` |
| `paper-light` | Lys papir | `light` | `#ffffff` | `#252525` | `#6b6b6b` | `#d8d8d8` / `#c2c2c2` | `#191919` / `#ffffff` | `#cb912f` | `#f0f0f0` |

### Pre-paint FOUC guarantee

`Observability/src/lib/theme-script.ts` runs inline before first paint and sets `data-theme`, `html.dark`, `colorScheme`, `documentElement.style.backgroundColor`, `<meta name="theme-color">`, `data-motion`, `data-sidebar-collapsed`, and icon polarity.

### Sources of truth

- `LifeOS/install/LIFEOS/PULSE/Observability/src/app/globals.css`
- `LifeOS/install/LIFEOS/PULSE/Observability/src/lib/theme.ts`
- `LifeOS/install/LIFEOS/PULSE/Observability/src/lib/theme-script.ts`
- `LifeOS/install/LIFEOS/PULSE/Observability/scripts/remap-palette.py`
- `LifeOS/install/LIFEOS/TOOLS/ISARender/template.css`
- `LifeOS/install/LIFEOS/TOOLS/PreviewMarkdown.ts`

### The eight looks and the front page

The new view (`html[data-visning="ny"]`, its own address on port 31338, the old view governs on every other) adds the eight looks from the shared design set in `Observability/public/studio/` (generated, never edited here). `studio.js` sets `data-stil` and `data-base` on `<html>` before first paint. When `data-theme` is absent, the bridge at the end of `globals.css` maps the set's variables onto the token names above, so every page follows the chosen look unchanged. When one of the six themes is chosen under «Eldre tema», the opposite bridge gives the front page and top bar that theme's colours. `getTheme()` then returns `<stil>-mork` or `<stil>-lys`. Polarity-locked `--viz-*` tokens stay as they are.

- `/` is the front page (`Observability/src/components/forside/`): one sentence, «Venter på deg», «Det som skjer», the command line and five tabs. It uses only `st-*` classes and the set's variables, reads existing `GET` routes, and writes only through routes that already exist. What cannot be undone asks once first. The reasoning is in [`forside.md`](forside.md).
- The set brings its own fonts, weights, radii and mark shapes. The weight, radius and shadow rules below apply to everything else.
- «Visning: Gammel» in «Innstillinger» (`,`) opens the same page on port 31337, with the previous front page (TELOS), sidebar and stored theme.

## 2. Surfaces, Chrome, and Color Restraint

- Single flat surface with `1px` hairline borders (`--border`, `--border-strong`) and `10px` corner radius (`--radius`).
- Zero box shadows on panels, cards, menus, dialogs, and tooltips (`.viz-tooltip` uses `background: var(--surface)`, `border: 1px solid var(--border-strong)`, `border-radius: 10px`, `box-shadow: none`).
- Color belongs only on status and category keys (`.fig-key`, `7px x 7px`), thin left category rules, progress fills, and chart marks. Text, headings, icons, and panel chrome remain neutral.
- Keep visible focus rings (`:focus-visible` with `var(--focus-ring)`) on every interactive control.

## 3. Typography

Only font weights `400` and `500` are permitted (never `600`, `700`, `800`, or `900`). Product text on screen must always be `>= 12px`. Wrap text with `overflow-wrap: anywhere` instead of truncating (`truncate` / `text-overflow: ellipsis` are disallowed on product text).

| Role | Font family | Weight | Screen size | Notes |
| --- | --- | --- | --- | --- |
| Page title (`h1`) | `Outfit` (`--font-display`) | `500` | `clamp(24px, 3vw, 32px)` | `line-height: 1.15`, `letter-spacing: -0.025em` |
| Large figure | `Outfit` (`--font-display`) | `500` | `clamp(24px, 2.2vw, 30px)` | `tabular-nums`, neutral `--ink` |
| Panel title (`h3`) | `Albert Sans` (`--font-sans`) | `500` | `15px` | Sentence case, never all-caps |
| Body copy | `Albert Sans` (`--font-sans`) | `400` | `14px` | `line-height: 1.55`, wraps freely |
| Table cells | `Albert Sans` (`--font-sans`) | `400` | `13px` | `tabular-nums` on figures |
| Labels, tabs, axes, badges, tooltips | `Fira Code` (`--font-mono`) | `400` | `clamp(12px, calc(12px + (100vw - 1440px) / 480), 14px)` | Strict `>= 12px` floor on screen |

## 4. Visualization Tokens and Chart Rules

### Polarity-locked `--viz-*` and `--chart-*` tokens

The eight categorical series (`--viz-1` through `--viz-8`), semantic series (`--viz-good`, `--viz-bad`, `--viz-compare`), sequential 7-step heatmap ramp (`--viz-seq-1..7`), and diverging ramp (`--viz-neg-1..3`, `--viz-pos-1..3`) are constant per polarity (all four light themes share the light palette; both `dark` and `paper` share the dark palette). Only `--viz-mid`, `--chart-grid`, `--chart-axis`, `--chart-pointer`, and surface tokens vary per theme. This prevents `paper` and `paper-light` from mixing the first chart series (`--viz-1`) with neutral body ink (`--ink`).

Shared chart geometry tokens:

- `--chart-grid`, `--chart-axis`, `--chart-pointer`
- `--chart-tint-alpha` (`0.10` light, `0.14` dark), `--chart-area-alpha` (`0.05` light, `0.07` dark), `--chart-tint-strong` (`0.32` light, `0.36` dark)
- `--chart-line-width: 1.5`, `--chart-dash: 4 4`, `--chart-mark-size: 7px`
- `--viz-cell-text-on-light: #1e2b22`, `--viz-cell-text-on-dark: #f7faf7`

### Binding chart rules

1. Outlined marks: bars, areas, and ring sectors draw a `1px` stroke in `--viz-N` over a faint tint (`var(--chart-tint-alpha)`). Maximum bar width is `24px`.
2. Lines: `1.5px` (`--chart-line-width`), straight segments without artificial smoothing, no static dot markers (dots appear only on hover, focus, or right before a `null` gap).
3. Gridlines and axes: horizontal dashed gridlines (`--chart-grid`, `4 4`) with solid axes and zero lines (`--chart-axis`). No vertical gridlines except on 24-hour day schedules.
4. Fixed series order: `--viz-1` through `--viz-8` in order; reference or comparison lines always use dashed `--viz-compare`.
5. No truncation and `>= 12px`: axis labels wrap or thin deterministically (`every = 1 | 2 | 3`) at `>= 12px` `Fira Code 400`.
6. Data honesty and table twin: missing points are `null` (rendered as gaps, never `0`), and data views pair charts with tabular or CSV/TSV/JSON/XLSX export via `ExportMenu`.
7. Canvas and D3 components resolve tokens via `cssVar()` and redraw on `useTheme()`.

## 5. Motion and Theme Transitions

- Live indicators share the `10s` `--cycle` clock.
- Motion is controlled explicitly via `localStorage["shell-motion"]` and `html[data-motion="off"]`, never auto-disabled solely from `@media (prefers-reduced-motion)`.
- When `data-motion="off"` is active, durations collapse to `transition-duration: 0s !important` and `animation-duration: 0.01ms !important` with `animation-iteration-count: 1 !important`, so `animationend` listeners still settle cleanly.
- Theme switches in `setTheme()` use `document.startViewTransition` (`180ms ease-out` root crossfade) when supported, motion is enabled, and the tab is visible.

## 6. Print and PDF Architecture

Print styles live in `Observability/src/styles/print.css` (imported last in `globals.css`) and are mirrored in `TOOLS/ISARender/template.css` and `TOOLS/PreviewMarkdown.ts`.

- `@page` defaults to A4 portrait (`12mm 10mm 14mm 10mm`); `@page wide` switches wide figures and tables (`.print-wide`) to A4 landscape (`10mm 10mm 12mm 10mm`). `.print-sheet` forces a page break before major sections.
- `<PrintThemeGuard />` listens for `beforeprint` and `afterprint`, temporarily switches `dark` or `paper` to `light-green` (or the remembered `shell-light-theme`), sets `colorScheme = "light"`, dispatches `THEME_EVENT` so Canvas/D3/Recharts redraw in light contrast, and restores the prior theme on `afterprint`.
- `@media print` guarantees light tokens (`#ffffff` ground, `#191919` ink), enables `print-color-adjust: exact`, hides shell chrome and interactive overlays (`.print-hidden`, `.no-print`, `.viz-tooltip`), expands full-width flow, draws animated SVG paths with `stroke-dashoffset: 0`, renders `.doc-flow-svg` instead of `.doc-flow-list`, repeats `thead`, avoids splits inside cards and rows, expands `.tree-row[hidden]`, and uses compact `11px` print body copy.

## 7. Automated Design Audits

Run the palette, font-weight, and `12px` screen floor audit before shipping:

```bash
python3 LifeOS/install/LIFEOS/PULSE/Observability/scripts/remap-palette.py --check \
  LifeOS/install/LIFEOS/PULSE/Observability/src \
  LifeOS/install/LIFEOS/TOOLS/ISARender/template.css
```
