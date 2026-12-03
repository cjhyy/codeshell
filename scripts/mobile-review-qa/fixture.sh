#!/usr/bin/env bash
set -eu
root=$1
file=$2
log="$file.log"
umask 077
HOST=127.0.0.1 PORT=7788 bun "$root/apps/mobile/scripts/dev-host.ts" > "$log" 2>&1 &
echo $! > "$file.pid"
for i in {1..45};do
 if awk '/^http:\/\/127\.0\.0\.1:7788\/mobile\/?\?pairing=/{print;ok=1} END{exit !ok}' "$log" > "$file";then exit 0;fi
 sleep 1
done
echo "Local sample Host did not issue a pairing URL" >&2
exit 1
