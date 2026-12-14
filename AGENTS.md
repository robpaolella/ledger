# Ledger

Self-hosted personal finance app for households (transactions, budgets, net worth, asset
depreciation, SimpleFIN bank sync). Node/TypeScript monorepo, deployed as a single Docker
image.

## Stack
- Frontend: React 19, TypeScript, Vite 7, Tailwind CSS 4
- Backend: Express 5, TypeScript, Drizzle ORM
- Database: SQLite (better-sqlite3), volume-mounted file
- Auth: JWT + bcrypt
- Tests: Vitest (`packages/server`)
- Package manager: npm workspaces (`packages/shared`, `packages/server`, `packages/client`)
- Node 20+, npm 9+

## Checks
Run in this order before any PR (same as CI and the `.githooks/pre-push` hook, which runs
`npm run validate`):
```
npm run typecheck
npm run lint
npm run test
npm run build
```
Lint currently passes with `no-explicit-any` warnings (no errors) — don't let the count block
a PR, but don't add new ones either. There's also a manual Puppeteer e2e script at
`e2e/reimbursement-splits.e2e.cjs`, not wired into any npm script — run it directly with
`node e2e/reimbursement-splits.e2e.cjs` if you touch that feature.

## Verifying a change

Use [.pi/skills/verify-ledger/SKILL.md](.pi/skills/verify-ledger/SKILL.md) to build and
run Ledger on fresh throwaway sample data, check owner/admin/member access, capture
phone and desktop evidence, and clean up. Never point verification at `data/` or a
copied live database. The skill's feature map lists the main user flows; its page-snapshot
recipe saves editable offline HTML in both themes, and its state recipes map approved
designs to real app states. Visible changes also follow Maestro's shared `design-check`
skill. After building, run the helper's safety/lifecycle tests with
`node --test .pi/skills/verify-ledger/*.test.mjs`.

## Setup after clone
```
git config core.hooksPath .githooks
```
This wires up `.githooks/pre-commit` and `.githooks/pre-push` (pre-push also refuses pushes
to `main`/`master`, force pushes, and branch deletions). It's a manual step — nothing
installs it automatically, so re-run it if hooks ever stop firing.

## Run locally
```
npm install
npm run dev        # server on :3001, client on :5173 (http://localhost:5173)
```

## Layout
```
packages/client/src/   pages/, shared components/, context/ (auth, toast), lib/ (API client, formatters)
packages/server/src/
  routes/              REST endpoints
  middleware/          auth.ts (JWT), permissions.ts (role/permission guards + 60s cache)
  services/            SimpleFIN client, CSV/Venmo parsing, duplicate/transfer detection, sign conversion
  db/                  schema.ts (Drizzle), seed.ts, migrate-*.ts (run at startup from index.ts,
                       except migrate-income-categories.ts — run by hand via `npm run migrate:income`)
packages/server/test/  Vitest tests
packages/shared/src/   types.ts — shared TypeScript types
.github/mockups/, .github/*.jsx   design mockups, served at /mockup in dev (import.meta.env.DEV only)
.github/qa/, QAPage                manual QA checklist, served at /qa in dev
scripts/                db-backup, db-restore, db-reset, deploy, docker-*, build
e2e/                    manual Puppeteer e2e script (not wired into CI)
```

## Deploy
Releases build and publish automatically: pushing a `v*` tag triggers `.github/workflows/release.yml`,
which builds the Docker image and pushes it to both Docker Hub (`robpaolella/ledger`) and GHCR.
`docker-compose.yml` pulls the Docker Hub image by default.

`npm run deploy` (`scripts/deploy.sh`) is a template for pushing to a self-hosted server over
SSH — it pushes the current branch, backs up the remote DB, rebuilds, and health-checks. It has
placeholder `SERVER`/`APP_DIR` values and isn't configured for a real host. Don't assume it's
wired to any actual server without checking with Robert first.

## Needs Robert's own merge
Ledger is one of Robert's own repos (docs/git-workflow.md, Robert's own repos; #820), so
agents merge every reviewed PR once the usual conditions hold, without his word: task PRs,
packages, Live branches, `release` into `main` and `feature/platform-retheme` into `main`.
A change to `AGENTS.md`, `CLAUDE.md` or a file on the `paths` list below merges once
`risky-review` has passed the PR's current code. Only these still wait for Robert, saved as
a question, never as a request to say "merge":
- A change that could lose real financial data for good: a destructive migration,
  deleting records, anything touching `data/`.
- Secrets and logins.
- Hosting and outside-account settings, including updating Robert's running copy of
  Ledger and publishing a Docker release tag.
- Anything Maestro's guardrails refuse.

`risky-review` also checks database schema changes and migrations (they run at startup on
existing databases; they stay backward-compatible and never delete data without a backup
step) and CI, release and deploy scripts.

Each branch's stage, read from this file on `main`. Building: its work reaches no one yet.
Live: people rely on it, so its PRs get extra care, but agents still merge them here. A
branch not listed counts as Live (`main` is not listed, so it stays Live); the standing
`release` branch counts as Building unless listed. One line per branch,
`<branch>: Building` or `<branch>: Live`, with an exact name (no patterns, no `package/`
branches); lines starting with `#` are skipped.
```stages
feature/platform-retheme: Building
```

A PR that changes a file matching a line below, read from this file on `main`, needs a
passing `risky-review` before an agent merges it. Paths start at the repo root; `**` crosses
folders, `*` and `?` stay within one folder; end a folder with `/**`.
```paths
.github/workflows/**
Dockerfile
docker-compose.yml
scripts/**
data/**
packages/server/src/db/**
```

## Protected areas
Ledger has a Live `main` branch, so list the household flows people depend on. Agents change
one only in work planned with Robert, and the reviewer blocks a PR that touches an area its
issue doesn't name. This list is separate from the `paths` list above, which decides whose
word a merge waits for.

