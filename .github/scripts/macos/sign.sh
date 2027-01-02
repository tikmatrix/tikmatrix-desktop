#!/bin/bash
# Only run inside a signing step. Do not replace the user's default keychain.
set -euo pipefail
umask 077
: "${APPLE_CERTIFICATE:?missing certificate}" "${APPLE_CERTIFICATE_PASSWORD:?missing certificate password}"
: "${APPLE_SIGNING_IDENTITY:?missing signing identity}" "${RUNNER_TEMP:?missing job directory}"
scratch="$(mktemp -d "$RUNNER_TEMP/matrix-sign.XXXXXXXX")"
chain="$scratch/developer.keychain-db"
# codesign also uses the user search list when resolving the certificate
# chain. Keep existing entries and leave the default keychain alone.
original=()
cleanup() {
  local result=$?
  trap - EXIT
  if [[ -f "$scratch/list-changed" ]]; then
    security list-keychains -d user -s ${original[@]+"${original[@]}"} || result=1
  fi
  security delete-keychain "$chain" >/dev/null 2>&1 || true
  rm -rf -- "$scratch"
  exit "$result"
}
trap cleanup EXIT
security list-keychains -d user >"$scratch/original"
while IFS= read -r line; do
  path="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//')"
  if [[ -n "$path" ]]; then original+=("$path"); fi
done <"$scratch/original"
pass="$(openssl rand -hex 24)"
printf '%s' "$APPLE_CERTIFICATE" | base64 --decode > "$scratch/signing.p12"
unset APPLE_CERTIFICATE
touch "$scratch/list-changed"
security create-keychain -p "$pass" "$chain"
security list-keychains -d user -s "$chain" ${original[@]+"${original[@]}"}
security set-keychain-settings -lut 1800 "$chain"
security unlock-keychain -p "$pass" "$chain"
security import "$scratch/signing.p12" -k "$chain" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
rm -f "$scratch/signing.p12"
unset APPLE_CERTIFICATE_PASSWORD
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$pass" "$chain" >/dev/null
# Use the exact certificate fingerprint from this keychain, including
# when another keychain already contains an identity with the same name.
identity="$(security find-identity -v -p codesigning "$chain" |
  awk -F '"' '$2 == ENVIRON["APPLE_SIGNING_IDENTITY"] { split($1, fields, " "); print fields[2] }')"
if [[ ! "$identity" =~ ^[0-9a-fA-F]{40}$ ]]; then
  echo "Expected one valid signing identity in the temporary keychain" >&2
  exit 1
fi
args=(--force --timestamp --keychain "$chain" --sign "$identity")
case "$1" in
  *.app)
    runtime="$1/Contents/Resources/coredevice"
    if [[ -d "$runtime" ]]; then
      python3 -I -B "$(dirname "$0")/sign-runtime.py" "$runtime" "$chain" "$identity"
    fi
    args+=(--options runtime --entitlements "$2");;
  *.dmg) ;;
  *) exit 1 ;;
esac
# Only retry the failing codesign operation. Never remove --timestamp.
for delay in 0 5 15 30; do
  if [ "$delay" != 0 ]; then sleep "$delay"; fi
  if codesign "${args[@]}" "$1" 2>"$scratch/sign.log"; then exit 0; fi
  cat "$scratch/sign.log" >&2
  grep -Eiq 'timestamp service|a timestamp was expected but was not found|timed out|connection reset|network connection' "$scratch/sign.log" || exit 1
done
exit 1
