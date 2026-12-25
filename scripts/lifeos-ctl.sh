#!/usr/bin/env bash
set -euo pipefail

# LifeOS control script: status, test, ci, audit, build, sync, deploy, doctor, readiness, backup, docs-status, docs-stamp, dev, help.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

SRC_PULSE="$REPO_ROOT/LifeOS/install/LIFEOS/PULSE"
SRC_OBS="$SRC_PULSE/Observability"
SRC_LIFEOS="$REPO_ROOT/LifeOS/install/LIFEOS"
SRC_HOOKS="$REPO_ROOT/LifeOS/install/hooks"
SRC_ISARENDER_CSS="$SRC_LIFEOS/TOOLS/ISARender/template.css"
SRC_SKILL="$REPO_ROOT/LifeOS"

DST_CLAUDE="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
DST_LIFEOS="$DST_CLAUDE/LIFEOS"
DST_PULSE="$DST_LIFEOS/PULSE"
DST_HOOKS="$DST_CLAUDE/hooks"
DST_ISARENDER="$DST_LIFEOS/TOOLS/ISARender"
DST_SKILL="$DST_CLAUDE/skills/LifeOS"

SERVICE_NAME="com.lifeos.pulse.service"
PULSE_PORT="${PULSE_PORT:-31337}"
HEALTH_URL="http://127.0.0.1:${PULSE_PORT}/healthz"

resolve_bun() {
  if [ -x "$HOME/.local/bin/bun" ]; then
    printf '%s\n' "$HOME/.local/bin/bun"
  elif [ -x "$HOME/.bun/bin/bun" ]; then
    printf '%s\n' "$HOME/.bun/bin/bun"
  elif [ -x "/opt/homebrew/bin/bun" ]; then
    printf '%s\n' "/opt/homebrew/bin/bun"
  elif [ -x "/usr/local/bin/bun" ]; then
    printf '%s\n' "/usr/local/bin/bun"
  elif command -v bun >/dev/null 2>&1; then
    command -v bun
  else
    echo "Feil: finner ikke bun (~/.local/bin/bun, ~/.bun/bin/bun eller PATH)." >&2
    exit 1
  fi
}

BUN_BIN="$(resolve_bun)"
export PATH="$(dirname "$BUN_BIN"):$PATH"

cmd_help() {
  cat <<'EOF'
LifeOS kontrollkommandoer (via Makefile eller scripts/lifeos-ctl.sh):

  make status       Vis tjenestestatus, /healthz, byggstatus og git-status
  make test         Kjor bun test (PULSE, checks, TOOLS, Observability), tsc, Typecheck, palett- og lekkasjesjekk
  make ci           Kjor full kvalitetsport: test, build, RouteAudit og DocsPortal check
  make audit        Kjor bun audit mot bun.lock for Pulse, Observability og TOOLS (feiler pa funn eller manglende lasefil)
  make build        Installer avhengigheter fra bun.lock og bygg Observability (out/)
  make sync         Synk Pulse-kode, checks, workshop, TOOLS, bygg, ISARender CSS og skill til ~/.claude (bevarer state/ og USER/MEMORY)
  make deploy       Kjor build, sync, restart com.lifeos.pulse.service og vent opptil 15s pa /healthz 200
  make doctor       Kjor bun ~/.claude/LIFEOS/TOOLS/Doctor.ts
  make readiness    Kjor operasjonell beredskapssjekk (TOOLS/Readiness.ts)
  make backup       Ta konsistent lokal SQLite- og konfig-backup (TOOLS/Backup.ts backup)
  make docs-status  Vis SHA-256 drift-status for dokumentasjonsportalen (TOOLS/DocsPortal.ts status)
  make docs-stamp   Stemple oppdaterte SHA-256 fingeravtrykk i dokumentasjonsportalen (TOOLS/DocsPortal.ts stamp)
  make dev          Start Observability dev-server mot lokal Pulse (127.0.0.1:31337)
  make help         Vis denne oversikten
EOF
}

unit_status_label() {
  local unit="$1"
  local unit_file="$HOME/.config/systemd/user/$unit"
  if ! command -v systemctl >/dev/null 2>&1; then
    echo "systemctl ikke tilgjengelig"
    return
  fi
  local state
  state="$(systemctl --user is-active "$unit" 2>/dev/null || true)"
  case "$state" in
    active) echo "aktiv" ;;
    activating|reloading) echo "starter" ;;
    failed) echo "feilet" ;;
    inactive|dead|deactivating)
      if [ -f "$unit_file" ]; then
        echo "inaktiv"
      else
        echo "ikke installert"
      fi
      ;;
    *)
      if [ -f "$unit_file" ]; then
        echo "${state:-inaktiv}"
      else
        echo "ikke installert"
      fi
      ;;
  esac
}

