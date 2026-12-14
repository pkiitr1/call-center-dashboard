# Live call center dashboard

A service that takes in a telephony vendor's webhook events (calls and agents) and serves a live supervisor dashboard plus a stats API.

## Prerequisites

- **Node.js 22.13 or newer** (tested on Node 24.16). That is all: there are no npm dependencies and no install step. SQLite is Node's built-in `node:sqlite`.
- Git.

## Run it locally

```bash
git clone https://github.com/pkiitr1/call-center-dashboard.git && cd call-center-dashboard
cp .env.example .env
npm start
```

On Windows `cmd`, use `copy .env.example .env` in place of `cp`.

`npm start` loads `.env`. Leave it running. In a second terminal, from the same folder:

```bash
npm run sim
```

This runs every simulator check (`clean` and `messy`) against the local server, using the secret from `.env.example`. You can also call the simulator yourself:

```bash
node simulator/sim.mjs --url http://localhost:3000/webhooks/calls --secret dev-secret-change-me --pack all --rate 3
```

Open the dashboard while the simulator runs. `--rate 3` slows the run down enough to watch it update.

## Local URLs

| What | URL |
|---|---|
| Dashboard | http://localhost:3000/ |
| Webhook | `POST` http://localhost:3000/webhooks/calls |
| Stats | http://localhost:3000/api/stats?run_id=RUN_ID |
| Dashboard snapshot (JSON) | http://localhost:3000/api/snapshot?run_id=RUN_ID |
| Runs, most recent first | http://localhost:3000/api/runs |
| Live stream (Server-Sent Events) | http://localhost:3000/api/stream?run_id=RUN_ID |
| Health | http://localhost:3000/healthz |

## Environment variables

Every variable is listed in [.env.example](.env.example).

| Variable | Purpose | Default |
|---|---|---|
| `WEBHOOK_SECRET` | **The webhook secret.** Shared secret for the `X-Signature` HMAC. The service refuses to start without it. | none |
| `PORT` | HTTP port | `3000` |
| `DATABASE_PATH` | SQLite file. Created on first start, along with its folder. | `./data/events.db` |
| `LOG_LEVEL` | `debug`, `info`, `warn` or `error`. Logs are one JSON object per line. | `info` |

## Tests

```bash
npm test
```

There are unit tests for the signature, validation and stats rules. There are also end-to-end tests that start the real server with an in-memory database, run the bundled simulator (`--pack all`, three seeds) against it, and test the 401, 400, unknown-type and duplicate paths.

## Deploying

The repository includes a `Dockerfile` and a Render blueprint (`render.yaml`, free plan). Set `WEBHOOK_SECRET` in the host's dashboard. The webhook URL is then `https://<host>/webhooks/calls`.

Free Render instances sleep when idle and lose the SQLite file on restart. The cold start can take longer than the simulator's retry window, so open `https://<host>/healthz` first to wake the service. See DESIGN.md for the trade-off.

## Time spent

_TODO (author): fill in honestly, and say if it went over two hours._
