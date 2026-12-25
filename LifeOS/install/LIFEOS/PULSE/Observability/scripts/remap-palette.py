#!/usr/bin/env python3
"""Remap upstream Pulse navy/neon literals and heavy font weights to the 6-theme design standard.

Six canonical themes (synced across globals.css, theme.ts, theme-script.ts, ISARender/template.css, and here):
  1. light-green (Lys grønn, :root default): ground #f0f5ec, primary #0e768e, on-primary #ffffff, accent #e0a94f, ink #1e2b22, muted #4d5a50, border #cad1c8 / #b5bcb3
  2. dark        (Mørk):                     ground #111111, primary #3fb2c9, on-primary #06232a, accent #f5c451, ink #f0e8d8, muted #98a8b3, border #393835 / #4f4d49
  3. light       (Lys gul):                  ground #fff7ed, primary #9a5800, on-primary #fff7ed, accent #efaf5d, ink #292524, muted #57534e, border #d8d1c9 / #c3bcb5
  4. light-pink  (Lys rosa):                 ground #fcf2f5, primary #8e3563, on-primary #fcf2f5, accent #e8a45c, ink #2c2127, muted #5e4f57, border #d7ccd0 / #c2b7bb
  5. paper       (Papir):                    ground #191919, primary #ebebea, on-primary #191919, accent #ca9849, ink #e3e2e0, muted #9b9b9b, border #3d3d3d / #525151
  6. paper-light (Lys papir):                ground #ffffff, primary #191919, on-primary #ffffff, accent #cb912f, ink #252525, muted #6b6b6b, border #d8d8d8 / #c2c2c2

Typography rules enforced here:
  - Only font weights 400 and 500 are allowed (never 600/700/800/900/bold/semibold).
    @font-face weight ranges (for example "font-weight: 100 900") are preserved.
  - Minimum 12px product text on screen (--check rejects explicit < 12px font sizes
    outside @media print blocks and *.test.* files).

Usage:
  python3 scripts/remap-palette.py <file-or-dir> [...]
  python3 scripts/remap-palette.py --check <file-or-dir> [...]
  python3 scripts/remap-palette.py --themes

Rewrites hex, rgb()/rgba(), and forbidden font-weight literals in .ts/.tsx/.css/.html files in place.
Idempotent: no target color or weight is itself a source key.
"""

import argparse
import re
import sys
from pathlib import Path

THEMES = {
    "light-green": {
        "label": "Lys grønn",
        "default": True,
        "polarity": "light",
        "ground": "#f0f5ec",
        "card": "#e9f0e4",
        "border": "#cad1c8",
        "border_strong": "#b5bcb3",
        "ink": "#1e2b22",
        "muted": "#4d5a50",
        "accent": "#0e768e",
        "primary": "#0e768e",
        "on_primary": "#ffffff",
        "accent_tone": "#e0a94f",
    },
    "dark": {
        "label": "Mørk",
        "default": False,
        "polarity": "dark",
        "ground": "#111111",
        "card": "#161616",
        "border": "#393835",
        "border_strong": "#4f4d49",
        "ink": "#f0e8d8",
        "muted": "#98a8b3",
        "accent": "#3fb2c9",
        "primary": "#3fb2c9",
        "on_primary": "#06232a",
        "accent_tone": "#f5c451",
    },
    "light": {
        "label": "Lys gul",
        "default": False,
        "polarity": "light",
        "ground": "#fff7ed",
        "card": "#f8f0e6",
        "border": "#d8d1c9",
        "border_strong": "#c3bcb5",
        "ink": "#292524",
        "muted": "#57534e",
        "accent": "#9a5800",
        "primary": "#9a5800",
        "on_primary": "#fff7ed",
        "accent_tone": "#efaf5d",
    },
    "light-pink": {
        "label": "Lys rosa",
        "default": False,
        "polarity": "light",
        "ground": "#fcf2f5",
        "card": "#f5ebee",
        "border": "#d7ccd0",
        "border_strong": "#c2b7bb",
        "ink": "#2c2127",
        "muted": "#5e4f57",
        "accent": "#8e3563",
        "primary": "#8e3563",
        "on_primary": "#fcf2f5",
        "accent_tone": "#e8a45c",
    },
    "paper": {
        "label": "Papir",
        "default": False,
        "polarity": "dark",
        "ground": "#191919",
        "card": "#202020",
        "border": "#3d3d3d",
        "border_strong": "#525151",
        "ink": "#e3e2e0",
        "muted": "#9b9b9b",
        "accent": "#ebebea",
        "primary": "#ebebea",
        "on_primary": "#191919",
        "accent_tone": "#ca9849",
    },
    "paper-light": {
        "label": "Lys papir",
        "default": False,
        "polarity": "light",
        "ground": "#ffffff",
        "card": "#f7f7f7",
        "border": "#d8d8d8",
        "border_strong": "#c2c2c2",
        "ink": "#252525",
        "muted": "#6b6b6b",
        "accent": "#191919",
        "primary": "#191919",
        "on_primary": "#ffffff",
        "accent_tone": "#cb912f",
    },
}