cmd_status() {
  echo "== Tjeneste ($SERVICE_NAME) =="
  if command -v systemctl >/dev/null 2>&1; then
    local active_state
    active_state="$(systemctl --user is-active "$SERVICE_NAME" 2>/dev/null || true)"
    echo "status: ${active_state:-ukjent}"
    systemctl --user show "$SERVICE_NAME" \
      -p MainPID -p ActiveEnterTimestamp -p ExecMainStatus 2>/dev/null | sed 's/^/  /' || true
  else
    echo "systemctl ikke tilgjengelig"
  fi

  echo ""
  echo "== Tale, Tex/Relay og Diktering =="
  printf "  %-38s %s\n" "com.lifeos.relay.service:" "$(unit_status_label com.lifeos.relay.service)"
  printf "  %-38s %s\n" "com.lifeos.voice-inbox.path:" "$(unit_status_label com.lifeos.voice-inbox.path)"
  printf "  %-38s %s\n" "com.lifeos.dictation-preroll.service:" "$(unit_status_label com.lifeos.dictation-preroll.service)"

  local vi_cfg="$DST_LIFEOS/USER/VOICE_INBOX/config.json"
  local vi_inn="$HOME/Opptak/inn"
  local vi_ut="$HOME/Opptak/ut"
  local vi_blogg="$HOME/Opptak/blogg"
  local vi_arkiv="$HOME/Opptak/arkiv"
  local vi_feil="$HOME/Opptak/feil"
  if [ -f "$vi_cfg" ]; then
    local parsed_dirs
    parsed_dirs="$("$BUN_BIN" -e '
      import { readFileSync } from "node:fs";
      import { homedir } from "node:os";
      import { join } from "node:path";
      const home = homedir();
      const exp = (p: string | undefined, fb: string) => {
        if (!p || !p.trim()) return fb;
        const s = p.trim();
        return s.startsWith("~/") ? join(home, s.slice(2)) : s;
      };
      try {
        const c = JSON.parse(readFileSync(process.argv[1], "utf8"));
        console.log([
          exp(c.inboxDir, join(home, "Opptak", "inn")),
          exp(c.outputDir ?? c.doneDir, join(home, "Opptak", "ut")),
          exp(c.blogDir ?? c.draftsDir, join(home, "Opptak", "blogg")),
          exp(c.archiveDir, join(home, "Opptak", "arkiv")),
          exp(c.errorDir ?? c.failedDir, join(home, "Opptak", "feil")),
        ].join("\t"));
      } catch {}
    ' "$vi_cfg" 2>/dev/null || true)"
    if [ -n "$parsed_dirs" ]; then
      IFS=$'\t' read -r vi_inn vi_ut vi_blogg vi_arkiv vi_feil <<< "$parsed_dirs"
    fi
  fi

  if [ -d "$vi_inn" ] || [ -d "$vi_ut" ] || [ -d "$vi_blogg" ] || [ -d "$vi_arkiv" ] || [ -d "$vi_feil" ]; then
    local c_inn=0 c_ut=0 c_blogg=0 c_arkiv=0 c_feil=0
    [ -d "$vi_inn" ] && c_inn="$(find "$vi_inn" -maxdepth 2 -type f ! -name '.*' 2>/dev/null | wc -l | tr -d ' ')"
    [ -d "$vi_ut" ] && c_ut="$(find "$vi_ut" -maxdepth 2 -type f -name '*.md' ! -name '.*' 2>/dev/null | wc -l | tr -d ' ')"
    [ -d "$vi_blogg" ] && c_blogg="$(find "$vi_blogg" -maxdepth 2 -type f -name '*.md' ! -name '.*' ! -name 'transcript.md' ! -name 'cover-brief.md' 2>/dev/null | wc -l | tr -d ' ')"
    [ -d "$vi_arkiv" ] && c_arkiv="$(find "$vi_arkiv" -maxdepth 2 -type f ! -name '.*' 2>/dev/null | wc -l | tr -d ' ')"
    [ -d "$vi_feil" ] && c_feil="$(find "$vi_feil" -maxdepth 2 -type f ! -name '.*' 2>/dev/null | wc -l | tr -d ' ')"
    echo "  Voice Inbox ko: inn=${c_inn} ut=${c_ut} blogg=${c_blogg} arkiv=${c_arkiv} feil=${c_feil}"
  else
    echo "  Voice Inbox ko: ikke opprettet (~/Opptak)"
  fi

  echo ""
  echo "== Helse ($HEALTH_URL) =="
  local http_code body
  http_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "$HEALTH_URL" 2>/dev/null || echo "000")"
  echo "http: $http_code"
  if [ "$http_code" = "200" ] || [ "$http_code" = "503" ]; then
    body="$(curl -sS --max-time 3 "$HEALTH_URL" 2>/dev/null || true)"
    if [ -n "$body" ]; then
      printf '%s' "$body" | "$BUN_BIN" -e '
        const d = JSON.parse(await new Response(Bun.stdin.stream()).text());
        console.log("  status: " + d.status + " (pid " + d.pid + ", uptime " + d.uptime + "s)");
        if (d.subsystems?.dashboard) console.log("  dashboard: " + d.subsystems.dashboard.status);
        if (Array.isArray(d.reasons) && d.reasons.length > 0) console.log("  reasons: " + d.reasons.join("; "));
      ' 2>/dev/null || true
    fi
  fi

  echo ""
  echo "== Byggstatus =="
  if [ -f "$SRC_OBS/out/index.html" ]; then
    echo "  repo out/:      klar ($(date -r "$SRC_OBS/out/index.html" '+%Y-%m-%d %H:%M:%S'))"
  else
    echo "  repo out/:      mangler (kjor make build)"
  fi
  if [ -f "$DST_PULSE/Observability/out/index.html" ]; then
    echo "  installert out: klar ($(date -r "$DST_PULSE/Observability/out/index.html" '+%Y-%m-%d %H:%M:%S'))"
  else
    echo "  installert out: mangler (kjor make deploy)"
  fi

  echo ""
  echo "== Git =="
  git -C "$REPO_ROOT" status -sb
}

