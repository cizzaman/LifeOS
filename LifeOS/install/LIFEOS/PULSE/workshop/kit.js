/**
 * LifeOS Workshop Sandbox Runtime Kit (`F-125`).
 *
 * Security & Design Invariants:
 *   - Disables WebRTC peer-connection constructors in the sandbox bootstrap.
 *   - Builds DOM/SVG exclusively through `createElement` / `createElementNS` /
 *     `createTextNode` / `textContent` — never `innerHTML` or HTML string parsing.
 *   - Inherits the active 6-theme canonical palette via CSS custom properties.
 *   - Uses font weights 400 and 500 only, >= 12px text, 1px hairline borders,
 *     10px radius, zero panel shadows, and text wrapping.
 */

// ── Sandbox Bootstrap Hardening ──────────────────────────────────────────────

(function hardenSandboxGlobals(root) {
  if (!root || typeof root !== "object") return;
  const blocked = [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "mozRTCPeerConnection",
  ];
  for (const name of blocked) {
    try {
      delete root[name];
    } catch {
      // ignore non-configurable
    }
    try {
      Object.defineProperty(root, name, {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch {
      // ignore if host environment locked the property
    }
  }
})(typeof globalThis !== "undefined" ? globalThis : undefined);

// ── Canonical CSS Token Mapping ──────────────────────────────────────────────

const TONE_MAP = Object.freeze({
  ink: "var(--ink, #1b241c)",
  muted: "var(--ink-muted, #556156)",
  surface: "var(--surface, #ffffff)",
  border: "var(--border, #d6dfd2)",
  accent: "var(--viz-1, #2e6f40)",
  ok: "var(--status-ok, #2e6f40)",
  warn: "var(--status-warn, #a16207)",
  err: "var(--status-err, #b91c1c)",
  "viz-1": "var(--viz-1, #2e6f40)",
  "viz-2": "var(--viz-2, #2563eb)",
  "viz-3": "var(--viz-3, #9333ea)",
  "viz-4": "var(--viz-4, #c2410c)",
  "viz-5": "var(--viz-5, #0f766e)",
  "viz-6": "var(--viz-6, #b45309)",
  "viz-7": "var(--viz-7, #be185d)",
  "viz-8": "var(--viz-8, #475569)",
});

const BLOCKED_HTML_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "link",
  "meta",
  "base",
  "style",
  "frame",
  "frameset",
]);

const BLOCKED_SVG_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "embed",
  "object",
]);

const SAFE_EVENTS = Object.freeze({
  onClick: "click",
  onChange: "change",
  onInput: "input",
  onKeyDown: "keydown",
});

const SVG_NS = "http://www.w3.org/2000/svg";

export function tone(name) {
  if (typeof name === "string" && Object.prototype.hasOwnProperty.call(TONE_MAP, name)) {
    return TONE_MAP[name];
  }
  return TONE_MAP.ink;
}

