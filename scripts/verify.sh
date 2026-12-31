#!/usr/bin/env bash
# Checks the running system the way a reviewer would: start the stack, look
# at the services, the database and the logs. Called by the verify skill
# (.claude/skills/verify/SKILL.md) before each commit.
#
# Exit codes: 0 every check ran and passed
#             1 at least one check failed
#             2 the checks could not run here (for example no Docker).
#               This is not a pass.
#
# Each section below checks one part of the system, in the order a reviewer
# would: the stack, a scan, events, findings, the graph, the bonus items.

set -uo pipefail
cd "$(dirname "$0")/.."

PASSED=0
FAILED=0

# Like `grep -q`, but reads its whole input. `grep -q` stops at the first
# match; the command feeding it then dies of a broken pipe, and under
# `pipefail` the check fails although the line was found.
has() { grep "$@" >/dev/null; }
pass() { PASSED=$((PASSED + 1)); printf '  ok    %s\n' "$1"; }
fail() { FAILED=$((FAILED + 1)); printf '  FAIL  %s\n' "$1"; [ $# -gt 1 ] && printf '        %s\n' "$2"; return 0; }
note() { printf '  --    %s\n' "$1"; }   # something worth saying that is neither a pass nor a failure
cannot_run() { printf 'CANNOT RUN: %s\nNothing was verified. This is not a pass.\n' "$1"; exit 2; }

# check "description" command...   passes when the command exits 0
check() {
  local name="$1"; shift
  local output
  if output="$("$@" 2>&1)"; then pass "$name"; else fail "$name" "$(printf '%s' "$output" | tail -3)"; fi
}

# wait_for "description" seconds command...   retries once a second
wait_for() {
  local name="$1" seconds="$2"; shift 2
  local deadline=$((SECONDS + seconds))
  until "$@" >/dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then fail "$name" "still not true after ${seconds}s"; return 1; fi
    sleep 1
  done
  pass "$name"
}

# --- Can this run here at all? ---------------------------------------------
command -v docker >/dev/null 2>&1 || cannot_run "docker is not installed"
docker info >/dev/null 2>&1 || cannot_run "the Docker daemon is not reachable"
docker compose version >/dev/null 2>&1 || cannot_run "docker compose is not available"
command -v curl >/dev/null 2>&1 || cannot_run "curl is not installed"
[ -f .env ] || cannot_run "no .env file; run: cp .env.example .env"

# Values the checks need, with the same defaults compose uses.
# Quotes around a value are dropped, as compose drops them.
env_value() {
  local v
  v="$(grep -E "^$1=" .env | tail -1 | cut -d= -f2- | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/")"
  printf '%s' "${v:-$2}"
}
RECEIVER_PORT="$(env_value BACKEND_PORT 3000)"
RECEIVER_URL="http://localhost:${RECEIVER_PORT}"

# One line per service: name|state|health|exit code
services() { docker compose ps -a --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}'; }
is_healthy() { services | has -x "$1|running|healthy|0"; }
exited_ok() { services | has -x "$1|exited||0"; }

# --- The stack starts ---------------------------------------------------
echo "Starting the stack (docker compose up -d --build)"
COMPOSE_LOG="$(mktemp)"
trap 'rm -f "$COMPOSE_LOG"' EXIT
if ! docker compose up -d --build >"$COMPOSE_LOG" 2>&1; then
  tail -20 "$COMPOSE_LOG"
  fail "docker compose up" "see the output above"
  echo; echo "RESULT: FAILED ($FAILED failed, $PASSED passed)"; exit 1
fi
pass "docker compose up"

echo "Services"
for service in postgres redis inventory-sim receiver worker findings-consumer; do
  wait_for "$service is healthy" 60 is_healthy "$service"
done
check "migrate ran and exited 0" exited_ok migrate
check "receiver answers GET /healthz with 200" curl -fsS "$RECEIVER_URL/healthz"

# --- The first scan -------------------------------------------------------
# One SQL value, read the way a reviewer would: psql inside the postgres container.
PG_USER="$(env_value POSTGRES_USER dave)"
PG_DB="$(env_value POSTGRES_DB dave)"
sql() { docker compose exec -T postgres psql -U "$PG_USER" -d "$PG_DB" -At -v ON_ERROR_STOP=1 -c "$1"; }
sql_is() { [ "$(sql "$2")" = "$1" ]; }   # sql_is expected "query"
worker_logs() { docker compose logs --no-log-prefix worker 2>/dev/null; }

echo "Scan"
# Check a scan that starts now. An older one will not do: rebuilding the
# image replaces the worker containers and their logs, and a scan that is
# still running would be re-stamping the rows the checks count.
#
# Scans also start by themselves, on a schedule. One that started while the
# checks below run would stamp the rows they count. So if the next one is due
# soon, let it pass first; the checks then have the rest of the interval.
schedule_line() { docker compose exec -T worker node dist/apps/cli.js schedule 2>/dev/null | grep 'scan.start' | head -1; }
NEXT_IN="$(schedule_line | sed -n 's/.*next in \(-\{0,1\}[0-9][0-9]*\) s.*/\1/p')"
if [ -n "$NEXT_IN" ] && [ "$NEXT_IN" -le 45 ]; then
  note "a scheduled scan is due in ${NEXT_IN}s; waiting for it to start before checking"
  sleep $((NEXT_IN > 0 ? NEXT_IN + 2 : 2))
fi
wait_for "no scan is running" 90 sql_is 0 "select count(*) from scans where status = 'running'"
SINCE="$(sql "select now()")"
# The same moment in the form the services log it, for checks that read log times.
STARTED_ISO="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
STARTED_STAMP="$(date -u '+%Y-%m-%d %H:%M:%S')"   # and in the log file's time format
check "a scan can be requested (cli.js scan)" docker compose exec -T worker node dist/apps/cli.js scan
FRESH="from scans where status in ('complete', 'partial') and started_at >= '$SINCE'"
wait_for "a scan started after the request has finished" 90 sql_is t "select count(*) > 0 $FRESH"
SCAN_ID="$(sql "select id $FRESH order by started_at limit 1")"
if [ -z "$SCAN_ID" ]; then
  fail "read the scan to check" "no finished scan from the running workers"
else
  check "the scan has 34 slices" sql_is 34 "select count(*) from scan_slices where scan_id = '$SCAN_ID'"
  check "every slice has a final status" sql_is 0 \
    "select count(*) from scan_slices where scan_id = '$SCAN_ID' and status not in ('succeeded', 'denied', 'failed')"
  check "the scan's counts match its slices" sql_is t \
    "select s.slices_total = count(*) and s.slices_succeeded = count(*) filter (where sl.status = 'succeeded')
       and s.slices_denied = count(*) filter (where sl.status = 'denied')
       and s.slices_failed = count(*) filter (where sl.status = 'failed')
       and s.resources_seen = sum(sl.resources)
     from scans s join scan_slices sl on sl.scan_id = s.id where s.id = '$SCAN_ID'
     group by s.slices_total, s.slices_succeeded, s.slices_denied, s.slices_failed, s.resources_seen"
  check "status is complete only if every slice succeeded" sql_is t \
    "select (status = 'complete') = (slices_succeeded = slices_total) from scans where id = '$SCAN_ID'"
  check "at least one slice was read" sql_is t "select slices_succeeded > 0 from scans where id = '$SCAN_ID'"
  check "every resource the scan listed is stored" sql_is t \
    "select (select count(*) from resources where last_seen_scan_id = '$SCAN_ID') = resources_seen and resources_seen > 0
     from scans where id = '$SCAN_ID'"
  # Relationships must agree with attributes: each live instance's SubnetId has its edge.
  check "every live instance has its in-subnet relationship" sql_is t \
    "select count(*) > 0 and count(*) = count(e.dst_arn)
     from resources r left join resource_edges e
       on e.tenant_id = r.tenant_id and e.src_arn = r.arn and e.kind = 'in-subnet'
      and e.dst_arn like '%:subnet/' || (r.attributes->>'SubnetId')
     where r.type = 'ec2:instance' and r.deleted_at is null and r.attributes->>'SubnetId' is not null"
  check "every slice this scan read is recorded as last read by it" sql_is 0 \
    "select count(*) from scan_slices sl left join slice_coverage c
       on c.tenant_id = sl.tenant_id and c.type = sl.type and c.region = sl.region and c.last_success_scan_id = sl.scan_id
     where sl.scan_id = '$SCAN_ID' and sl.status = 'succeeded' and c.type is null"
  scan_logged() { worker_logs | grep "\"scanId\":\"$SCAN_ID\"" | has "\"event\":\"$1\""; }
  check "the log has scan.started for this scan" scan_logged scan.started
  check "the log has scan.finished for this scan" scan_logged scan.finished
  # Each slice that could not be read must be named in the log.
  UNREADABLE="$(sql "select type || ' ' || region || ' ' || status from scan_slices where scan_id = '$SCAN_ID' and status <> 'succeeded'")"
  if [ -z "$UNREADABLE" ]; then
    note "every slice was readable in this scan, so the log check for unreadable slices did not run"
  else
    while read -r type region status; do
      slice_logged() {
        worker_logs | grep "\"scanId\":\"$SCAN_ID\"" | grep "\"event\":\"scan.slice.$status\"" |
          grep "\"type\":\"$type\"" | has "\"region\":\"$region\""
      }
      check "the log names the $status slice $type in $region" slice_logged
    done <<< "$UNREADABLE"
  fi
fi

# --- Rescans and deletions ---------------------------------------------
echo "Rescans and deletions"
INTERVAL="$(env_value RESCAN_INTERVAL_SECONDS 120)"
MODE="$(env_value SCAN_DELETE_MODE full)"
# This shows that a schedule with the right interval exists and is alive: BullMQ
# moves "next" forward each time it fires. It does not show that this build
# registered it, because Redis keeps a schedule from an earlier run.
schedule_alive() {
  local line next
  line="$(schedule_line)"
  printf '%s' "$line" | has "every $INTERVAL s" || return 1
  next="$(printf '%s' "$line" | sed -n 's/.*next in \(-\{0,1\}[0-9][0-9]*\) s.*/\1/p')"
  [ -n "$next" ] && [ "$next" -ge -5 ] && [ "$next" -le "$INTERVAL" ]
}
check "the rescan schedule exists, every $INTERVAL s, with its next run ahead" schedule_alive
if [ -n "$SCAN_ID" ]; then
  check "the scan records the delete mode in force ($MODE)" sql_is "$MODE" "select delete_mode from scans where id = '$SCAN_ID'"
  scan_deletions_logged() {
    local logged want
    logged="$(worker_logs | grep '"event":"resource.deleted"' | grep '"reason":"scan"' | grep -c "\"scanId\":\"$SCAN_ID\"")"
    want="$(sql "select deletions from scans where id = '$SCAN_ID'")"
    [ "${logged:-0}" = "$want" ]
  }
  if [ "$(sql "select deletions from scans where id = '$SCAN_ID'")" = "0" ]; then
    note "the scan deleted nothing, so there are no deleted rows or resource.deleted lines to check for it"
  else
    check "the scan's deletion count matches the resources it marked deleted" sql_is t \
      "select s.deletions = (select count(*) from resources r where r.deleted_reason = 'scan' and r.deleted_by = s.id::text)
       from scans s where s.id = '$SCAN_ID'"
    check "the log has one resource.deleted line per resource the scan deleted" scan_deletions_logged
  fi
  UNREAD_COUNT="$(sql "select count(*) from scan_slices where scan_id = '$SCAN_ID' and status <> 'succeeded'")"
  if [ "$MODE" = "full" ] && [ "$UNREAD_COUNT" != "0" ]; then
    # The brief's rule: no deletions unless the whole account was read.
    check "full mode with an unread slice: the scan deleted nothing" sql_is 0 "select deletions from scans where id = '$SCAN_ID'"
    while read -r type region status; do
      check "the scan's note says why, naming $type in $region" sql_is t \
        "select deletions_note like '%SCAN_DELETE_MODE=full%' and deletions_note like '%$type in $region ($status)%' from scans where id = '$SCAN_ID'"
    done <<< "$UNREADABLE"
    finished_line_has_note() { worker_logs | grep '"event":"scan.finished"' | grep "\"scanId\":\"$SCAN_ID\"" | has '"deletionsNote":"nothing was deleted'; }
    check "the scan.finished log line carries the note" finished_line_has_note
  else
    note "the scan read every slice, or SCAN_DELETE_MODE is not full, so the 'nothing deleted, and why' checks did not run"
  fi