One line per area in a `protected-areas` block: `Name | what it is and why it matters to
people | file patterns`. The patterns are comma-separated and written like the `paths`
globs. Lines starting with `#` are skipped.
```protected-areas
Sign-in and accounts | Lets household members securely access their own financial information | packages/server/src/routes/auth.ts, packages/server/src/routes/setup.ts, packages/server/src/routes/twofa.ts, packages/server/src/routes/users.ts, packages/server/src/middleware/auth.ts, packages/server/src/utils/jwt.ts, packages/client/src/pages/LoginPage.tsx, packages/client/src/pages/SetupPage.tsx, packages/client/src/pages/TwoFASetupPage.tsx, packages/client/src/context/AuthContext.tsx, packages/client/src/components/TwoFAKeySetup.tsx, packages/client/src/components/AuthShell.tsx, packages/client/src/components/settings/SecurityPanel.tsx
Permissions | Keeps household members limited to the accounts and actions they are allowed to use | packages/server/src/middleware/permissions.ts, packages/shared/src/permissionPresets.ts, packages/client/src/lib/permissionState.ts, packages/client/src/components/PermissionGate.tsx, packages/client/src/components/settings/UsersPanel.tsx, packages/client/src/components/settings/users/**
Bank sync | Brings bank transactions into the household records accurately and securely | packages/server/src/routes/simplefin.ts, packages/server/src/services/simplefin*.ts, packages/server/src/services/dailySync.ts, packages/server/src/services/scheduler.ts, packages/client/src/components/BankSyncPanel.tsx, packages/client/src/components/BankSyncSection.tsx, packages/client/src/components/settings/BankSyncPanel.tsx, packages/client/src/components/settings/simplefin.ts, packages/client/src/components/settings/SimpleFinCard.tsx, packages/client/src/components/settings/useSimpleFin.ts, packages/client/src/components/settings/banksync/**, packages/client/src/components/import/BankSyncSelect.tsx, packages/client/src/components/import/SyncReview.tsx
Money handling | Imports and records transaction amounts, where a mistake can corrupt household finances | packages/server/src/routes/import.ts, packages/server/src/routes/transactions.ts, packages/server/src/services/signConversion.ts, packages/server/src/services/venmoParser.ts, packages/server/src/services/duplicateDetector.ts, packages/server/src/services/transferDetector.ts, packages/server/src/services/transferSignal.ts, packages/server/src/services/importCommit.ts, packages/server/src/services/transferLinker.ts, packages/server/src/services/transferMatch.ts, packages/shared/src/csv.ts, packages/client/src/lib/formatters.ts, packages/client/src/lib/csvImportable.ts, packages/client/src/components/ManualImportModal.tsx, packages/client/src/pages/ImportPage.tsx, packages/client/src/components/import/**
Live data and database | Stores the household's real financial history, which must not be lost or changed incorrectly | data/**, packages/server/src/db/**
```

## Watch out for
- `data/` holds Robert's live financial data (`ledger.db` plus `ledger.db-wal`, which holds the
  most recent changes). Never write to, reset, migrate or delete it, and never point the dev
  server, Docker, tests or scripts at it; use test data or a copy. `npm run db:backup` copies
  only `ledger.db` and misses recent data, so ask Robert before any backup or restore.
- Amount sign convention is not intuitive: positive = money out, negative = money in, for
  every category type. Never infer income/expense from the amount sign — check
  `categories.type` instead, and use `fmtTransaction()` (`packages/client/src/lib/formatters.ts`)
  for display. Card CSVs and bank CSVs use opposite signs, and some institutions write
  negatives as `(123.45)`. Full rule in `.github/copilot-instructions.md` under "Project Learnings".
- All visual/styling values (colors, spacing, component patterns) are defined in
  `.github/design-system.jsx`, the single source of truth (`.github/mobile-prototype.jsx` for
  mobile layouts). Never hardcode hex colors or category colors — use CSS custom properties
  and `getCategoryColor()`.
- Permission checks: admin/owner bypass DB lookups entirely; member permissions are
  cached for 60s (`CACHE_TTL_MS` in `permissions.ts`) and must be invalidated via
  `invalidatePermissionCache(userId)` on change.
- Migrations must be backward-compatible (run on both fresh and existing databases) and
  must never delete data without a backup step.
- No `alert()`/`confirm()` in product UI — destructive actions use `ConfirmDeleteButton`.
- `.npmrc` sets `legacy-peer-deps=true`. Keep it when changing dependencies.

## Designs

Approved clickable designs live in `design/<issue>-<name>/`. For their feature, they
win on layout, content, wording, states, and behaviour. `DESIGN.md` summarizes the
site-wide look; `.github/design-system.jsx` remains its authoritative source, with
`.github/mobile-prototype.jsx` supplying mobile layout guidance. A feature design
does not silently change that visual system.

Use synthetic sample data only in designs and screenshots: this repository is public
and Ledger holds Robert's real finances. Never use the live database as design data.
This workflow supersedes the older new-mockup location instructions in the Copilot
doc; existing `.github/mockups/` files remain reference material.

## Reference material

- `PRODUCT.md`: users, roles, household workflows, and financial/product constraints.
- `DESIGN.md`: the existing light/dark tokens and component/mobile patterns, summarized
  from the authoritative design system rather than replacing it.

`.github/copilot-instructions.md` is a long-lived, actively maintained doc (written for
Copilot, but the content applies here too) covering the full design system, mobile
responsive rules, permission system, and a dated "Project Learnings" log of real bugs and
decisions. Read it before design or permissions work, and add to the Learnings Log when
you hit a similarly hard-won lesson.
