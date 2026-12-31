# Design note

How to run and check the system is in [`README.md`](../README.md). This note answers the seven questions in the brief, then gives feedback on the brief.

```
simulator ──webhook──► receiver ──► [events] ──► worker ──► Postgres (the truth)
    ▲                                             │  ▲
    └──── list a page / fetch one ◄── [inventory-api], 8 calls a second

Postgres pending_checks ──relay──► [evaluate] ──► worker (checks) ──► findings + outbox
Postgres outbox ──relay──┬──► [finding-events] ──► findings-consumer (logs)
                         └──► [graph-sync] ──► worker ──► Neo4j (a copy)
```

Four processes from one image: `migrate` (runs once), `receiver`, `worker` and `findings-consumer`. Names in square brackets are queues.

The README has the same picture step by step, under [How it works](../README.md#how-it-works).

## 1. The queue, and the guarantees the system relies on

BullMQ 6 on Redis 7, behind a small interface defined in this repo (`platform/queue/job-queue.ts`). Redis runs with append-only persistence and `noeviction`.

The system relies on **at-least-once delivery and nothing else**. No ordering, no exactly-once. Everything that needs more gets it from Postgres:

| Need | How it is met |
|---|---|
| A job that runs twice does no harm | Every write to the model compares versions under a lock on the ARN. The second run changes nothing |
| Jobs in any order | The same comparison. An older event is ignored, a newer one replaces |
| A finding event is published once | The finding and its event are written in one Postgres transaction (an outbox). A relay publishes the row with the row id as the job id, and BullMQ drops a repeat of an id it still holds (24 hours). The event carries that id, so a consumer can drop a later repeat itself |
| One check never runs twice at once | A Postgres advisory lock per tenant and check |
| One rate limit for all workers | Every simulator call is one job on one queue, and that queue has a limit of 8 jobs a second counted in Redis. A 429 pauses the queue for the `Retry-After` time and the job keeps its attempt |

The receiver answers 202 only after the job is in Redis, and 503 if Redis does not answer within 1.5 seconds, so the simulator retries.

What can be lost: Redis writes its log to disk once a second, so a crash can lose up to a second of accepted events. The next scan repairs the model, 120 seconds later at most. Findings cannot be lost this way, because their events wait in Postgres.

## 2. The storage model, and why it fits

Postgres is the only source of truth.

| Table | Holds |
|---|---|
| `resources` | One row per ARN: type, region, `version`, attributes and tags as JSON, and what is known about its deletion. Deleted rows are kept |
| `resource_edges` | Relationships, read from the attributes by one function per type (an instance's `SubnetId` becomes `in-subnet`) |
| `scans`, `scan_slices`, `slice_coverage` | Each scan, the status of each slice (one type in one region), and when each slice was last read in full |
| `findings` | One row per finding. A partial unique index allows one open finding per tenant, check and resource |
| `pending_checks`, `outbox` | Two to-do lists written in the same transaction as the change that caused them: "run this check again" and "publish this" |

Why Postgres: the hard parts of this problem are conditional writes. "Store this only if its version is newer" needs a row lock and a transaction. "Open this finding and announce it, or neither" needs two writes in one commit. "Mark as gone everything this scan should have listed and did not" is one `UPDATE`. A relational database does all three plainly.

Why the attributes are JSON: 14 resource types have 14 shapes, and a new type should not need a migration. The checks read the few fields they need.

`tenant_id` is the first column of every key. There is one tenant today, and no query crosses tenants, so the tables can be partitioned by tenant later.

Neo4j holds a copy of the model, a second or two behind, for browsing and path queries. No check reads it. It would become the better home if checks needed long or open-ended paths, such as "everything that can reach this database through any chain of roles". Today the longest path a check follows is three steps, and SQL does that.

**No cache, on purpose.** Redis is here, but nothing in this system reads the same data often: there is no read API, and the only reader of the whole model is a check run, about 40 ms, a few times a minute. The places a cache could go would each make things worse. A cached simulator page would hide the changes a scan exists to find. A set of seen event ids would repeat what the version comparison already does, in a store that is allowed to lose data. A copy of the model for the checks could be stale inside the transaction that opens a finding exactly once. A cache belongs in front of a read API, such as a findings page, when there is one.

## 3. How scans and events reconcile

Scan pages, events and single fetches all go through one function, `InventoryWriter.apply`. It locks the ARN, reads the stored row, and asks a pure function, `decide(stored, input)`, what to do. The rules, by case:

**Duplicates.** An event at the stored version changes nothing and is logged `ignored-duplicate`. The receiver does not dedupe; the version check does.

**Ordering.**

| The event carries | What happens |
|---|---|
| The whole resource, newer than stored | Replace. A gap in versions does not matter |
| Anything older than stored | Ignore, logged `ignored-older` |
| Only a change (`iam.policy.attached`) and it is the very next version | Merge it into the stored attributes |
| Only a change, with a gap before it | Fetch the resource from the simulator and apply what comes back |
| Nothing but "this changed" (`s3.bucket.policy.changed`), or an event type that is not registered | Fetch |

A scan or a fetch that shows the stored version with different content replaces the row and logs `resource.corrected`. That repairs a wrong merge.

**Deletions.** There are two kinds, and they are stored differently.

- A `resource.deleted` event has a version. The row becomes a tombstone at that version, so a late update at a lower version is ignored and a later re-creation is accepted.
- A scan that does not list a resource has no version. The row is marked absent since the scan's start. An event that happened before that moment is ignored; a later one brings the resource back.

A scan deletes only at its end, and only a resource whose slice it read in full, that it did not list, and that nothing was heard about since the scan started. That last condition protects a resource created by an event while the scan ran.

**Partial scans.** Every slice ends as `succeeded`, `denied` (a 403, not retried) or `failed` (5 tries). A scan with any slice not read is `partial`. Under the brief's rule a partial scan deletes nothing, and its `scan.finished` line says so and names the slices. That is the default. `SCAN_DELETE_MODE=slice` deletes inside each slice that was read in full; the feedback below says why I think that is the better rule. A scan that has not ended after 300 seconds is marked `abandoned` and deletes nothing.

A fetch that returns 404 marks the resource absent. A fetch that returns 403 changes nothing: a newer version is known to exist and cannot be read, and the log says so.

## 4. What breaks first on a much larger account

In the order I expect them to be hit:

1. **Each run of a check reads the whole account.** An event does not run a check itself. It writes a request row (`pending_checks`) for each check that reads the changed type, and one run answers every request waiting for that check. Fifty events in the same half second cost one run per check, not fifty. There is no wait window, though: ten events a second apart are ten runs. A run reads every resource of the check's types (all buckets, for the bucket check). That takes about 40 ms on 2,100 resources and grows with the account. Fix: put the changed ARN on the request, re-check only what that resource can affect by following relationships, and lock per resource. A shorter step first: wait a few seconds before answering requests, so a steady stream is batched too.
2. **The upstream rate limit.** Scan time is pages divided by 8 a second: 5 seconds for 2,100 resources, about 20 minutes for a million. Fix: scan slices on their own schedules by how often they change, and lean on events in between.
3. **One busy tenant delays the others**, because queues are shared. Fix: a limit or a queue per tenant.
4. **The outbox is polled** every 500 ms by one relay at a time, and published rows are never deleted. Fix: `LISTEN/NOTIFY`, a clean-up job, then change data capture.
5. **Redis as the event intake.** It holds everything in memory and can lose a second. Fix: Kafka partitioned by tenant for events; keep BullMQ for jobs.
6. **Postgres size and write volume.** Fix: partition by tenant, then several servers.
7. **Neo4j Community** takes writes on one server, and `graph:rebuild` loads every ARN at once.

What already scales by adding containers: the receiver has no state, and workers are safe to run side by side. The end-to-end test runs three.

## 5. Is `ReadOnlyAccess` really read-only?

It cannot change a customer's resources. But "read-only" is not the same as "safe", and the template's description, "read AWS resource metadata", is not what the policy allows. I read the current policy (version 193, edited 2026-12-09) on AWS's reference page.

**It reads data, not only settings.** `s3:Get*` reads every object in every bucket. `dynamodb:Scan`, `Query` and `Get*` read table items. `ssm:Get*` reads parameter values. `lambda:Get*` returns function code and environment variables. `logs:Get*` and `logs:FilterLogEvents` read log events. `ec2:Describe*` includes instance user data. It does not include `secretsmanager:GetSecretValue` or `kms:Decrypt`, so secrets in Secrets Manager and data under a customer-managed KMS key stay closed. Everything else a company stores is open to whoever holds this role.

**It is not purely read-only.** `sqs:Receive*` takes messages: a received message is hidden from its real consumer for a while and counts towards its dead-letter limit. `sts:GetSessionToken`, `cognito-identity:GetCredentialsForIdentity` and `codeartifact:GetAuthorizationToken` hand out credentials. `eks:AccessKubernetesApi` reaches a cluster's API. `logs:StartQuery` and `athena:GetQueryResults` cost the customer money.

**It grows.** AWS adds actions to a managed policy over time. The customer agreed to version 193 and will silently get version 194.

What I would change:

- **Use a narrower policy.** `SecurityAudit` reads configuration and policies and none of the data above. It is close to what this system reads. `ViewOnlyAccess` is narrower still but cannot read a bucket's policy, so the public-bucket check would not work with it. Better than both: a customer-managed policy with exactly the list and describe calls this system makes, which also cannot grow by itself. Add an explicit `Deny` on data reads (`s3:GetObject`, `dynamodb:GetItem`, `Query`, `Scan`, `ssm:GetParameter*`, `logs:GetLogEvents`, `sqs:ReceiveMessage`) in case another policy is attached later.
- **Narrow the trust policy.** It names the whole dave.io account (`:root`), so any principal there that may call `sts:AssumeRole` can use the role. Name the one role that scans.
- **Keep the external id**, and have dave.io generate it per customer. The template says dave.io issues it, but it is a parameter someone types, so nothing enforces that.
- **Say how events arrive.** The template covers scanning only. Real change events would come from CloudTrail through EventBridge, which needs a rule and a target in the customer's account that this role cannot create.

## 6. What a new kind of problem and a new resource type take

**A new kind of problem:** one file in `backend/src/modules/findings/rules/` and one line in `rules/index.ts`. The file declares an id, the type it reports on, the types it reads, and a function from the model to a list of violations and a list of "could not decide". The engine, the triggers after events and scans, and the outbox all read the list. A check that says why a resource is fine also adds its reason numbers to `resolved-reasons.ts`. `scripts/verify.sh` names the five checks itself, so a new check is added there too.

The fifth check, `eip-unassociated`, shows the size: 44 lines, its unit test, and one reason number. In `backend/src`, nothing outside its file, the list of checks and the list of reasons names it.

**A new resource type:** one file in `backend/src/modules/resource-types/` and one line in its index. The file gives the type name, whether it is regional or global, how to build its ARN, and how to read its relationships from its attributes. Scanning, events, storage and the graph pick it up. A type that is not registered is still stored, without relationships, with a warning.

**A new event type:** one line in `SUPPORTED_EVENTS` (`modules/events/event-types.ts`). Without it the event still works: the resource is fetched.

The README has the steps.

## 7. What I would build next with another week

1. **Incremental checks**: item 1 of section 4.
2. **Make the per-slice deletion rule the default**, after discussing it with you. See the first point of the feedback.
3. **A `finding.updated` event**, for when the details of an open finding change.
4. **Bucket ACLs and account-level Block Public Access** in the public-bucket check. Today it reads the bucket policy and the bucket's own `RestrictPublicBuckets`.
5. **Slices on their own schedules**, and a way to ask for one slice again.
6. **A clean-up job** for published outbox rows and old tombstones.
7. For real scale: a durable workflow engine (Temporal, Restate) for scans, and Kafka for event intake.

## The bonus items

All three are built. The README says how to use each.

- **Dead letters.** A job that fails on its last try on `events`, `inventory-api`, `graph-sync` or `finding-events` is stored in a `dead_letters` table with its payload, error and number of tries, and one command puts it back on its queue. The model does not need this to be correct: the next scan repairs what a dead job missed. It is there so a person can see what failed and run it again.
- **Metrics.** Each process serves Prometheus metrics at `/metrics`: scans by result and duration, slices by status, API calls by result, seconds waited on 429s, events by outcome, check runs and their time, queue depth and the age of the oldest waiting job, outbox lag, open findings by check. Each counter is updated by an explicit call in the code that does the work, so the log and the metrics do not depend on each other. An earlier version counted from the log lines; that made a log line's fields an interface, and it was replaced.
- **Tracing.** OpenTelemetry, off by default. One trace runs from the webhook request through the event job and the check to the finding event in the consumer, across three processes. The trace context travels inside the job payload, and in a column of the `pending_checks` and `outbox` rows, because that is where a trace would otherwise end: work waits in Postgres between the event and the check. Where ten events cause one check run, the run belongs to the oldest request's trace and the other nine end at their event job.

## Known limits

Stated in full in the README. The three that matter most:

- A check can only answer for resources the model holds. For a slice no scan was ever allowed to read it says nothing, not even "unknown". The scan log names the slice.
- In the default mode a resource that disappears without an event stays in the model for as long as any slice is denied.
- Finding events are delivered at least once and can arrive out of order after a consumer crash.

## Feedback on the brief

1. **The deletion rule almost never fires on your own settings.** "If any part of a scan failed, don't delete anything" is safe, but one slice is denied for most of the run: `ec2:volume` in us-east-1 for about the first five minutes, and `ec2:address` in us-east-1 for good once the timeline ends. In a full end-to-end run only 3 of 7 scans could delete at all. After the timeline none can, so a resource that vanishes silently then stays for ever. A per-slice rule is as safe: a resource can only be listed by its own type and region, so a failure elsewhere says nothing about it. I built your rule as the default and the per-slice rule behind a setting.
2. **`version` does not exist in AWS.** The whole ordering design leans on it. A good follow-up question is how to order events without it: CloudTrail event time, AWS Config capture time, or treating every event as "go and fetch".
3. **"Instances in a public subnet" flags ordinary web servers.** It raises 121 findings on your data, and about 120 are instances tagged as web servers. The real risk is an instance that is reachable and should not be, which also needs its public IP and security groups. The brief could say whether placement alone is the problem.
4. **The brief rules out telling anyone when an open finding changes.** "Anything else: publish nothing" means that if an instance starts using a role that already has an admin finding, the finding's details are updated in the database and no event is sent. I followed the rule. A third event, `finding.updated`, would cover it; the brief could say whether that is wanted.
5. **A change inside the denied slice cannot be followed up.** A notify-only event there leads to a fetch that returns 403. The log says a newer version exists, and the row waits for a scan that can read it. The brief does not say what is expected.
6. **The simulator as shipped never sends a duplicate or an out-of-order event.** Its README says to expect both and says the review uses different settings, but the only settings it documents are `SIM_WEBHOOK_URL` and `SIM_WEBHOOK_SECRET`. In all my runs every event arrived once and in order. So the handling of duplicates and old events could only be tested with events the tests and `scripts/verify.sh` sign and send themselves. Naming the setting that turns duplicates and reordering on would let a candidate test against the simulator itself.
7. **The simulator's README leaves out four things its caller has to know.**
   - The unit of `x-sim-timestamp`. It is Unix seconds.
   - How old a signed request may be before the receiver should refuse it. I chose 300 seconds.
   - Whether a retried delivery is signed again with a new timestamp or repeats the first one.
   - The API's rate limit. I measured 10 requests in a burst, then a 429 with `Retry-After: 1`.
8. **Hints and requirements are mixed.** The compose file ships Neo4j and the suggested layout builds on it, while the brief says any database is fine. Saying which parts are hints would help.
9. **Limit the scope.** a few sentences on what **isn't** expected would be great, because like any project, the options to enhance and add features are endless.