# Upstream navy/neon hex literals -> dark/paper neutral + restrained data tokens.
# None of the 6 canonical theme tokens in globals.css appear as source keys.
HEX = {
    # grounds and surfaces -> Moerk (#111111 / #161616 / #1b1b1b) and Papir (#191919 / #202020)
    "060B1A": "111111", "0A0E1F": "111111", "0F1A33": "111111", "0D1428": "111111",
    "0B1226": "111111", "111830": "161616", "131A33": "161616", "12203D": "161616",
    "141C38": "161616", "161E3C": "161616", "17284A": "191919", "1A2444": "191919",
    "1A2347": "191919", "1F2B52": "1b1b1b", "232C4A": "202020", "274068": "2a2a2a",
    # lines -> Moerk line ramp (#242321 / #393835 / #4f4d49)
    "1A2A4D": "242321", "23305A": "393835", "2E3E6E": "4f4d49",
    # ink -> Moerk neutral ink ramp
    "E8EFFF": "f0e8d8", "ECE8FF": "f0e8d8", "F1F5F9": "f0e8d8", "EFF3FB": "f0e8d8",
    "D8D4F0": "e4ddcf", "D6E1F5": "e4ddcf", "E2E8F4": "e4ddcf", "DAE2F2": "e4ddcf",
    "C0CAF5": "d9d2c4", "C9D6F0": "d9d2c4",
    "A8A5C8": "98a8b3", "9BB0D6": "98a8b3", "94A3B8": "98a8b3", "9CA3AF": "98a8b3",
    "7E7B9E": "758793", "6B80AB": "758793", "6B7FAE": "758793", "64748B": "758793",
    "6B7280": "758793", "565F89": "5c6a74", "5A5879": "5c6a74", "475569": "5c6a74",
    "444444": "393835",
    # blues and cyans -> shared teal accent
    "3B82F6": "3fb2c9", "002B9D": "0e768e", "60A5FA": "5cc4d8", "7AA2F7": "5cc4d8",
    "9ACBFF": "a8e2ee", "7DCFFF": "a8e2ee", "7DD3FC": "a8e2ee", "38BDF8": "5cc4d8",
    "22D3EE": "5cc4d8", "06B6D4": "3fb2c9", "A5B4FC": "a8e2ee", "BAE6FD": "a8e2ee",
    "2563EB": "0e768e", "1D4ED8": "0b6579", "0EA5E9": "3fb2c9", "4F8CFF": "3fb2c9",
    # violets -> restrained violet
    "BB9AF7": "a78bfa", "A855F7": "a78bfa", "B794F4": "a78bfa", "9D7CD8": "a78bfa",
    "C8B0F7": "a78bfa", "8B5CF6": "a78bfa", "7C3AED": "6d28d9", "B98CFF": "a78bfa",
    # greens -> restrained status/data green
    "34D399": "22c55e", "4ADE80": "22c55e", "9ECE6A": "22c55e", "10B981": "22c55e",
    "6FD6A1": "22c55e", "6EE7B7": "22c55e", "6EE7D3": "5cc4d8", "73DACA": "5cc4d8",
    # warm -> restrained amber/orange
    "E0A458": "f5c451", "E0AF68": "f5c451", "FBBF24": "f5c451", "EAB308": "f5c451",
    "F59E0B": "f5c451", "F0A35E": "f5c451", "E5C07B": "f5c451", "FF9E64": "fb923c",
    "F4A974": "fb923c",
    # reds and pinks -> restrained red
    "F87B7B": "fb923c", "F7768E": "f87171", "EF4444": "f87171", "F08A7A": "f87171",
    "F472B6": "f87171", "EC4899": "f87171",
}

