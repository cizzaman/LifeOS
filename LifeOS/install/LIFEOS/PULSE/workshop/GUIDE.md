# LifeOS Workshop Module Guide

Workshop lets you compose custom views from small TypeScript blocks. Each block runs inside its own opaque-origin `<iframe sandbox="allow-scripts">` (never `allow-same-origin`) with strict CSP (`connect-src 'none'`) and zero direct network or storage access.

## Allowed Imports

Modules may ONLY import from two built-in virtual packages:

- `"workshop"` (`defineBlock`, context types, data bridge helpers)
- `"kit"` (`h`, `svg`, `kpi`, `table`, `markdown`, `tone`, `clear`)

Every other import (`./`, `../`, `node:*`, `https://`, external packages, dynamic `import()`) is rejected at compile time.

## Sandbox Security Rules

The static `CodeFindings` scanner rejects any module containing:

- `RTCPeerConnection`, `webkitRTCPeerConnection`, `mozRTCPeerConnection`
- `<iframe`
- `eval(` or `new Function`
- `document.scripts`
- `localStorage`, `sessionStorage`, `indexedDB`
- `fetch(`, `XMLHttpRequest`, `WebSocket`
- `window.parent`, `window.top`
- `innerHTML`, `outerHTML`, `document.write`

Build all UI strictly through `kit.h`, `kit.svg`, `kit.kpi`, `kit.table`, and `kit.markdown` (which use `createElement` and `textContent` exclusively).

## Data Access

Blocks never talk to the network directly. Request live read-only Pulse sources via `ctx.fetchData([...])`, which routes through the parent `postMessage` bridge to `POST /api/workshop/:id/data`:

- `pulse.health`
- `pulse.usage`
- `pulse.work`
- `pulse.telos`
- `pulse.wishes`
- `pulse.jobs`
- `pulse.traffic`
- `pulse.security`
- `pulse.freshness`
- `markdown.note`

## Design Contract

Blocks inherit the active canonical LifeOS theme (`light-green`, `dark`, `light`, `light-pink`, `paper`, `paper-light`) through CSS variables:

- Use `kit.tone(...)` or `var(--...)` tokens; never hardcode hex colors (`hex-colour`).
- Use font weights `400` and `500` only (`heavy-font`).
- Keep visible product text at `>= 12px` (`small-text`).
- Use `1px` hairline borders, `10px` radius, and zero panel shadows.
- Wrap text instead of truncating (`overflow`).

Only a zero-issue render report promotes a newly compiled module version to `good_version`.

## Hard Limits

All bounds below are enforced identically by `workshop/limits.ts`, layout validators, compiler, data bridge, and command runner:

| Constant | Value | Meaning |
| --- | --- | --- |
| `MAX_TREE_DEPTH` | `6` | Maximum nesting depth of layout containers and blocks |
| `MAX_NODES` | `60` | Maximum total nodes in a workshop layout tree |
| `MAX_BLOCKS` | `24` | Maximum rendered block leaves in a workshop |
| `MAX_CHILDREN_PER_NODE` | `12` | Maximum direct children of a container node |
| `MAX_LAYOUT_BYTES` | `65536` | Maximum serialized UTF-8 bytes of a layout tree |
| `MAX_PROPS_BYTES` | `8192` | Maximum serialized UTF-8 bytes of a single block's props |
| `MAX_MODULE_BYTES` | `65536` | Maximum UTF-8 source bytes per module version |
| `MAX_RECIPE_BYTES` | `16384` | Maximum UTF-8 bytes of a module `RECIPE.md` |
| `MAX_DATA_SOURCES_PER_CALL` | `12` | Maximum data requests per `POST /api/workshop/:id/data` call |
| `MAX_UNDO_STEPS` | `50` | Maximum undo/redo history depth per workshop |
| `MAX_REPORTS_PER_REQUEST` | `30` | Maximum render reports submitted in one request |
| `MAX_REPORTS_RETAINED` | `100` | Maximum stored render reports per workshop |
| `REPORT_RETENTION_DAYS` | `14` | Retention window in days for render reports |
| `EMERGENCY_RESET_SHORTCUT` | `ctrl+alt+shift+r` | Immutable shortcut to open Safe Mode (`?safe=1`, 0 iframes) |

## Safe Mode & Recovery

Press `ctrl+alt+shift+r` or open `/workshop?id=<id>&safe=1` to render 0 iframes, inspect module versions, and restore any module back to its last verified `good_version`.