fi

# --- Events -------------------------------------------------------------
# Sends signed deliveries to the receiver the way the simulator does, for a
# made-up security group and a made-up bucket in account 000000000000, and
# checks what the worker logged for each. Both end as tombstones. With the
# two buckets of the findings section, every run leaves three deleted rows
# and one live bucket (verify-blocked-…), all named after its start time.
command -v openssl >/dev/null 2>&1 || cannot_run "openssl is not installed (needed to sign test events)"
SECRET="$(env_value SIM_WEBHOOK_SECRET change-me-webhook-secret)"
RUN="$(date +%s)"
SG_ID="sg-verify$RUN"
SG_ARN="arn:aws:ec2:us-east-1:000000000000:security-group/$SG_ID"
GHOST_ARN="arn:aws:s3:::verify-ghost-$RUN"

# event_body id type version   prints the JSON body of one event about the security group
event_body() {
  local resource=""
  if [ "$2" = "resource.updated" ]; then
    resource=",\"resource\":{\"arn\":\"$SG_ARN\",\"id\":\"$SG_ID\",\"type\":\"ec2:security-group\",\"region\":\"us-east-1\",\"accountId\":\"000000000000\",\"tags\":{\"Name\":\"verify\"},\"version\":$3,\"lastModified\":\"2026-01-01T00:00:00.000Z\",\"attributes\":{\"GroupId\":\"$SG_ID\",\"VpcId\":\"vpc-verify\"}}"
  fi
  printf '{"eventId":"%s","type":"%s","occurredAt":"%s","arn":"%s","resourceType":"ec2:security-group","region":"us-east-1","accountId":"000000000000","version":%s%s}' \
    "$1" "$2" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$SG_ARN" "$3" "$resource"
}
# send_event body [secret]   signs with the secret and prints the HTTP status
send_event() {
  local body="$1" ts signature
  ts="$(date +%s)"
  signature="v1=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "${2:-$SECRET}" | awk '{print $NF}')"
  curl -s -o /dev/null -w '%{http_code}' -X POST "$RECEIVER_URL/webhooks/inventory" \
    -H 'content-type: application/json' -H "x-sim-timestamp: $ts" -H "x-sim-signature: $signature" \
    --data-binary "$body"
}
status_is() { [ "$1" = "$2" ]; }
receiver_logs() { docker compose logs --no-log-prefix receiver 2>/dev/null; }
# logged_outcome eventId outcome   true once the worker has logged that outcome for the event
logged_outcome() { worker_logs | grep "\"eventId\":\"$1\"" | has "\"outcome\":\"$2\""; }
# Sends one event and waits for its logged outcome, so the next one is handled after it.
deliver() {   # deliver description eventId type version expectedOutcome
  check "$1: the receiver answers 202" status_is 202 "$(send_event "$(event_body "$2" "$3" "$4")")"
  wait_for "$1: the worker logs \"$5\"" 20 logged_outcome "$2" "$5"
}
# True when every event id the receiver logged as queued has an outcome in the worker's log.
every_delivery_has_an_outcome() {
  local received outcomes
  received="$(receiver_logs | grep '"event":"webhook.received"' | grep -o '"eventId":"[^"]*"' | sort -u)" || return 1
  [ -n "$received" ] || return 1
  outcomes="$(worker_logs | grep '"outcome":"' | grep -o '"eventId":"[^"]*"' | sort -u)" || return 1
  [ -z "$(comm -23 <(printf '%s\n' "$received") <(printf '%s\n' "$outcomes"))" ]
}

