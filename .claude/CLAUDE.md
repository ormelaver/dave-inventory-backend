# Inventory backend

A TypeScript backend that keeps a current picture of an AWS account and raises findings on it. `inventory-sim/` plays the account. Built for dave.io's engineering home assignment.

## Read first

1. `README.md`: how to run and check the system, and "How it works" with the diagrams.
2. `docs/DESIGN.md`: why it is built this way, and its known limits.
3. `docs/ASSIGNMENT.md` (the brief) and `inventory-sim/README.md` (the simulator's contract).

## Where things are

Node 24, NestJS, Postgres through Drizzle, BullMQ on Redis, Vitest. One image runs four processes; their entry points are in `backend/src/apps/`.

| Folder | Holds |
|---|---|
| `backend/src/modules/scan`, `events`, `inventory-client` | The two ways news arrives: scans and webhook events, and the client for the simulator's API |
| `backend/src/modules/inventory` | The one write path of the model: `InventoryWriter.apply` and the pure `decide()` |
| `backend/src/modules/findings` | The checks (`rules/`), the engine that runs them, and the consumer |
| `backend/src/modules/resource-types` | One file per AWS resource type |
| `backend/src/modules/graph` | The copy of the model in Neo4j |
| `backend/src/platform` | Queue, database, logging, metrics, tracing, outbox, dead letters |
| `backend/test` | `unit`, `integration` (real Postgres and Redis in throwaway containers), `e2e` (the compose stack) |

To add a kind of problem, a resource type or an event type, follow "Extending it" in the README. A check or a resource type is one file and one line in an index; an event type is one line.

## Rules

- **Never change `inventory-sim/`,** and never decode or read `inventory-sim/sim.dat`. Learn the simulator through its API, events and logs only. The reviewers run their own copy.
- **Every write to the model goes through `InventoryWriter.apply`.** It locks the ARN and compares versions, which is what makes duplicates and wrong order harmless. Do not write to `resources` anywhere else.
- **Postgres is the source of truth.** Redis and Neo4j must be safe to lose. No decision reads the graph.
- **Something that must happen with a change is written in the same transaction** (`pending_checks`, `outbox`), not sent to the queue from inside the handler.
- **Metrics are explicit calls** on `Metrics`, next to the work. Log lines use the names in `platform/logging/log-events.ts`.
- **Schema changes:** nothing is deployed yet, so change `platform/db/schema.ts` and the existing files in `backend/drizzle/`, check with `npx drizzle-kit generate` that it reports no difference, and run `docker compose down -v` before the next start. Once there is a deployed database, add a migration instead.
- **Prefer the plain solution.** If something clever is needed, say why in a comment.
- **Check current library docs** before using an API for the first time in this repo.
- **Never report a check as passed if it did not run.**

## Checking your work

```bash
cd backend
npm run lint && npm run typecheck
npm test              # unit and integration; needs Docker
npm run test:e2e      # the whole stack, about 13 minutes; after changes to scans, events, findings or queues
```

Run the verify skill (`./scripts/verify.sh`) before each commit. It starts the real stack and checks it the way a reviewer would. When you add a part to the system, add its checks to the script, and prove they can fail: break the part once, see `RESULT: FAILED`, undo the break.

## Writing

All text (code comments, README, design note, commit messages) is plain and specific: short sentences, real numbers and names, limits stated honestly, no filler and no sales language.

## Local environment

- Use the default ports from `.env.example`, the same ones the reviewers use. If one is taken, say so instead of changing the ports.
- The simulator's timeline runs for about ten minutes after it starts. `docker compose restart inventory-sim` replays it; its versions start again at 1, so clear the stored data at the same time (`./scripts/reset.sh`).
