#!/usr/bin/env bash
# After the one-time staging wipe (docs/runbooks/staging-registry-wipe.md):
# copy production's newest unyanked version of every public package to the
# staging registry, the same signed .mpk byte for byte, so staging restarts
# from production's numbers.
#
# Usage:
#   scripts/reseed-staging.sh            # dry run: list what would be copied
#   scripts/reseed-staging.sh --apply    # copy (needs STAGING_REGISTRY_API_KEY)
#
# Env:
#   PRODUCTION_URL            default https://apps.calimero.network
#   STAGING_URL               default https://apps.staging.cloud.calimero.network
#   STAGING_REGISTRY_API_KEY  a bot account's API key on staging (--apply only).
#                             A bot may create com.calimero.* packages.
#
# Production is only read. Private packages are not in the public listing and
# are not copied. A package already on staging at that version is skipped, so
# a re-run after a failure continues where it stopped.
set -euo pipefail

prod="${PRODUCTION_URL:-https://apps.calimero.network}"
staging="${STAGING_URL:-https://apps.staging.cloud.calimero.network}"
apply=false
[ "${1:-}" = "--apply" ] && apply=true

if $apply; then
  : "${STAGING_REGISTRY_API_KEY:?STAGING_REGISTRY_API_KEY is not set}"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# The default listing is each package's newest unyanked version.
listing=$(curl -fsS --retry 3 --max-time 60 "$prod/api/bundles")
jq -e 'type == "array"' >/dev/null <<<"$listing" || {
  echo "production listing is not a bundle list" >&2
  exit 1
}

copied=0 skipped=0 total=0
while IFS=$'\t' read -r pkg ver; do
  total=$((total + 1))
  case "$pkg" in "" | *[!a-z0-9.-]*) echo "skip bad package id '$pkg'" >&2; continue ;; esac
  [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "skip $pkg: version '$ver'" >&2; continue; }

  code=$(curl -s -o /dev/null -w '%{http_code}' --retry 3 --max-time 30 "$staging/api/bundles/$pkg/$ver" || echo 000)
  case "$code" in
    200) echo "= $pkg $ver already on staging"; skipped=$((skipped + 1)); continue ;;
    404) ;;
    *) echo "staging returned $code for $pkg $ver: stopping" >&2; exit 1 ;;
  esac

  if ! $apply; then
    echo "+ $pkg $ver (would copy)"
    continue
  fi

  mpk="$work/$pkg-$ver.mpk"
  curl -fsS --retry 3 --max-time 300 -o "$mpk" "$prod/artifacts/$pkg/$ver/$pkg-$ver.mpk"
  # The file must be what it is named: the signed manifest inside says so.
  tar -xzOf "$mpk" manifest.json |
    jq -e --arg p "$pkg" --arg v "$ver" '.package == $p and .appVersion == $v' >/dev/null || {
    echo "$mpk is not $pkg $ver" >&2
    exit 1
  }

  # The registry's upload flow, as apps' scripts/publish-bundle.sh.
  auth=(-H "Authorization: Bearer $STAGING_REGISTRY_API_KEY")
  grant=$(curl --fail-with-body -sS -X POST "${auth[@]}" "$staging/api/bundles/upload-url")
  url=$(jq -er .url <<<"$grant")
  object=$(jq -er .object <<<"$grant")
  put=()
  while IFS= read -r h; do put+=(-H "$h"); done < <(jq -r '.headers | to_entries[] | "\(.key): \(.value)"' <<<"$grant")
  curl --fail-with-body -sS -X PUT "${put[@]}" --upload-file "$mpk" "$url" >/dev/null
  tar -xzOf "$mpk" manifest.json |
    jq -c --arg object "$object" '. + {_upload: {object: $object}}' |
    curl --fail-with-body -sS -X POST "${auth[@]}" -H "Content-Type: application/json" \
      --data-binary @- "$staging/api/bundles/push" >/dev/null
  echo "+ $pkg $ver copied"
  copied=$((copied + 1))
  rm -f "$mpk"
done < <(jq -r '.[] | [.package, .appVersion] | @tsv' <<<"$listing")

echo "$total package(s) in production; $skipped already on staging; $($apply && echo "$copied copied" || echo "dry run")."