echo "Events"
# Signed correctly, but with another secret: only the HMAC comparison can tell.
check "a delivery signed with the wrong secret gets 401" status_is 401 \
  "$(send_event "$(event_body "evt_verify_${RUN}_bad" resource.updated 5)" "not-the-secret")"
deliver "a signed event at version 5" "evt_verify_${RUN}_a" resource.updated 5 applied
check "the event's resource is stored at version 5" sql_is "5|event" \
  "select version || '|' || source from resources where arn = '$SG_ARN' and deleted_at is null"
# The same delivery again: same event id, same body.
check "the same event again: the receiver answers 202" status_is 202 "$(send_event "$(event_body "evt_verify_${RUN}_a" resource.updated 5)")"
wait_for "the same event again: the worker logs \"ignored-duplicate\"" 20 logged_outcome "evt_verify_${RUN}_a" ignored-duplicate
deliver "an older version (4) of it" "evt_verify_${RUN}_old" resource.updated 4 ignored-older
check "the stored resource is still at version 5" sql_is 5 "select version from resources where arn = '$SG_ARN'"
deliver "a delete event at version 6" "evt_verify_${RUN}_del" resource.deleted 6 deleted
check "the resource is kept as a tombstone deleted by that event" sql_is "6|event|evt_verify_${RUN}_del" \
  "select version || '|' || deleted_reason || '|' || deleted_by from resources where arn = '$SG_ARN' and deleted_at is not null"
resource_deleted_logged() { worker_logs | grep '"event":"resource.deleted"' | grep "\"arn\":\"$SG_ARN\"" | has '"reason":"event"'; }
check "the log has resource.deleted with the reason" resource_deleted_logged

# An event that carries no resource, for a bucket the simulator does not have:
# the worker must ask the simulator's API, which answers 404.
GHOST_BODY="{\"eventId\":\"evt_verify_${RUN}_ghost\",\"type\":\"s3.bucket.policy.changed\",\"occurredAt\":\"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\",\"arn\":\"$GHOST_ARN\",\"resourceType\":\"s3:bucket\",\"region\":\"us-east-1\",\"accountId\":\"000000000000\",\"version\":2}"
check "an event without the resource: the receiver answers 202" status_is 202 "$(send_event "$GHOST_BODY")"
wait_for "an event without the resource: the worker logs \"refetch\"" 20 logged_outcome "evt_verify_${RUN}_ghost" refetch
wait_for "the fetch reached the simulator and found nothing (\"not-found\")" 20 logged_outcome "evt_verify_${RUN}_ghost" not-found
check "the bucket is recorded as gone at the announced version" sql_is "2|fetch-404" \
  "select version || '|' || deleted_reason from resources where arn = '$GHOST_ARN' and deleted_at is not null"

wait_for "every delivery the receiver queued has an outcome in the worker log" 20 every_delivery_has_an_outcome
# Checked last, so the worker has had time to log it if it had been queued.
never_processed() { local logs; logs="$(worker_logs)" || return 1; ! printf '%s' "$logs" | has "evt_verify_${RUN}_bad"; }
check "the wrongly signed delivery never reached the worker" never_processed

