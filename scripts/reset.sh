#!/usr/bin/env bash
# Starts over: deletes everything the backend stored and replays the
# simulator's timeline from its beginning.
#
# The two must happen together. A restarted simulator numbers its versions
# from 1 again, so data kept from before would look newer than everything
# it sends, and would never be replaced.
#
#   ./scripts/reset.sh                    reset, then start everything
#   ./scripts/reset.sh --scale worker=3   the same, with three workers
#
# Arguments are passed to `docker compose up -d`.
# The log file is kept; a `system.reset` line marks where the new run starts.

set -euo pipefail
cd "$(dirname "$0")/.."
trap 'echo "The reset stopped half-way. Services may be stopped; start them with: docker compose up -d" >&2' ERR

echo "Stopping the simulator and the backend"
docker compose stop inventory-sim receiver worker findings-consumer >/dev/null

echo "Deleting stored data (the graph in Neo4j, Redis queues, Postgres tables)"
docker compose up -d --wait postgres redis neo4j >/dev/null
docker compose run --rm -T migrate >/dev/null
docker compose run --rm -T --no-deps worker node dist/apps/cli.js reset

echo "Starting everything"
docker compose up -d "$@" >/dev/null
echo "Done. The first scan starts as soon as a worker is up."
