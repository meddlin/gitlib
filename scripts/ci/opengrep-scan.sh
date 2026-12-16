#!/usr/bin/env bash
# Static analysis for the `opengrep` job in .gitlab-ci.yml; also runs from the repo root on a dev machine.
#
# Uses a pinned opengrep release (checked against its SHA-256) and a pinned commit of the community rules,
# both kept in OPENGREP_CACHE_DIR (default ~/.cache/gitlib-ci) so they are downloaded once. CI points that at
# a directory GitLab caches. Writes gl-sast-report.json, opengrep.sarif, opengrep.json and opengrep.txt to the
# current directory, and fails only when a finding has ERROR severity: the WARNING and INFO rules are mostly
# style and stay in the reports.
#
# Needs curl, git and node, and a UTF-8 locale (opengrep can't read some rule files without one).
set -euo pipefail

# To upgrade: change the version and take each asset's digest from the GitHub release
# (gh api repos/opengrep/opengrep/releases/tags/<version> --jq '.assets[] | .name + " " + .digest').
# Asset names changed in v2 (opengrep_manylinux_x86 became opengrep_linux_x86, for example).
OPENGREP_VERSION=v1.14.1
OPENGREP_RULES_REPO=https://github.com/opengrep/opengrep-rules.git
OPENGREP_RULES_REF=f1d2b562b414783763fd02a6ed2736eaed622efa
CACHE_DIR="${OPENGREP_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/gitlib-ci}"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) asset=opengrep_osx_arm64 sha=1272dd1322d686d09fb97f1a3b743e17d7d1babcfc0d421f20c76d7dbdef4695 ;;
  Linux-x86_64) asset=opengrep_manylinux_x86 sha=85e8a4af4a37d58565c35010221574887329a043271d4efff81e35e455c87f9e ;;
  Linux-aarch64 | Linux-arm64)
    asset=opengrep_manylinux_aarch64 sha=30efbe59a173c53f020c995c33d8db6ae34eccc958a14bbe5fe4047d36595abf ;;
  *) echo "opengrep-scan: no pinned opengrep build for $(uname -s)-$(uname -m)" >&2; exit 2 ;;
esac

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

# The binary, checked on every run so a cached file that changed is fetched again.
#
# OPENGREP_MIRROR_URL, if set, is tried before GitHub: a base URL under which the release is stored as
# <version>/<asset>. CI sets it to this project's generic package registry, because GitHub's release downloads
# have been very slow from the runners' network. The mirror copy has to match the same pinned SHA-256, so the
# mirror can't change what runs; when it is missing or doesn't match, the script falls back to GitHub.
bin="$CACHE_DIR/opengrep-$OPENGREP_VERSION/$asset"
if [ ! -x "$bin" ] || [ "$(sha256 "$bin")" != "$sha" ]; then
  mkdir -p "$(dirname "$bin")"
  tmp="$(mktemp "$bin.XXXXXX")"
  # A failed or cut-off download must not stay behind in the cache directory.
  trap 'rm -f "$tmp"' EXIT
  got=""
  if [ -n "${OPENGREP_MIRROR_URL:-}" ]; then
    echo "Downloading opengrep $OPENGREP_VERSION ($asset) from the mirror"
    mirror="$OPENGREP_MIRROR_URL/$OPENGREP_VERSION/$asset"
    # The job token goes only to the GitLab mirror, never to GitHub.
    if [ -n "${CI_JOB_TOKEN:-}" ]; then
      curl -fsSL --retry 3 -o "$tmp" --header "JOB-TOKEN: $CI_JOB_TOKEN" "$mirror" && got="$(sha256 "$tmp")"
    else
      curl -fsSL --retry 3 -o "$tmp" "$mirror" && got="$(sha256 "$tmp")"
    fi
    [ "$got" = "$sha" ] || echo "opengrep-scan: the mirror's copy is missing or doesn't match; trying GitHub" >&2
  fi
  if [ "$got" != "$sha" ]; then
    echo "Downloading opengrep $OPENGREP_VERSION ($asset) from GitHub"
    curl -fsSL --retry 3 -o "$tmp" "https://github.com/opengrep/opengrep/releases/download/$OPENGREP_VERSION/$asset"
    got="$(sha256 "$tmp")"
  fi
  if [ "$got" != "$sha" ]; then
    echo "opengrep-scan: $asset has SHA-256 $got, expected $sha" >&2
    exit 2
  fi
  chmod +x "$tmp"
  mv "$tmp" "$bin"
  trap - EXIT
fi

# The rules, at a fixed commit: a commit SHA can't be moved the way a branch can.
rules="$CACHE_DIR/opengrep-rules-$OPENGREP_RULES_REF"
if [ ! -d "$rules" ]; then
  echo "Fetching opengrep-rules at $OPENGREP_RULES_REF"
  mkdir -p "$CACHE_DIR"
  tmpd="$(mktemp -d "$rules.XXXXXX")"
  trap 'rm -rf "$tmpd"' EXIT
  git -C "$tmpd" init -q
  git -C "$tmpd" fetch -q --depth 1 "$OPENGREP_RULES_REPO" "$OPENGREP_RULES_REF"
  git -C "$tmpd" -c advice.detachedHead=false checkout -q FETCH_HEAD
  rm -rf "$tmpd/.git"
  mv "$tmpd" "$rules"
  trap - EXIT
fi

# Rule sets for what this repo holds: TypeScript/React, Node, shell, Dockerfiles, compose and CI YAML.
# typescript/react/portability is left out: it is an i18n lint that flags every literal string in JSX.
configs=(
  javascript
  typescript/angular typescript/aws-cdk typescript/lang typescript/nestjs
  typescript/react/best-practice typescript/react/security
  json bash dockerfile yaml generic
)
args=()
for c in "${configs[@]}"; do args+=(--config "$rules/$c"); done

"$bin" --version
# Text goes to opengrep.txt, not the job log; stderr keeps the scan summary. In a git checkout, opengrep
# scans only tracked files, so node_modules and build output are skipped.
"$bin" scan --disable-version-check "${args[@]}" \
  --gitlab-sast-output=gl-sast-report.json \
  --sarif-output=opengrep.sarif \
  --json-output=opengrep.json \
  --text-output=opengrep.txt \
  . >/dev/null

# Summary and gate in Node, which this repo already needs, so the CI image needs no extra packages.
node - opengrep.json <<'JS'
const results = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")).results;
const counts = {};
for (const r of results) counts[r.extra.severity] = (counts[r.extra.severity] ?? 0) + 1;
console.log("\nFindings by severity:");
for (const [severity, n] of Object.entries(counts).sort()) console.log(`  ${severity}: ${n}`);

const errors = results.filter((r) => r.extra.severity === "ERROR");
if (errors.length === 0) {
  console.log("No ERROR findings. The full report is in the job artifacts.");
  process.exit(0);
}
console.log("\nERROR findings:");
for (const r of errors) {
  console.log(`  ${r.path}:${r.start.line}  ${r.check_id.split(".").pop()}`);
  console.log(`    ${r.extra.message.split("\n")[0]}`);
}
console.error(`\nopengrep-scan: ${errors.length} ERROR finding(s). The full report is in the job artifacts.`);
process.exit(1);
JS
