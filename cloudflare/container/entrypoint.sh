#!/bin/bash
# Restore Postgres and Redis from R2, run Twenty's server and worker, and make
# sure everything is back in R2 before the container exits.
#
# The disk is empty on every start. Postgres archives its write-ahead log to R2
# at least every 30 s while there are changes, so a hard crash loses at most
# about that much; a normal stop loses nothing.
set -euo pipefail
. /twentyflare/env.sh

APP=/app/packages/twenty-server
export PG_DATABASE_URL="postgres://postgres@127.0.0.1:5432/twenty"
export REDIS_URL=redis://127.0.0.1:6379
export NODE_PORT=3000
export STORAGE_TYPE=S_3 STORAGE_S3_REGION=us-east-1
export STORAGE_S3_NAME="$R2_BUCKET" STORAGE_S3_ENDPOINT="$R2_ENDPOINT"
export STORAGE_S3_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID" STORAGE_S3_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY"

pg='' redis='' server='' worker=''
stopping=0
trap 'stopping=1' TERM INT
# Log lines written just before the container exits are lost, and those hold the error.
trap '[ $? = 0 ] || sleep 2' EXIT
T0=$SECONDS
step() { log "[$((SECONDS - T0))s] $*"; }
die() { log "FATAL: $*"; exit 1; }
bail_if_stopping() { [ "$stopping" = 0 ] || { log "stopped during startup"; exit 1; }; }
node_app() { (cd "$APP" && exec su-exec node "$@"); }

# Cloudflare mounts an empty /run, so the socket directory cannot come from the image.
mkdir -p "$PGDATA" /data/redis /tmp/pgbackrest /run/postgresql
chown postgres:postgres "$PGDATA" /tmp/pgbackrest /run/postgresql
chown redis:redis /data/redis
chmod 700 "$PGDATA"

# ------------------------------------------------------------------- postgres

start_postgres() {
  # fsync is off because this disk never outlives the container: after a crash
  # the database is always rebuilt from R2, never from local files.
  su-exec postgres postgres -D "$PGDATA" \
    -c listen_addresses=127.0.0.1 -c unix_socket_directories=/run/postgresql \
    -c max_connections=60 -c shared_buffers=256MB \
    -c fsync=off -c full_page_writes=on \
    -c wal_level=replica -c archive_mode=on -c archive_timeout=30 \
    -c "archive_command=pgbackrest archive-push %p" \
    -c log_min_messages=warning &
  pg=$!
  # Not ready for writes until it has replayed the log and left recovery.
  until [ "$(psql -d postgres -tAc 'select pg_is_in_recovery()' 2>/dev/null)" = f ]; do
    kill -0 "$pg" 2>/dev/null || die "postgres did not start"
    bail_if_stopping
    sleep 0.1
  done
  # During recovery the checkpointer goes to sleep for up to 5 minutes without
  # looking at archive_timeout, and every start here is a recovery. A reload
  # wakes it; without this, a crash early in a session loses minutes of work.
  psql -d postgres -qtAc 'select pg_reload_conf()' >/dev/null
}

# Any failure to read the repository must stop here. Treating "cannot reach R2"
# as "no database yet" would start an empty CRM over the real one.
info="$(as_postgres pgbackrest info --output=json)" || die "cannot read the backup repository in R2"
state="$(printf '%s' "$info" | node -e '
  const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const code = s.length ? s[0].status.code : 1;
  console.log(s.length && s[0].backup?.length ? "restore" : code === 1 ? "empty" : `unusable (${s[0].status.message})`)')"

first_boot=0
case "$state" in
  restore)
    step "restoring database"
    # Skipping fsync saves several seconds over ~2,000 files, and is safe for the
    # same reason as in start_postgres. Only the restore runs this way.
    as_postgres env LD_PRELOAD=libeatmydata.so pgbackrest restore
    step "replaying changes"
    start_postgres
    ;;
  empty)
    step "no database in R2: creating a new one"
    first_boot=1
    as_postgres initdb -D "$PGDATA" -U postgres -E UTF8 --locale=C.UTF-8 --auth=trust >/dev/null
    start_postgres
    createdb -T template0 twenty
    ;;
  *) die "backup repository is $state; see README, Restore" ;;
esac
step "postgres ready"

# --------------------------------------------------------------------- redis
# Redis holds caches and the job queue. Its dump is taken only on a clean stop
# and used once, so it can never be older than the database.

fresh_redis=1
if [ "$(r2 -o /data/redis/dump.rdb -w '%{http_code}' state/redis.rdb || true)" = 200 ]; then
  r2 -f -X DELETE state/redis.rdb && fresh_redis=0
fi
[ "$fresh_redis" = 0 ] || rm -f /data/redis/dump.rdb
chown -R redis:redis /data/redis
su-exec redis redis-server --bind 127.0.0.1 --port 6379 --dir /data/redis \
  --save '' --appendonly no --maxmemory-policy noeviction --loglevel warning &