# --- Findings -----------------------------------------------------------
# Two parts. First the findings on the simulator's own data, compared with
# what that data holds (found by reading it through the API). Then one finding from start
# to finish: a made-up public bucket arrives by event, its finding reaches
# the consumer once, and deleting the bucket resolves it once.
consumer_logs() { docker compose logs --no-log-prefix findings-consumer 2>/dev/null; }
# True when no check is waiting to run and every finding event has been handed to the queue.
findings_settled() {
  sql_is 0 "select (select count(*) from pending_checks) + (select count(*) from outbox where published_at is null)"
}
open_count() { sql "select count(*) from findings where status = 'open' and rule_id = '$1'"; }
at_least_one() { [ "$1" -ge 1 ] 2>/dev/null; }

echo "Findings"
wait_for "every requested check has run and every finding event is published" 40 findings_settled
# Only lines written since this run started count: the scan requested above
# asks for every check when it ends. Log times are ISO text, so they compare as text.
for RULE in s3-bucket-public iam-role-admin ec2-instance-public-subnet ebs-volume-unattached eip-unassociated; do
  rule_ran() {
    worker_logs | grep '"event":"evaluation.ran"' | grep "\"ruleId\":\"$RULE\"" |
      awk -v since="$STARTED_ISO" -F'"time":"' '{ split($2, t, "\""); if (t[1] >= since) found = 1 } END { exit !found }'
  }
  wait_for "the worker log has evaluation.ran for $RULE since this run started" 20 rule_ran
done

# The checks from here to the made-up bucket read the handout's simulator
# data (named buckets and roles, an instance in a subnet tagged private).
# With other simulator settings they can fail without the backend being wrong.
check "the public bucket orders-website-… has an open finding" sql_is 1 \
  "select count(*) from findings where status = 'open' and rule_id = 's3-bucket-public' and resource_arn like 'arn:aws:s3:::orders-website-%'"
# The trap: the same public policy, with Block Public Access on.
check "orders-downloads-… has a policy that allows everyone, and RestrictPublicBuckets on" sql_is t \
  "select (attributes->>'Policy')::jsonb @> '{\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":\"*\"}]}' and (attributes->'PublicAccessBlock'->>'RestrictPublicBuckets') = 'true'
   from resources where arn like 'arn:aws:s3:::orders-downloads-%' and deleted_at is null"
check "so it has no open finding" sql_is 0 \
  "select count(*) from findings where status = 'open' and rule_id = 's3-bucket-public' and resource_arn like 'arn:aws:s3:::orders-downloads-%'"
check "both admin roles have an open finding: orders-ops-automation and orders-legacy-batch" sql_is 2 \
  "select count(*) from findings where status = 'open' and rule_id = 'iam-role-admin'
   and (resource_arn like '%:role/orders-ops-automation' or resource_arn like '%:role/orders-legacy-batch')"
check "the finding on orders-ops-automation names the attached policy and what runs with the role" sql_is t \
  "select details->'grantedBy'->0->>'how' = 'attached' and jsonb_array_length(details->'usedBy') >= 1
   from findings where status = 'open' and rule_id = 'iam-role-admin' and resource_arn like '%:role/orders-ops-automation'"
check "the finding on orders-legacy-batch names its inline policy" sql_is "inline|legacy-full-access" \
  "select (details->'grantedBy'->0->>'how') || '|' || (details->'grantedBy'->0->>'policy')
   from findings where status = 'open' and rule_id = 'iam-role-admin' and resource_arn like '%:role/orders-legacy-batch'"
INSTANCE_FINDINGS="$(open_count ec2-instance-public-subnet)"
check "instances in public subnets have open findings ($INSTANCE_FINDINGS; 121 on untouched seed data)" at_least_one "$INSTANCE_FINDINGS"
# The second trap: a subnet tagged private that falls back to a main route table with a gateway route.
check "one of them is in a subnet tagged Tier=private, found through the main route table" at_least_one \
  "$(sql "select count(*) from findings f join resources s on s.type = 'ec2:subnet' and s.resource_id = f.details->>'subnetId'
          where f.status = 'open' and f.rule_id = 'ec2-instance-public-subnet'
            and f.details->>'routeTableChosenBy' = 'main route table' and s.tags->>'Tier' = 'private'")"
# Counted again here in SQL, straight from the stored attributes. A scan that
# is half-way has stored a change whose check has not run yet, so these wait
# and look again.
is_number() { [[ "$1" =~ ^[0-9]+$ ]]; }
UNATTACHED_SQL="type = 'ec2:volume' and deleted_at is null and jsonb_array_length(attributes->'Attachments') = 0"
UNASSOCIATED_SQL="type = 'ec2:address' and deleted_at is null and coalesce(attributes->>'AssociationId', attributes->>'InstanceId', attributes->>'NetworkInterfaceId', '') = ''"
# same_set rule condition   true when the open findings of the rule are exactly the live resources matching the condition
same_set() {
  sql_is t "select not exists (
              (select arn from resources where $2) except (select resource_arn from findings where status = 'open' and rule_id = '$1'))
            and not exists (
              (select resource_arn from findings where status = 'open' and rule_id = '$1') except (select arn from resources where $2))"
}
UNATTACHED="$(sql "select count(*) from resources where $UNATTACHED_SQL")"
UNASSOCIATED="$(sql "select count(*) from resources where $UNASSOCIATED_SQL")"
if ! is_number "$UNATTACHED" || ! is_number "$UNASSOCIATED"; then
  fail "could not count the unattached volumes and unassociated addresses" "got \"$UNATTACHED\" and \"$UNASSOCIATED\""
else
  if [ "$UNATTACHED" = "0" ]; then
    note "no volume is unattached yet (the simulator detaches some during its timeline), so ebs-volume-unattached has nothing to find"
  else
    wait_for "the unattached volumes (now $UNATTACHED) are exactly the volumes with an open finding" 30 same_set ebs-volume-unattached "$UNATTACHED_SQL"
  fi
  if [ "$UNASSOCIATED" = "0" ]; then
    note "no Elastic IP is unassociated yet, so eip-unassociated has nothing to find"
  else
    wait_for "the unassociated Elastic IPs (now $UNASSOCIATED) are exactly the addresses with an open finding" 30 same_set eip-unassociated "$UNASSOCIATED_SQL"
  fi
fi

