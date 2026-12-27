#!/usr/bin/env bash
# Copies T3's database while the server runs, and keeps the newest few copies.
# daemon.sh runs this before it starts a new build: once a build has run a new
# migration, older builds refuse the database, so this copy is the way back
# (see UPGRADING.md, "Going back after a migration"). upgrade.mjs uses --to for
# its own copies: one exact file, and nothing else in that folder is removed.
#
# Prints one line saying what it did, or why it failed (exit 1).
#
# usage: t3-db-backup.sh <database, absolute path> <backup folder> <copies to keep>
#        t3-db-backup.sh --to <file> <database, absolute path>

set -euo pipefail

if [[ "$1" == "--to" ]]; then
	dir="$(dirname "$2")"
	name="$(basename "$2")"
	db="$3"
	keep=""
else
	db="$1"
	dir="$2"
	keep="$3"
	name="statev2-$(date '+%Y-%m-%d_%H%M%S').sqlite"
fi
# Filling the disk would also stop the running server from writing.
SPARE_KB=$((5 * 1024 * 1024))

fail() {
	echo "$*"
	exit 1
}

mkdir -p "$dir" 2>/dev/null || fail "cannot create $dir"
cd "$dir"

partial="$name.partial"
# Left by a backup that was cut off.
rm -f statev2-*.partial* "$partial"*

need_kb=$(($(stat -f %z "$db") / 1024 + SPARE_KB))
free_kb=$(df -Pk . | awk 'NR == 2 { print $4 }')
if [[ "$free_kb" -lt "$need_kb" ]]; then
	fail "needs $((need_kb / 1024)) MB free, only $((free_kb / 1024)) MB left"
fi

started=$SECONDS
errors="$partial.log"
# In the background, so a signal stops the copy instead of waiting for it.
# The open read transaction pins one snapshot; without it every write by the
# server restarts the copy from the beginning.
sqlite3 -readonly -bail -cmd '.timeout 10000' "$db" >/dev/null 2>"$errors" <<-SQL &
	BEGIN;
	SELECT COUNT(*) FROM sqlite_schema;
	.backup $partial
SQL
copy_pid=$!
trap 'kill "$copy_pid" 2>/dev/null || true; wait "$copy_pid" 2>/dev/null || true; rm -f "$partial"*; exit 1' TERM INT
if ! wait "$copy_pid" || [[ -s "$errors" || ! -s "$partial" ]]; then
	reason=$(head -c 300 "$errors" | tr '\n' ' ')
	rm -f "$partial"*
	fail "sqlite3 could not copy $db: ${reason:-no error text}"
fi
# SQLite would replay the -wal of a copy this one replaces.
rm -f "$name"-wal "$name"-shm
mv "$partial" "$name"
rm -f "$partial"*

if [[ -n "$keep" ]]; then
	# The names sort by time.
	copies=(statev2-*.sqlite)
	for ((i = 0; i < ${#copies[@]} - keep; i++)); do
		rm -f "${copies[i]}" "${copies[i]}"-*
	done
fi

echo "$dir/$name ($(($(stat -f %z "$name") / 1024 / 1024)) MB) in $((SECONDS - started))s"
