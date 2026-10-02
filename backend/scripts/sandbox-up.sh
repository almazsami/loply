#!/usr/bin/env bash
# Testnet sandbox: (re)start the API, worker, keeper and the local webhook receiver in the background,
# detached from the terminal. Logs: ~/.loply/sandbox-logs/. Testnets only (the keeper refuses mainnet).
#   bash backend/scripts/sandbox-up.sh          start (stops running copies first)
#   bash backend/scripts/sandbox-up.sh stop     stop everything
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.bun/bin:$HOME/.foundry/bin:$HOME/.docker/bin:$PATH"
logs="$HOME/.loply/sandbox-logs"
mkdir -p "$logs"

pkill -f "bun src/index.ts" || true
pkill -f "src/worker/run.ts" || true
pkill -f "src/keeper/run.ts" || true
pkill -f "sandbox/cli.ts receiver" || true
sleep 2
if [ "${1:-}" = "stop" ]; then echo "sandbox stopped"; exit 0; fi

docker compose -f ../docker-compose.yml up -d --wait postgres >/dev/null
DATABASE_URL=postgresql://loply:loply-local-only@127.0.0.1:54329/loply bun run prisma:deploy >/dev/null
bun run prisma:generate >/dev/null
DATABASE_URL=postgresql://loply:loply-local-only@127.0.0.1:54329/loply nohup bun src/index.ts >>"$logs/api.log" 2>&1 </dev/null &
nohup bun src/worker/run.ts >>"$logs/worker.log" 2>&1 </dev/null &
nohup bun src/keeper/run.ts >>"$logs/keeper.log" 2>&1 </dev/null &
nohup bun src/sandbox/cli.ts receiver 4000 >>"$logs/receiver.log" 2>&1 </dev/null &
sleep 8
running=$(pgrep -f "bun src/index.ts|src/worker/run.ts|src/keeper/run.ts|sandbox/cli.ts receiver" | wc -l | tr -d ' ')
echo "sandbox: $running of 4 processes running; logs in $logs"
[ "$running" = "4" ]