# One finding from start to finish, by events about two made-up buckets.
# The simulator does not list them, so a scan that may delete (SCAN_DELETE_MODE=slice,
# or a scan with no denied slice) and that starts during these few seconds
# would sweep them and fail the checks below. The wait before the scan
# section keeps the next scheduled scan at least 45 seconds away.
PUBLIC_BUCKET="verify-public-$RUN"
BLOCKED_BUCKET="verify-blocked-$RUN"
# bucket_event eventId type version name restrictPublicBuckets(true|false)
bucket_event() {
  local resource="" policy block
  policy='{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"PublicRead\",\"Effect\":\"Allow\",\"Principal\":\"*\",\"Action\":\"s3:GetObject\",\"Resource\":\"arn:aws:s3:::'"$4"'/*\"}]}'
  block='null'
  [ "$5" = "true" ] && block='{"BlockPublicAcls":true,"IgnorePublicAcls":true,"BlockPublicPolicy":true,"RestrictPublicBuckets":true}'
  if [ "$2" = "resource.updated" ]; then
    resource=",\"resource\":{\"arn\":\"arn:aws:s3:::$4\",\"id\":\"$4\",\"type\":\"s3:bucket\",\"region\":\"us-east-1\",\"accountId\":\"000000000000\",\"tags\":{},\"version\":$3,\"lastModified\":\"2026-01-01T00:00:00.000Z\",\"attributes\":{\"Name\":\"$4\",\"Policy\":\"$policy\",\"PublicAccessBlock\":$block}}"
  fi
  printf '{"eventId":"%s","type":"%s","occurredAt":"%s","arn":"arn:aws:s3:::%s","resourceType":"s3:bucket","region":"us-east-1","accountId":"000000000000","version":%s%s}' \
    "$1" "$2" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$4" "$3" "$resource"
}
# consumer_lines event bucket   how many lines the consumer logged for that event and bucket
consumer_lines() { consumer_logs | grep "\"event\":\"$1\"" | grep -c "\"arn\":\"arn:aws:s3:::$2\""; }
consumer_logged_once() { [ "$(consumer_lines "$1" "$2")" = "1" ]; }

PUBLIC_BODY="$(bucket_event "evt_verify_${RUN}_pub" resource.updated 1 "$PUBLIC_BUCKET" false)"
check "a made-up bucket with a public policy arrives by event: the receiver answers 202" status_is 202 "$(send_event "$PUBLIC_BODY")"
wait_for "the worker logs \"applied\" for it" 20 logged_outcome "evt_verify_${RUN}_pub" applied
wait_for "the consumer logs finding.opened for it" 20 consumer_logged_once finding.opened "$PUBLIC_BUCKET"
check "its twin with RestrictPublicBuckets on: the receiver answers 202" status_is 202 \
  "$(send_event "$(bucket_event "evt_verify_${RUN}_blk" resource.updated 1 "$BLOCKED_BUCKET" true)")"
wait_for "the worker logs \"applied\" for the twin" 20 logged_outcome "evt_verify_${RUN}_blk" applied
# The same delivery of the public bucket again must not open or publish anything more.
check "the public bucket's event again: the receiver answers 202" status_is 202 "$(send_event "$PUBLIC_BODY")"
wait_for "the worker logs \"ignored-duplicate\" for it" 20 logged_outcome "evt_verify_${RUN}_pub" ignored-duplicate
wait_for "the checks have run again and nothing is left unpublished" 20 findings_settled
check "the twin was stored and has no finding" sql_is "1|0" \
  "select (select count(*) from resources where arn = 'arn:aws:s3:::$BLOCKED_BUCKET' and deleted_at is null) || '|' ||
          (select count(*) from findings where resource_arn = 'arn:aws:s3:::$BLOCKED_BUCKET')"
check "the public bucket has exactly one finding, open" sql_is "1|open" \
  "select count(*) || '|' || min(status) from findings where resource_arn = 'arn:aws:s3:::$PUBLIC_BUCKET'"
# A finding that resolves because the resource was fixed must say what the
# check saw. The twin is opened to the world, then blocked again.
check "the twin without its block (version 2): the receiver answers 202" status_is 202 \
  "$(send_event "$(bucket_event "evt_verify_${RUN}_blk2" resource.updated 2 "$BLOCKED_BUCKET" false)")"
wait_for "the consumer logs finding.opened for the twin" 20 consumer_logged_once finding.opened "$BLOCKED_BUCKET"
check "the twin blocked again (version 3): the receiver answers 202" status_is 202 \
  "$(send_event "$(bucket_event "evt_verify_${RUN}_blk3" resource.updated 3 "$BLOCKED_BUCKET" true)")"
wait_for "the consumer logs finding.resolved for the twin" 20 consumer_logged_once finding.resolved "$BLOCKED_BUCKET"
# 32 is "the policy allows everyone, but RestrictPublicBuckets is on" (resolved-reasons.ts).
# resolved_by holds the oldest request the run answered. That is this
# event unless a scan ended in the same half second, so the column is only
# checked to be filled, and the event itself is looked for in the line's list.
check "the twin's finding is resolved with the check's reason (32) and a cause" \
  sql_is "resolved|32|true" \
  "select status || '|' || resolved_reason || '|' || (resolved_by ~ '^(event|scan):.') from findings where resource_arn = 'arn:aws:s3:::$BLOCKED_BUCKET'"
twin_resolved_line() {
  consumer_logs | grep '"event":"finding.resolved"' | grep "\"arn\":\"arn:aws:s3:::$BLOCKED_BUCKET\"" |
    grep '"reasonCode":32' | grep '"reason":"the policy allows everyone, but RestrictPublicBuckets is on"' |
    has "\"causes\":\[[^]]*\"event:evt_verify_${RUN}_blk3\""
}
check "the consumer's line has the number, its text and the event that led to it" twin_resolved_line
check "a delete event for the public bucket: the receiver answers 202" status_is 202 \
  "$(send_event "$(bucket_event "evt_verify_${RUN}_pubdel" resource.deleted 2 "$PUBLIC_BUCKET" false)")"
wait_for "the consumer logs finding.resolved for it" 20 consumer_logged_once finding.resolved "$PUBLIC_BUCKET"
check "the finding is resolved with reason 1 (resource deleted)" sql_is "resolved|1" \
  "select status || '|' || resolved_reason from findings where resource_arn = 'arn:aws:s3:::$PUBLIC_BUCKET'"
wait_for "nothing is left unpublished" 20 findings_settled
sleep 1   # time for a second copy of an event to show up, if there were one
check "the consumer logged finding.opened for that bucket once and finding.resolved once" status_is "1|1" \
  "$(consumer_lines finding.opened "$PUBLIC_BUCKET")|$(consumer_lines finding.resolved "$PUBLIC_BUCKET")"