cmd_test() {
  # Forst, fordi skriptet stopper ved forste feil: en rod test skal aldri skjule en lekkasje.
  if [ -f "$SRC_LIFEOS/TOOLS/PublicRepoGuard.ts" ]; then
    echo "== Offentlig repo-lekkasjevakt (PublicRepoGuard.ts) =="
    "$BUN_BIN" "$SRC_LIFEOS/TOOLS/PublicRepoGuard.ts" --root "$REPO_ROOT"
  fi

  echo "== Bash syntakssjekk =="
  bash -n "$SCRIPT_DIR/lifeos-ctl.sh"
  bash -n "$SRC_PULSE/manage.sh"

  if command -v python3 >/dev/null 2>&1; then
    echo "== Python syntakssjekk =="
    for pyfile in \
      "$SRC_OBS/scripts/remap-palette.py" \
      "$SRC_LIFEOS/RELAY/transcribe/nb_whisper_runner.py" \
      "$SRC_LIFEOS/DICTATION/preroll_audio.py" \
      "$SRC_LIFEOS/DICTATION/linux/transcribe_whisper.py" \
      "$SRC_LIFEOS/VOICE_INBOX/nb_whisper.py"; do
      if [ -f "$pyfile" ]; then
        python3 -B -c "import ast, pathlib, sys; ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'))" "$pyfile"
      fi
    done
  fi

  echo "== Pulse enhetstester (bun test) =="
  # Flere tester skriver mange rader til SQLite. Med /tmp pa disk, som i CI, tar de lengre tid enn Bun sin grense pa 5 s.
  (cd "$SRC_PULSE" && "$BUN_BIN" test --timeout 30000 lib modules checks pulse-routes.test.ts)

  if find "$SRC_LIFEOS/TOOLS" -maxdepth 1 -name '*.test.ts' 2>/dev/null | grep -q .; then
    echo "== TOOLS enhetstester (bun test) =="
    "$BUN_BIN" test "$SRC_LIFEOS/TOOLS"/*.test.ts
  fi

  echo "== Tex/Relay, Dictation, Voice Inbox og TextingGuard tester (bun test) =="
  "$BUN_BIN" test \
    "$SRC_HOOKS/TextingGuard.hook.test.ts" \
    "$SRC_LIFEOS/RELAY/bridge/relay.test.ts" \
    "$SRC_LIFEOS/DICTATION/dictation.test.ts" \
    "$SRC_LIFEOS/VOICE_INBOX/voice-inbox.test.ts"

  if [ -d "$SRC_OBS/node_modules" ] && find "$SRC_OBS/src" -name '*.test.ts' -o -name '*.test.tsx' 2>/dev/null | grep -q .; then
    echo "== Observability enhetstester (bun test) =="
    (cd "$SRC_OBS" && "$BUN_BIN" test src)
  fi

  if [ -x "$SRC_OBS/node_modules/.bin/tsc" ]; then
    echo "== Observability TypeScript-sjekk (tsc --noEmit) =="
    (cd "$SRC_OBS" && ./node_modules/.bin/tsc --noEmit)
  fi

  if [ -f "$SRC_LIFEOS/TOOLS/Typecheck.ts" ]; then
    if [ -d "$REPO_ROOT/LifeOS/install/node_modules" ]; then
      echo "== LifeOS Typecheck.ts =="
      "$BUN_BIN" "$SRC_LIFEOS/TOOLS/Typecheck.ts"
    else
      echo "== LifeOS Typecheck.ts: hopper over install-root Typecheck.ts (ingen node_modules under LifeOS/install/) =="
    fi
  fi

  if command -v python3 >/dev/null 2>&1 && [ -f "$SRC_OBS/scripts/remap-palette.py" ]; then
    echo "== Design- og palettsjekk (remap-palette.py --check) =="
    python3 -B "$SRC_OBS/scripts/remap-palette.py" --check "$SRC_OBS/src" "$SRC_ISARENDER_CSS"
  fi
}

cmd_ci() {
  cmd_test
  cmd_build

  echo "== Statisk rutesjekk (RouteAudit.ts) =="
  "$BUN_BIN" "$SRC_LIFEOS/TOOLS/RouteAudit.ts" --app "$SRC_OBS/src/app" --out "$SRC_OBS/out"

  echo "== Dokumentasjonsportal drift-sjekk (DocsPortal.ts check) =="
  "$BUN_BIN" "$SRC_LIFEOS/TOOLS/DocsPortal.ts" check --root "$REPO_ROOT"
}

# Lasefilene som rulles ut: Pulse-serveren, dashbordet og TOOLS. En mappe uten bun.lock er en feil,
# ikke noe som hoppes over. Skal et funn ignoreres, legges --ignore=<GHSA-id> til her med begrunnelse.
AUDIT_DIRS=(
  "$SRC_PULSE"
  "$SRC_OBS"
  "$SRC_LIFEOS/TOOLS"
)

cmd_audit() {
  local dir rel failed=0
  for dir in "${AUDIT_DIRS[@]}"; do
    rel="${dir#"$REPO_ROOT"/}"
    echo "== bun audit: $rel =="
    if [ ! -f "$dir/bun.lock" ]; then
      echo "Feil: $rel/bun.lock mangler." >&2
      failed=1
      continue
    fi
    (cd "$dir" && "$BUN_BIN" audit "$@") || failed=1
  done
  if [ "$failed" -ne 0 ]; then
    echo "Feil: avhengighetsrevisjonen fant sarbarheter eller manglende lasefiler." >&2
    exit 1
  fi
}

cmd_build() {
  # Hver gang, ogsa nar node_modules finnes: bygget (og dermed make deploy) skal bruke versjonene i bun.lock,
  # ikke det som tilfeldigvis ligger installert. --frozen-lockfile feiler hvis bun.lock ikke stemmer med package.json.
  echo "== Installerer Observability-avhengigheter fra bun.lock =="
  (cd "$SRC_OBS" && "$BUN_BIN" install --frozen-lockfile)

  echo "== Bygger Observability =="
  (cd "$SRC_OBS" && "$BUN_BIN" run build)

  if [ ! -f "$SRC_OBS/out/index.html" ]; then
    echo "Feil: bygg fullforte uten $SRC_OBS/out/index.html" >&2
    exit 1
  fi
  echo "Bygg ferdig: $SRC_OBS/out/index.html"
}

cmd_sync() {
  if [ ! -f "$SRC_OBS/out/index.html" ]; then
    echo "Feil: $SRC_OBS/out/index.html finnes ikke. Kjor 'make build' for 'make sync'." >&2
    exit 1
  fi

  mkdir -p \
    "$DST_PULSE/modules" \
    "$DST_PULSE/lib" \
    "$DST_PULSE/Observability/out" \
    "$DST_ISARENDER" \
    "$DST_SKILL"

  echo "== Synker Pulse runtime til $DST_PULSE =="
  cp "$SRC_PULSE/pulse.ts" "$DST_PULSE/pulse.ts"
  if [ -f "$SRC_PULSE/lib.ts" ]; then
    cp "$SRC_PULSE/lib.ts" "$DST_PULSE/lib.ts"
  fi
  if [ -f "$SRC_PULSE/PULSE.toml.example" ]; then
    cp "$SRC_PULSE/PULSE.toml.example" "$DST_PULSE/PULSE.toml.example"
  fi
  cp "$SRC_PULSE/manage.sh" "$DST_PULSE/manage.sh"
  chmod +x "$DST_PULSE/manage.sh"
  if [ -f "$SRC_OBS/observability.ts" ]; then
    cp "$SRC_OBS/observability.ts" "$DST_PULSE/Observability/observability.ts"
  fi

  rsync -a --delete --exclude '*.test.ts' --exclude 'example-module.ts' "$SRC_PULSE/modules/" "$DST_PULSE/modules/"
  rsync -a --delete --exclude '*.test.ts' "$SRC_PULSE/lib/" "$DST_PULSE/lib/"
  if [ -d "$SRC_PULSE/checks" ]; then
    mkdir -p "$DST_PULSE/checks"
    rsync -a --delete --exclude '*.test.ts' "$SRC_PULSE/checks/" "$DST_PULSE/checks/"
  fi
  if [ -d "$SRC_PULSE/workshop" ]; then
    mkdir -p "$DST_PULSE/workshop"
    rsync -a --delete --exclude '*.test.ts' "$SRC_PULSE/workshop/" "$DST_PULSE/workshop/"
  fi
  if [ -d "$SRC_PULSE/Widgets" ]; then
    mkdir -p "$DST_PULSE/Widgets"
    rsync -a --delete --exclude '*.test.ts' "$SRC_PULSE/Widgets/" "$DST_PULSE/Widgets/"
  fi
  if [ -d "$SRC_PULSE/scripts" ]; then
    mkdir -p "$DST_PULSE/scripts"
    rsync -a --delete --exclude '*.test.ts' "$SRC_PULSE/scripts/" "$DST_PULSE/scripts/"
  fi
  rsync -a --delete "$SRC_OBS/out/" "$DST_PULSE/Observability/out/"

  if [ -f "$SRC_ISARENDER_CSS" ]; then
    echo "== Synker ISARender template.css =="
    cp "$SRC_ISARENDER_CSS" "$DST_ISARENDER/template.css"
  fi

  for tool_file in \
    Inference.ts \
    ContinuousRunner.ts \
    Doctor.ts \
    Typecheck.ts \
    SecretScan.ts \
    PublicRepoGuard.ts \
    Readiness.ts \
    RouteAudit.ts \
    Backup.ts \
    PruneRuntime.ts \
    Wishes.ts \
    WishesMcp.ts \
    OpsEvents.ts \
    DocsPortal.ts \
    DocsPortalLib.ts \
    PreviewMarkdown.ts; do
    if [ -f "$SRC_LIFEOS/TOOLS/$tool_file" ]; then
      mkdir -p "$DST_LIFEOS/TOOLS"
      cp "$SRC_LIFEOS/TOOLS/$tool_file" "$DST_LIFEOS/TOOLS/$tool_file"
      chmod +x "$DST_LIFEOS/TOOLS/$tool_file"
    fi
  done

  echo "== Synker RELAY, DICTATION, VOICE_INBOX, DOCUMENTATION, TextingGuard og UpdateCounts-handleren =="
  for mod in RELAY DICTATION VOICE_INBOX DOCUMENTATION; do
    if [ -d "$SRC_LIFEOS/$mod" ]; then
      mkdir -p "$DST_LIFEOS/$mod"
      rsync -a --delete --exclude '*.test.ts' --exclude '__pycache__' "$SRC_LIFEOS/$mod/" "$DST_LIFEOS/$mod/"
    fi
  done
  if [ -f "$SRC_HOOKS/TextingGuard.hook.ts" ]; then
    mkdir -p "$DST_HOOKS"
    cp "$SRC_HOOKS/TextingGuard.hook.ts" "$DST_HOOKS/TextingGuard.hook.ts"
    chmod +x "$DST_HOOKS/TextingGuard.hook.ts"
  fi
  # Pulse kjører denne handleren for å hente ferske bruksdata (modules/usage.ts).
  if [ -f "$SRC_HOOKS/handlers/UpdateCounts.ts" ]; then
    mkdir -p "$DST_HOOKS/handlers"
    cp "$SRC_HOOKS/handlers/UpdateCounts.ts" "$DST_HOOKS/handlers/UpdateCounts.ts"
  fi

  echo "== Synker LifeOS skill til $DST_SKILL =="
  rsync -a --delete \
    --exclude node_modules \
    --exclude .next \
    --exclude .git \
    "$SRC_SKILL/" "$DST_SKILL/"

  # Verifiser at runtime-state og brukerlenker fortsatt er urorte
  for link_name in USER MEMORY; do
    if [ ! -e "$DST_LIFEOS/$link_name" ]; then
      echo "Advarsel: $DST_LIFEOS/$link_name mangler." >&2
    fi
  done
  echo "Synk ferdig (state/, Performance/, PULSE.toml og USER/MEMORY bevart)."
}

cmd_deploy() {
  cmd_build
  cmd_sync

  if [ -f "$DST_PULSE/modules/user-index.ts" ]; then
    echo "== Oppdaterer state/user-index.json =="
    "$BUN_BIN" "$DST_PULSE/modules/user-index.ts" >/dev/null || true
  fi

  echo "== Restarter $SERVICE_NAME =="
  systemctl --user restart "$SERVICE_NAME"

  echo "== Venter pa $HEALTH_URL (maks 15s) =="
  local i http_code
  for i in $(seq 1 30); do
    http_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "$HEALTH_URL" 2>/dev/null || echo "000")"
    if [ "$http_code" = "200" ]; then
      echo "Pulse er oppe (HTTP 200 etter $((i / 2)).$(((i % 2) * 5))s)."
      return 0
    fi
    sleep 0.5
  done

  echo "Feil: $HEALTH_URL svarte ikke HTTP 200 innen 15 sekunder (siste kode: ${http_code:-000})." >&2
  if [ -f "$DST_PULSE/logs/pulse-stderr.log" ]; then
    echo "--- Siste linjer fra pulse-stderr.log ---" >&2
    tail -n 25 "$DST_PULSE/logs/pulse-stderr.log" >&2 || true
  fi
  exit 1
}

cmd_doctor() {
  local doctor_script="$DST_LIFEOS/TOOLS/Doctor.ts"
  if [ ! -f "$doctor_script" ]; then
    doctor_script="$REPO_ROOT/LifeOS/install/LIFEOS/TOOLS/Doctor.ts"
  fi
  "$BUN_BIN" "$doctor_script" "$@"
}

cmd_readiness() {
  "$BUN_BIN" "$SRC_LIFEOS/TOOLS/Readiness.ts" "$@"
}

cmd_backup() {
  "$BUN_BIN" "$SRC_LIFEOS/TOOLS/Backup.ts" backup "$@"
}

cmd_docs_status() {
  "$BUN_BIN" "$SRC_LIFEOS/TOOLS/DocsPortal.ts" status --root "$REPO_ROOT" "$@"
}

cmd_docs_stamp() {
  "$BUN_BIN" "$SRC_LIFEOS/TOOLS/DocsPortal.ts" stamp --root "$REPO_ROOT" "$@"
}

cmd_dev() {
  if [ ! -d "$SRC_OBS/node_modules" ]; then
    echo "== Installerer Observability-avhengigheter =="
    (cd "$SRC_OBS" && "$BUN_BIN" install)
  fi
  echo "== Starter Observability dev-server mot http://127.0.0.1:${PULSE_PORT} =="
  (cd "$SRC_OBS" && NEXT_PUBLIC_PULSE_URL="http://127.0.0.1:${PULSE_PORT}" "$BUN_BIN" run dev)
}

ACTION="${1:-help}"
shift || true

case "$ACTION" in
  status)      cmd_status "$@" ;;
  test)        cmd_test "$@" ;;
  ci)          cmd_ci "$@" ;;
  audit)       cmd_audit "$@" ;;
  build)       cmd_build "$@" ;;
  sync)        cmd_sync "$@" ;;
  deploy)      cmd_deploy "$@" ;;
  doctor)      cmd_doctor "$@" ;;
  readiness)   cmd_readiness "$@" ;;
  backup)      cmd_backup "$@" ;;
  docs-status) cmd_docs_status "$@" ;;
  docs-stamp)  cmd_docs_stamp "$@" ;;
  dev)         cmd_dev "$@" ;;
  help|-h|--help) cmd_help ;;
  *)
    echo "Ukjent kommando: $ACTION" >&2
    cmd_help >&2
    exit 1
    ;;
esac
