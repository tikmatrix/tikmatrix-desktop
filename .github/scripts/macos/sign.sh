#!/bin/bash
# Only run inside a signing step. Do not replace the user's default keychain.
set -euo pipefail
umask 077
: "${APPLE_CERTIFICATE:?missing certificate}" "${APPLE_CERTIFICATE_PASSWORD:?missing certificate password}"
: "${APPLE_SIGNING_IDENTITY:?missing signing identity}" "${RUNNER_TEMP:?missing job directory}"
scratch="$(mktemp -d "$RUNNER_TEMP/matrix-sign.XXXXXXXX")"
chain="$scratch/developer.keychain-db"
cleanup() {
  security delete-keychain "$chain" >/dev/null 2>&1 || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT
pass="$(openssl rand -hex 24)"
printf '%s' "$APPLE_CERTIFICATE" | base64 --decode > "$scratch/signing.p12"
unset APPLE_CERTIFICATE
security create-keychain -p "$pass" "$chain"
security set-keychain-settings -lut 1800 "$chain"
security unlock-keychain -p "$pass" "$chain"
security import "$scratch/signing.p12" -k "$chain" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
rm -f "$scratch/signing.p12"
unset APPLE_CERTIFICATE_PASSWORD
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pass" "$chain" >/dev/null
security find-identity -v -p codesigning "$chain" | grep -F "\"$APPLE_SIGNING_IDENTITY\"" >/dev/null
args=(--force --timestamp --keychain "$chain" --sign "$APPLE_SIGNING_IDENTITY")
case "$1" in
  *.app) args+=(--options runtime --entitlements "$2");;
  *.dmg) ;;
  *) exit 1 ;;
esac
# Only retry the failing codesign operation. Never remove --timestamp.
for delay in 0 5 15 30; do
  if [ "$delay" != 0 ]; then sleep "$delay"; fi
  if codesign "${args[@]}" "$1" 2>"$scratch/sign.log"; then exit 0; fi
  cat "$scratch/sign.log" >&2
  grep -Eiq 'timestamp service|timed out|connection reset|network connection' "$scratch/sign.log" || exit 1
done
exit 1