# The readable copy of the logs that the reviewers are pointed at.
echo "Log file"
LOG_DIR_HOST="$(env_value LOG_DIR ./logs)"
LOG_FILE_HOST="$LOG_DIR_HOST/backend.log"
# file_line event arn   true when the file has a line with that event and ARN
file_line() { grep -F "  $1 " "$LOG_FILE_HOST" | has -F "  arn=$2"; }
check "$LOG_FILE_HOST has the end of the checked scan" has -E "  scan\.finished .*scanId=$SCAN_ID" "$LOG_FILE_HOST"
# The scan's last page job writes scan.finished. In the file the worker's line shows the kind of work,
# and it ends with where in the code it was logged: the TypeScript file, its line and the function.
check "a line names its job (jobId), the kind of work (scan-worker) and where it was logged (file, function)" \
  has -E "  scan-worker +scan\.finished .*scanId=$SCAN_ID .*jobId=page-.*  file=modules/scan/scan\.service\.ts:[0-9]+  function=ScanService\.finishIfDone$" "$LOG_FILE_HOST"
check "it has the ignored duplicate (written by the worker)" file_line event.ignored "arn:aws:s3:::$PUBLIC_BUCKET"
check "it has the deletion" file_line resource.deleted "arn:aws:s3:::$PUBLIC_BUCKET"
check "it has the resolved finding (written by findings-consumer)" file_line finding.resolved "arn:aws:s3:::$PUBLIC_BUCKET"
# One event followed by its id: received, applied with the data, the check it caused, the finding.
event_followed() {
  local lines
  lines="$(grep -F "evt_verify_${RUN}_pub" "$LOG_FILE_HOST" | grep -v -F "evt_verify_${RUN}_pubdel")"
  printf '%s\n' "$lines" | has -E "  webhook\.received .*  payload=\{\"resource\"" &&
    printf '%s\n' "$lines" | has -E "  event\.applied .*  checks=\[\"s3-bucket-public\"\].*  resource=\{\"attributes\"" &&
    printf '%s\n' "$lines" | has -E "  s3-bucket-public-worker .*  evaluation\.ran .*  tenantId=[^ ]" &&
    printf '%s\n' "$lines" | has -F "  finding.opened "
}
check "one event's id finds its delivery, its outcome with the data, its check and its finding" event_followed
# The file is kept across runs and this line names nothing of this run, so only lines written since it started count.
rejection_logged() { awk -v since="$STARTED_STAMP" '$1 " " $2 >= since' "$LOG_FILE_HOST" | has -E "  receiver  .*  webhook\.rejected "; }
check "it has the rejected delivery (written by the receiver)" rejection_logged

# --- The graph copy -------------------------------------------------------
echo "Graph (Neo4j)"
NEO4J_USER="$(env_value NEO4J_USER neo4j)"
NEO4J_PASSWORD="$(env_value NEO4J_PASSWORD neo4jneo4j)"
# cypher "query"   prints the rows of one query, without the header line
cypher() { docker compose exec -T neo4j cypher-shell -u "$NEO4J_USER" -p "$NEO4J_PASSWORD" --format plain "$1" | tail -n +2; }
cypher_is() { [ "$(cypher "$2")" = "$1" ]; }   # cypher_is expected "query"
graph_counts() { docker compose exec -T worker node dist/apps/cli.js graph:counts 2>&1; }
graph_equal() { graph_counts | has -x "equal"; }
wait_for "neo4j is healthy" 90 is_healthy neo4j
wait_for "graph:counts says the graph equals Postgres (resources, stand-in nodes, relationships, versions)" 60 graph_equal
GRAPH_LINE="$(graph_counts | grep '^neo4j')"
GRAPH_RESOURCES="$(printf '%s' "$GRAPH_LINE" | sed -n 's/.*resources=\([0-9][0-9]*\).*/\1/p')"
GRAPH_RELS="$(printf '%s' "$GRAPH_LINE" | sed -n 's/.*relationships=\([0-9][0-9]*\).*/\1/p')"
if [ "${GRAPH_RESOURCES:-0}" -gt 0 ] && [ "${GRAPH_RELS:-0}" -gt 0 ]; then
  pass "the graph is not empty: $GRAPH_RESOURCES resources, $GRAPH_RELS relationships"
else
  fail "the graph is not empty" "graph:counts printed: $GRAPH_LINE"
fi
check "the live made-up bucket is a node with the labels Resource and S3Bucket" cypher_is "1" \
  "MATCH (n:Resource:S3Bucket {arn: 'arn:aws:s3:::$BLOCKED_BUCKET'}) WHERE NOT n.stub RETURN count(n)"
check "the deleted made-up bucket is not in the graph" cypher_is "0" \
  "MATCH (n:Resource {arn: 'arn:aws:s3:::$PUBLIC_BUCKET'}) RETURN count(n)"
# As many IN_SUBNET relationships as Postgres has in-subnet rows that start at a live instance.
IN_SUBNET_ROWS="$(sql "select count(*) from resource_edges e join resources r on r.tenant_id = e.tenant_id and r.arn = e.src_arn where e.kind = 'in-subnet' and r.type = 'ec2:instance' and r.deleted_at is null")"
if [ "${IN_SUBNET_ROWS:-0}" -gt 0 ]; then
  check "the graph has the $IN_SUBNET_ROWS IN_SUBNET relationships from instances that Postgres has" cypher_is "$IN_SUBNET_ROWS" \
    "MATCH (:Ec2Instance)-[r:IN_SUBNET]->() RETURN count(r)"
else
  fail "Postgres has in-subnet relationships to compare" "found: ${IN_SUBNET_ROWS:-nothing}"
fi
check "the uniqueness constraint on (tenantId, arn) exists" cypher_is "1" \
  "SHOW CONSTRAINTS YIELD name WHERE name = 'resource_identity' RETURN count(*)"
check "no stand-in node carries a type label" cypher_is "0" \
  "MATCH (n:Resource {stub: true}) WHERE size(labels(n)) > 1 RETURN count(n)"
# The way back after a long Neo4j stop: empty the graph and copy everything again.
check "cli.js graph:rebuild empties the graph and queues every resource" \
  docker compose exec -T worker node dist/apps/cli.js graph:rebuild
wait_for "after the rebuild the graph equals Postgres again" 90 graph_equal

