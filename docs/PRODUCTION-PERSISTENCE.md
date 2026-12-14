# Production persistence

How HEYA keeps business data (database, dashboard settings, applicant
documents) separate from application code, and what the application refuses
to do so that a code update can never replace or silently lose that data.

## Where data lives

| Data | Production location | Configured by |
| --- | --- | --- |
| SQLite database (WAL mode) | `/var/heya/data/website_data.sqlite` (+ `-wal`, `-shm`) | `SQLITE_DB_PATH` |
| Dashboard settings | `/var/heya/data/dashboard-settings.json` | `RENDER_DISK_MOUNT_PATH` (or `DASHBOARD_SETTINGS_PATH`) |
| Applicant documents, job images | `/var/heya/uploads/careers` | `CAREERS_UPLOAD_DIR` |
| Secrets / environment | `/var/heya/app/.env` | not in git, never deployed |
| Backups | `/var/heya/backups/<timestamp>-<sha>/` | deploy script |

Application code lives in `/var/heya/app`. None of the data locations are
inside it, and the deploy never copies data into or out of it.

## One resolver: `storage.js`

Every module (`db.js`, `careers-db.js`, `dashboard-settings-store.js`, all
document routes in `server.js`, `scripts/check-storage.js`) takes paths from
`storage.js`. There is no other path logic.

With `NODE_ENV=production` the process **refuses to start** when:

- `SQLITE_DB_PATH` or `CAREERS_UPLOAD_DIR` is not set explicitly, or there is
  neither `RENDER_DISK_MOUNT_PATH` nor `DASHBOARD_SETTINGS_PATH`;
- a path is relative, Windows-style (`C:\...`, backslashes) on Linux, or
  inside the application directory;
- variables conflict: `DATABASE_URL` and `SQLITE_DB_PATH` name different
  files, a PostgreSQL `DATABASE_URL` is set, `RENDER_DISK_MOUNT_PATH` and
  `RENDER_DATA_DIR` disagree, or the database is not inside the data dir.

Development (no `NODE_ENV=production`) keeps the old defaults:
`./website_data.sqlite`, `./data/dashboard-settings.json`,
`./data/uploads/careers`.

### Staging, smoke boots and tests

Set `HEYA_INSTANCE=staging` (or `smoke`, `test`). Any such instance is refused
if a path is inside the live data roots, `/var/heya/data` and
`/var/heya/uploads` by default (override with `HEYA_PRODUCTION_DATA_ROOTS`, comma-separated).
Symlinks are resolved first. Staging therefore cannot open the live database,
even by mistake. Example staging environment:

```
NODE_ENV=production
HEYA_INSTANCE=staging
SQLITE_DB_PATH=/var/heya/staging/data/website_data.sqlite
RENDER_DISK_MOUNT_PATH=/var/heya/staging/data
CAREERS_UPLOAD_DIR=/var/heya/staging/uploads/careers
SENDGRID_ENABLED=false
```

## Database start-up (`db.js`, `db-guard.js`)

Production only opens a database that already exists:

1. The file must be a non-empty regular file, readable and writable, in a
   writable directory (WAL needs it). The directory is never created.
2. It is opened with `fileMustExist: true`, so a missing file is an error,
   never a new empty database. Retries (`SQLITE_OPEN_ATTEMPTS`, default 8)
   only wait for a disk that is still mounting.
3. `journal_mode=WAL`, `foreign_keys=ON` and `busy_timeout=5000` are set as before.
4. Before any `CREATE`/`ALTER` runs, these checks happen:
   - `PRAGMA quick_check` (or the full `integrity_check` with
     `SQLITE_STARTUP_INTEGRITY=full`);
   - `PRAGMA foreign_key_check`. Violations stop start-up unless
     `SQLITE_ALLOW_FK_VIOLATIONS=1` is set after a human has reviewed them;
   - the required tables and identity / relationship columns
     (`REQUIRED_SCHEMA` in `db-guard.js`) must all be present. This
     catches a wrong path, an empty file, or an unrelated database.

Any failure stops the process with `[sqlite] FATAL: ...` and **nothing is
written**. No check uses record counts.

## Schema migrations (`careers-db.js`, `db.js`)

| Kind | Examples | Behaviour |
| --- | --- | --- |
| Additive, idempotent | `CREATE TABLE/INDEX IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN` when the column is missing, `updated_at` fill-ins | Run on every start. In `careers-db.js` they run as **one** `BEGIN IMMEDIATE ... COMMIT` transaction, so a failure rolls them all back. |
| Data back-fills | rejection-reason seed (only if the table is empty), offer-table copy (only if `career_offers` is empty), applicant identity links, offer history (only rows without them) | Only fill gaps. They never delete rows or overwrite existing values. Each runs in its own transaction. |
| Destructive | `career_job_applications` rebuild that adds the `job_posting_id` foreign key (`DROP` + `RENAME`) | **Never runs automatically in production.** Production already has the foreign key (verified on the 14 Dec 2026 backup), so it is a no-op there. |

Fixes made to the destructive migration, for any database that still needs it:

- **Column loss:** the rebuilt table used a fixed column list that predates
  `pipedrive_person_id`, `pipedrive_deal_id`, `rejection_reason_id` and
  `rejection_notes`, so their values would have been dropped. Every live
  column is now carried over.
