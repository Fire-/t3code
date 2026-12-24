#!/usr/bin/env bash
# Report a dictation in progress from the lease the T3 server keeps while a
# client records (userdata/speech/dictation-lease.json). A batch recording
# sends no audio until it ends, so nothing else on this machine shows it.
#
# Usage: t3-busy-dictation.sh <lease_file>
# Prints one line while a dictation holds a restart, nothing otherwise. Exits
# non-zero only when a lease exists but cannot be read, so callers can fail
# closed. Shared by daemon.sh, `mise run daemon-status` and upgrade.mjs.

set -euo pipefail

[[ $# -eq 1 ]] || { echo "usage: t3-busy-dictation.sh <lease_file>" >&2; exit 2; }
lease=$1

FRESH=45    # three missed 15 s heartbeats mean the client is gone
MAX_AGE=600 # a stuck client must not block deploys forever

[[ -e "$lease" ]] || exit 0
if ! body=$(cat "$lease" 2>/dev/null); then
	[[ -e "$lease" ]] || exit 0 # the recording ended between the two checks
	echo "cannot read $lease" >&2
	exit 2
fi

# The server writes epoch milliseconds; keep the seconds.
field() { sed -nE "s/.*\"$1\":([0-9]{10})[0-9]{3}[,}].*/\1/p" <<<"$body" | head -1; }
started=$(field startedAt)
updated=$(field updatedAt)
now=$(date +%s)

# Timestamps from the future would never expire, so they count as malformed.
if [[ -n "$started" && -n "$updated" ]] && ((started <= now + FRESH && updated <= now + FRESH)); then
	if ((now - updated < FRESH && now - started < MAX_AGE)); then
		age=$((now - started))
		echo "dictation recording for $((age > 0 ? age : 0))s"
	fi
	exit 0
fi

if ! mtime=$(stat -f %m "$lease" 2>/dev/null); then
	[[ -e "$lease" ]] || exit 0
	echo "cannot stat $lease" >&2
	exit 2
fi
if ((now - mtime < MAX_AGE)); then
	echo "unreadable dictation lease, $((now - mtime))s old"
fi
