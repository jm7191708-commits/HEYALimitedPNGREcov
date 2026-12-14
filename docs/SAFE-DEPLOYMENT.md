# Safe deployment

Code is deployed separately from data. A deploy replaces files in
`/var/heya/app`. It never touches `/var/heya/data`, `/var/heya/uploads` or
`/var/heya/app/.env`, apart from taking backups. See
`docs/PRODUCTION-PERSISTENCE.md` for how the application protects that data
at start-up.

## Before deploying

1. The change is merged to `main` and the **CI** workflow has passed for that
   exact commit. CI runs `npm test`, the isolated persistence suite.
2. If the change touches the schema, read the diff of `careers-db.js` /
   `db.js`. Only additive changes run automatically. See the migration table
   in PRODUCTION-PERSISTENCE.md.
3. Optional, recommended for schema changes: run the suite against a **copy**
   of the latest backup. Never point a test at `/var/heya/data`.

   ```
   HEYA_TEST_DB_COPY=/path/to/copy/website_data.sqlite \
   HEYA_TEST_SETTINGS_COPY=/path/to/copy/dashboard-settings.json npm test
   ```

4. Make sure the server has free disk space. The deploy needs `MIN_FREE_MB`
   plus twice the database size on the releases, backups and /tmp file systems.

## Deploying (manual only)

Pushing to `main` **no longer deploys**. Deploying is a manual action:

GitHub → Actions → **Deploy to VPS (manual)** → Run workflow:

- `sha`: the full 40-character commit to deploy
- `confirm`: type `deploy`

The workflow refuses unless:
- it is run from `main`;
- the commit is on `origin/main`;
- CI succeeded for that commit;
- the release tarball contains no `.env`, database, settings, uploads,
  backups or credential files.

It needs the repository secrets `VPS_SSH_PRIVATE_KEY`, `VPS_KNOWN_HOSTS`,
`VPS_HOST`, `VPS_PORT` and `VPS_DEPLOY_USER`, plus the `production`
environment. Add required reviewers to that environment for a second pair
of eyes.

On the server, `/usr/local/sbin/heya-deploy` (from `deploy/heya-deploy.sh`)
then:

1. locks (one deploy at a time) and checks the configuration, the database,
   the settings file, the uploads folder and the free disk space;
2. unpacks the release into a new directory and runs `npm ci --omit=dev`;
   checks native modules and JS syntax;
3. **takes the backups, all mandatory**, into
   `/var/heya/backups/<UTC time>-<sha>/`:
   - `website_data.sqlite`: online backup API (WAL-safe) and integrity check
   - `dashboard-settings.json`: copied, and validated as JSON
   - `app-code/`: the current code
   - `uploads/`: a hard-link snapshot, checked against `uploads.manifest`
   - `PREVIOUS_REVISION`, `NEW_REVISION`
   - `SHA256SUMS`: written, then verified
   - `storage-before.json`: the state of every recorded document
4. **smoke boot**: starts the new code on `127.0.0.1:$SMOKE_PORT` with
   `HEYA_INSTANCE=smoke` against **copies** of the database, settings and
   uploads, so its migrations run on the copy. Then `compare-schema.js`
   checks the copy against the backup. A missing table, column or index, or
   lost rows, stops the deploy here. Production is still untouched.
5. syncs the code into `/var/heya/app`. It excludes `.env*`, `data/`,
   `uploads/`, `backups/`, `*.sqlite*`, `*.db`, `dashboard-settings.json`,
   credentials and the PM2 configuration;
6. runs `pm2 reload heya-limited`. The existing PM2 definition and
   environment are kept;
7. checks `/health`, then runs `check-storage.js --baseline` against the
   step-3 baseline. If a document that existed before is now missing, the
   deploy fails.

If step 7 fails, the script restores the previous code and reloads PM2
again (automatic rollback, below).

### Installing or updating the server script (one time, by hand)

```
install -o root -g root -m 0755 deploy/heya-deploy.sh /usr/local/sbin/heya-deploy
# /etc/heya/deploy.conf must now contain UPLOADS_DIR=/var/heya/uploads/careers
```

The new script needs `UPLOADS_DIR`. Without it the script refuses to run.

## After deploying

```
pm2 logs heya-limited --lines 100        # look for "[sqlite] validation ok" and no FATAL
curl -fsS http://127.0.0.1:<port>/health
node /var/heya/app/scripts/check-storage.js      # read-only document report
```

Then check the public vacancies page and sign in to the dashboard: positions,
applicants and settings should be the same as before the deploy.

## Rollback

### Automatic (code only)

If the health check or the document check fails after the switch, the
script syncs `app-code/` from the backup back into `/var/heya/app` and
reloads PM2. **The database and settings are never restored automatically**:
the running app may already have stored new applications, so an automatic
restore would lose them.

### Manual code rollback

Re-run **Deploy to VPS (manual)** with the previous commit SHA. It is in the
backup folder as `PREVIOUS_REVISION`. The same backups and checks run again.
The code is backward-compatible with the data: the test suite starts the
previous release on a database already used by the new code (test 20).

### Manual data restore (last resort)

Only when the data itself is damaged, and only after deciding what will
happen to records written since the backup. Every record created after the
backup timestamp is lost by a restore.

```
pm2 stop heya-limited
cd /var/heya/backups/<backup-folder>
sha256sum -c SHA256SUMS                                  # backup is intact
TS=$(date -u +%Y%m%d-%H%M%S)
mkdir -p /var/heya/backups/pre-restore-$TS                # keep the current state
cp -a /var/heya/data/website_data.sqlite* /var/heya/data/dashboard-settings.json /var/heya/backups/pre-restore-$TS/
cp website_data.sqlite /var/heya/data/website_data.sqlite
rm -f /var/heya/data/website_data.sqlite-wal /var/heya/data/website_data.sqlite-shm
cp dashboard-settings.json /var/heya/data/dashboard-settings.json
chown heya:heya /var/heya/data/website_data.sqlite /var/heya/data/dashboard-settings.json
pm2 start heya-limited
```

To restore documents, copy missing files from `uploads/` in the backup
folder (`rsync -a --ignore-existing`). Never `--delete`.

## Never

- Never point staging, a smoke boot or a test at `/var/heya/data` or
  `/var/heya/uploads`. The application refuses it when `HEYA_INSTANCE` is
  not `production`.
- Never commit or upload `.env`, `*.sqlite*`, `dashboard-settings.json`,
  uploads or backups. `.gitignore`, the workflow and the server script all
  block them.
- Never set `HEYA_ALLOW_DESTRUCTIVE_MIGRATIONS=1`,
  `SQLITE_ALLOW_FK_VIOLATIONS=1` or `DASHBOARD_SETTINGS_ALLOW_INIT=1`
  permanently. Use them for a single, reviewed start and then remove them.
- Never run `seed-dummy-data.js` on the server. It refuses in production.
