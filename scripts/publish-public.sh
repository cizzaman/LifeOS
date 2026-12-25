#!/usr/bin/env bash
set -euo pipefail

# Publiserer LifeOS til den offentlige GitHub-kopien som én renset commit per utgivelse.
#
# Historikken fra Forgejo blir aldri med: skriptet henter GitHub main og lager én commit
# med treet fra Forgejo main (eller --source) og GitHub main som eneste forelder.
# Forskjellen skannes med gitleaks, og hele det nye treet med PublicRepoGuard.ts mot en
# blokkliste. Uten --push stopper skriptet etter skanningen og viser hva som ville blitt
# pushet. Med --push går bare den commiten til GitHub main, aldri med force. Filer som
# ikke blir skannet (binære for git eller for vakten), listes, og --push krever da --allow-binary.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
GUARD="$REPO_ROOT/LifeOS/install/LIFEOS/TOOLS/PublicRepoGuard.ts"
DEFAULT_BLOCKLIST="$HOME/.config/LIFEOS/USER/CONFIG/repo-guard.json"

usage() {
  cat <<'EOF'
Bruk: scripts/publish-public.sh --remote <github-url> [valg]

  --remote <url>      Den offentlige kopien (eller LIFEOS_PUBLIC_REMOTE).
  --blocklist <sti>   Blokkliste for PublicRepoGuard (eller LIFEOS_REPO_GUARD_CONFIG,
                      ellers ~/.config/LIFEOS/USER/CONFIG/repo-guard.json).
  --source <ref>      Treet som publiseres (standard: Forgejo main, hentet på nytt).
  --message <tekst>   Commit-melding (standard: «Publiserer utgivelsen ÅÅÅÅ-MM-DD»).
  --push              Push commiten til GitHub main. Uten dette stopper skriptet etter skanningen.
  --allow-binary      Godta filer som ikke er skannet (binære for git eller vakten) og som er nye eller
                      endret siden GitHub main, etter at du har sett listen fra tørrkjøringen.
                      Uten dette stopper --push når listen ikke er tom.
  -h, --help          Vis denne hjelpen.
EOF
}

die() {
  echo "STOPP: $*" >&2
  exit 1
}

resolve_bun() {
  local candidate
  for candidate in "$HOME/.local/bin/bun" "$HOME/.bun/bin/bun" "/opt/homebrew/bin/bun" "/usr/local/bin/bun"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  command -v bun 2>/dev/null || die "finner ikke bun (~/.local/bin/bun, ~/.bun/bin/bun eller PATH)."
}

remote="${LIFEOS_PUBLIC_REMOTE:-}"
blocklist="${LIFEOS_REPO_GUARD_CONFIG:-$DEFAULT_BLOCKLIST}"
source_ref=""
message="Publiserer utgivelsen $(date +%F)"
push=0
allow_binary=0

while [ $# -gt 0 ]; do
  case "$1" in
    --remote) [ $# -ge 2 ] || { usage >&2; exit 2; }; remote="$2"; shift 2 ;;
    --blocklist) [ $# -ge 2 ] || { usage >&2; exit 2; }; blocklist="$2"; shift 2 ;;
    --source) [ $# -ge 2 ] || { usage >&2; exit 2; }; source_ref="$2"; shift 2 ;;
    --message) [ $# -ge 2 ] || { usage >&2; exit 2; }; message="$2"; shift 2 ;;
    --push) push=1; shift ;;
    --allow-binary) allow_binary=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Ukjent valg: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[ -n "$remote" ] || { echo "Mangler --remote (eller LIFEOS_PUBLIC_REMOTE)." >&2; usage >&2; exit 2; }
[ -n "$message" ] || die "commit-meldingen er tom."
command -v gitleaks >/dev/null 2>&1 || die "gitleaks er ikke installert."
BUN="$(resolve_bun)"
cd "$REPO_ROOT"

# Bare GitHub er et gyldig mål, så en annen skrivemåte av Forgejo-adressen aldri kan bli fast-forwardet.
case "$remote" in
  https://github.com/*|git@github.com:*) ;;
  *) die "--remote må peke på github.com (https://github.com/... eller git@github.com:...)." ;;
esac