- **Row count check:** the copy is checked against the original row count,
  and any mismatch aborts (rolls back) the rebuild.
- **Production gate:** it runs in production only for a single start with
  `HEYA_ALLOW_DESTRUCTIVE_MIGRATIONS=1`, after a verified backup.

Every deploy runs the new code's migrations against a **copy** first (smoke
boot), then `scripts/compare-schema.js` compares the copy with the verified
backup. If a table, column or index disappeared, or a table lost rows, the
deploy stops before production is touched.

Preserved identifiers: all primary keys, `application_code`, `applicant_code`,
`reference_code`, `submission_code` and the foreign-key columns are carried
over unchanged. Tests check this (see `test/persistence.test.js`).

## Dashboard settings (`dashboard-settings-store.js`)

- **Missing file:** in production the process refuses to start. It is created
  only in development, or once with `DASHBOARD_SETTINGS_ALLOW_INIT=1` for a
  first install.
- **Malformed JSON:**
  - In production the process refuses to start.
  - At run time, reads return HTTP 503 in production. Development uses
    in-memory defaults and logs a warning.
  - Writes are refused in both environments, so the broken file is **never**
    overwritten and account information cannot be reset to defaults.
- **Writes are validated:** the result must round-trip as JSON with a valid
  account e-mail and name.
- **Writes are atomic:** a temporary file in the same directory is written,
  `fsync`ed and then `rename`d over the original. The original file mode is
  kept, and new files get `0600`.

## Documents and uploads

- All reads (download, job images, per-applicant ZIP, bulk ZIP, AI
  document check) resolve `career_files.relative_path` through
  `resolveUploadPath()`. Absolute paths and `..` paths that would leave the
  uploads root are rejected and treated as "not found".
- In production a missing or unwritable `CAREERS_UPLOAD_DIR` stops start-up,
  so new documents are never written into a fresh, empty directory.
- `scripts/check-storage.js` opens the database **read-only** and, for every
  `career_files` row, reports a file that is missing, unreadable, not a file,
  a size mismatch, or an unsafe path. It counts unreferenced files on disk
  but never deletes anything. Output names only `career_files.id`, owner type
  and field, never applicant data.

  ```
  node scripts/check-storage.js --json /tmp/storage.json           # report
  node scripts/check-storage.js --baseline /tmp/storage.json       # only NEW problems fail
  node scripts/check-storage.js --strict                           # any problem fails
  ```

  The deploy records a baseline before switching and fails (rolls back the
  code) if a document that was fine before is missing afterwards. Documents
  that were already missing are reported as pre-existing.

## Live data in the dashboard

Every operational dashboard view (positions, applicants, talent pool,
employer submissions, screening, shortlisting, offers, notifications,
messages, settings) loads from the backend API, chiefly
`/api/admin/careers/dashboard`. Public vacancies and dashboard positions read
the same `career_job_postings` table; the public side shows `published` only.

Removed:
- the unused demo arrays `MOCK_POSITIONS` / `MOCK_APPLICANTS` (`positions-data.jsx`);
- the `data.js` script tag from the dashboard page. Its `HEYA_DATA` demo set was
  only used by component files the page does not load.

The functional constants remain: statuses, checklist items, default screening
criteria and completeness rules.

`seed-dummy-data.js` refuses to run with `NODE_ENV=production` or
`HEYA_INSTANCE=production`.

## Environment variables added

| Variable | Default | Purpose |
| --- | --- | --- |
| `HEYA_INSTANCE` | `production` when `NODE_ENV=production`, else `development` | `staging` / `smoke` / `test` enable the live-data guard |
| `HEYA_PRODUCTION_DATA_ROOTS` | `/var/heya/data,/var/heya/uploads` | roots non-production instances may not use |
| `DASHBOARD_SETTINGS_PATH` | `$RENDER_DISK_MOUNT_PATH/dashboard-settings.json` | explicit settings file |
| `DASHBOARD_SETTINGS_ALLOW_INIT` | unset | `1` = allow creating a missing settings file in production (first install only) |
| `SQLITE_STARTUP_INTEGRITY` | `quick` | `full` = run `integrity_check` at start |
| `SQLITE_ALLOW_FK_VIOLATIONS` | unset | `1` = start despite reviewed FK violations |
| `HEYA_ALLOW_DESTRUCTIVE_MIGRATIONS` | unset | `1` = allow the table-rebuild migration for one start |

The verified production `.env` (`SQLITE_DB_PATH`, `RENDER_DISK_MOUNT_PATH`,
`CAREERS_UPLOAD_DIR` under `/var/heya`) already satisfies every rule. **No
change to the live `.env` is needed.**

## Tests

`npm test` runs `test/persistence.test.js`:
- **Isolation:** temporary directories only, `HEYA_INSTANCE=test`, and e-mail,
  AI, CRM and social integrations switched off.
- **Real backup copy (optional):** set `HEYA_TEST_DB_COPY` (and
  `HEYA_TEST_SETTINGS_COPY`) to run the same checks against a copy of a real
  backup. The original file is hashed before and after to prove it was not
  modified.
