#!/usr/bin/env bun
/**
 * Preview a markdown file in the browser with LifeOS's 6 canonical themes and @media print support.
 * Usage: bun PreviewMarkdown.ts <path-to-markdown>
 */

import { writeFile, mkdtemp, readFile } from "fs/promises";
import { join, basename } from "path";
import { tmpdir } from "os";
import { $ } from "bun";

const mdPath = process.argv[2];
if (!mdPath) {
  console.error("Usage: bun PreviewMarkdown.ts <path-to-markdown>");
  process.exit(1);
}

const content = await readFile(mdPath, "utf-8");
const title = basename(mdPath, ".md");

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const tempDir = await mkdtemp(join(tmpdir(), "lifeos-preview-"));
const htmlPath = join(tempDir, "preview.html");

const THEME_BG: Record<string, string> = {
  "light-green": "#f0f5ec",
  dark: "#111111",
  light: "#fff7ed",
  "light-pink": "#fcf2f5",
  paper: "#191919",
  "paper-light": "#ffffff",
};

const VALID_THEMES = [
  "light-green",
  "dark",
  "light",
  "light-pink",
  "paper",
  "paper-light",
];

const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#f0f5ec">
  <title>${escapeHtml(title)}</title>
  <script>(function(){try{
    var valid=${JSON.stringify(VALID_THEMES)};
    var bgMap=${JSON.stringify(THEME_BG)};
    var raw=localStorage.getItem("shell-theme");
    if(!raw||valid.indexOf(raw)===-1){
      var leg=localStorage.getItem("pulse-theme");
      if(leg&&valid.indexOf(leg)!==-1){raw=leg;try{localStorage.setItem("shell-theme",raw);}catch(_){}}
    }
    var t=raw&&valid.indexOf(raw)!==-1?raw:"light-green";
    var isDark=t==="dark"||t==="paper";
    var bg=bgMap[t]||"#f0f5ec";
    var d=document.documentElement;
    d.setAttribute("data-theme",t);
    d.classList.toggle("dark",isDark);
    d.style.colorScheme=isDark?"dark":"light";
    d.style.backgroundColor=bg;
    var meta=document.querySelector('meta[name="theme-color"]');
    if(meta){meta.setAttribute("content",bg);}
    if(localStorage.getItem("shell-motion")==="off"){d.setAttribute("data-motion","off");}
  }catch(e){}})()</script>
  <script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/dompurify@3/dist/purify.min.js"></script>
  <style>
    :root,
    html[data-theme="light-green"] {
      color-scheme: light;
      --font-display: "Outfit", "Albert Sans", system-ui, sans-serif;
      --font-sans: "Albert Sans", system-ui, sans-serif;
      --font-mono: "Fira Code", ui-monospace, Menlo, Consolas, monospace;
      --fs-title: clamp(24px, 3vw, 32px);
      --fs-label: clamp(12px, calc(12px + (100vw - 1440px) / 480), 14px);
      --bg: #f0f5ec;
      --surface: #f0f5ec;
      --ground: #f0f5ec;
      --surface-subtle: #e9f0e4;
      --surface-1: #e9f0e4;
      --line-1: #dbe3d8;
      --border: #cad1c8;
      --border-strong: #b5bcb3;
      --ink: #1e2b22;
      --muted: #4d5a50;
      --muted-2: #5d6a60;
      --primary: #0e768e;
      --on-primary: #ffffff;
      --accent: #e0a94f;
      --primary-soft: rgba(14, 118, 142, 0.10);
      --focus-ring: rgba(14, 118, 142, 0.35);
    }
    html[data-theme="dark"],
    html.dark {
      color-scheme: dark;
      --bg: #111111;
      --surface: #111111;
      --ground: #111111;
      --surface-subtle: #161616;
      --surface-1: #161616;
      --line-1: #242321;
      --border: #393835;
      --border-strong: #4f4d49;
      --ink: #f0e8d8;
      --muted: #98a8b3;
      --muted-2: #758793;
      --primary: #3fb2c9;
      --on-primary: #06232a;
      --accent: #f5c451;
      --primary-soft: rgba(63, 178, 201, 0.13);
      --focus-ring: rgba(63, 178, 201, 0.40);
    }
    html[data-theme="light"] {
      color-scheme: light;
      --bg: #fff7ed;
      --surface: #fff7ed;
      --ground: #fff7ed;
      --surface-subtle: #f8f0e6;
      --surface-1: #f8f0e6;
      --line-1: #eae2d9;
      --border: #d8d1c9;
      --border-strong: #c3bcb5;
      --ink: #292524;
      --muted: #57534e;
      --muted-2: #6b625b;
      --primary: #9a5800;
      --on-primary: #fff7ed;
      --accent: #efaf5d;
      --primary-soft: rgba(154, 88, 0, 0.10);
      --focus-ring: rgba(154, 88, 0, 0.35);
    }
    html[data-theme="light-pink"] {
      color-scheme: light;
      --bg: #fcf2f5;
      --surface: #fcf2f5;
      --ground: #fcf2f5;
      --surface-subtle: #f5ebee;
      --surface-1: #f5ebee;
      --line-1: #e8dde1;
      --border: #d7ccd0;
      --border-strong: #c2b7bb;
      --ink: #2c2127;
      --muted: #5e4f57;
      --muted-2: #6e5e66;
      --primary: #8e3563;
      --on-primary: #fcf2f5;
      --accent: #e8a45c;
      --primary-soft: rgba(142, 53, 99, 0.10);
      --focus-ring: rgba(142, 53, 99, 0.35);
    }
    html[data-theme="paper"] {
      color-scheme: dark;
      --bg: #191919;
      --surface: #191919;
      --ground: #191919;
      --surface-subtle: #202020;
      --surface-1: #202020;
      --line-1: #2b2b2b;
      --border: #3d3d3d;
      --border-strong: #525151;
      --ink: #e3e2e0;
      --muted: #9b9b9b;
      --muted-2: #7d7d7d;
      --primary: #ebebea;
      --on-primary: #191919;
      --accent: #ca9849;
      --primary-soft: rgba(255, 255, 255, 0.08);
      --focus-ring: rgba(235, 235, 234, 0.35);
    }
    html[data-theme="paper-light"] {
      color-scheme: light;
      --bg: #ffffff;
      --surface: #ffffff;
      --ground: #ffffff;
      --surface-subtle: #f7f7f7;
      --surface-1: #f7f7f7;
      --line-1: #ebebeb;
      --border: #d8d8d8;
      --border-strong: #c2c2c2;
      --ink: #252525;
      --muted: #6b6b6b;
      --muted-2: #767674;
      --primary: #191919;
      --on-primary: #ffffff;
      --accent: #cb912f;
      --primary-soft: rgba(25, 25, 25, 0.07);
      --focus-ring: rgba(25, 25, 25, 0.30);
    }

    * { box-sizing: border-box; box-shadow: none; }
    html { background: var(--bg); color: var(--ink); }
    body {
      max-width: 820px;
      margin: 40px auto;
      padding: 20px 24px 64px;
      font-family: var(--font-sans);
      font-size: 14px;
      font-weight: 400;
      font-variant-numeric: tabular-nums;
      overflow-wrap: anywhere;
      line-height: 1.65;
      color: var(--ink);
      background: var(--bg);
      -webkit-font-smoothing: antialiased;
    }
    h1 {
      font-family: var(--font-display);
      font-size: var(--fs-title);
      font-weight: 500;
      line-height: 1.15;
      letter-spacing: -0.02em;
      color: var(--ink);
      margin: 0 0 0.6em;
    }
    h2 {
      font-family: var(--font-sans);
      font-size: 16px;
      font-weight: 500;
      line-height: 1.3;
      color: var(--ink);
      border-bottom: 1px solid var(--border);
      padding-bottom: 0.35em;
      margin-top: 1.6em;
    }
    h3 {
      font-family: var(--font-sans);
      font-size: 15px;
      font-weight: 500;
      line-height: 1.35;
      color: var(--ink);
    }
    h4, h5, h6 {
      font-family: var(--font-mono);
      font-size: var(--fs-label);
      font-weight: 400;
      line-height: 1.4;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
    }
    p, li { color: var(--ink); font-weight: 400; }
    li::marker { color: var(--muted-2); font-family: var(--font-mono); }
    b, strong { color: var(--ink); font-weight: 500; }
    a {
      color: var(--ink);
      text-decoration: underline;
      text-decoration-thickness: 1px;
      text-decoration-color: var(--border-strong);
      text-underline-offset: 3px;
    }
    a:hover { text-decoration-color: var(--primary); }
    :focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
    pre {
      background: var(--surface-1);
      color: var(--ink);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
      overflow-x: auto;
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 400;
      line-height: 1.55;
    }
    code {
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 400;
      background: var(--surface-1);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 1px 5px;
    }
    pre code { padding: 0; background: none; border: 0; font-size: inherit; }
    blockquote {
      border-left: 1px solid var(--border-strong);
      margin: 16px 0;
      padding: 2px 0 2px 16px;
      color: var(--muted);
    }
    hr { border: none; border-top: 1px solid var(--border); margin: 2em 0; }
    table {
      width: 100%;
      border-collapse: separate;
      border-spacing: 0;
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      margin: 18px 0;
    }
    th, td {
      border-bottom: 1px solid var(--line-1);
      padding: 8px 12px;
      text-align: left;
      vertical-align: top;
      font-weight: 400;
    }
    th {
      font-family: var(--font-mono);
      font-size: var(--fs-label);
      font-weight: 400;
      line-height: 1.4;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--muted);
      border-bottom-color: var(--border);
    }
    td { font-size: 13px; color: var(--ink); }
    tr:last-child td { border-bottom: none; }
    img { max-width: 100%; border: 1px solid var(--border); border-radius: 10px; }

    .fig-key {
      display: inline-block;
      flex: none;
      width: 7px;
      height: 7px;
      border: 1px solid var(--swatch-border, currentColor);
      background: linear-gradient(135deg, var(--swatch-ground) 50%, var(--swatch-primary) 50%);
    }
    .theme-switch {
      position: fixed;
      top: 14px;
      right: 14px;
      z-index: 100;
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    .theme-swatch {
      display: inline-grid;
      place-items: center;
      width: 24px;
      height: 24px;
      padding: 0;
      border: 1px solid transparent;
      border-radius: 6px;
      background: transparent;
      cursor: pointer;
    }
    .theme-swatch:hover { border-color: var(--primary); background: var(--primary-soft); }
    .theme-swatch.active { border-color: var(--primary); background: var(--primary-soft); }
    .theme-swatch-light-green { --swatch-ground: #f0f5ec; --swatch-primary: #0e768e; --swatch-border: #b5bcb3; }
    .theme-swatch-dark        { --swatch-ground: #111111; --swatch-primary: #3fb2c9; --swatch-border: #4f4d49; }
    .theme-swatch-light       { --swatch-ground: #fff7ed; --swatch-primary: #9a5800; --swatch-border: #c3bcb5; }
    .theme-swatch-light-pink  { --swatch-ground: #fcf2f5; --swatch-primary: #8e3563; --swatch-border: #c2b7bb; }
    .theme-swatch-paper       { --swatch-ground: #191919; --swatch-primary: #ebebea; --swatch-border: #525151; }
    .theme-swatch-paper-light { --swatch-ground: #ffffff; --swatch-primary: #191919; --swatch-border: #c2c2c2; }

    :where(html[data-motion="off"]) *,
    :where(html[data-motion="off"]) *::before,
    :where(html[data-motion="off"]) *::after {
      transition-duration: 0s !important;
      transition-delay: 0s !important;
      animation-duration: 0.01ms !important;
      animation-delay: 0s !important;
      animation-iteration-count: 1 !important;
      scroll-behavior: auto !important;
    }

    @media (max-width: 600px) {
      body { margin: 16px auto; padding: 48px 16px 40px; }
      table { display: block; overflow-x: auto; }
    }

    @page {
      size: A4 portrait;
      margin: 12mm 10mm 14mm 10mm;
      background: var(--surface);
    }
    @page wide {
      size: A4 landscape;
      margin: 10mm 10mm 12mm 10mm;
      background: var(--surface);
    }
    @media print {
      :root,
      html[data-theme="dark"]:not([data-print-theme="keep"]),
      html[data-theme="paper"]:not([data-print-theme="keep"]) {
        color-scheme: light;
        --bg: #ffffff;
        --surface: #ffffff;
        --ground: #ffffff;
        --surface-subtle: #f4f4f2;
        --surface-1: #f4f4f2;
        --ink: #191919;
        --muted: #5c5c58;
        --muted-2: #6b6b6b;
        --border: #d8d8d8;
        --line-1: #e5e5e2;
        --border-strong: #b8b8b3;
      }
      html, body {
        background: var(--bg) !important;
        background-color: var(--bg) !important;
        color: var(--ink) !important;
        max-width: none !important;
        width: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
        font-size: 11px;
        line-height: 1.45;
      }
      * {
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
        animation: none !important;
        transition: none !important;
        box-shadow: none !important;
      }
      .theme-switch, .print-hidden, .no-print { display: none !important; }
      svg path, svg line, svg rect { stroke-dashoffset: 0 !important; }
      h1, h2, h3, h4 { break-after: avoid; page-break-after: avoid; }
      pre, blockquote, tr { break-inside: avoid; page-break-inside: avoid; }
      table { display: table !important; break-inside: auto; width: 100%; border-collapse: collapse; }
      thead { display: table-header-group; }
      tfoot { display: table-row-group; break-before: avoid; }
    }
  </style>
</head>
<body>
  <div class="theme-switch print-hidden" role="radiogroup" aria-label="Theme">
    <button type="button" class="theme-swatch theme-swatch-light-green" role="radio" data-theme-choice="light-green" aria-label="Light green theme" title="Light green (Lys grønn)"><span class="fig-key" aria-hidden="true"></span></button>
    <button type="button" class="theme-swatch theme-swatch-dark" role="radio" data-theme-choice="dark" aria-label="Dark theme" title="Dark (Mørk)"><span class="fig-key" aria-hidden="true"></span></button>
    <button type="button" class="theme-swatch theme-swatch-light" role="radio" data-theme-choice="light" aria-label="Light yellow theme" title="Light yellow (Lys gul)"><span class="fig-key" aria-hidden="true"></span></button>
    <button type="button" class="theme-swatch theme-swatch-light-pink" role="radio" data-theme-choice="light-pink" aria-label="Light pink theme" title="Light pink (Lys rosa)"><span class="fig-key" aria-hidden="true"></span></button>
    <button type="button" class="theme-swatch theme-swatch-paper" role="radio" data-theme-choice="paper" aria-label="Paper theme" title="Paper (Papir)"><span class="fig-key" aria-hidden="true"></span></button>
    <button type="button" class="theme-swatch theme-swatch-paper-light" role="radio" data-theme-choice="paper-light" aria-label="Light paper theme" title="Light paper (Lys papir)"><span class="fig-key" aria-hidden="true"></span></button>
  </div>
  <main id="content"></main>
  <script>
    // Sanitize rendered HTML before injection — markdown can carry raw <script>/onerror XSS
    document.getElementById('content').innerHTML = DOMPurify.sanitize(marked.parse(${JSON.stringify(content)}));
  </script>
  <script>(function(){
    var KEY = "shell-theme";
    var LIGHT_KEY = "shell-light-theme";
    var BG = ${JSON.stringify(THEME_BG)};
    var VALID = ${JSON.stringify(VALID_THEMES)};
    var printRestore = null;

    function isDark(t) { return t === "dark" || t === "paper"; }
    function apply(t) {
      if (VALID.indexOf(t) === -1) t = "light-green";
      var dark = isDark(t);
      var bg = BG[t] || "#f0f5ec";
      var d = document.documentElement;
      d.setAttribute("data-theme", t);
      d.classList.toggle("dark", dark);
      d.style.colorScheme = dark ? "dark" : "light";
      d.style.backgroundColor = bg;
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", bg);
      document.querySelectorAll(".theme-swatch").forEach(function(b){
        var active = b.dataset.themeChoice === t;
        b.classList.toggle("active", active);
        b.setAttribute("aria-checked", active ? "true" : "false");
      });
    }

    document.querySelectorAll(".theme-swatch").forEach(function(b){
      b.addEventListener("click", function(){
        var t = b.dataset.themeChoice;
        try {
          localStorage.setItem(KEY, t);
          if (!isDark(t)) localStorage.setItem(LIGHT_KEY, t);
        } catch (e) {}
        apply(t);
      });
    });

    window.addEventListener("beforeprint", function(){
      var cur = document.documentElement.getAttribute("data-theme") || "light-green";
      if (!isDark(cur)) return;
      printRestore = cur;
      var remembered = "light-green";
      try {
        var r = localStorage.getItem(LIGHT_KEY);
        if (r && VALID.indexOf(r) !== -1 && !isDark(r)) remembered = r;
      } catch (e) {}
      apply(remembered);
    });
    window.addEventListener("afterprint", function(){
      if (!printRestore) return;
      var prev = printRestore;
      printRestore = null;
      apply(prev);
    });

    apply(document.documentElement.getAttribute("data-theme") || "light-green");
  })();</script>
</body>
</html>`;

await writeFile(htmlPath, html);
const opener = process.platform === "darwin" ? "open" : "xdg-open";
await $`${opener} ${htmlPath}`.quiet();

console.log(JSON.stringify({
  success: true,
  url: `file://${htmlPath}`,
  path: htmlPath
}, null, 2));