# Blokklisten må finnes og ha mønstre; PublicRepoGuard hopper stille over en manglende fil.
[ -f "$blocklist" ] || die "fant ikke blokklisten $blocklist."
patterns="$(BLOCKLIST="$blocklist" "$BUN" -e '
  const c = JSON.parse(await Bun.file(process.env.BLOCKLIST).text());
  const p = Array.isArray(c.forbiddenPatterns) ? c.forbiddenPatterns.filter((x) => typeof x === "string" && x.trim()) : [];
  console.log(p.length);
' 2>/dev/null || echo 0)"
[ "$patterns" -gt 0 ] 2>/dev/null || die "blokklisten $blocklist har ingen forbiddenPatterns (eller er ikke gyldig JSON)."

echo "== Henter"
git fetch --quiet --no-tags "$remote" refs/heads/main || die "kunne ikke hente main fra $remote."
gh_sha="$(git rev-parse --verify 'FETCH_HEAD^{commit}')"
if [ -z "$source_ref" ]; then
  git fetch --quiet --no-tags origin main || die "kunne ikke hente main fra origin."
  source_ref="refs/remotes/origin/main"
  source_label="Forgejo main"
else
  source_label="$source_ref"
fi
source_sha="$(git rev-parse --verify "${source_ref}^{commit}")" || die "ukjent kilde $source_ref."
src_tree="$(git rev-parse "${source_sha}^{tree}")"
gh_tree="$(git rev-parse "${gh_sha}^{tree}")"

echo "GitHub main:  $(git log -1 --format='%h %cs %s' "$gh_sha")"
echo "Kilde:        $source_label $(git log -1 --format='%h %cs %s' "$source_sha")"

if [ "$src_tree" = "$gh_tree" ]; then
  echo "Treet er det samme som på GitHub main. Ingenting å publisere."
  exit 0
fi

new_sha="$(printf '%s\n' "$message" | git commit-tree "$src_tree" -p "$gh_sha")"

# Forfatter og committer må ha samme adresse som det som allerede står på GitHub main.
if [ "$(git log -1 --format=%ae "$new_sha")" != "$(git log -1 --format=%ae "$gh_sha")" ] ||
   [ "$(git log -1 --format=%ce "$new_sha")" != "$(git log -1 --format=%ce "$gh_sha")" ]; then
  die "forfatter- eller committeradressen avviker fra GitHub main. Sett GIT_AUTHOR_EMAIL og GIT_COMMITTER_EMAIL for denne kjøringen."
fi

echo
echo "== Ny commit"
echo "Commit:       $new_sha"
echo "Forelder:     $gh_sha (GitHub main, eneste forelder)"
echo "Melding:      $message"
echo "Forfatter:    samme adresse som GitHub main"
echo "Commits oppå GitHub main: $(git rev-list --count "$gh_sha..$new_sha")"
echo "Endring:     $(git diff --shortstat "$gh_sha" "$new_sha")"

failed=0

echo
echo "== gitleaks (forskjellen fra GitHub main)"
if ! gitleaks git --no-banner --redact --log-level warn -i "$REPO_ROOT" \
     --log-opts="$gh_sha..$new_sha" "$REPO_ROOT"; then
  failed=1
  echo "gitleaks fant noe i forskjellen (verdiene er sladdet)."
else
  echo "gitleaks: ingen funn."
fi

echo
echo "== PublicRepoGuard med blokkliste ($patterns mønstre, hele det nye treet)"
# Vakten hopper stille over symlenker og filer over 2 MB. Stopp heller enn å publisere noe som ikke er lest.
# Grensen og binærendelsene leses fra vakten selv, så skriptet og vakten ikke kan drive fra hverandre.
tree_listing="$(git -c core.quotePath=false ls-tree -r -l "$new_sha")" || die "kunne ikke liste treet i $new_sha."
too_large="$(printf '%s\n' "$tree_listing" | GUARD_PATH="$GUARD" "$BUN" -e '
  const { BINARY_EXTS, MAX_FILE_BYTES } = await import(process.env.GUARD_PATH);
  const { extname } = await import("node:path");
  for (const line of (await Bun.stdin.text()).split("\n")) {
    const [meta, path] = line.split("\t");
    const size = Number((meta ?? "").split(/\s+/)[3]);
    if (path && size > MAX_FILE_BYTES && !BINARY_EXTS.has(extname(path).toLowerCase())) console.log(path);
  }
