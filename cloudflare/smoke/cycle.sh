#!/bin/bash
# End-to-end test of the container's storage cycle against a local S3 server.
# One first boot, then these run in parallel, each on its own copy of the bucket:
#   clean   stop -> fresh disk -> data and job queue are back; daily backup works
#   crash   hard kill -> fresh disk -> data is back
#   upgrade an older recorded version -> backup, migrate, serve
#   offline storage unreachable -> refuses to start (never a new empty database)
# KEEP=1 leaves the seeded storage running, so the next KEEP=1 run skips the first
# boot; ONLY="crash clean" picks scenarios. A run without KEEP cleans up.
# Needs Docker, openssl and about 6 GB of free memory.
set -euo pipefail
cd "$(dirname "$0")/.."

P=twentyflare-smoke NET=twentyflare-smoke
S3=$P-s3 KEY=smokekey SECRET=smokesecret12345 IMG=twentyflare:smoke
S3_IMAGE="${S3_IMAGE:-ghcr.io/versity/versitygw:latest}"
TMP="${TMPDIR:-/tmp}/$P-tls" KEEP="${KEEP:-0}" RUN=$$

cleanup() {
  docker rm -fv $(docker ps -aq --filter "name=^$P-") >/dev/null 2>&1 || true
  docker volume rm "$P-buckets" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
[ "$KEEP" = 1 ] || trap cleanup EXIT
say() { printf '[%3ss] %s\n' "$SECONDS" "$*"; }
fail() { say "FAIL $1: $2"; docker logs --tail 40 "$P-$1" 2>&1 | sed "s/^/  $1| /"; return 1; }

docker build -q -t "$IMG" . >/dev/null
setup() {
  cleanup; mkdir -p "$TMP"
  docker network create "$NET" >/dev/null

  # pgBackRest only speaks HTTPS, so the S3 stand-in needs a certificate.
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$S3" -addext "subjectAltName=DNS:$S3" \
    -keyout "$TMP/key.pem" -out "$TMP/cert.pem" 2>/dev/null
  chmod 755 "$TMP"; chmod 644 "$TMP"/*.pem
  docker volume create "$P-buckets" >/dev/null
  docker run --rm -u 0 --entrypoint mkdir -v "$P-buckets:/b" "$IMG" /b/seed
  docker run -d --name "$S3" --network "$NET" -v "$P-buckets:/b" -v "$TMP:/tls:ro" \
    -e ROOT_ACCESS_KEY=$KEY -e ROOT_SECRET_KEY=$SECRET -e VGW_REGION=us-east-1 -e VGW_PORT=:443 \
    -e VGW_CERT=/tls/cert.pem -e VGW_KEY=/tls/key.pem "$S3_IMAGE" posix /b >/dev/null
}

# start <name> <bucket> [docker args]: a new container is a fresh, empty disk.
start() {
  local name=$1 bucket=$2; shift 2
  docker rm -fv "$P-$name" >/dev/null 2>&1 || true
  docker run -d --name "$P-$name" --network "$NET" --cpus 2 --memory 6g --tmpfs /run -v "$TMP:/tls:ro" \
    -e R2_BUCKET="$bucket" -e R2_ENDPOINT="https://$S3" \
    -e AWS_ACCESS_KEY_ID=$KEY -e AWS_SECRET_ACCESS_KEY=$SECRET \
    -e NODE_EXTRA_CA_CERTS=/tls/cert.pem -e CURL_CA_BUNDLE=/tls/cert.pem -e PGBACKREST_REPO1_STORAGE_CA_FILE=/tls/cert.pem \
    -e SERVER_URL=http://localhost:3000 -e APP_SECRET=smoke -e ENCRYPTION_KEY=smoke0123456789abcdef0123456789ab \
    -e TELEMETRY_ENABLED=false "$@" "$IMG" >/dev/null
}
ready() {
  local name=$1 limit=$2 t0=$SECONDS
  until docker exec "$P-$name" curl --noproxy '*' -fs -o /dev/null http://127.0.0.1:3000/healthz 2>/dev/null; do
    [ "$(docker inspect -f '{{.State.Running}}' "$P-$name")" = true ] || { fail "$name" "exited while starting"; return 1; }
    [ $((SECONDS - t0)) -lt "$limit" ] || { fail "$name" "not ready in ${limit}s"; return 1; }
    sleep 0.3
  done
  say "$name: ready in $((SECONDS - t0))s"
}
sql() { docker exec "$P-$1" psql -h 127.0.0.1 -U postgres -d twenty -tAc "$2"; }
stop_clean() {
  local t0=$SECONDS
  docker stop -t 120 "$P-$1" >/dev/null
  [ "$(docker inspect -f '{{.State.ExitCode}}' "$P-$1")" = 0 ] || { fail "$1" "unclean exit on SIGTERM"; return 1; }
  say "$1: stopped cleanly in $((SECONDS - t0))s"
}

if [ "$KEEP" = 1 ] && docker exec "$S3" test -e /b/seed/.done 2>/dev/null; then
  say "reusing the seeded storage"
else
  setup
  say "first boot (empty bucket)"
  # The entrypoint refuses a first boot during which the clock stepped back, which
  # some WSL2 machines do every few seconds. Nothing is saved then, so try again.
  for try in 1 2 3 4; do
    start seed seed
    ready seed 240 >"$TMP/seed.log" && break
    [ "$try" -lt 4 ] && docker logs "$P-seed" 2>&1 | grep -q "clock moved backwards" || { cat "$TMP/seed.log"; exit 1; }
    say "seed: this machine's clock jumped back; retrying"
  done
  cat "$TMP/seed.log"
  sql seed "create table public.smoke(v text); insert into public.smoke values ('seed')" >/dev/null
  stop_clean seed
  docker exec -u 0 "$S3" touch /b/seed/.done
fi
for b in clean crash upgrade; do docker exec -u 0 "$S3" cp -a /b/seed "/b/$b-$RUN"; done

t_clean() {
  start clean clean-$RUN; ready clean 120
  [ "$(sql clean 'select v from smoke')" = seed ] || { fail clean "data lost across a clean stop"; return 1; }
  docker logs "$P-clean" 2>&1 | grep -q "migrating" && { fail clean "migrated again without a version change"; return 1; }
  docker exec "$P-clean" redis-cli set smoke queued >/dev/null
  docker exec "$P-clean" /twentyflare/backup.sh smoke || { fail clean "backup.sh"; return 1; }
  sql clean "insert into smoke values ('after-backup')" >/dev/null
  stop_clean clean
  start clean clean-$RUN; ready clean 120
  [ "$(sql clean "select count(*) from smoke")" = 2 ] || { fail clean "write after backup lost"; return 1; }
  [ "$(docker exec "$P-clean" redis-cli get smoke)" = queued ] || { fail clean "job queue lost"; return 1; }
  say "PASS clean stop, queue and daily backup"
}
t_crash() {
  start crash crash-$RUN; ready crash 120
  sql crash "insert into smoke values ('crash')" >/dev/null
  sleep 40   # longer than archive_timeout (30 s) plus the upload
  docker kill -s KILL "$P-crash" >/dev/null
  start crash crash-$RUN; ready crash 120
  [ "$(sql crash "select count(*) from smoke")" = 2 ] || { fail crash "write lost across a hard kill"; return 1; }
  say "PASS hard kill"
}
t_upgrade() {
  start upgrade upgrade-$RUN; ready upgrade 120
  sql upgrade "update twentyflare.meta set version = 'v0.0.0'" >/dev/null
  stop_clean upgrade
  start upgrade upgrade-$RUN; ready upgrade 240
  [ "$(sql upgrade 'select version from twentyflare.meta')" != v0.0.0 ] || { fail upgrade "version not recorded"; return 1; }
  [ "$(sql upgrade 'select v from smoke')" = seed ] || { fail upgrade "data lost"; return 1; }
  say "PASS upgrade"
}
t_offline() {
  start offline clean-$RUN -e R2_ENDPOINT=https://nothing.invalid -e PGBACKREST_IO_TIMEOUT=5
  for _ in $(seq 180); do
    [ "$(docker inspect -f '{{.State.Running}}' "$P-offline")" = true ] || break; sleep 0.5
  done
  local logs; logs="$(docker logs "$P-offline" 2>&1)"
  [ "$(docker inspect -f '{{.State.Running}}' "$P-offline")" = false ] && ! grep -q "creating a new one" <<<"$logs" ||
    { fail offline "did not refuse to start"; return 1; }
  say "PASS refuses to start without storage"
}

pids=()
for t in ${ONLY:-clean crash upgrade offline}; do "t_$t" & pids+=($!); done
bad=0
for p in "${pids[@]}"; do wait "$p" || bad=1; done
[ "$bad" = 0 ] && say "ALL PASSED" || { say "FAILED"; exit 1; }