export function clear(el) {
  if (!el) return;
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

export function applyThemeVars(vars) {
  if (typeof document === "undefined" || !document.documentElement || !vars || typeof vars !== "object") {
    return;
  }
  const rootStyle = document.documentElement.style;
  for (const [key, value] of Object.entries(vars)) {
    if (typeof key !== "string" || !key.startsWith("--")) continue;
    if (typeof value !== "string") continue;
    rootStyle.setProperty(key, value);
  }
}

function isSafeAttrUrl(value) {
  const trimmed = String(value).trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  if (trimmed.startsWith("#")) return true;
  return false;
}

function applyAttributes(el, attrs, isSvg) {
  if (!attrs || typeof attrs !== "object") return;
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null || val === false) continue;

    if (Object.prototype.hasOwnProperty.call(SAFE_EVENTS, key) && typeof val === "function") {
      el.addEventListener(SAFE_EVENTS[key], val);
      continue;
    }

    // Never allow arbitrary inline event handlers or raw HTML injection props
    const lower = key.toLowerCase();
    if (lower.startsWith("on") || lower === "innerhtml" || lower === "outerhtml" || lower === "srcdoc") {
      continue;
    }

    if (key === "className") {
      if (isSvg) {
        el.setAttribute("class", String(val));
      } else {
        el.className = String(val);
      }
      continue;
    }

    if (key === "style" && typeof val === "object") {
      for (const [styleKey, styleVal] of Object.entries(val)) {
        if (styleVal === undefined || styleVal === null) continue;
        if (styleKey.startsWith("--")) {
          el.style.setProperty(styleKey, String(styleVal));
        } else {
          el.style[styleKey] = String(styleVal);
        }
      }
      continue;
    }

    if (key === "dataset" && typeof val === "object") {
      for (const [dataKey, dataVal] of Object.entries(val)) {
        if (dataVal === undefined || dataVal === null) continue;
        el.dataset[dataKey] = String(dataVal);
      }
      continue;
    }

    if (lower === "href" || lower === "xlink:href" || lower === "src") {
      if (!isSafeAttrUrl(val)) continue;
    }

    if (val === true) {
      el.setAttribute(key, "");
    } else {
      el.setAttribute(key, String(val));
    }
  }
}

function appendChildren(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) {
      continue;
    }
    if (Array.isArray(child)) {
      appendChildren(parent, child);
      continue;
    }
    if (typeof Node !== "undefined" && child instanceof Node) {
      parent.appendChild(child);
      continue;
    }
    parent.appendChild(document.createTextNode(String(child)));
  }
}

export function h(tag, attrs = null, ...children) {
  const safeTag = String(tag || "div").toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (!safeTag || BLOCKED_HTML_TAGS.has(safeTag)) {
    throw new Error(`Disallowed HTML element in workshop kit: <${safeTag}>`);
  }
  const el = document.createElement(safeTag);
  applyAttributes(el, attrs, false);
  appendChildren(el, children);
  return el;
}

export function svg(tag, attrs = null, ...children) {
  const safeTag = String(tag || "svg").replace(/[^a-zA-Z0-9-]/g, "");
  if (!safeTag || BLOCKED_SVG_TAGS.has(safeTag.toLowerCase())) {
    throw new Error(`Disallowed SVG element in workshop kit: <${safeTag}>`);
  }
  const el = document.createElementNS(SVG_NS, safeTag);
  applyAttributes(el, attrs, true);
  appendChildren(el, children);
  return el;
}

export function kpi(opts) {
  const label = String(opts?.label ?? "");
  const value = opts?.value === undefined || opts?.value === null ? "—" : String(opts.value);
  const delta = opts?.delta ? String(opts.delta) : "";
  const hint = opts?.hint ? String(opts.hint) : "";
  const accentColor = tone(opts?.tone ?? "accent");

  const card = h("div", {
    className: "wk-kpi",
    dataset: opts?.sensitive ? { sensitive: "true" } : undefined,
    style: {
      border: "1px solid var(--border, #d6dfd2)",
      borderLeft: `3px solid ${accentColor}`,
      borderRadius: "10px",
      padding: "12px 14px",
      background: "var(--surface, #ffffff)",
      color: "var(--ink, #1b241c)",
      fontFamily: "var(--font-sans, sans-serif)",
      fontWeight: "400",
      minWidth: "0",
      overflowWrap: "anywhere",
    },
  });

  card.appendChild(
    h(
      "div",
      {
        style: {
          fontFamily: "var(--font-mono, monospace)",
          fontSize: "12px",
          fontWeight: "400",
          color: "var(--ink-muted, #556156)",
          marginBottom: "4px",
        },
      },
      label,
    ),
  );

  const valRow = h("div", {
    style: {
      display: "flex",
      alignItems: "baseline",
      gap: "8px",
      flexWrap: "wrap",
    },
  });

  valRow.appendChild(
    h(
      "span",
      {
        style: {
          fontFamily: "var(--font-display, sans-serif)",
          fontSize: "24px",
          fontWeight: "500",
          lineHeight: "1.2",
          color: "var(--ink, #1b241c)",
          fontVariantNumeric: "tabular-nums",
        },
      },
      value,
    ),
  );

  if (delta) {
    valRow.appendChild(
      h(
        "span",
        {
          style: {
            fontFamily: "var(--font-mono, monospace)",
            fontSize: "12px",
            fontWeight: "400",
            color: accentColor,
          },
        },
        delta,
      ),
    );
  }

  card.appendChild(valRow);

  if (hint) {
    card.appendChild(
      h(
        "div",
        {
          style: {
            fontSize: "12px",
            fontWeight: "400",
            color: "var(--ink-muted, #556156)",
            marginTop: "6px",
          },
        },
        hint,
      ),
    );
  }

  return card;
}