RGB = {
    (154, 203, 255): (168, 226, 238), (59, 130, 246): (63, 178, 201),
    (251, 191, 36): (245, 196, 81), (168, 165, 200): (152, 168, 179),
    (125, 211, 252): (168, 226, 238), (240, 163, 94): (245, 196, 81),
    (52, 211, 153): (34, 197, 94), (248, 123, 123): (251, 146, 60),
    (183, 148, 244): (167, 139, 250), (74, 222, 128): (34, 197, 94),
    (107, 128, 171): (117, 135, 147), (96, 165, 250): (92, 196, 216),
    (6, 11, 26): (17, 17, 17), (224, 164, 88): (245, 196, 81),
    (15, 26, 51): (17, 17, 17), (51, 65, 85): (79, 77, 73),
    (165, 180, 252): (168, 226, 238), (20, 28, 56): (22, 22, 22),
    (158, 206, 106): (34, 197, 94), (125, 207, 255): (168, 226, 238),
    (110, 231, 183): (34, 197, 94), (30, 41, 59): (25, 25, 25),
    (30, 31, 42): (25, 25, 25), (2, 6, 23): (17, 17, 17),
    (247, 118, 142): (248, 113, 113), (244, 169, 116): (251, 146, 60),
    (24, 25, 35): (25, 25, 25), (224, 175, 104): (245, 196, 81),
    (186, 230, 253): (168, 226, 238), (155, 176, 214): (152, 168, 179),
    (148, 163, 184): (152, 168, 179), (139, 154, 193): (117, 135, 147),
    (13, 20, 40): (17, 17, 17), (10, 14, 31): (17, 17, 17),
    (35, 48, 90): (57, 56, 53), (26, 42, 77): (36, 35, 33),
    (232, 239, 255): (240, 232, 216), (236, 232, 255): (240, 232, 216),
    (6, 182, 212): (63, 178, 201), (34, 211, 238): (92, 196, 216),
    (168, 85, 247): (167, 139, 250), (187, 154, 247): (167, 139, 250),
    (122, 162, 247): (92, 196, 216), (234, 179, 8): (245, 196, 81),
    (239, 68, 68): (248, 113, 113), (16, 185, 129): (34, 197, 94),
    (99, 102, 241): (63, 178, 201), (139, 92, 246): (167, 139, 250),
}

# Verify idempotency at import time
assert set(HEX.keys()).isdisjoint({v.upper() for v in HEX.values()}), "HEX map must be idempotent"
assert set(RGB.keys()).isdisjoint(set(RGB.values())), "RGB map must be idempotent"

HEX_RE = re.compile(r"#([0-9A-Fa-f]{6})(?![0-9A-Fa-f])")
RGB_RE = re.compile(r"(rgba?\(\s*)(\d{1,3})(\s*,\s*)(\d{1,3})(\s*,\s*)(\d{1,3})")

# Only weights 400 and 500 are allowed; preserve @font-face ranges (e.g. "font-weight: 100 900").
CSS_WEIGHT_RE = re.compile(
    r"(font-weight\s*:\s*)(?:600|700|800|900|bold|bolder)\b(?!\s+\d{3})",
    re.IGNORECASE,
)
JS_WEIGHT_NUM_RE = re.compile(r"(fontWeight\s*:\s*)(?:600|700|800|900)\b")
JS_WEIGHT_STR_RE = re.compile(
    r"""(fontWeight\s*:\s*)(["'])(?:600|700|800|900|bold|bolder|semibold)\2""",
    re.IGNORECASE,
)
TW_WEIGHT_RE = re.compile(r"(?<![-\w])font-(?:semibold|bold|extrabold|black)\b")

# Minimum 12px product text on screen (outside @media print blocks and *.test.* files).
SMALL_FONT_PATTERNS = [
    re.compile(r"font-size\s*:\s*(?:[0-9]|1[01])(?:\.\d+)?px\b", re.IGNORECASE),
    re.compile(r"""fontSize\s*:\s*["']?(?:[0-9]|1[01])(?:\.\d+)?px\b""", re.IGNORECASE),
    re.compile(r"fontSize\s*:\s*(?:[0-9]|1[01])(?:\.\d+)?(?:\s*[,}])", re.IGNORECASE),
    re.compile(r"""fontSize\s*=\s*["'](?:[0-9]|1[01])(?:\.\d+)?(?:px)?["']""", re.IGNORECASE),
    re.compile(r"fontSize\s*=\s*\{\s*(?:[0-9]|1[01])(?:\.\d+)?\s*\}", re.IGNORECASE),
    re.compile(r"(?<![-\w\\])text-\[(?:[0-9]|1[01])(?:\.\d+)?px\]", re.IGNORECASE),
]

MEDIA_AT_RE = re.compile(r"@media\b", re.IGNORECASE)

# Canonical theme token files skipped for hex/weight remap during directory walks so token blocks stay untouched.
SKIP_IN_DIR_WALK = {"globals.css", "theme.ts", "theme-script.ts"}