# --- Dead letters ---------------------------------------------------------
echo "Dead letters"
DEAD_EVENT="evt_verify_${RUN}_dead"
# Puts a job on the `events` queue that no try can process: its event is not
# an event. The receiver would refuse such a body, so it goes in directly.
add_broken_job() {
  docker compose exec -T worker node --input-type=module -e "
    import { loadConfig } from './dist/config/config.js';
    import { BullJobQueue } from './dist/platform/queue/bullmq.job-queue.js';
    import { RedisConnections } from './dist/platform/queue/redis.js';
    const config = loadConfig();
    const redis = new RedisConnections(config.redisUrl, { failFast: false });
    await new BullJobQueue(redis, config).add('events', 'event.received', {
      tenantId: config.tenantId,
      event: { eventId: '$DEAD_EVENT', broken: true },
      receivedAt: new Date().toISOString(),
    });
    redis.close();
  "
}
dead_rows() { sql "select count(*) from dead_letters where payload->'event'->>'eventId' = '$DEAD_EVENT'"; }
dead_rows_are() { [ "$(dead_rows)" = "$1" ]; }
cli() { docker compose exec -T worker node dist/apps/cli.js "$@" 2>&1; }
check "a job that cannot be processed is put on the events queue" add_broken_job
wait_for "it is stored in dead_letters" 20 dead_rows_are 1
DEAD_ID="$(sql "select id from dead_letters where payload->'event'->>'eventId' = '$DEAD_EVENT' order by id limit 1")"
check "the row has the queue, the error and the number of tries" sql_is "events|event.received|event job holds an invalid event|1" \
  "select queue || '|' || job_name || '|' || error || '|' || attempts from dead_letters where id = ${DEAD_ID:-0}"
dead_logged() { worker_logs | grep '"event":"job.dead"' | has "\"deadLetterId\":\"\\{0,1\\}${DEAD_ID:-none}\"\\{0,1\\}[,}]"; }
check "the worker logged job.dead for it" dead_logged
dead_listed() { cli dead:list | has -E "^${DEAD_ID:-none}  .*events/event\.received  tries=1  not requeued  "; }
check "cli.js dead:list shows it as not requeued" dead_listed
check "cli.js dead:requeue puts it back on its queue" cli dead:requeue "${DEAD_ID:-0}"
# The job is as broken as before, so it fails again and is kept a second time.
wait_for "the requeued job failed again and was stored again" 20 dead_rows_are 2
check "the first row is marked as requeued" sql_is "t" "select requeued_at is not null from dead_letters where id = ${DEAD_ID:-0}"

# --- Metrics --------------------------------------------------------------
echo "Metrics"
METRICS_FILE="$(mktemp)"
trap 'rm -f "$COMPOSE_LOG" "$METRICS_FILE"' EXIT
# metric prefix   the value of the first sample whose line starts with prefix
metric() { grep -F "$1" "$METRICS_FILE" | grep -v '^#' | head -1 | awk '{print $NF}'; }
# metric_sum prefix   the sum over every sample whose line starts with prefix
metric_sum() { grep -F "$1" "$METRICS_FILE" | grep -v '^#' | awk '{s += $NF} END {print s + 0}'; }
positive() { awk -v v="${1:-0}" 'BEGIN { exit !(v > 0) }'; }
# A plain number, so not empty and not the NaN a gauge shows when its source failed.
a_number() { [[ "$1" =~ ^[0-9]+(\.[0-9]+)?(e[-+]?[0-9]+)?$ ]]; }
worker_metrics() { docker compose exec -T worker wget -qO- localhost:3001/metrics >"$METRICS_FILE" 2>/dev/null; }
# gauge_equals_sql prefix query   scrapes again each time, so a change between the two reads only costs a retry
gauge_equals_sql() { worker_metrics && [ "$(metric "$1")" = "$(sql "$2")" ]; }
if curl -fsS "$RECEIVER_URL/metrics" >"$METRICS_FILE"; then
  pass "receiver answers GET /metrics"
  check "it counted accepted deliveries (dave_webhook_deliveries_total, status 202: $(metric 'dave_webhook_deliveries_total{status="202"'))" \
    positive "$(metric 'dave_webhook_deliveries_total{status="202"')"
  check "it counted the wrongly signed delivery (status 401)" positive "$(metric 'dave_webhook_deliveries_total{status="401"')"
else
  fail "receiver answers GET /metrics"
fi
if worker_metrics; then
  pass "worker answers GET /metrics on its internal port 3001"
  # Either label can be missing: a worker that has not ended a scan that way yet has no sample for it.
  SCANS_ENDED="$(( $(metric_sum 'dave_scans_total{status="complete"') + $(metric_sum 'dave_scans_total{status="partial"') ))"
  check "it counted scans that ended complete or partial ($SCANS_ENDED)" positive "$SCANS_ENDED"
  check "it reports the depth of the events queue" is_number "$(metric 'dave_queue_jobs{queue="events",state="waiting"')"
  check "it counted calls to the inventory API that succeeded" positive "$(metric 'dave_inventory_calls_total{operation="list",result="ok"')"
  check "it timed them (dave_inventory_call_duration_seconds)" positive "$(metric 'dave_inventory_call_duration_seconds_count{')"
  check "it counted the ignored duplicate event" positive "$(metric 'dave_events_total{outcome="ignored-duplicate"')"
  check "it counted the runs of the public-bucket check" positive "$(metric 'dave_evaluations_total{rule="s3-bucket-public"')"
  at_least_two() { awk -v v="${1:-0}" 'BEGIN { exit !(v >= 2) }'; }
  check "it counted both dead letters (dave_dead_letters_total)" at_least_two "$(metric 'dave_dead_letters_total{queue="events"')"
  check "the outbox lag is reported as a number (dave_outbox_oldest_unpublished_seconds)" a_number "$(metric 'dave_outbox_oldest_unpublished_seconds{')"
  wait_for "dave_open_findings for the admin-role check equals Postgres" 10 gauge_equals_sql \
    'dave_open_findings{rule="iam-role-admin"' "select count(*) from findings where status = 'open' and rule_id = 'iam-role-admin'"
  wait_for "dave_dead_letters_waiting equals Postgres" 10 gauge_equals_sql \
    'dave_dead_letters_waiting{' "select count(*) from dead_letters where requeued_at is null"
else
  fail "worker answers GET /metrics on its internal port 3001"
fi
if docker compose exec -T findings-consumer wget -qO- localhost:3001/metrics >"$METRICS_FILE" 2>/dev/null; then
  check "findings-consumer counted the finding events it received" positive "$(metric 'dave_finding_events_consumed_total{type="finding.opened"')"
