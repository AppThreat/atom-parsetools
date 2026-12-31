#!/usr/bin/env bash
# The steps of one leg of standalone-release.yml, for the platform it runs on. They are here and
# not in the workflow because the musl legs run them inside an Alpine container.
#
# Usage: standalone.sh <build|test|sbom>...
#
#   PLATFORM    name of this host in the file names, such as linux-amd64-musl
#   OUT         directory the files are written to and read from
#   PARSA_DIST  directory with the parsa binaries and their post-build SBOM
#   RUNNER_TEMP where everything temporary goes; it is removed again
#
# build needs plugins/ as build.sh leaves it and `npm ci`.
set -euo pipefail

CDXGEN="@cdxgen/cdxgen@13.12.0"
TOOLS="astgen phpastgen rbastgen scalasem parsetools"
: "${PLATFORM:?}" "${OUT:?}" "${PARSA_DIST:?}" "${RUNNER_TEMP:?}"

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
# Node prints a path the way the platform spells it, which programs started from Git Bash need.
OUT="$(node -p 'require("node:path").resolve(process.argv[1])' "$OUT")"
WORK="$(node -p 'fs.mkdtempSync(path.join(process.argv[1], "standalone-"))' "$RUNNER_TEMP")"
trap 'rm -rf "$WORK"' EXIT
exe=""
parsa="$PARSA_DIST/parsa-${PLATFORM%-musl}"
if [[ "$PLATFORM" == windows-* ]]; then
  exe=".exe"
fi

build() {
  local bun
  bun="$(node ci/setup-bun.mjs "$WORK/bun")"
  # an artifact does not keep the mode of a file
  chmod +x "$parsa$exe"
  node ci/build-standalone.mjs --out "$OUT" --platform "$PLATFORM" --bun "$bun" --parsa "$parsa$exe"
}

run_tests() {
  STANDALONE_DIR="$OUT" npm run test:standalone
}

# caxa's metadata file lists the npm packages and Bun. cdxgen adds the vendored PHP parser, the
# gems and parsa from the app the file extracts, once describe-app.mjs has put next to them what
# cdxgen reads. cdx-validate fails on a schema error and on a failed deep check.
sbom() {
  local tool name app
  mkdir "$WORK/npm"
  export npm_config_cache="$WORK/npm"
  for tool in $TOOLS; do
    name="$tool-$PLATFORM"
    mkdir -p "$WORK/$tool/metadata"
    cp "$OUT/$name-metadata.json" "$WORK/$tool/metadata/"
    # Any start extracts the app, whatever the program makes of its arguments; describe-app.mjs
    # fails when there is none.
    CAXA_TEMP_DIR="$WORK/$tool/caxa" CAXA_PREFETCH=0 "$OUT/$name$exe" --version > /dev/null 2>&1 ||
      true
    app="$(node .github/scripts/describe-app.mjs prepare "$WORK/$tool/caxa" "$PARSA_DIST")"
    FETCH_LICENSE=true npx -y "$CDXGEN" -t caxa --lifecycle post-build --no-recurse \
      --no-install-deps --no-include-formulation --author "Team AppThreat" --caxa-app-dir "$app" \
      -o "$OUT/$name-postbuild.cdx.json" "$WORK/$tool/metadata"
    node .github/scripts/describe-app.mjs check "$tool" "$OUT/$name-postbuild.cdx.json"
    npx -y -p "$CDXGEN" cdx-validate -i "$OUT/$name-postbuild.cdx.json" --strict \
      --fail-severity critical --no-include-manual > "$WORK/validate.log" 2>&1 ||
      {
        cat "$WORK/validate.log"
        exit 1
      }
    rm -rf "${WORK:?}/$tool"
  done
}

for step in "$@"; do
  case "$step" in
    build) build ;;
    test) run_tests ;;
    sbom) sbom ;;
    *)
      echo "unknown step $step" >&2
      exit 2
      ;;
  esac
done