export function table(opts) {
  const columns = Array.isArray(opts?.columns) ? opts.columns : [];
  const rows = Array.isArray(opts?.rows) ? opts.rows : [];
  const emptyText = String(opts?.emptyText ?? "Ingen rader å vise.");

  const wrapper = h("div", {
    style: {
      width: "100%",
      overflowX: "auto",
      border: "1px solid var(--border, #d6dfd2)",
      borderRadius: "10px",
      background: "var(--surface, #ffffff)",
    },
  });

  if (rows.length === 0) {
    wrapper.appendChild(
      h(
        "div",
        {
          style: {
            padding: "14px",
            fontSize: "13px",
            fontWeight: "400",
            color: "var(--ink-muted, #556156)",
          },
        },
        emptyText,
      ),
    );
    return wrapper;
  }

  const tbl = h("table", {
    style: {
      width: "100%",
      borderCollapse: "collapse",
      fontSize: "13px",
      fontWeight: "400",
      color: "var(--ink, #1b241c)",
    },
  });

  const headRow = h("tr");
  for (const col of columns) {
    headRow.appendChild(
      h(
        "th",
        {
          style: {
            textAlign: col.align === "right" ? "right" : "left",
            padding: "8px 10px",
            borderBottom: "1px solid var(--border, #d6dfd2)",
            fontFamily: "var(--font-mono, monospace)",
            fontSize: "12px",
            fontWeight: "400",
            color: "var(--ink-muted, #556156)",
            overflowWrap: "anywhere",
          },
        },
        String(col.label ?? col.key ?? ""),
      ),
    );
  }
  tbl.appendChild(h("thead", null, headRow));

  const tbody = h("tbody");
  for (const row of rows) {
    const tr = h("tr");
    for (const col of columns) {
      const raw = row && typeof row === "object" ? row[col.key] : "";
      const text = raw === null || raw === undefined ? "—" : String(raw);
      tr.appendChild(
        h(
          "td",
          {
            style: {
              textAlign: col.align === "right" ? "right" : "left",
              padding: "8px 10px",
              borderBottom: "1px solid var(--border, #d6dfd2)",
              fontWeight: "400",
              fontVariantNumeric: col.align === "right" ? "tabular-nums" : "normal",
              overflowWrap: "anywhere",
            },
          },
          text,
        ),
      );
    }
    tbody.appendChild(tr);
  }
  tbl.appendChild(tbody);
  wrapper.appendChild(tbl);
  return wrapper;
}

