---
name: verify
description: Checks the real system end to end by starting the compose stack and inspecting services, database and logs. Run before every commit in this repo, and whenever asked to verify that the backend works.
---

# Verify

Run the script from the repo root and report what it printed:

```bash
./scripts/verify.sh
```

It starts the stack with `docker compose up -d --build`, waits for the services, and checks the running system. It takes about two minutes once the images are there (108 seconds measured on 2026-12-30): the checks, a wait of up to 45 seconds for a scheduled scan that is about to start, 15 seconds for the graph to be rebuilt, 25 seconds for the restart with tracing, and 25 seconds for the reset at the end. It deletes the stored data when it ends. It needs `docker`, `curl` and `openssl`.

## Reading the result

| Exit code | Last line | Meaning |
|---|---|---|
| 0 | `RESULT: PASSED (n checks)` | Every check ran and passed |
| 1 | `RESULT: FAILED (...)` | At least one check failed. Each failure is a `FAIL` line with the reason under it |
| 2 | `CANNOT RUN: ...` | The checks could not run here, for example no Docker or no `.env`. Nothing was verified |

Rules:

- A line starting with `--` is a note: a check that had nothing to look at in this run. It is not counted as passed.
- Exit code 2 is not a pass. Say that verify could not run and why. Never report it as passed.
- On a failure, fix the cause and run it again. Do not loosen a check to get a pass.
- After a change to an existing migration file, run `docker compose down -v` first. The script empties the tables but does not rebuild them, so an old volume keeps the old columns.
- Unit and integration tests are separate: `cd backend && npm test && npm run lint`. Verify does not replace them and they do not replace verify.
- The end-to-end test is separate too: `cd backend && npm run test:e2e` (about 13 minutes, three workers, the simulator's whole timeline). Run it after changes to scans, events, findings or the queues, not before every commit.

## What it checks

| Part | Checks |
|---|---|
| The stack | `docker compose up` works; postgres, redis, inventory-sim, receiver, worker and findings-consumer are healthy (neo4j is waited for in the Graph part); `migrate` exited 0; the receiver answers `/healthz` |
| The scan | Waits until no scan is running, requests one with `cli.js scan`, and checks that scan: 34 slices, each with a final status; the scan's counts match its slices; `complete` only if every slice succeeded; every listed resource is stored; every live instance has its `in-subnet` relationship; each slice it read is recorded as last read by it; the worker log has `scan.started` and `scan.finished` and names each slice that could not be read |
| Rescans and deletions | `cli.js schedule` shows the repeating scan at the configured interval with its next run ahead; the checked scan records its delete mode; in `full` mode with an unread slice it deleted nothing, and both the scan row and the `scan.finished` line say why and name the slice. If the scan deleted something, its count equals the rows it marked and the `resource.deleted` lines it logged. Not checked here: abandoning a stuck scan and the sweep itself (the integration tests cover both), and whether this build registered the schedule (Redis keeps one from earlier runs) |
| Events | Sends signed deliveries for a made-up security group and checks the worker's logged outcome for each: one signed with the wrong secret gets 401 and never reaches the worker; version 5 is `applied` and stored; the same delivery again is `ignored-duplicate`; version 4 is `ignored-older`; a delete at version 6 is `deleted`, leaves a tombstone and a `resource.deleted` log line. An event without the resource, for a bucket the simulator does not have, is `refetch`, then `not-found` from the simulator's API, and leaves a tombstone. Every delivery the receiver logged as queued (the simulator's own included) has an outcome in the worker log |
| Findings | Waits until no check is waiting and no finding event is unpublished. Each of the five checks has an `evaluation.ran` line written since this run started. On the simulator's data: `orders-website-…` has an open finding; `orders-downloads-…` has the same public policy with `RestrictPublicBuckets` on and has none; a made-up bucket that is opened and then blocked again gets a finding that resolves with the check's reason number (32) and the id of the event that led to it, and the consumer's line has the number and its text; both admin roles have findings that name the attached or inline policy; at least one instance finding exists, one of them in a subnet tagged private and found through the main route table; the volumes and Elastic IPs with an open finding are exactly those that a SQL query over the stored attributes says are unattached or unassociated (a note instead when there are none). Then one finding end to end: a made-up public bucket sent by event opens one finding and the consumer logs `finding.opened` once; its twin with `RestrictPublicBuckets` gets none; the same event again adds nothing; a delete event resolves it with reason `resource deleted` and the consumer logs `finding.resolved` once; no outbox row is left unpublished. With `SCAN_DELETE_MODE=slice`, a scan that starts during these seconds would sweep the made-up buckets and fail this part; the script waits out a scan that is due within 45 seconds to avoid it. Not checked here: two runs of one check at once, a crash between commit and publish, and missing data (the integration tests cover these) |
| Log file | `logs/backend.log` has lines from the worker, the receiver and the findings consumer: the checked scan's end, the ignored duplicate, the deletion, the resolved finding and a rejected delivery. One event's id finds every step: the delivery with its payload, `event.applied` with the data, the check it caused and the finding. Slice lines carry a `jobId`. Not checked here: a folder that cannot be written (a unit test covers it) |
| Graph | Neo4j is healthy. `cli.js graph:counts` says the graph equals Postgres: the same number of resources, stand-in nodes and relationships, and the same sum of versions. The graph is not empty. The live made-up bucket is a node labelled `Resource` and `S3Bucket`; the deleted one is not in the graph. The graph has as many `IN_SUBNET` relationships from instances as Postgres has `in-subnet` rows. The uniqueness constraint exists and no stand-in node carries a type label. Then `cli.js graph:rebuild` empties the graph and the graph equals Postgres again within 90 seconds. Not checked here: stopping Neo4j while the rest runs (an integration test covers it with a failing graph, and it was done by hand on the real stack) |
| Dead letters | Puts a job on the `events` queue whose event is not an event (the receiver would refuse it, so it is added directly). It is stored in `dead_letters` with its queue, error and one try; the worker logs `job.dead`; `cli.js dead:list` shows it as not requeued; `cli.js dead:requeue` puts it back, it fails again and is stored a second time, and the first row is marked as requeued. Not checked here: a job that uses up several tries, and a dead letter delivered twice (the integration tests cover both) |
| Metrics | The receiver answers `GET /metrics` and has counted accepted deliveries and the wrongly signed one. The worker's `/metrics` (port 3001 inside the container) reports the depth of the `events` queue and has counted scans, successful and timed API calls, the ignored duplicate, the runs of the public-bucket check and both dead letters; `dave_open_findings` for the admin-role check and `dave_dead_letters_waiting` equal what Postgres says; the outbox lag is reported. The consumer has counted the finding events it received |
| Tracing | Restarts the backend with the `tracing` profile and `OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318` (off by default, and the checks above ran with it off). Sends one made-up public bucket by event. The receiver's, the worker's and the consumer's log lines about it carry one `traceId`. Jaeger's API returns that trace with the spans `webhook POST /webhooks/inventory`, `job events event.received`, `job evaluate evaluate`, `job graph-sync model.changed` and `job finding-events finding.opened`, from the three services. Needs the Jaeger image (pulled on first run) and port 16686. After the reset the worker runs without tracing again and the Jaeger container is removed, unless `.env` turns tracing on. Not checked here: which span is whose parent (an integration test covers it) |
| Reset | Runs last. `cli.js reset` refuses while workers are running and deletes nothing. `scripts/reset.sh` runs to the end; afterwards the made-up resources and the checked scan are gone from Postgres and from the graph, the four services are healthy, a first scan ends on the empty database, the log file has the `system.reset` line and the simulator has started again. So every verify run ends with fresh data and the simulator's timeline at its start |

## Proving it can fail

When you add checks, break the thing they cover once, see `RESULT: FAILED`, and undo the break.