redis=$!
for _ in $(seq 100); do
  [ "$(redis-cli ping 2>/dev/null)" = PONG ] && break
  kill -0 "$redis" 2>/dev/null || die "redis did not start"
  sleep 0.1
done
bail_if_stopping

# ---------------------------------------------------------------- migrations
# Upstream runs these on every start, which costs about 40 s. Here they run
# only when the Twenty version differs from the one that last migrated.

flush_cache() { node_app node dist/command/command cache:flush --namespace engine:workspace,engine:core-entity || true; }
db_version="$(psql -tAc "select version from twentyflare.meta" 2>/dev/null || true)"
if [ "$db_version" != "$APP_VERSION" ]; then
  step "migrating database: ${db_version:-new} -> $APP_VERSION"
  if [ "$first_boot" = 1 ]; then
    node_app yarn database:init:prod
  else
    as_postgres pgbackrest backup --type=diff   # a restore point just before the upgrade
  fi
  flush_cache
  if node_app node dist/command/command upgrade --disable-database-pause; then
    # Twenty takes the newest timestamp in this table as the database's version. If
    # the clock stepped back while migrating, it picks an older one and then
    # queries tables that no longer exist.
    if [ "$(psql -tAc 'select count(*) from (select "createdAt" < lag("createdAt") over (order by ctid) as back
        from core."upgradeMigration") t where back')" != 0 ]; then
      [ "$first_boot" = 0 ] || die "the system clock moved backwards during the first migration; start again"
      log "WARNING: upgrade history is out of order; if Twenty reports missing tables, see README, Upgrades"
    fi
    psql -qv ON_ERROR_STOP=1 -v v="$APP_VERSION" <<'SQL'
create schema if not exists twentyflare;
create table if not exists twentyflare.meta (one boolean primary key default true check (one), version text not null);
insert into twentyflare.meta (version) values (:'v') on conflict (one) do update set version = excluded.version;
SQL
  else
    [ "$first_boot" = 0 ] || die "first migration failed"
    log "WARNING: upgrade reported errors; it will be retried on the next start"
  fi
  flush_cache
  bail_if_stopping
fi

if [ "$first_boot" = 1 ]; then
  step "writing the first backup"
  as_postgres pgbackrest stanza-create
  as_postgres pgbackrest backup --type=full
fi

# ---------------------------------------------------------------------- app
# The server gets the CPU to itself until it answers; then the worker starts.

step "starting server"
node_app node dist/main &
server=$!
(
  until curl -fs -o /dev/null http://127.0.0.1:3000/healthz; do sleep 0.3; done
  step "server ready"
  touch /tmp/server-ready
) &
until [ -e /tmp/server-ready ]; do
  kill -0 "$server" 2>/dev/null || die "server did not start"
  [ "$stopping" = 0 ] || break
  sleep 0.2
done
if [ "$stopping" = 0 ]; then
  node_app node dist/queue-worker/queue-worker &
  worker=$!
  if [ "$fresh_redis" = 1 ]; then
    node_app node dist/command/command cron:register:all >/dev/null || log "WARNING: could not register scheduled jobs" &
  fi
fi

code=0
while [ "$stopping" = 0 ]; do
  for p in "$pg" "$redis" "$server" "$worker"; do
    kill -0 "$p" 2>/dev/null || { log "a process exited unexpectedly; stopping"; stopping=1 code=1; }
  done
  [ "$stopping" = 1 ] || sleep 1 & wait $! || true
done

# ---------------------------------------------------------------------- stop

T0=$SECONDS
step "stopping"
trap '' TERM INT
kill -TERM $server $worker 2>/dev/null || true
for _ in $(seq 150); do
  kill -0 "$server" 2>/dev/null || { [ -n "$worker" ] && kill -0 "$worker" 2>/dev/null; } || break
  sleep 0.2
done
kill -KILL $server $worker 2>/dev/null || true
step "app stopped"

# Postgres first: it matters most if we run out of time.
kill -INT "$pg" 2>/dev/null || true
wait "$pg" || code=1
# Postgres archives its last segment while shutting down. Check, don't assume.
for ready in "$PGDATA"/pg_wal/archive_status/*.ready; do
  [ -e "$ready" ] || continue
  as_postgres pgbackrest archive-push "$PGDATA/pg_wal/$(basename "$ready" .ready)" || { log "could not archive $(basename "$ready")"; code=1; }
done
step "database saved"

if redis-cli save >/dev/null 2>&1; then
  r2 -f -T /data/redis/dump.rdb state/redis.rdb || log "WARNING: job queue not saved"
fi
kill -TERM "$redis" 2>/dev/null || true
step "done (exit $code)"
exit "$code"