')" || die "kunne ikke se etter store tekstfiler i $new_sha."
[ -z "$too_large" ] || die "tekstfiler over 2 MB blir ikke skannet av vakten: $(echo "$too_large" | tr '\n' ' ')"
symlinks="$(printf '%s\n' "$tree_listing" | awk -F'\t' '$1 ~ /^120000 / { print $2 }')"
[ -z "$symlinks" ] || die "symlenker blir ikke skannet av vakten: $(echo "$symlinks" | tr '\n' ' ')"

scan_dir="$(mktemp -d "${XDG_CACHE_HOME:-$HOME/.cache}/lifeos-publish.XXXXXX")"
scan_index="$scan_dir.index"
trap 'rm -rf "$scan_dir" "$scan_index"' EXIT
# Treet hentes med en egen midlertidig indeks, ikke git archive, så export-ignore og
# export-subst i .gitattributes aldri kan holde filer utenfor eller endre dem før skanning.
GIT_INDEX_FILE="$scan_index" git read-tree "$new_sha"
GIT_INDEX_FILE="$scan_index" git checkout-index --all --prefix="$scan_dir/"
# Et eget indeks gjør at vakten leser filene med git ls-files, også de byggede under out/.
git -C "$scan_dir" init --quiet
git -C "$scan_dir" add --all --force
if ! LIFEOS_REPO_GUARD_CONFIG="$blocklist" "$BUN" "$GUARD" --root "$scan_dir"; then
  failed=1
fi

echo
echo "== Ikke skannet: nye eller endrede filer siden GitHub main som vakten eller git regner som binære"
# Eieren må se disse selv: git sin binærtest (gitleaks leser dem ikke) og vaktens egen binærtest
# (endelse eller NUL-byte i starten), kjørt på de utsjekkede filene.
numstat="$(git -c core.quotePath=false diff --numstat --no-renames --diff-filter=AMT "$gh_sha" "$new_sha")" ||
  die "kunne ikke sammenligne $new_sha med GitHub main."
# ${...} under er malstrenger i JavaScript, ikke skallvariabler.
# shellcheck disable=SC2016
binary_files="$(printf '%s\n' "$numstat" | SCAN_DIR="$scan_dir" GUARD_PATH="$GUARD" "$BUN" -e '
  const { BINARY_EXTS, isBinaryFile } = await import(process.env.GUARD_PATH);
  const { extname, join } = await import("node:path");
  for (const line of (await Bun.stdin.text()).split("\n")) {
    const [added, , path] = line.split("\t");
    if (!path) continue;
    if (added === "-") console.log(`${path}  (binær, ikke skannet)`);
    else if (BINARY_EXTS.has(extname(path).toLowerCase())) console.log(`${path}  (binær endelse, ikke skannet av vakten)`);
    else if (isBinaryFile(join(process.env.SCAN_DIR, path))) console.log(`${path}  (NUL-byte i starten, ikke skannet av vakten)`);
  }
')" || die "kunne ikke lage listen over filer som ikke er skannet."
if [ -n "$binary_files" ]; then
  binary_count="$(printf '%s\n' "$binary_files" | wc -l | tr -d ' ')"
  printf '%s\n' "$binary_files" | sed 's/^/  /'
  echo "$binary_count filer er ikke skannet. Se gjennom dem; --push krever --allow-binary."
else
  binary_count=0
  echo "Ingen."
fi

echo
if [ "$failed" -ne 0 ]; then
  die "skanningen fant noe. Ingenting er pushet."
fi

if [ "$push" -eq 0 ]; then
  echo "Tørrkjøring: ville pushet $new_sha til main på $remote"
  if [ "$binary_count" -gt 0 ]; then
    echo "som fast forward fra ${gh_sha:0:8}. Kjør med --push --allow-binary for å publisere,"
    echo "etter at du har sett de $binary_count filene over som ikke er skannet."
  else
    echo "som fast forward fra ${gh_sha:0:8}. Kjør med --push for å publisere."
  fi
  exit 0
fi

if [ "$binary_count" -gt 0 ] && [ "$allow_binary" -ne 1 ]; then
  die "$binary_count filer er nye eller endret siden GitHub main og er ikke skannet. Se listen over, og kjør med --allow-binary hvis de kan publiseres."
fi

current="$(git ls-remote "$remote" refs/heads/main | cut -f1)"
[ "$current" = "$gh_sha" ] || die "GitHub main har flyttet seg (${current:0:8}, ventet ${gh_sha:0:8}). Kjør skriptet på nytt."
git push "$remote" "$new_sha:refs/heads/main"
echo "Publisert: $new_sha er nå main på $remote."