def strip_media_print(text: str) -> str:
    """Replace @media print { ... } blocks with spaces while preserving newlines for line numbers."""
    out = list(text)
    n = len(text)
    pos = 0

    while True:
        match = MEDIA_AT_RE.search(text, pos)
        if not match:
            break
        brace = text.find("{", match.end())
        semi = text.find(";", match.end())
        if brace == -1 or (semi != -1 and semi < brace):
            pos = match.end()
            continue

        query = text[match.end():brace]
        if not re.search(r"\bprint\b", query, re.IGNORECASE):
            pos = brace + 1
            continue

        depth = 1
        i = brace + 1
        in_str: str | None = None
        while i < n and depth > 0:
            ch = text[i]
            if in_str:
                if ch == "\\" and i + 1 < n:
                    i += 2
                    continue
                if ch == in_str:
                    in_str = None
                i += 1
                continue
            if ch in ("'", '"'):
                in_str = ch
                i += 1
                continue
            if ch == "/" and i + 1 < n and text[i + 1] == "*":
                end_comment = text.find("*/", i + 2)
                i = n if end_comment == -1 else end_comment + 2
                continue
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
            i += 1

        for idx in range(match.start(), i):
            if out[idx] != "\n":
                out[idx] = " "
        pos = i

    return "".join(out)


def is_test_file(path: Path) -> bool:
    name = path.name.lower()
    return ".test." in name or ".spec." in name


def find_small_font_violations(path: Path, text: str) -> list[tuple[int, str]]:
    """Return list of (line_number, matched_snippet) for explicit < 12px font sizes."""
    if is_test_file(path):
        return []
    scrubbed = strip_media_print(text)
    violations: list[tuple[int, str]] = []
    for line_no, line in enumerate(scrubbed.splitlines(), start=1):
        for pat in SMALL_FONT_PATTERNS:
            for m in pat.finditer(line):
                violations.append((line_no, m.group(0)))
    return violations


def remap(text: str, *, remap_weights: bool = True) -> str:
    text = HEX_RE.sub(lambda m: "#" + HEX.get(m.group(1).upper(), m.group(1)), text)

    def rgb(m: re.Match) -> str:
        key = (int(m.group(2)), int(m.group(4)), int(m.group(6)))
        if key not in RGB:
            return m.group(0)
        r, g, b = RGB[key]
        return f"{m.group(1)}{r}{m.group(3)}{g}{m.group(5)}{b}"

    text = RGB_RE.sub(rgb, text)

    if remap_weights:
        text = CSS_WEIGHT_RE.sub(r"\g<1>500", text)
        text = JS_WEIGHT_NUM_RE.sub(r"\g<1>500", text)
        text = JS_WEIGHT_STR_RE.sub(r"\g<1>500", text)
        text = TW_WEIGHT_RE.sub("font-medium", text)

    return text


def print_themes() -> None:
    for tid, info in THEMES.items():
        suffix = " (default :root)" if info["default"] else ""
        print(
            f"{tid:12s}  {info['label']:11s}  ground={info['ground']}  "
            f"primary={info['primary']}  on_primary={info['on_primary']}  "
            f"accent={info['accent_tone']}  ink={info['ink']}  muted={info['muted']}  "
            f"border={info['border']}/{info['border_strong']}{suffix}"
        )


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Remap upstream Pulse palette colors and heavy font weights (600/700+) and audit >= 12px text floor."
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Dry-run audit: report files that need remapping or violate the 12px floor without modifying them (exits 1 if any).",
    )
    parser.add_argument(
        "--themes",
        action="store_true",
        help="Print the 6 canonical themes and exit.",
    )
    parser.add_argument("paths", nargs="*", help="Files or directories to process.")
    args = parser.parse_args()

    if args.themes:
        print_themes()
        return

    if not args.paths:
        parser.print_help()
        sys.exit(2)

    changed = 0
    small_font_errors = 0

    for arg in args.paths:
        root = Path(arg)
        if root.is_file():
            files = [root]
            explicit_file = True
        else:
            files = [
                p
                for p in root.rglob("*")
                if p.suffix in {".ts", ".tsx", ".css", ".html"}
                and "node_modules" not in p.parts
                and ".next" not in p.parts
                and "out" not in p.parts
            ]
            explicit_file = False

        for path in sorted(files):
            before = path.read_text(encoding="utf-8")
            skip_remap = (not explicit_file) and (path.name in SKIP_IN_DIR_WALK)

            if not skip_remap:
                after = remap(before)
                if after != before:
                    if args.check:
                        print(f"needs remap: {path}")
                    else:
                        path.write_text(after, encoding="utf-8")
                    changed += 1

            if args.check:
                for line_no, snippet in find_small_font_violations(path, before):
                    print(f"font < 12px: {path}:{line_no}: {snippet}")
                    small_font_errors += 1

    if args.check:
        print(f"checked: {changed} file(s) need remap, {small_font_errors} <12px violation(s)")
        sys.exit(1 if (changed > 0 or small_font_errors > 0) else 0)
    print(f"remapped {changed} files")


if __name__ == "__main__":
    main()
