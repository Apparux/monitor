#!/bin/sh
# Runs one hub binary against one agent binary on loopback: a node is created
# through the panel API, the agent reports into it, and both views of the node
# are checked. Needs curl and jq; ROUTE_E2E=1 also uses strings.
#   scripts/e2e.sh <monitor-hub> <monitor-agent>
# CI pairs each repository's build with the other's latest release, the
# combination every upgrade of either side meets first. Agent CI runs this file
# from the hub's main against the latest hub release, so a change here must keep
# working with that release.
set -eu

HUB=$1
AGENT=$2
URL=http://127.0.0.1:${E2E_PORT:-9951}
DIR=$(mktemp -d)
HUB_PID=
AGENT_PID=

logs() {
	for log in hub agent; do
		if [ -f "$DIR/$log.log" ]; then
			echo "--- $log.log" >&2
			cat "$DIR/$log.log" >&2
		fi
	done
}

# Both logs follow any failure, including a curl or jq that `set -e` stops on.
cleanup() {
	status=$?
	kill $HUB_PID $AGENT_PID 2>/dev/null || true
	[ "$status" -eq 0 ] || logs
	rm -rf "$DIR"
}
trap cleanup EXIT

fail() {
	echo "e2e: $*" >&2
	exit 1
}

# Retries a command every half second for up to 30 seconds.
wait_for() {
	what=$1
	shift
	i=0
	until "$@" >/dev/null 2>&1; do
		i=$((i + 1))
		[ "$i" -le 60 ] || fail "timed out waiting for $what"
		sleep 0.5
	done
}

reported() {
	curl -fs "$URL/api/nodes" | jq -e '.nodes[0] | .online and .metrics != null'
}

"$HUB" --listen "${URL#http://}" --db "$DIR/hub.db" --themes "$DIR/themes" >"$DIR/hub.log" 2>&1 &
HUB_PID=$!
wait_for "the hub to listen" curl -fs "$URL/api/me"
PASSWORD=$(sed -n 's/.*Emergency password: //p' "$DIR/hub.log")
[ -n "$PASSWORD" ] || fail "the hub printed no password"

COOKIE=$(curl -fsS -D - -o /dev/null -H 'content-type: application/json' -d "{\"password\":\"$PASSWORD\"}" \
	"$URL/api/auth/login" | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \(monitor_session=[^;]*\).*/\1/p')
[ -n "$COOKIE" ] || fail "sign-in returned no session cookie"

# Provisioning answers only a panel on an https domain entry; these two headers
# are what a browser sends from one.
curl -fsS -o /dev/null -H "Cookie: $COOKIE" -H 'Origin: https://hub.example.com' -H 'Sec-Fetch-Site: same-origin' \
	-H 'content-type: application/json' -d '{"name":"e2e","remark":"e2e-remark"}' "$URL/api/nodes" ||
	fail "creating a node was refused"
# The token is read on its own, as the install dialog does: the node list
# carries strings agents report and must not carry it beside them.
ID=$(curl -fsS -H "Cookie: $COOKIE" "$URL/api/nodes" | jq -r '.nodes[0].id // empty')
TOKEN=$(curl -fsS -H "Cookie: $COOKIE" "$URL/api/nodes/$ID/token" | jq -r '.token // empty')
[ -n "$TOKEN" ] || fail "the panel shows no token for the new node"

if [ "${ROUTE_E2E:-0}" != 0 ]; then
	TARGETS=$(jq -nc '{route_targets:{interval_secs:2,targets:[("v4","v6") as $f | ("ct","cu","cm") as $c |
		{carrier:$c,family:$f,host:(if $f == "v4" then "127.0.0.1" else "::1" end)}]}}')
	set_targets() {
		curl -fsS -X PUT -H "Cookie: $COOKIE" -H 'content-type: application/json' -d "$1" "$URL/api/settings" >/dev/null
	}
	set_targets "$TARGETS"
fi

