#!/bin/bash
# Once a day: a pgBackRest backup (weekly full, otherwise differential), which
# also keeps restores fast, plus a plain pg_dump that needs no special tool.
set -euo pipefail
. /twentyflare/env.sh

name="${1:-$(date -u +%F)}"
type=diff; [ "$(date -u +%u)" != 7 ] || type=full
as_postgres pgbackrest backup --type="$type"

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
pg_dump -Fc -f "$out" twenty
pg_restore --list "$out" >/dev/null
r2 -f -T "$out" "backups/$name.dump"
echo "backup $name: $type + dump of $(stat -c %s "$out") bytes"