function appendInlineMarkdown(parent, line) {
  const parts = String(line).split(/(`[^`]+`)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      parent.appendChild(
        h(
          "code",
          {
            style: {
              fontFamily: "var(--font-mono, monospace)",
              fontSize: "12px",
              fontWeight: "400",
              padding: "1px 4px",
              border: "1px solid var(--border, #d6dfd2)",
              borderRadius: "4px",
            },
          },
          part.slice(1, -1),
        ),
      );
    } else {
      parent.appendChild(document.createTextNode(part));
    }
  }
}

export function markdown(source) {
  const container = h("div", {
    className: "wk-markdown",
    style: {
      display: "flex",
      flexDirection: "column",
      gap: "8px",
      fontSize: "14px",
      fontWeight: "400",
      lineHeight: "1.55",
      color: "var(--ink, #1b241c)",
      overflowWrap: "anywhere",
    },
  });

  const lines = String(source ?? "").replace(/\r\n/g, "\n").split("\n");
  let listEl = null;

  const flushList = () => {
    if (listEl) {
      container.appendChild(listEl);
      listEl = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }

    if (line.startsWith("### ")) {
      flushList();
      const heading = h("h3", { style: { fontSize: "15px", fontWeight: "500", margin: "0" } });
      appendInlineMarkdown(heading, line.slice(4));
      container.appendChild(heading);
      continue;
    }

    if (line.startsWith("## ")) {
      flushList();
      const heading = h("h2", { style: { fontSize: "17px", fontWeight: "500", margin: "0" } });
      appendInlineMarkdown(heading, line.slice(3));
      container.appendChild(heading);
      continue;
    }

    if (line.startsWith("# ")) {
      flushList();
      const heading = h("h1", { style: { fontSize: "20px", fontWeight: "500", margin: "0" } });
      appendInlineMarkdown(heading, line.slice(2));
      container.appendChild(heading);
      continue;
    }

    if (line.startsWith("- ") || line.startsWith("* ")) {
      if (!listEl) {
        listEl = h("ul", { style: { margin: "0", paddingLeft: "20px", display: "flex", flexDirection: "column", gap: "4px" } });
      }
      const li = h("li", { style: { fontWeight: "400" } });
      appendInlineMarkdown(li, line.slice(2));
      listEl.appendChild(li);
      continue;
    }

    flushList();
    const p = h("p", { style: { margin: "0", fontWeight: "400" } });
    appendInlineMarkdown(p, line);
    container.appendChild(p);
  }

  flushList();
  return container;
}

const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/;

export function lintDomDesign(root) {
  const issues = [];
  if (!root) {
    return [{ kind: "empty", message: "Block root element is missing" }];
  }

  const text = (root.textContent || "").trim();
  const hasGraphic = Boolean(root.querySelector && root.querySelector("svg, canvas, table, input, select"));
  if (!text && !hasGraphic) {
    issues.push({ kind: "empty", message: "Rendered block produced empty content" });
  }

  const nodes = root.querySelectorAll ? Array.from(root.querySelectorAll("*")) : [];
  for (const node of nodes) {
    const inlineStyle = node.getAttribute ? node.getAttribute("style") || "" : "";
    if (HEX_COLOR_RE.test(inlineStyle) && !inlineStyle.includes("var(--")) {
      issues.push({ kind: "hex-colour", message: "Hardcoded hex colour found in inline style" });
    }
    if (typeof getComputedStyle === "function") {
      try {
        const cs = getComputedStyle(node);
        const weight = Number.parseInt(cs.fontWeight, 10);
        if (Number.isFinite(weight) && weight >= 600) {
          issues.push({ kind: "heavy-font", message: `Font weight ${weight} exceeds maximum 500` });
        }
        const sizePx = Number.parseFloat(cs.fontSize);
        if (Number.isFinite(sizePx) && sizePx > 0 && sizePx < 12 && (node.textContent || "").trim()) {
          issues.push({ kind: "small-text", message: `Font size ${sizePx}px is below 12px minimum` });
        }
      } catch {
        // ignore computed style unavailable in synthetic DOM
      }
    }
  }

  if (
    typeof root.scrollWidth === "number" &&
    typeof root.clientWidth === "number" &&
    root.clientWidth > 0 &&
    root.scrollWidth > root.clientWidth + 4
  ) {
    issues.push({
      kind: "overflow",
      message: `Horizontal overflow detected (${root.scrollWidth}px > ${root.clientWidth}px)`,
    });
  }

  return issues;
}

const kitApi = Object.freeze({
  tone,
  h,
  svg,
  kpi,
  table,
  markdown,
  applyThemeVars,
  clear,
  lintDomDesign,
});

if (typeof globalThis !== "undefined") {
  globalThis.__LIFEOS_WORKSHOP_KIT__ = kitApi;
}

export default kitApi;
