#!/usr/bin/env bash
# List live Droid background commands (Execute with fireAndForget). Their
# stdout/stderr lands in droid-bg-<epoch-ms>-<uuid>.out under the user's temp
# dir, and the T3 server's `droid exec` tree keeps the file open for writing
# after the agent's turn has ended - invisible to the thread-session probes,
# yet a daemon restart onto a new build would kill the command (Droid's
# watcher then kills its whole process group).
#
# Usage: t3-busy-bg.sh <server_pid> [tmpdir] [max_age_seconds]
# Prints one "<pid> <age_seconds> <droid_cwd>" line per live background
# command (nothing when there are none); the pid is the topmost process
# holding the file open. Exits non-zero only when the probe itself fails,
# so callers can fail closed. Never prints the command's own arguments.

set -euo pipefail

usage() { echo "usage: t3-busy-bg.sh <server_pid> [tmpdir] [max_age_seconds]" >&2; exit 2; }

[[ $# -ge 1 && $# -le 3 ]] || usage
[[ "$1" =~ ^[0-9]+$ ]] || usage
server_pid=$1

tmpdir="${2:-}"
if [[ -z "$tmpdir" ]]; then
	tmpdir=$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)
	tmpdir="${tmpdir:-${TMPDIR:-/tmp}}"
fi
max_age="${3:-7200}" # 2 h: a forgotten dev server must not block deploys forever

command -v lsof >/dev/null 2>&1 || { echo "lsof not found" >&2; exit 2; }
command -v pgrep >/dev/null 2>&1 || { echo "pgrep not found" >&2; exit 2; }

# ── Descendant tree ────────────────────────────────────────────────────────
# Walk down from server_pid with pgrep -P (no /bin/ps: setuid, and it fails
# inside the macOS test sandbox). parent_of and depth_of remember the tree so
# the topmost holder of a file can win over the children it spawned.
descendants="$server_pid"
parent_of=""
depth_of=""
frontier="$server_pid"
depth=0
while [[ -n "$frontier" ]]; do
	next_pids=""
	for pid in $frontier; do
		pgrep_status=0
		kids=$(pgrep -P "$pid" 2>/dev/null) || pgrep_status=$?
		if (( pgrep_status > 1 )); then
			echo "pgrep failed (exit $pgrep_status)" >&2
			exit 2
		fi
		for kid in $kids; do
			next_pids="$next_pids $kid"
			descendants="$descendants $kid"
			parent_of="$parent_of $kid:$pid"
			depth_of="$depth_of $kid:$((depth + 1))"
		done
	done
	frontier=$next_pids
	depth=$((depth + 1))
done

in_list() {
	local item
	for item in $2; do
		[[ "$item" == "$1" ]] && return 0
	done
	return 1
}

parent_of_pid() {
	local pair
	for pair in $parent_of; do
		[[ "${pair%%:*}" == "$1" ]] && { echo "${pair#*:}"; return 0; }
	done
	return 1
}

depth_of_pid() {
	local pair
	for pair in $depth_of; do
		[[ "${pair%%:*}" == "$1" ]] && { echo "${pair#*:}"; return 0; }
	done
	echo 999999
}

# ── droid exec --cwd lookup ────────────────────────────────────────────────
# pgrep -fl output, one entry per matching process ("pid args..."). Only
# entries whose first field looks like a pid are kept: argument lists may
# span several lines.
droid_args=()
pgrep_fl=""
pgrep_status=0
pgrep_fl=$(pgrep -fl droid 2>/dev/null) || pgrep_status=$?
if (( pgrep_status > 1 )); then
	echo "pgrep -fl failed (exit $pgrep_status)" >&2
	exit 2
fi
if [[ -n "$pgrep_fl" ]]; then
	while IFS= read -r line; do
		if [[ "$line" =~ ^[0-9]+[\ ]. ]]; then
			droid_args+=("$line")
		fi
	done <<<"$pgrep_fl"
fi

cwd_from_args() {
	local re='--cwd[= ]([^ ]+)'
	[[ "$1" =~ $re ]] && { echo "${BASH_REMATCH[1]}"; return 0; }
	return 1
}

# The --cwd of the `droid exec` ancestor owning pid, or "-" when the walk up
# the tree cannot find one. Never touches the background command's arguments.
droid_cwd_for() {
	local up=$1 args
	while [[ -n "$up" && "$up" != "$server_pid" ]]; do
		for args in "${droid_args[@]}"; do
			if [[ "${args%% *}" == "$up" ]] && cwd_from_args "${args#* }"; then
				return 0
			fi
		done
		up=$(parent_of_pid "$up" || true)
	done
	for args in "${droid_args[@]}"; do
		if [[ "${args%% *}" == "$server_pid" ]] && cwd_from_args "${args#* }"; then
			return 0
		fi
	done
	echo "-"
}

# ── Per-file probe ─────────────────────────────────────────────────────────
shopt -s nullglob
files=("$tmpdir"/droid-bg-*.out)
shopt -u nullglob
if (( ${#files[@]} == 0 )); then
	exit 0
fi

now=$(date +%s)
# Regexes live in variables: bash 3.2 reads quoted metacharacters literally.
name_re='^droid-bg-([0-9]+)-'

for file in "${files[@]}"; do
	# The filename's epoch-ms gives the command's age; an unparseable name
	# counts as busy (fail closed), an over-aged one as forgotten.
	base="${file##*/}"
	age=""
	if [[ "$base" =~ $name_re ]]; then
		age=$((now - BASH_REMATCH[1] / 1000))
		if (( age < 0 )); then
			age=0
		fi
		if (( age > max_age )); then
			continue
		fi
	fi

	# Holders of the file: lsof -F prints one process set (p/g/c), then an
	# f/a pair per open fd. Exit 1 only means nothing holds the file.
	lsof_out=""
	lsof_status=0
	lsof_out=$(lsof -F pgcaf -w -- "$file" 2>/dev/null) || lsof_status=$?
	if (( lsof_status > 1 )); then
		echo "lsof failed on $base (exit $lsof_status)" >&2
		exit 2
	fi
	holders=""
	if [[ -n "$lsof_out" ]]; then
		pid=""
		while IFS= read -r line; do
			case "$line" in
				p[0-9]*)
					pid="${line#p}"
					;;
				a*)
					# Only open-for-write counts (w, or u for read+write), and only
					# under our server: a Droid in a terminal is somebody else's.
					access="${line#a}"
					if [[ ( "$access" == "w" || "$access" == "u" ) && -n "$pid" ]] && in_list "$pid" "$descendants" && ! in_list "$pid" "$holders"; then
						holders="$holders $pid"
					fi
					;;
			esac
		done <<<"$lsof_out"
	fi
	if [[ -z "$holders" ]]; then
		continue
	fi

	# Topmost holder: smallest tree depth, then smallest pid.
	top=""
	top_depth=999999
	for h in $holders; do
		h_depth=$(depth_of_pid "$h")
		if (( h_depth < top_depth || (h_depth == top_depth && h < top) )); then
			top=$h
			top_depth=$h_depth
		fi
	done

	echo "$top ${age:--} $(droid_cwd_for "$top")"
done