"$AGENT" --server "$URL" --token "$TOKEN" --interval 1 >"$DIR/agent.log" 2>&1 &
AGENT_PID=$!
wait_for "the node to report" reported
# The panel's frame is cached for up to 1.9 s, and nothing an agent does renews
# it, so the one read above for the node's id may still predate the connection.
sleep 2

PUBLIC=$(curl -fsS "$URL/api/nodes")
ADMIN=$(curl -fsS -H "Cookie: $COOKIE" "$URL/api/nodes")

# The public check below would pass on a node that has no private fields at
# all, so the panel's view must carry them first.
echo "$ADMIN" | jq -e '.nodes[0] | .remark == "e2e-remark" and (.hostname // "") != "" and (.ip // "") != ""' \
	>/dev/null || fail "the panel's view lacks the private fields: $ADMIN"
echo "$ADMIN" | jq -e --arg t "$TOKEN" 'any(.. | strings; contains($t)) | not' >/dev/null ||
	fail "the node list carries the token beside what agents report: $ADMIN"

# No address, hostname, note or token reaches a visitor, neither under its own
# key nor as a value anywhere else in the response.
LEAKED=$(jq -nc --argjson a "$ADMIN" --argjson p "$PUBLIC" --arg t "$TOKEN" '
	[$p.nodes[0] | keys[] | select(IN("ip", "ipv4", "ipv6", "ipv4_pin", "ipv6_pin", "ipv4_auto", "ipv6_auto", "addresses", "hostname",
		"remark", "token"))]
	+ ([$p | .. | strings] as $shown
		| [($a.nodes[0] | .ip, .ipv4, .ipv6, .hostname, .remark), $t | select(. != "" and IN($shown[]))])')
[ "$LEAKED" = "[]" ] || fail "the public view discloses $LEAKED: $PUBLIC"

# Both official themes drop a node from the page when any of these is not a
# non-negative number.
BAD=$(echo "$PUBLIC" | jq -c '.nodes[0].metrics as $m
	| ["uptime", "cpu", "mem_total", "mem_used", "swap_total", "swap_used", "disk_total", "disk_used",
		"net_rx", "net_tx", "total_rx", "total_tx", "month_rx", "month_tx", "tcp", "udp", "procs"]
	| map(select(($m[.] | type) != "number" or $m[.] < 0))')
[ "$BAD" = "[]" ] || fail "the public metrics lack numeric $BAD: $PUBLIC"

# Sent once per connection, and stored silently empty when a name changes.
BAD=$(echo "$PUBLIC" | jq -c '.nodes[0] | {os, arch, cpu_cores, mem_total, agent_version}
	| to_entries | map(select(.value == "" or .value == 0 or .value == null) | .key)')
[ "$BAD" = "[]" ] || fail "the node's facts lack $BAD: $PUBLIC"

# The hub's own contract check; its warning is the only trace of a field the
# agent no longer sends that the views above do not carry, such as boot_id.
if grep -q 'reports without' "$DIR/hub.log"; then
	fail "the hub finds fields missing from the agent's reports"
fi

if [ "${ROUTE_E2E:-0}" = old-hub ] || [ "${ROUTE_E2E:-0}" = old-agent ]; then
	detail() {
		curl -fsS -H "Cookie: $COOKIE" "$URL/api/nodes/$ID/route"
	}
	loopback() {
		detail | jq -e --arg region "$1" '.region == $region and (.results | length == 6)
			and all(.results[]; .error == null and .hops == [if .family == "v4" then "127.0.0.1" else "::1" end])'
	}
	wait_for "initial mixed-version batch" loopback '福建'
	BEFORE=$(detail | jq -er '.tested_at')
	ACCEPTED=$(curl -fsS -X POST -H "Cookie: $COOKIE" "$URL/api/nodes/$ID/route-test")
	if [ "$ROUTE_E2E" = old-hub ]; then
		legacy_done() {
			detail | jq -e '(.pending | not) and (.results | length == 6)'
		}
		wait_for "empty-params route.run" legacy_done
		set_targets "$(echo "$TARGETS" | jq '.route_targets.region="mapped" | .route_targets.targets[3].host="::ffff:127.0.0.1"')"
		wait_for "agent to reject IPv4-mapped target" grep -q 'route target address family mismatch' "$DIR/agent.log"
		# The old hub sends an empty run after Pong. Wait past two automatic intervals too.
		sleep 5
		detail | jq -e '.region == "mapped" and .tested_at == null and .results == []' >/dev/null || fail "old batch survived a rejected configuration"
		reported >/dev/null || fail "metrics stopped with rejected route configuration"
		set_targets "$(echo "$TARGETS" | jq '.route_targets.region="restored"')"
		wait_for "valid targets after rejection" loopback restored
	fi
	if [ "$ROUTE_E2E" = old-agent ]; then
		RUN=$(echo "$ACCEPTED" | jq -er '.request_id')
		untagged() {
			detail | jq -e --arg id "$RUN" --argjson before "$BEFORE" '.tested_at > $before and (.results | length == 6)
				and .pending and .pending_request_id == $id and .completed_request_id == null'
		}
		wait_for "untagged results without false completion" untagged
	fi
fi

if [ "${ROUTE_E2E:-0}" = 1 ]; then
	completed() {
		curl -fsS -H "Cookie: $COOKIE" "$URL/api/nodes/$ID/route" | jq -e --arg id "$RUN" '
			(.pending | not) and .completed_request_id == $id and (.results | length == 6)
			and all(.results[]; .error == null and .hops == [if .family == "v4" then "127.0.0.1" else "::1" end])'
	}
	RUN=$(curl -fsS -X POST -H "Cookie: $COOKIE" "$URL/api/nodes/$ID/route-test" | jq -er '.request_id')
	wait_for "six dual-stack results for the requested batch" completed
	curl -fsS "$URL/api/nodes" | jq -e --arg id "$RUN" '.nodes[0].route |
		.completed_request_id == $id and (.pending | not) and (.v4.ct.route == "unknown") and (.v6.cm.route == "unknown")
		and ([.. | objects | has("hops") or has("error") or has("host")] | any | not)' >/dev/null || fail "public route snapshot"
	STATUS=$(curl -sS -X POST -H "Cookie: $COOKIE" -o /dev/null -w '%{http_code}' "$URL/api/nodes/$ID/route-test")
	[ "$STATUS" = 429 ] || fail "duplicate request returned $STATUS"
	set_targets "$(echo "$TARGETS" | jq '.route_targets.region = "B"')"
	set_targets "$TARGETS"
	refreshed() {
		curl -fsS -H "Cookie: $COOKIE" "$URL/api/nodes/$ID/route" | jq -e '
			.region == "福建" and .completed_request_id == null and (.results | length == 6)
			and all(.results[]; .error == null)'
	}
	wait_for "a fresh automatic batch after switching targets twice" refreshed

	# A new, untagged session reads the configuration but never sends a Pong.
	# The route fence must expire independently of the 120 s session watchdog.
	kill "$AGENT_PID"
	wait "$AGENT_PID" 2>/dev/null || true
	curl -NfsS --http1.1 --max-time 18 -H "Authorization: Bearer $TOKEN" \
		-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
		-H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$URL/api/agent/ws" >"$DIR/frames" &
	AGENT_PID=$!
	frame_contains() {
		strings "$DIR/frames" | grep -Fq "$1"
	}
	wait_for "the new session's configuration" frame_contains 'route.targets'
	set_targets "$(echo "$TARGETS" | jq '.route_targets.targets[0].host = "127.0.0.2"')"
	wait "$AGENT_PID" || fail "the route fence did not close the unresponsive session"
	AGENT_PID=
	frame_contains '127.0.0.2' || fail "the replacement configuration was not sent"
fi

echo "e2e: $("$HUB" --help | head -1) with agent $(echo "$PUBLIC" | jq -r '.nodes[0].agent_version'): ok"
