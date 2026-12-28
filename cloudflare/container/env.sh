# Shared settings, sourced by the other scripts.
: "${R2_BUCKET:?}" "${R2_ENDPOINT:?}" "${AWS_ACCESS_KEY_ID:?}" "${AWS_SECRET_ACCESS_KEY:?}"

export PGDATA=/data/postgres
export PGHOST=127.0.0.1 PGUSER=postgres PGDATABASE=twenty

# pgBackRest reads all of its options from the environment.
export PGBACKREST_STANZA=twenty
export PGBACKREST_PG1_PATH="$PGDATA"
export PGBACKREST_PG1_SOCKET_PATH=/run/postgresql
export PGBACKREST_REPO1_TYPE=s3
export PGBACKREST_REPO1_PATH=/pgbackrest
export PGBACKREST_REPO1_S3_BUCKET="$R2_BUCKET"
export PGBACKREST_REPO1_S3_ENDPOINT="${R2_ENDPOINT#https://}"
# R2 accepts us-east-1 as another name for its only region, "auto". Twenty wants an
# AWS-style name, so everything uses the same one.
export PGBACKREST_REPO1_S3_REGION=us-east-1
export PGBACKREST_REPO1_S3_URI_STYLE=path
export PGBACKREST_REPO1_S3_KEY="$AWS_ACCESS_KEY_ID"
export PGBACKREST_REPO1_S3_KEY_SECRET="$AWS_SECRET_ACCESS_KEY"
export PGBACKREST_REPO1_BUNDLE=y
export PGBACKREST_REPO1_RETENTION_FULL=2
export PGBACKREST_COMPRESS_TYPE=zst
export PGBACKREST_START_FAST=y
export PGBACKREST_PROCESS_MAX=4
export PGBACKREST_LOG_LEVEL_CONSOLE=warn
export PGBACKREST_LOG_LEVEL_FILE=off
export PGBACKREST_LOCK_PATH=/tmp/pgbackrest

log() { printf 'twentyflare: %s\n' "$*"; }
as_postgres() { su-exec postgres "$@"; }
# r2 <curl args> <key>: a signed request for one object in the bucket.
r2() {
  local key="${*: -1}"
  curl -sS --aws-sigv4 "aws:amz:us-east-1:s3" --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
    "${@:1:$#-1}" "$R2_ENDPOINT/$R2_BUCKET/$key"
}
