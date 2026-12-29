#!/usr/bin/env bash
# Pass the explicit path of the companion loopback fixture. No checkout is imported.
set -euo pipefail
fixture=${1:?Path to gateway-v1-fixture.mjs required}
[[ -f "$fixture" ]] || exit 1
umask 077
dir=$(mktemp -d /tmp/cs-gw.XXXXXXXX)
clean_up(){
 if [ -n "${srv:-}" ]; then kill "$srv" 2>/dev/null || true; wait "$srv" || true; fi
 rm -rf "$dir"
}
trap clean_up EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=localhost' -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -keyout "$dir/key.pem" -out "$dir/cert.pem" 2>/dev/null
env -i PATH="$PATH" HOME="$dir" TMPDIR="$dir" CODESHELL_FIXTURE=gateway node --dns-result-order=ipv4first "$fixture" &
srv=$!
for i in {1..150}; do test -S "$dir/gateway.sock" && break; kill -0 "$srv" || exit 1; sleep .1; done
env -i PATH="$PATH" HOME="$dir" TMPDIR="$dir" CODESHELL_FIXTURE=gateway node --dns-result-order=ipv4first "$(dirname "$0")/smoke-gateway-v1.mjs"
