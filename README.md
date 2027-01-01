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

Receipt pictures live in a `receipts/` folder beside the database (`./data/receipts/` in Docker), never in `uploads/`, and are served only to signed-in people. A photo is re-encoded when it is saved, which removes its EXIF data (such as where and when it was taken and what took it, though a color profile is kept) and turns HEIC into JPEG; a PDF is kept exactly as uploaded, so any metadata inside it stays. `npm run db:backup` copies the receipt files that receipts refer to (never a file an interrupted upload left behind) to `backups/receipts/`, saves a consistent snapshot of the database (including recent changes still in its write-ahead log), copies again, and publishes the backup only once every picture the snapshot refers to is in the copy, each one non-empty and copied or compared byte for byte during this backup (a file that merely sits in the copy from earlier counts for nothing). A picture that was already missing from the data folder before the backup began is named in a note, not hidden; one that was added and removed while the backup ran cannot be recovered from that snapshot, so no backup is published and the command can simply be run again. `npm run db:restore` refuses a database that is open (stop Ledger first) and keeps both the database and its name to itself until the restore is finished or undone (Ledger's server and a restore each take an exclusive lock on a small file, `ledger.db.owner-lock`, beside the database: Ledger when it starts and for as long as it runs, a restore for the whole swap, undo and cleanup, also when no database exists yet, when an empty, locked one stands in. The operating system releases that lock when its holder's process ends, however it ends, so a live start or restore is never taken for a dead one by a process number or a file's age, and a restarted container needs nothing cleared by hand. This relies on the data folder's file system honouring SQLite file locks, as the database itself already does. A marker file, `ledger.db.restore-lock`, is left only by a restore that died or whose undo could not finish: it stops Ledger from starting, and stops a second restore too while files of the old database are still set aside, until they are put back; a database with that marker is also refused as a backup source, a restore source and an offline source folder for the launcher, since its main file may lack the changes set aside with it; a backup looks again after its snapshot and before it publishes, and a restore checks its source before opening it, and again just before the swap; each restore also counts itself in `ledger.db.restore-count` beside the database (the new count is written whole or not at all, so a restore that fails while writing it leaves the previous count and, when it had begun nothing else, no marker; if removing the marker it wrote also fails, the command names that marker and Ledger will not start until it is removed), so a database that a restore began on while it was being read is refused even when that restore has finished and removed its marker meanwhile, and nothing is published; a running Ledger is still backed up online). When files of the previous database are kept beside it, keep them and the marker as they are, and change nothing while a restore may still be running: a kept `ledger.db` together with the `-wal` and `-shm` files that share its `.previous` ending is the previous database, a kept `-wal` or `-shm` file alone is not usable, and a kept database holding only a table named `restore_placeholder` is the empty stand-in a first restore held, not data. Recover the previous database only from a complete matching set whose database is not that stand-in, or from the `backups/ledger-pre-restore-*.db` that same restore saved if it got that far; if neither exists, move the kept files and the marker into a folder of your own (nothing is deleted) and run the restore again from the backup you chose, checks the backup and its `receipts/` folder (anything but plain receipt files stops it before anything is changed), stages a checked copy of the backup (including changes only in its write-ahead log), saves the current database to `backups/ledger-pre-restore-*.db` together with the pictures it refers to (`backups/receipts/`, including pictures a stopped deletion had set aside, so restoring that file again brings them back; each picture is non-empty and copied or compared byte for byte, a conflicting, empty or linked entry in the copy stops the restore before the database is replaced, and the saved database is kept only once the pair is complete), then copies the backup's pictures back (a restore refused at its last source check, or that fails before the swap, takes back exactly the pictures it installed and the folders it made for them (never a folder or file that was already there, and it names any it could not remove), and a retry after a first restore that stopped before its swap never saves the empty stand-in as the current database; one with other bytes than a picture a stopped deletion set aside under the same name, which the current database owns, stops the restore, the current database untouched; a set-aside file counts only under the exact name start-up recognizes, and one that is a link or special file, or sits in a linked receipts folder, is refused before it is read), and only then swaps the database in, keeping the old files under names of their own (never overwriting files kept by an earlier failed restore) and putting them back if the swap fails. It prints "Only the database was restored" when no `receipts/` folder sits beside the backup. Both run through `scripts/live/backup-tools.mjs`, tested by `node --test scripts/receipts-files.test.mjs`. The optional local reading model is used only when its Ollama server reports that cloud use is disabled (start it with `OLLAMA_NO_CLOUD=1`), lists the model as installed on that server, and sits at a private network address (Ledger sends nothing to any other address than the one it checked); otherwise only the built-in reader runs. Reading and checking untrusted pictures and PDFs run in a child process that is stopped if a page takes too long, when Ledger is told to stop, and by its own watchdog if Ledger dies without cleaning up; decoding of large photos runs one at a time, and a picture over 64 million pixels is refused. On start, Ledger finishes what a stop left half-done in the receipts folder: a picture set aside for deletion goes back if a receipt still refers to it and is removed otherwise, and a finished picture that no receipt refers to (left by an interrupted upload, or by restoring an older database) is only listed in the start-up log, never deleted; backups copy only pictures a receipt refers to. The first copy of an offline source folder into the live launcher keeps pictures a stopped deletion had set aside under their own names. The personal live launcher (`scripts/live.sh`) copies the `receipts/` folder with the database on its first start, and the backup taken at each start mirrors the receipt files the database refers to into `backups/receipts/`, where files are only added, never removed or replaced; its lifecycle tests run with `node --test scripts/live.test.mjs`. The child's watchdog is told at launch which Ledger process started it. A receipt whose picture file is gone (for example after restoring only the database) shows "Picture missing" and keeps its typed details.

On start, if the database still holds the retired Savings section or a duplicate Transfers > Transfer category, Ledger saves a verified copy to `backups/` beside the database (`./data/backups/` in Docker) before the two migrations that delete rows run. If the copy fails, those migrations are skipped until the next start. To restore it, stop Ledger, remove `ledger.db`, `ledger.db-wal` and `ledger.db-shm`, and copy the backup in as `ledger.db`.

The SQLite database is volume-mounted at `./data/` and persists across container rebuilds.

## License

[MIT](LICENSE)