else
  fail "findings-consumer answers GET /metrics on its internal port 3001"
fi

# --- Tracing --------------------------------------------------------------
# Off by default. This part restarts the backend with the `tracing` profile
# and an exporter endpoint, the two lines .env.example has commented out. The
# reset below starts the backend again from .env, without them.
echo "Tracing (the backend restarted with Jaeger)"
JAEGER_URL="http://localhost:$(env_value JAEGER_UI_PORT 16686)"
TRACED_BUCKET="verify-traced-$RUN"
TRACED_EVENT="evt_verify_${RUN}_traced"
tracing_up() { COMPOSE_PROFILES=tracing OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 docker compose up -d >"$COMPOSE_LOG" 2>&1; }
if tracing_up; then
  pass "docker compose up with the tracing profile"
  for service in receiver worker findings-consumer; do
    wait_for "$service is healthy" 60 is_healthy "$service"
  done
  wait_for "Jaeger answers" 60 curl -fsS "$JAEGER_URL/api/v3/services"
  check "a made-up public bucket arrives by event: the receiver answers 202" status_is 202 \
    "$(send_event "$(bucket_event "$TRACED_EVENT" resource.updated 1 "$TRACED_BUCKET" false)")"
  wait_for "the consumer logs finding.opened for it" 30 consumer_logged_once finding.opened "$TRACED_BUCKET"
  trace_id_of() { sed -n 's/.*"traceId":"\([0-9a-f]\{32\}\)".*/\1/p' | head -1; }
  TRACE_ID="$(receiver_logs | grep "\"eventId\":\"$TRACED_EVENT\"" | trace_id_of)"
  if [ -n "$TRACE_ID" ]; then
    pass "the receiver's log line for the delivery has a trace id ($TRACE_ID)"
    check "the worker's lines about that event have the same trace id" has -F "\"traceId\":\"$TRACE_ID\"" \
      <<<"$(worker_logs | grep "\"eventId\":\"$TRACED_EVENT\"")"
    check "so does the consumer's line about the finding" has -F "\"traceId\":\"$TRACE_ID\"" \
      <<<"$(consumer_logs | grep "arn:aws:s3:::$TRACED_BUCKET")"
    # Spans are sent in batches, up to 5 seconds after they end.
    trace_has() { curl -fsS "$JAEGER_URL/api/v3/traces/$TRACE_ID" | has -F "$1"; }
    wait_for "Jaeger has the consumer's span in that trace" 30 trace_has '"name":"job finding-events finding.opened"'
    for span in 'webhook POST /webhooks/inventory' 'job events event.received' 'job evaluate evaluate' 'job graph-sync model.changed'; do
      check "the trace has the span \"$span\"" trace_has "\"name\":\"$span\""
    done
    for service in receiver worker findings-consumer; do
      check "the trace has spans from $service" trace_has "{\"key\":\"service.name\",\"value\":{\"stringValue\":\"$service\"}}"
    done
  else
    fail "the receiver's log line for the delivery has a trace id" "no traceId in the receiver's line for $TRACED_EVENT"
  fi
else
  tail -20 "$COMPOSE_LOG"
  fail "docker compose up with the tracing profile" "see the output above"
fi

# --- Starting over --------------------------------------------------------
# Last, because it deletes what the checks above looked at.
echo "Reset"
reset_refused() {
  local out
  out="$(docker compose run --rm -T --no-deps worker node dist/apps/cli.js reset 2>&1)" && return 1
  printf '%s' "$out" | has -F "stop them first"
}
check "the reset command refuses while workers are running" reset_refused
check "the refused reset deleted nothing" sql_is "t" "select count(*) > 0 from resources where arn like '%verify-%'"
RESET_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RESET_STAMP="$(date -u '+%Y-%m-%d %H:%M:%S')"   # the log file's time format
check "scripts/reset.sh runs to the end" ./scripts/reset.sh
check "nothing from before the reset is left" sql_is "0|0" \
  "select (select count(*) from resources where arn like '%verify-%') || '|' || (select count(*) from scans where id = '$SCAN_ID')"
check "nothing from before the reset is left in the graph" cypher_is "0" \
  "MATCH (n:Resource) WHERE n.arn CONTAINS 'verify-' RETURN count(n)"
for service in inventory-sim receiver worker findings-consumer; do
  wait_for "$service is healthy again" 60 is_healthy "$service"
done
wait_for "a first scan ends on the empty database and stores resources" 60 sql_is "t" \
  "select exists (select 1 from scans where status <> 'running') and (select count(*) from resources) > 0"
# The file is kept across resets, so only a line written since this one counts.
reset_logged() { awk -v since="$RESET_STAMP" '$1 " " $2 >= since' "$LOG_FILE_HOST" | has -E "  cli  .*  system\.reset "; }
check "$LOG_FILE_HOST has this reset's system.reset line" reset_logged
# A fresh start asks for one scan, so none is skipped.
one_first_scan() {
  local lines
  lines="$(awk -v since="$RESET_STAMP" '$1 " " $2 >= since' "$LOG_FILE_HOST")"
  printf '%s\n' "$lines" | has -F "  scan.started " && ! printf '%s\n' "$lines" | has -F "  scan.skipped "
}
check "the fresh start asked for one scan: none was skipped" one_first_scan
# The reset started the backend from .env. Unless .env turns tracing on, it is off again.
if [ -z "$(env_value OTEL_EXPORTER_OTLP_ENDPOINT "")" ]; then
  # `env` must run and print the worker's variables; the endpoint is then absent or empty.
  tracing_off() {
    local vars
    vars="$(docker compose exec -T worker env)" || return 1
    printf '%s\n' "$vars" | has -E '^REDIS_URL=' && ! printf '%s\n' "$vars" | has -E '^OTEL_EXPORTER_OTLP_ENDPOINT=.+'
  }
  check "after the reset the worker runs without tracing, as .env says" tracing_off
  docker compose --profile tracing rm -sf jaeger >/dev/null 2>&1   # started by the tracing part above
fi
simulator_restarted() { docker compose logs --no-log-prefix --since "$RESET_AT" inventory-sim 2>/dev/null | has -F "Server listening"; }
check "the simulator started again, so its timeline replays" simulator_restarted

# --- Result -------------------------------------------------------------------
echo
if [ "$FAILED" -gt 0 ]; then
  echo "RESULT: FAILED ($FAILED failed, $PASSED passed)"
  exit 1
fi
echo "RESULT: PASSED ($PASSED checks)"
