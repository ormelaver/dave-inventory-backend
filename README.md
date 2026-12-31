# Inventory backend for the dave.io home assignment

A backend that keeps a current picture of an AWS account and raises findings on it. It scans the account through the simulator's API, applies the change events the simulator sends, rescans every two minutes to repair what events missed, and checks the stored resources for five kinds of problems.

The brief is in [`docs/ASSIGNMENT.md`](docs/ASSIGNMENT.md). The design note, with the answers to the brief's questions and feedback on it, is [`docs/DESIGN.md`](docs/DESIGN.md).

| Check | A finding opens when |
|---|---|
| `s3-bucket-public` | A bucket policy allows anyone, with no condition that narrows who, and the bucket's `RestrictPublicBuckets` is off |
| `iam-role-admin` | A role has an attached or inline policy with `Allow`, action `*`, resource `*` and no condition. The policy's name is not looked at. The finding lists the instances and functions that use the role |
| `ec2-instance-public-subnet` | An instance is in a subnet whose route table (its own, or the VPC's main one) has a route to an internet gateway |
| `ebs-volume-unattached` | A volume is attached to nothing |
| `eip-unassociated` | An Elastic IP is associated with nothing |

A finding resolves when the problem is fixed or the resource is deleted. Each opening and resolving is published once to a queue, and `findings-consumer` logs it.

## Run it

```bash
cp .env.example .env
docker compose up -d
```

You need Docker with Compose. The first start builds the backend image, which takes about a minute.

| Service | What it does |
|---|---|
| `inventory-sim` | The simulated AWS account (from the handout, unchanged) |
| `receiver` | The webhook on port 3000: checks the signature, queues the event, answers 202 |
| `worker` | Scans, applies events, fetches single resources, runs the checks |
| `findings-consumer` | Logs every `finding.opened` and `finding.resolved` |
| `migrate` | Creates the tables, empties the log file if it is over 20 MB, then exits |
| `postgres`, `redis` | The database and the queue |
| `neo4j` | A copy of the model as a graph, for browsing and path queries. No decision reads it |
| `jaeger` | A trace viewer. Optional: it starts only if you turn tracing on (see [Traces](#traces)) |

The first scan starts by itself when the worker is up and takes about 5 seconds on the default settings. After that a scan runs every 120 seconds. To ask for one now:

```bash
docker compose exec worker node dist/apps/cli.js scan
```

To run several workers: `docker compose up -d --scale worker=3`.

## How it works

Four processes run from one image: `receiver`, `worker`, `findings-consumer`, and `migrate`, which creates the tables and exits.

```mermaid
flowchart LR
  SIM["inventory-sim<br/>plays the AWS account"]
  RCV["receiver<br/>port 3000"]
  Q[["Redis<br/>7 BullMQ queues"]]
  W["worker, one or more<br/>scans · events · checks · relay"]
  PG[("Postgres<br/>the source of truth")]
  CON["findings-consumer<br/>logs each finding event"]
  NEO[("Neo4j<br/>a copy for browsing")]

  SIM -- "signed webhook" --> RCV
  RCV -- "event job" --> Q
  Q -- "jobs" --> W
  W -- "new jobs" --> Q
  W -- "list a page, fetch one<br/>8 calls a second at most" --> SIM
  W <-- "read and write" --> PG
  Q -- "finding events" --> CON
  W -- "copy" --> NEO
```

The same system in the order things happen. Each column is a process or a store, and each arrow is one step.

```mermaid
sequenceDiagram
  participant SIM as inventory-sim<br/>(the AWS account)
  participant RCV as receiver
  participant Q as Redis<br/>(BullMQ queues)
  participant W as worker<br/>(one or more)
  participant PG as Postgres<br/>(source of truth)
  participant CON as findings-consumer
  participant NEO as Neo4j<br/>(a copy)

  Note over SIM,NEO: 1. A scan: when the first worker starts, then every 120 s
  Q->>W: scan.start (queue scan-control)
  W->>PG: create the scan row and one row per slice (34)
  W->>Q: one list-page job per slice (queue inventory-api, 8 jobs a second)
  loop every page of every slice
    Q->>W: list-page
    W->>SIM: GET /v1/resources?type, region, cursor
    SIM-->>W: up to 100 resources and the next cursor, or 403, 429, 5xx
    W->>PG: store each resource if its version is newer (one transaction a page)
    W->>Q: list-page for the next cursor, if there is one
    W->>PG: no next cursor, a 403 or the last failed try: the slice is succeeded, denied or failed
  end
  W->>PG: last slice ended: scan is complete or partial, delete what it may, ask for every check

  Note over SIM,NEO: 2. An event
  SIM->>RCV: POST /webhooks/inventory, signed
  RCV->>Q: verify, validate, add a job (queue events)
  RCV-->>SIM: 202
  Q->>W: the event
  W->>PG: lock the ARN and compare versions: apply, merge, ignore as duplicate or older
  opt the event does not carry the resource, or a version was skipped
    W->>Q: fetch-resource job (queue inventory-api)
    Q->>W: fetch-resource
    W->>SIM: GET /v1/resources/{arn}
    SIM-->>W: the resource, or 404, 403
    W->>PG: apply what came back
  end
  Note over W,PG: In the same transaction as a change:<br/>a pending_checks row for each check that reads this type,<br/>and an outbox row for the graph copy

  Note over SIM,NEO: 3. A check
  loop the relay, every 500 ms
    W->>PG: which checks have requests waiting in pending_checks?
    W->>Q: one evaluate job per check (not added again while one waits or runs)
  end
  Q->>W: evaluate
  W->>PG: read the model, run the check, compare with the open findings
  W->>PG: one transaction: open and resolve findings, an outbox row for each, delete the requests answered

  Note over SIM,NEO: 4. Publishing
  W->>PG: the relay reads unpublished outbox rows, in order
  W->>Q: finding.opened or finding.resolved (queue finding-events), and graph-sync jobs
  Q->>CON: the finding event
  Note over CON: logs it
  Q->>W: graph-sync
  W->>PG: read the current rows of the changed resources
  W->>NEO: write nodes and relationships

  Note over Q,PG: A job whose last try fails goes to the dead-letter queue,<br/>and a worker stores it in the dead_letters table (bonus)
```

Three ideas carry the design:

| Idea | The problem it solves |
|---|---|
| One write path that compares versions (`InventoryWriter.apply`) | An event or a scan page that arrives twice, late or out of order |
| Every scan records what it could not read | "Not listed" does not always mean "deleted" |
| A finding and its event are written in one transaction (the outbox) | An event that is lost, or one sent for a finding that was rolled back |

The reasons behind each choice are in the [design note](docs/DESIGN.md).

## See what it did

### The log file

Everything the system does is written to **`logs/backend.log`**, one readable line each, from all services. Open it, or search it:

```bash
grep ' scan\.' logs/backend.log               # each scan: start, end, what it could not read
grep ' event\.' logs/backend.log              # each event: applied, merged, refetched, ignored, and what it changed
grep ' resource\.deleted ' logs/backend.log   # each deletion and why
grep ' finding\.' logs/backend.log            # each finding opened or resolved
tail -f logs/backend.log                      # follow live
```

A line looks like this:

```
2026-12-30 15:25:47  INFO   findings-consumer                  finding.resolved      finding resolved: s3-bucket-public (resource deleted)  tenantId=default  ruleId=s3-bucket-public  arn=arn:aws:s3:::…
```

What the brief asks to see, and the lines that show it:

| The brief asks for | Lines |
|---|---|
| Each scan: start, end, what it couldn't read | `scan.started`, `scan.slice.denied`, `scan.slice.failed`, `scan.finished` (status, counts, the slices it could not read, and why it deleted nothing if so). Rare: `scan.skipped` (another scan was still running), `scan.abandoned` (a scan did not end within `SCAN_TIMEOUT_SECONDS`). A slice read in full has no line at the default level: `scan.finished` has the counts, and the `scan_slices` table has each slice |
| Each event received, and what became of it | `webhook.received` or `webhook.rejected`, then one of `event.applied`, `event.merged`, `event.refetch`, `event.ignored` (with `outcome=ignored-duplicate`, `ignored-older` or `ignored-before-absence`). A fetch adds `refetch.result`. `webhook.received` has what the event carried (`payload`). If the stored resource changed, the line that says so has each changed field before and after (`changed`), the whole resource as stored now (`resource`) and the checks it asked for (`checks`) |
| Each deletion and why | `resource.deleted` with `reason=event`, `reason=scan` or `reason=fetch-404` |
| Each finding opened or resolved | `finding.opened`, `finding.resolved`, written by `findings-consumer` |

To follow one event to its end, search for its id. This one, about three minutes after the simulator starts, gives a role an admin policy:

```bash
grep evt_fb9de3bc9daa6ca18a50 logs/backend.log
```

That id is the same on every run of the handout's settings. On other settings, take any `eventId` from a `webhook.received` line.

That gives the delivery, what became of it and what it changed, the check that ran because of it (`causes`) and the finding that opened. A scan's id does the same for a scan. `findingId` is the same on a finding's `finding.opened` and `finding.resolved`.

An event runs only the checks that read its resource type, a moment after its change is stored. No check reads security groups, so an event about a security group has `checks=[]` and no check runs. After every scan all five run.

Notes on the file:

- `eventType` is the simulator's name for its event, for example `resource.updated`. The fourth column is the backend's name for what happened, for example `event.applied`.
- The third column says who wrote the line: `receiver`, `worker`, `findings-consumer`, `migrate` or `cli`. A worker's line about a scan, an event or a check shows that there: `scan-worker`, `event-worker`, or the check's name, for example `s3-bucket-public-worker`. That is still the one `worker` container, which does all of it side by side.
- A resource that a scan stores for the first time is not logged at the default level, because the first scan would write about 2,100 such lines. `LOG_LEVEL=debug` shows them. A change (`scan.found-change`) or a deletion (`resource.deleted`) that a scan finds is always logged.
- To write it to another folder, set `LOG_DIR` in `.env` and run `docker compose up -d` again.
- On Linux the containers write as user id 1000. If your user has another id, run `chmod 777 logs` before starting. If the file cannot be written the system still runs, and logs one `log-file.unavailable` warning.
- A line written while a job runs carries that job's `jobId`, and `attempt` from the second try on. To follow a failure, search for its `jobId`: each `job.retrying` is followed by another one, by `job.retried` (the job then ran to its end) or by `job.failed` (it will not be tried again). These lines also say what the job was about: `scanId`, `eventId`, `ruleId` or `arn`, and for one page of a scan its `type`, `region` and `page`. Ids of page and fetch jobs (`page-…`, `fetch-…`) name one page or one fetch. Other ids can come back: `evaluate-…` is the same for every run of a check, and plain numbers are counted per queue. For those, look at the time and the `queue` too.
- A resolved finding says why, as a number: `findings.resolved_reason` in the database and `reasonCode` on the `finding.resolved` line, which also has the text (`reason`) and the ids the check saw (`seen`, for example `{"instanceId":"i-0abc"}`). The numbers are listed under "The database" below. `causes` on the same line names the events or scans that led to it. The table has the oldest of them as `resolved_by`, and `opened_by` for what opened the finding.
- One run of a check has its own `evaluationId`. It is on the run's `evaluation.ran` line and on every `finding.opened` and `finding.resolved` that run caused. `causes` on the same lines says what asked for the run: `event:<eventId>` or `scan:<scanId>`.
- A line about one resource has its `arn` and `resourceType`. A line about a slice of a scan has `type` and `region`.
- Every line the backend's code writes ends with where in the code it was logged: `file` (a path under `backend/src`, with the line) and `function`, for example `file=modules/scan/scan.service.ts:458  function=ScanService.finishIfDone`. A line logged from a callback without a name has `file` only.
- `tenantId` is the customer account a line is about. This setup has one, so it is always the `TENANT_ID` from `.env` (`default`).
- The same lines are on stdout as JSON: `docker compose logs worker`. An error's stack trace (`stack`) is only there, because it is many lines long.
- The file is capped at 20 MB. It grows by a few megabytes a day. On each `docker compose up`, `migrate` looks at its size before the worker starts; if it is over 20 MB the file is emptied, and its first line is then `log-file.emptied` with the size it had. Nothing is copied aside, so save the file first if you need the old lines. A stack that runs for weeks without a `docker compose up` is not checked in between.

### Sending the logs to your own log system

Nothing in the backend needs to change. Every service also writes each line to stdout as one JSON object, and Docker can pass a container's stdout on. Put this in a file named `docker-compose.override.yml` next to `docker-compose.yml` (compose reads it by itself) and run `docker compose up -d`:

```yaml
x-logging: &logging
  driver: gelf # or fluentd, syslog, awslogs, gcplogs, splunk
  options:
    gelf-address: udp://your-collector:12201

services:
  receiver:
    logging: *logging
  worker:
    logging: *logging
  findings-consumer:
    logging: *logging
```

- Each driver has its own options: see [Docker's logging drivers](https://docs.docker.com/engine/logging/configure/).
- The JSON log line arrives as the message text (`short_message` in GELF). Docker adds the container's name and image.
- The Docker daemon connects to the address, not a container, so the name of a compose service does not work there. For a collector on your own machine use `host.docker.internal`.
- `logs/backend.log` and `docker compose logs` keep working.
- A collector that reads container output by itself (Vector, Promtail, the Datadog agent) needs no override.

Tried with the `gelf` driver and a UDP listener on the same machine (macOS). The other drivers were not tried.

### The database

```bash
docker compose exec postgres psql -U dave -d dave
```

```sql
-- Scans: did every part succeed, and what was deleted
select started_at, trigger, status, slices_succeeded, slices_denied, slices_failed,
       resources_seen, deletions, deletions_note
from scans order by started_at desc limit 5;

-- The slices of the last scan (a slice is one type in one region)
select type, region, status, pages, resources, attempts, error
from scan_slices
where scan_id = (select id from scans order by started_at desc limit 1)
order by status, type, region;

-- The model: live and deleted resources per type
select type, count(*) filter (where deleted_at is null) as live,
       count(*) filter (where deleted_at is not null) as deleted
from resources group by type order by type;

-- Deleted resources and why (the rows are kept)
select arn, version, deleted_reason, deleted_by, deleted_at
from resources where deleted_at is not null order by deleted_at desc;

-- Relationships
select kind, count(*) from resource_edges group by kind order by kind;

-- Findings
select rule_id, status, count(*) from findings group by 1, 2 order by 1, 2;
select rule_id, resource_arn, opened_at, details
from findings where status = 'open' and rule_id <> 'ec2-instance-public-subnet';

-- Resolved findings: when, why (a number, see below), and the event or scan behind each step
select rule_id, resource_arn, opened_at, opened_by, resolved_at, resolved_reason, resolved_by
from findings where status = 'resolved' order by resolved_at desc;
```

`resolved_reason` is a number. The list is in `backend/src/modules/findings/resolved-reasons.ts`:

| Number | Meaning |
|---|---|
| 1 | The resource was deleted |
| 2 | No longer a violation, and the check gave no reason. None of the five checks does this |
| 10 | The volume is attached |
| 20 | The Elastic IP is associated |
| 30 | The bucket has no policy |
| 31 | No statement of the bucket policy allows everyone |
| 32 | The policy allows everyone, but `RestrictPublicBuckets` is on |
| 40 | The role has no policies |
| 41 | None of the role's policies grants admin access |
| 50 | The instance is terminated or shutting down |
| 51 | The subnet's route table has no default route to an internet gateway attached to its VPC |

`opened_by` and `resolved_by` are `event:<eventId>`, the id of the webhook's event, or `scan:<scanId>`. One run of a check can answer several requests; the column has the oldest, and the log line has the first 20 (`causes`).

On the handout's default settings there are 34 slices and about 2,100 resources. One slice is denied in most scans, which makes those scans `partial`. In test runs `ec2:volume` in us-east-1 was denied for about the first five minutes after the simulator started, nothing for the next five, and `ec2:address` in us-east-1 from the end of its timeline on.

### The graph

The worker copies every change of the model from Postgres to Neo4j, a second or two behind. Open http://localhost:7474 (user `neo4j`, password `neo4jneo4j`), or:

```bash
docker compose exec neo4j cypher-shell -u neo4j -p neo4jneo4j
```

Every resource is a node labelled `Resource` and with its type, for example `Ec2Instance`. Its nested attributes are one JSON string, `attributes_json`. A relationship to a resource the model does not hold ends at a node with `stub: true`. On the handout's settings those are the us-east-1 volumes during about the first five minutes, while that slice is denied; after that there are none.

```cypher
// What is in the graph
MATCH (n:Resource) WHERE NOT n.stub RETURN n.type AS type, count(*) AS resources ORDER BY resources DESC;

// From a role with AdministratorAccess to the instances and functions that run with it
MATCH (r:IamRole)-[:HAS_POLICY]->(p) WHERE p.arn ENDS WITH '/AdministratorAccess'
OPTIONAL MATCH (user:Resource)-[:RUNS_AS|USES_INSTANCE_PROFILE|HAS_ROLE*1..2]->(r)
WHERE user:Ec2Instance OR user:LambdaFunction
RETURN r.arn AS role, collect(coalesce(user.name, user.id)) AS usedBy;

// Instances whose subnet has a route to an internet gateway
MATCH (i:Ec2Instance)-[:IN_SUBNET]->(s)<-[:ASSOCIATED_WITH]-(:Ec2RouteTable)-[:ROUTES_TO]->(g:Ec2InternetGateway)
RETURN i.id AS instance, i.name AS name, s.id AS subnet, g.id AS gateway LIMIT 20;

// What each VPC holds
MATCH (v:Ec2Vpc)<-[:IN_VPC]-(n) WITH v, n.type AS type, count(*) AS n ORDER BY n DESC
RETURN v.id AS vpc, collect(type + ' ' + toString(n)) AS holds LIMIT 10;

// Resources something points at that the model does not hold
MATCH (n:Resource {stub: true})<-[r]-(m) RETURN n.arn AS missing, type(r) AS relationship, m.id AS from LIMIT 20;
```

To compare the graph with Postgres, and to build it again from nothing:

```bash
docker compose exec worker node dist/apps/cli.js graph:counts    # prints both sides, then "equal" or "different"
docker compose exec worker node dist/apps/cli.js graph:rebuild   # empties the graph and copies every resource again
```

Postgres is the source of truth and no decision reads the graph. If Neo4j is stopped, scans, events and findings go on as before. Changes made meanwhile are retried for about four minutes (2, 4, 8 ... 128 seconds apart). After a longer stop each of those jobs is kept as a dead letter (see below), and the graph stays behind until you run `graph:rebuild`.

The third query follows explicit route table associations only. The `ec2-instance-public-subnet` check also follows a VPC's main route table, which is not a relationship in the graph.

### Jobs that failed for good

A job that fails on its last try is not thrown away. The worker stores it in the `dead_letters` table with its payload, its queue, the error and the number of tries, and logs one `job.dead` line. This covers the queues whose jobs carry data: `events`, `inventory-api`, `graph-sync` and `finding-events`.

```bash
docker compose exec worker node dist/apps/cli.js dead:list          # the newest 50
docker compose exec worker node dist/apps/cli.js dead:requeue 3     # put number 3 back on its queue
```

The model does not depend on this. The next scan repairs whatever a dead event or fetch missed. The table is there so a person can see what failed and why, and run it again after fixing the cause.

### Metrics

Each backend process serves Prometheus metrics next to its health check.

```bash
curl -s localhost:3000/metrics | grep '^dave_'                                           # receiver
docker compose exec worker wget -qO- localhost:3001/metrics | grep '^dave_'              # worker
docker compose exec findings-consumer wget -qO- localhost:3001/metrics | grep '^dave_'   # consumer
```

| Metric | What it tells you |
|---|---|
| `dave_scans_total{status}`, `dave_scan_duration_seconds` | Scans that ended, as `complete`, `partial` or `abandoned`, and how long they took. `dave_scans_skipped_total` counts requests that found a scan already running |
| `dave_scan_slices_total{status}` | Slices read in full, denied, or failed |
| `dave_inventory_calls_total{operation,result}`, `dave_inventory_call_duration_seconds` | Calls to the simulator's API: `ok`, `denied`, `not-found`, `rate-limited`, `failed` |
| `dave_inventory_rate_limit_wait_seconds_total` | Seconds the workers were told to wait by a 429 |
| `dave_webhook_deliveries_total{status}` | Deliveries by the HTTP status the receiver answered |
| `dave_events_total{outcome}`, `dave_refetches_total{outcome}` | What happened to each event and each fetch: applied, ignored as a duplicate or as older, and so on |
| `dave_resources_deleted_total{reason}`, `dave_resources{state}` | Resources marked as gone, by what said so (`event`, `fetch-404`, `scan`), and how many are stored now, `live` and `deleted` |
| `dave_evaluations_total{rule}`, `dave_evaluation_duration_seconds{rule}`, `dave_findings_changed_total{rule,change}` | Check runs, their time, and the findings they opened and resolved |
| `dave_open_findings{rule}`, `dave_pending_checks` | Open findings right now, and requests for a check that no run has answered yet. Both read from Postgres |
| `dave_finding_events_consumed_total{type}` | Finding events the consumer received. Its only own metric |
| `dave_queue_jobs{queue,state}`, `dave_queue_oldest_waiting_seconds{queue}` | Queue depth, and how long the oldest waiting job has waited |
| `dave_outbox_unpublished`, `dave_outbox_oldest_unpublished_seconds`, `dave_relay_errors_total` | The outbox lag: rows written but not yet on a queue. And the relay passes that failed |
| `dave_graph_resources_copied_total{change}` | Resources written to and removed from the graph |
| `dave_job_failures_total{queue,final}`, `dave_dead_letters_total{queue}`, `dave_dead_letters_waiting` | Failed tries, jobs that failed for good, and dead letters nobody requeued |
| `dave_last_scan_age_seconds{status}` | Seconds since the last scan ended. The first thing to alert on |

Each counter is updated by the code that does the work, with a call such as `metrics.scanEnded(status, durationMs)`. The log is not involved: a log line can be added, renamed or removed without changing a number, and the log level changes nothing here. Counters belong to one process and start at 0 when it restarts. With several workers each one has its own `/metrics`, and Prometheus adds them up. The gauges come from Postgres and Redis, only the worker serves them, and they are the same on every worker. No Prometheus server is in the compose file.

### Traces

Tracing is off by default. To turn it on, uncomment the last two lines of `.env`:

```bash
COMPOSE_PROFILES=tracing
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318
```

Run `docker compose up -d` and open <http://localhost:16686>. Pick the service `receiver` and press Find Traces.

One trace follows one piece of news through the three processes: the webhook request (`receiver`), the event job, the check that ran because of it and the copy to the graph (`worker`), and the finding event (`findings-consumer`). A scan is one trace too, from `scan.start` through every page it read to the checks at its end. With tracing on, every log line written inside a trace carries its `traceId`, so you can go from a line in `backend.log` to the trace and back.

Jaeger keeps traces in memory, and they are gone when it restarts. To send traces somewhere else, set `OTEL_EXPORTER_OTLP_ENDPOINT` to any OTLP/HTTP collector and leave `COMPOSE_PROFILES` out.

### One command that checks it all

```bash
./scripts/verify.sh
```

It starts the stack, asks for a scan and checks the database and the logs. Then it sends its own signed events: a valid one, the same one again, an older version, a delete, and one signed with the wrong secret. It also opens and resolves a finding on a made-up bucket, compares the graph with Postgres, makes a job fail for good and requeues it, reads the metrics, restarts the backend with tracing on and looks for one event's trace in Jaeger, and ends with a reset. It takes about two minutes (longer the first time, when the Jaeger image is pulled) and ends with `RESULT: PASSED` or a list of what failed. It needs `curl` and `openssl`. It deletes the stored data when it ends.

Some checks under "Findings" read the handout's simulator data: the buckets `orders-website-…` and `orders-downloads-…`, the roles `orders-ops-automation` and `orders-legacy-batch`, and an instance in a subnet tagged private. With other simulator settings those can fail without the backend being wrong. The checks on events, the finding life cycle, the graph, dead letters, metrics and tracing use resources the script makes up itself.

## Start over

```bash
./scripts/reset.sh
```

This deletes everything the backend stored (the graph in Neo4j, the Redis queues and the Postgres tables), restarts the simulator so that its ten-minute timeline replays, and starts the backend again. They go together: a restarted simulator numbers its versions from 1, so data kept from an earlier run would look newer than everything it sends.

## Settings

All are optional and go in `.env`. Apply a change with `docker compose up -d`. These, and the handout's own lines in `.env.example`, are the settings compose passes to the containers; the other values in `backend/src/config/config.ts` keep their defaults.

| Setting | Default | Meaning |
|---|---|---|
| `RESCAN_INTERVAL_SECONDS` | 120 | Seconds between full scans |
| `SCAN_DELETE_MODE` | `full` | `full`: a scan deletes only if it read every slice (the brief's rule). `slice`: it deletes in each slice it read in full |
| `SCAN_TIMEOUT_SECONDS` | 300 | A scan still running after this long is given up, and deletes nothing |
| `INVENTORY_RATE_PER_SECOND` | 8 | Simulator calls per second, shared by all workers |
| `LOG_DIR` | `./logs` | The folder for `backend.log` |
| `TENANT_ID` | `default` | The one tenant every row and job is stored under |
| `LOG_LEVEL` | `info` | `debug` adds a line for each check that had nothing to do, each call to the simulator's API, each resource a scan stores for the first time, each slice read in full, each outbox row published and each copy to the graph, and NestJS's own lines |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | empty | Where traces are sent. Empty means tracing is off |
| `COMPOSE_PROFILES` | empty | `tracing` also starts Jaeger, on port 16686 (`JAEGER_UI_PORT` changes it) |

**About `SCAN_DELETE_MODE`.** On the handout's settings one slice is denied in most scans. Under the brief's rule such a scan may not delete anything, so a resource that disappears without a delete event stays in the model. `scan.finished` says so each time. `slice` mode removes such resources, and is safe because a resource can only be listed by its own slice.

## Extending it

**A new kind of problem.** Two places, and an optional third:

1. Write `backend/src/modules/findings/rules/<name>.ts`. It exports a `FindingRule`: an `id`, the type it reports on (`subject`), the types it reads (`dependsOn`), and `evaluate(model)`, which returns `violations`, `unknown` (resources it could not decide) and `fine` (resources that are fine, and why). `ebs-volume-unattached.ts` is the shortest example, 33 lines.
2. Add it to the list in `rules/index.ts`.
3. Optional: a number in `backend/src/modules/findings/resolved-reasons.ts` for each reason the check gives in `fine`. A resolved finding then says why it resolved. Without it the reason is 2, "no longer a violation".

The engine, the triggers after scans and events, the publishing and the logs read that list. Add a unit test next to `backend/test/unit/rules.test.ts`.

**A new resource type.** Two places:

1. Write `backend/src/modules/resource-types/<name>.ts`. It exports a `ResourceTypeDef`: the type name, `regional` or `global`, how to build its ARN, and how to read its relationships from its attributes. `ec2-address.ts` is 11 lines.
2. Add it to the list in `resource-types/index.ts`.

Scans list it, events and fetches store it, and the graph gets a label for it. The tests and `scripts/verify.sh` that count slices expect 34 (10 regional types in 3 regions, 4 global), so a new type changes that number there. A new kind of relationship is also one more name in the `EdgeKind` list in `resource-type.ts`. A type that is not registered is still stored when an event mentions it, without relationships, and a `resource.type-unknown` warning is logged.

**A new event type.** One line in `SUPPORTED_EVENTS` in `backend/src/modules/events/event-types.ts`, saying what the event carries: the whole resource, nothing, a deletion, or a change with a merge function. Without that line the event still works: if it carries a whole resource that is used, otherwise the resource is fetched.

## Known limits

- **The log holds resource data.** The lines about events, fetches and changes found by a scan contain whole resources. On a real account some fields can hold secrets, such as a Lambda's environment variables. Those would have to be masked first.
- **A check answers only for resources the model holds.** For a slice no scan was ever allowed to read, a check says nothing about what is inside, not even "unknown". The `scan.slice.denied` line names the slice.
- **In the default mode, silent deletions can stay.** See `SCAN_DELETE_MODE` above.
- **A change inside a denied slice cannot be read.** The event says a newer version exists, the fetch gets 403, and the stored row stays as it was until a scan can read that slice. The log says so (`refetch.result` with `outcome=denied`).
- **A database outage in the middle of a scan can stall scanning for up to six minutes.** If Postgres is down when a page's last try fails, the slice cannot be marked failed and the scan never ends by itself. It is marked `abandoned` at the first schedule tick after 300 seconds (360 seconds with the default interval), deletes nothing, and the next scan starts.
- **Events can be lost when Redis is down.** The receiver answers 503 and the simulator retries for about 31 seconds, then drops the event. The next scan repairs the model. A Redis crash can also lose up to a second of accepted events.
- **Finding events are delivered at least once.** A repeat is dropped for 24 hours by job id. Each event carries `outboxId` so a consumer can drop a later repeat. After a consumer crash two events can arrive out of order.
- **Each check run reads every resource of its types.** Fine for 2,100 resources; the design note says what would change for a large account.
- **What the checks do not model:** bucket ACLs and account-level Block Public Access; `Deny` statements in a bucket policy; several narrower IAM permissions that together amount to admin; security groups and public IPs of instances.
- **The graph can fall behind** if Neo4j is stopped for more than about four minutes. `graph:counts` shows it and `graph:rebuild` repairs it.
- **The graph copy needs Neo4j 5.26 or later.** It passes labels and relationship types as values, which 5.25 refuses (tried). 5.26 is the last release of the 5 line, so a fresh pull of the handout's `neo4j:5-community` gets it. If Docker reuses an older image it already had, every `graph-sync` job fails with a syntax error; `docker compose pull neo4j`, then `docker compose up -d` and `cli.js graph:rebuild`, fix it. Nothing else depends on the graph.
- **A dead letter can miss the table.** It waits in Redis until a worker can store it. If Postgres stays down for more than about four minutes, the job that stores it runs out of tries too. It is then only in the `dead-letter` queue's failed list in Redis (the last 5,000 are kept) and in the `job.failed` log line.
- **The receiver's `/metrics` is on the webhook's port, without a login.** It shows counts of deliveries and the Node version, and costs no database or Redis work. In production it would be on an internal port.
- **A trace stops where work is merged.** Ten events that ask for the same check cause one run, and that run belongs to the trace of the oldest request. The other nine traces end at their event job.
- **Nothing is ever cleaned up:** deleted resources stay as rows and published outbox rows stay. The log file is the exception: it is emptied at start-up once it is over 20 MB.
- **One tenant.** Every table and job carries a tenant id, but only the one from `TENANT_ID` is ever scanned.

## Tests

Needs Node 24 and Docker.

```bash
cd backend
npm ci
npm run lint        # eslint and prettier
npm run typecheck
npm run test:unit   # no Docker needed
npm test            # unit and integration; starts a throwaway Postgres, Redis and Neo4j in Docker
npm run build       # tsc into dist/
npm run test:e2e    # the compose stack with three workers through the simulator's whole timeline, about 13 minutes
```

`npm run test:e2e` deletes what the stack has stored and leaves it running in `slice` mode. `docker compose up -d` puts it back.
