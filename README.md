# Ledger

[![Docker Hub](https://img.shields.io/docker/v/robpaolella/ledger?sort=semver&label=Docker%20Hub)](https://hub.docker.com/r/robpaolella/ledger)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Your Money. Your Data.**

A self-hosted personal finance app for households. Track income, expenses, budgets, net worth, and investments — with role-based access, bank sync, and a mobile-friendly UI. All data stays on your server in a single SQLite file.

## Features

- **Dashboard** — Financial summaries, spending breakdown, and recent transactions
- **Transactions** — Search, filters, pagination, bulk changes, splits, and reimbursements
- **Review queue** — Transactions that need a category or a second look
- **Import** — CSV files or bank sync, with categorization review, duplicate detection, and transfer detection
- **Budget** — Monthly budget vs. actual by category, including shared accounts
- **Recurring** — Bills and income that repeat, and whether each has come due
- **Accounts and Net Worth** — Account balances, investment holdings, and depreciating assets (straight-line and declining balance), with joint accounts for shared ownership
- **Reports** — Annual income/expense breakdown with expandable categories
- **Investments** — Holdings and their value over time
- **Daily Bank Sync** — Automatic transaction and balance import every day via [SimpleFIN Bridge](https://beta-bridge.simplefin.org/), with manual sync on demand
- **Auto-Categorizing** — Suggestions from your household's rules and transaction history
- **Notifications** — In-app notices, including bank-sync failures
- **Users and Permissions** — Owner / Admin / Member roles with 18 granular permissions
- **Two-Step Sign-In** — Extra protection for your account
- **Phone-Friendly** — App bar, navigation drawer, bottom sheets, and card layouts on small screens
- **Dark Mode** — System-aware with manual toggle

### Optional extras

Owner and admin only, and each is off until you set it up:

- **AI categorizing** — Uses a local Ollama server
- **Amazon order matching** — Matches Amazon orders to transactions
- **Investment benchmarks** — Needs the `TIINGO_TOKEN` server setting

## Quick Start

Pull and run with Docker Compose:

```bash
curl -O https://raw.githubusercontent.com/robpaolella/ledger/main/docker-compose.yml
docker compose up -d
```

Open [http://localhost:3001](http://localhost:3001). On first launch, the app walks you through creating an owner account — no default credentials.

### Or pull the image directly:

```bash
docker pull robpaolella/ledger:latest
docker run -d -p 3001:3001 -v ./data:/app/packages/server/data robpaolella/ledger:latest
```

## Tech Stack

| Layer | Technology |
|-------|------------|
| Frontend | React 19, TypeScript, Vite 7, Tailwind CSS 4 |
| Backend | Express 5, TypeScript, Drizzle ORM |
| Database | SQLite (better-sqlite3) |
| Auth | JWT, bcrypt |
| Bank Sync | SimpleFIN Bridge API |
| Deploy | Docker, Docker Compose |

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `JWT_SECRET` | Auto-generated | Signing key for auth tokens. If not set, a random secret is generated and persisted in the data volume. |
| `PORT` | `3001` | Server port |
| `NODE_ENV` | `production` | Set automatically in Docker |
| `TRUST_PROXY` | `loopback` | Which proxies Ledger believes when they say who is signing in, so each person gets their own sign-in limit. Comma-separated addresses (`172.18.0.2`), CIDR subnets (`10.0.0.0/8`, prefix 1 or longer), or `loopback`, `linklocal`, `uniquelocal`; `off` or `false` trusts no proxy. `true`, hop counts such as `1` and unusable values are refused with a log line, and Ledger keeps `loopback`. List only proxies you have verified, never a broad range of client addresses. See [Opening Ledger from phones](#opening-ledger-from-phones-over-https). |

## Opening Ledger from phones over https

Phones only allow the live receipt camera and the copy buttons on a secure page: an `https` address with a certificate the phone trusts. On plain `http`, or with a certificate the phone rejects, Ledger falls back to the camera app, which still attaches photos but gives no live preview. Ledger serves plain `http` on port 3001, so put something in front of it that adds https. Any of these works; the names below are examples:

- **Reverse proxy** (Nginx Proxy Manager, Caddy, Traefik, nginx): serve `https://ledger.example.com` with a trusted certificate (for example Let's Encrypt) and forward to Ledger's port 3001.
- **Tailscale Serve**: run `tailscale serve --bg 3001` on the computer running Ledger and open the `https://<machine>.<tailnet>.ts.net` address it prints.
- **Tunnel** (Cloudflare Tunnel and similar): point the tunnel at `http://localhost:3001` and open the https hostname it gives you.
- **VPN**: a VPN only carries traffic, so still put one of the above in front of Ledger to get https on the VPN address.

Whichever you use:

- **Set `TRUST_PROXY`.** Without it every person behind the proxy shares one sign-in limit (5 tries a minute), so one person's wrong passwords can lock everyone out. Ledger trusts only a proxy on the same computer by default. If your proxy runs elsewhere, or in another Docker container, set `TRUST_PROXY` to its address, for example `TRUST_PROXY=172.18.0.2`. First confirm that address belongs to your proxy, for example with `docker network inspect` or the proxy's own host settings; the address in Ledger's log is only whatever connected, so do not copy it without checking. Trust only addresses that really are your proxies, and never a range of client addresses: anything listed can choose which address Ledger counts the sign-in against, which also covers first-run setup and permanent user deletion. A proxy may overwrite `X-Forwarded-For` or append the address it saw (Nginx Proxy Manager appends); both work once only real proxies are trusted. Check that limits are separate: from one device, fail to sign in until Ledger says "Too many login attempts", then try once from a second device that reaches the proxy from a different public address (for example a phone on mobile data, not on the same Wi-Fi), which should get the ordinary "Invalid credentials" reply instead. Devices that share one public address still share one limit, even when everything is configured correctly. The absence of a warning proves nothing. Never use `true` or a hop count; Ledger refuses both because they would let anyone sidestep the limit by sending their own `X-Forwarded-For` header.
- **Allow large uploads.** Allow request bodies at least as large as Ledger's largest upload (64 MB covers every limit Ledger sets). nginx's default of 1 MB is too small; set `client_max_body_size 64m;` (or the same setting in your proxy's advanced options) and do not buffer or re-chunk request bodies.
- **Leave the camera allowed.** Do not send a `Permissions-Policy` header with `camera=()`; it blocks the live camera.
- **Keep port 3001 off the internet.** Publish it only to the proxy (for example `127.0.0.1:3001:3001` in `docker-compose.yml`, or a firewall rule), so everyone comes through https.
- **Sign in again at a new address.** Each address is a separate site to the browser, so sessions do not carry over.
- **Require two-step sign-in on a public address.** In Settings → Users, turn on both "Require two-step sign-in" switches (admins and members), and set up two-step sign-in for the owner account in Settings → Security, before opening Ledger to the internet.

## Local Development

### Prerequisites

- Node.js 20+ and npm 9+

```bash
npm install
npm run dev
```

This starts the Express API (port 3001) and Vite dev server (port 5173). Open [http://localhost:5173](http://localhost:5173).

## Database Management

```bash
npm run db:backup                              # backup
npm run db:restore backups/ledger-XXXXXX.db    # restore
npm run db:reset                               # reset and re-seed (dev only)
```

On start, if the database still holds the retired Savings section or a duplicate Transfers > Transfer category, Ledger saves a verified copy to `backups/` beside the database (`./data/backups/` in Docker) before the two migrations that delete rows run. If the copy fails, those migrations are skipped until the next start. To restore it, stop Ledger, remove `ledger.db`, `ledger.db-wal` and `ledger.db-shm`, and copy the backup in as `ledger.db`.

The SQLite database is volume-mounted at `./data/` and persists across container rebuilds.

## License

[MIT](LICENSE)
