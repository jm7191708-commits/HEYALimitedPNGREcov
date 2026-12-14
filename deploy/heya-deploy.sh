#!/usr/bin/env bash
# HEYA production deploy script (runs on the VPS as root via a restricted sudo rule).
#
# Install (once, by hand, as root):
#   install -o root -g root -m 0755 deploy/heya-deploy.sh /usr/local/sbin/heya-deploy
#   install -o root -g root -m 0644 deploy/deploy.conf.example /etc/heya/deploy.conf   # then edit
#
# Usage:  heya-deploy <40-char git sha>   < release.tar.gz
#
# What it does, in order. Production is not touched until step 6:
#   1. take an exclusive lock (one deploy at a time)
#   2. unpack the release tarball (from stdin) into a NEW directory under $RELEASES_DIR
#   3. npm ci --omit=dev in that directory, verify native modules, syntax-check JS
#   4. back up (all mandatory, deploy stops if any fails): WAL-safe SQLite
#      snapshot + integrity check, dashboard settings, current app code,
#      hard-link snapshot + manifest of the uploads, SHA-256 checksums,
#      previous/new revision, storage baseline of every recorded document
#   5. smoke-boot the new release on $SMOKE_PORT against COPIES of the data,
#      then compare the copy with the backup: no table, column, index or row
#      may disappear (scripts/compare-schema.js)
#   6. copy the release code into $APP_DIR (never .env, data, uploads, PM2 config)
#   7. pm2 reload (existing PM2 process definition and env are kept)
#   8. health check + document check against the step-4 baseline; on failure
#      restore the previous CODE and reload again
# Rollback never restores the database or settings: they may already hold new
# production records written by the running app. Restoring data is a manual,
# deliberate step (docs/SAFE-DEPLOYMENT.md).
# Nothing is ever deleted from $RELEASES_DIR or $BACKUP_DIR.

set -Eeuo pipefail
umask 022

CONF_FILE="/etc/heya/deploy.conf"

log()  { printf '[deploy %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
die()  { log "ERROR: $*"; exit 1; }

[[ ${EUID} -eq 0 ]] || die "must run as root (via sudo)"
[[ -f "$CONF_FILE" ]] || die "missing $CONF_FILE (copy deploy/deploy.conf.example)"
[[ "$(stat -c '%u' "$CONF_FILE")" == "0" ]] || die "$CONF_FILE must be owned by root"
[[ "$(stat -c '%a' "$CONF_FILE")" =~ ^[0-7][0-5][0-5]$ ]] || die "$CONF_FILE must not be group/world writable"
# shellcheck source=/dev/null
source "$CONF_FILE"

: "${APP_DIR:?}" "${RELEASES_DIR:?}" "${BACKUP_DIR:?}" "${DATA_DB:?}" "${SETTINGS_FILE:?}"
: "${APP_USER:?}" "${APP_GROUP:?}" "${PM2_USER:?}" "${PM2_APP_NAME:?}" "${NODE_BIN_DIR:?}"
: "${HEALTH_URL:?}" "${SMOKE_PORT:?}" "${REQUIRED_NODE_MAJOR:?}" "${UPLOADS_DIR:?}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-120}"
SMOKE_TIMEOUT="${SMOKE_TIMEOUT:-120}"
MIN_FREE_MB="${MIN_FREE_MB:-1024}"
LOCK_FILE="${LOCK_FILE:-/run/lock/heya-deploy.lock}"

SHA="${1:-}"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "usage: heya-deploy <40-char lowercase git sha> < release.tar.gz"

# Files and folders in $APP_DIR that belong to the server, not to the code.
# They are never copied in from a release and never overwritten.
RUNTIME_EXCLUDES=(
  --exclude=/.env --exclude='/.env.*' --exclude=/data/ --exclude=/uploads/ --exclude=/backups/
  --exclude='*.sqlite' --exclude='*.sqlite-*' --exclude='*.db' --exclude='dashboard-settings.json'
  --exclude=/logs/ --exclude='*.log' --exclude='/ecosystem.config.*'
  --exclude=/.git/ --exclude=.git-credentials --exclude=/REVISION
)

# ---- 1. lock ---------------------------------------------------------------
exec 9>"$LOCK_FILE"
flock -n 9 || die "another deploy is running (lock $LOCK_FILE)"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)-${SHA:0:12}"
RELEASE="$RELEASES_DIR/$STAMP"
BACKUP="$BACKUP_DIR/$STAMP"
SMOKE_DIR=""
SMOKE_PID_FILE=""
SWITCHED=0
APP_DIR_MODE=""
APP_DIR_OWNER=""

APP_HOME="$(getent passwd "$APP_USER" | cut -d: -f6)" || die "user $APP_USER not found"
PM2_HOME_DIR="$(getent passwd "$PM2_USER" | cut -d: -f6)" || die "user $PM2_USER not found"
SAFE_PATH="$NODE_BIN_DIR:/usr/local/bin:/usr/bin:/bin"

# Run a command as the app user with a clean, explicit environment and PATH,
# so npm / node-gyp always see the same node, python3, make and g++.
as_app() {
  runuser -u "$APP_USER" -- env -i HOME="$APP_HOME" USER="$APP_USER" PATH="$SAFE_PATH" LANG=C.UTF-8 "$@"
}
as_pm2() {
  runuser -u "$PM2_USER" -- env -i HOME="$PM2_HOME_DIR" USER="$PM2_USER" PATH="$SAFE_PATH" LANG=C.UTF-8 "$@"
}

stop_smoke() {
  if [[ -n "$SMOKE_PID_FILE" && -s "$SMOKE_PID_FILE" ]]; then
    local pid; pid="$(cat "$SMOKE_PID_FILE")"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
      kill -9 "$pid" 2>/dev/null || true
    fi
  fi
}

cleanup() {
  stop_smoke
  # The smoke directory only holds a temporary COPY of the data; remove it so
  # production data does not linger in /tmp.
  [[ -n "$SMOKE_DIR" && "$SMOKE_DIR" == /tmp/heya-smoke.* ]] && rm -rf -- "$SMOKE_DIR"
}
trap cleanup EXIT

health_ok() {
  # $1 = url, $2 = timeout seconds. Needs 3 consecutive "OK" responses.
  local url="$1" deadline=$((SECONDS + $2)) streak=0
  while (( SECONDS < deadline )); do
    if [[ "$(curl -fsS --max-time 5 "$url" 2>/dev/null || true)" == "OK" ]]; then
      streak=$((streak + 1)); (( streak >= 3 )) && return 0
    else
      streak=0
    fi
    sleep 2
  done
  return 1
}

sync_code() {
  # $1 = source dir (release or snapshot). Copies code into $APP_DIR without
  # touching runtime files, then mirrors node_modules exactly.
  local src="$1"
  rsync -a "${RUNTIME_EXCLUDES[@]}" --exclude=/node_modules/ "$src"/ "$APP_DIR"/
  rsync -a --delete "$src"/node_modules/ "$APP_DIR"/node_modules/
  chmod "$APP_DIR_MODE" "$APP_DIR"
  chown "$APP_DIR_OWNER" "$APP_DIR"
}

rollback() {
  log "ROLLING BACK code to the snapshot in $BACKUP/app-code"
  sync_code "$BACKUP/app-code"
  as_pm2 pm2 reload "$PM2_APP_NAME" || log "pm2 reload during rollback returned an error"
  if health_ok "$HEALTH_URL" "$HEALTH_TIMEOUT"; then
    log "Rollback complete: previous code is serving and healthy."
  else
    log "CRITICAL: previous code is NOT healthy after rollback. Manual intervention needed."
    log "See docs/SAFE-DEPLOYMENT.md (Rollback). Backup: $BACKUP"
  fi
}

on_error() {
  local line="$1"
  trap - ERR
  log "Step failed (line $line)."
  if (( SWITCHED == 1 )); then
    rollback
  else
    log "Production was not changed. New release left for inspection: $RELEASE"
  fi
  exit 1
}
trap 'on_error $LINENO' ERR

# ---- preflight -------------------------------------------------------------
log "Deploying $SHA"
for cmd in tar flock rsync curl runuser getent; do
  command -v "$cmd" >/dev/null || die "required command missing: $cmd"
done
[[ -d "$APP_DIR" ]] || die "APP_DIR $APP_DIR does not exist"
[[ -f "$DATA_DB" && -s "$DATA_DB" ]] || die "database $DATA_DB not found or empty; refusing to deploy"
[[ -f "$SETTINGS_FILE" ]] || die "dashboard settings $SETTINGS_FILE not found; refusing to deploy (restore it from $BACKUP_DIR first)"
[[ -d "$UPLOADS_DIR" ]] || die "uploads directory $UPLOADS_DIR not found; refusing to deploy"
for cmd in sha256sum find cp df; do command -v "$cmd" >/dev/null || die "required command missing: $cmd"; done
[[ -x "$NODE_BIN_DIR/node" && -x "$NODE_BIN_DIR/npm" ]] || die "node/npm not found in NODE_BIN_DIR=$NODE_BIN_DIR"

NODE_VERSION="$(as_app node --version)"
[[ "$NODE_VERSION" =~ ^v${REQUIRED_NODE_MAJOR}\. ]] || die "node $NODE_VERSION found, need major $REQUIRED_NODE_MAJOR"
log "node $NODE_VERSION, npm $(as_app npm --version)"

as_pm2 pm2 describe "$PM2_APP_NAME" >/dev/null 2>&1 || die "PM2 process '$PM2_APP_NAME' not found for user $PM2_USER"

mkdir -p "$RELEASES_DIR" "$BACKUP_DIR"
# Space needed: MIN_FREE_MB headroom plus room for the database backup and
# its smoke copy (2x the live DB incl. WAL), on every filesystem we write to.
DB_MB=$(( ( $(stat -c '%s' "$DATA_DB") + $( [[ -f "$DATA_DB-wal" ]] && stat -c '%s' "$DATA_DB-wal" || echo 0 ) ) / 1048576 + 1 ))
for target in "$RELEASES_DIR" "$BACKUP_DIR" /tmp; do
  FREE_MB="$(df -Pm "$target" | awk 'NR==2 {print $4}')"
  NEED_MB=$(( MIN_FREE_MB + 2 * DB_MB ))
  (( FREE_MB >= NEED_MB )) || die "only ${FREE_MB}MB free on $target (need ${NEED_MB}MB). Old releases/backups are never removed automatically; prune them by hand."
done

APP_DIR_MODE="$(stat -c '%a' "$APP_DIR")"
APP_DIR_OWNER="$(stat -c '%U:%G' "$APP_DIR")"

# ---- 2. unpack release -----------------------------------------------------
[[ ! -e "$RELEASE" ]] || die "$RELEASE already exists"
install -d -o "$APP_USER" -g "$APP_GROUP" -m 0755 "$RELEASE"
log "Unpacking release into $RELEASE"
runuser -u "$APP_USER" -- tar -xzf - -C "$RELEASE" --no-same-owner --no-same-permissions
for f in package.json package-lock.json server.js storage.js db-guard.js scripts/verify-native.js scripts/backup-sqlite.js scripts/check-storage.js scripts/compare-schema.js; do
  [[ -f "$RELEASE/$f" ]] || die "release is missing $f"
done
# A release must never carry secrets or data. git archive never includes them;
# this is a second guard.
FORBIDDEN="$(cd "$RELEASE" && find . \( -name node_modules -prune \) -o -type f \( \
  -name '.env' -o \( -name '.env.*' ! -name '.env.example' \) -o -name '*.sqlite' -o -name '*.sqlite-*' \
  -o -name '*.db' -o -name 'dashboard-settings.json' -o -name '.git-credentials' -o -name '*.tar.gz' \
  -o -path './uploads/*' -o -path './data/*' -o -path './backups/*' \) -print | head -20)"
[[ -z "$FORBIDDEN" ]] || die "release contains secrets, data or backups; refusing: $FORBIDDEN"
echo "$SHA" > "$RELEASE/REVISION"
chown "$APP_USER:$APP_GROUP" "$RELEASE/REVISION"

# ---- 3. install + validate (in the release dir only) -----------------------
log "npm ci --omit=dev"
as_app bash -c "cd '$RELEASE' && npm ci --omit=dev --no-audit --no-fund"
log "Verifying native modules"
as_app bash -c "cd '$RELEASE' && node scripts/verify-native.js"
log "Syntax check"
as_app bash -c "cd '$RELEASE' && find . -path ./node_modules -prune -o \( -name '*.js' -o -name '*.cjs' -o -name '*.mjs' \) -type f -print0 | xargs -0 -n1 node --check"

# ---- 4. backups ------------------------------------------------------------
install -d -o "$APP_USER" -g "$APP_GROUP" -m 0750 "$BACKUP"
log "Backing up SQLite (online backup API, WAL-safe) to $BACKUP"
as_app bash -c "cd '$RELEASE' && node scripts/backup-sqlite.js '$DATA_DB' '$BACKUP/website_data.sqlite'"
[[ -s "$BACKUP/website_data.sqlite" ]] || die "database backup was not created"

log "Backing up dashboard settings"
cp -p -- "$SETTINGS_FILE" "$BACKUP/dashboard-settings.json"
as_app node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$BACKUP/dashboard-settings.json" \
  || die "dashboard settings are not valid JSON; refusing to deploy (the live file was not changed)"

log "Snapshotting current code to $BACKUP/app-code"
rsync -a "${RUNTIME_EXCLUDES[@]}" "$APP_DIR"/ "$BACKUP/app-code"/
PREVIOUS_REVISION="$( [[ -f "$APP_DIR/REVISION" ]] && cat "$APP_DIR/REVISION" || echo unknown )"
echo "$PREVIOUS_REVISION" > "$BACKUP/PREVIOUS_REVISION"
echo "$SHA" > "$BACKUP/NEW_REVISION"
log "Previous revision: $PREVIOUS_REVISION"

# Uploads: hard-link snapshot (instant, no extra space for unchanged files;
# protects against deletion or replacement of existing documents). Falls back
# to a full copy when the backup dir is on another filesystem.
log "Snapshotting uploads ($UPLOADS_DIR) to $BACKUP/uploads"
if ! cp -al -- "$UPLOADS_DIR" "$BACKUP/uploads" 2>/dev/null; then
  rm -rf -- "$BACKUP/uploads"
  log "Hard-link snapshot not possible (different filesystem); copying uploads instead"
  rsync -a -- "$UPLOADS_DIR"/ "$BACKUP/uploads"/
fi
( cd "$UPLOADS_DIR" && find . -type f -printf '%P\t%s\n' | LC_ALL=C sort ) > "$BACKUP/uploads.manifest"
( cd "$BACKUP/uploads" && find . -type f -printf '%P\t%s\n' | LC_ALL=C sort ) | cmp -s - "$BACKUP/uploads.manifest" \
  || die "uploads snapshot does not match the live uploads; refusing to deploy"
log "Uploads snapshot verified ($(wc -l < "$BACKUP/uploads.manifest") files)"

( cd "$BACKUP" && sha256sum website_data.sqlite dashboard-settings.json uploads.manifest PREVIOUS_REVISION NEW_REVISION > SHA256SUMS \
  && sha256sum -c --quiet SHA256SUMS ) || die "backup checksum verification failed"
chown -R "$APP_USER:$APP_GROUP" "$BACKUP"/SHA256SUMS "$BACKUP"/uploads.manifest "$BACKUP"/*REVISION
log "Backup checksums written and verified: $BACKUP/SHA256SUMS"

# Baseline of every recorded document (read-only). Problems that already
# exist now are "pre-existing"; only new ones after the switch fail the deploy.
as_app bash -c "cd '$RELEASE' && node scripts/check-storage.js --db '$DATA_DB' --uploads '$UPLOADS_DIR' --json '$BACKUP/storage-before.json'" \
  || die "document check could not run against the live database"

# ---- 5. smoke boot against copies -----------------------------------------
if curl -fsS --max-time 2 "http://127.0.0.1:$SMOKE_PORT/health" >/dev/null 2>&1; then
  die "smoke port $SMOKE_PORT is already in use"
fi
SMOKE_DIR="$(mktemp -d /tmp/heya-smoke.XXXXXX)"
mkdir -p "$SMOKE_DIR/uploads/careers"
cp -- "$BACKUP/website_data.sqlite" "$SMOKE_DIR/website_data.sqlite"
cp -- "$BACKUP/dashboard-settings.json" "$SMOKE_DIR/dashboard-settings.json"
SMOKE_PID_FILE="$SMOKE_DIR/server.pid"
chown -R "$APP_USER:$APP_GROUP" "$SMOKE_DIR"
chmod 0700 "$SMOKE_DIR"
log "Smoke-booting release on 127.0.0.1:$SMOKE_PORT (data copies in $SMOKE_DIR, no .env loaded)"
# The release has no .env, so no production secrets are loaded and no external
# service is contacted with real credentials. Server output stays on the VPS.
# The background subshell must not inherit this script's ERR/EXIT traps,
# otherwise stopping the smoke server would run the failure handler in it.
( trap - ERR EXIT; set +e
  as_app bash -c "cd '$RELEASE' && echo \$\$ > '$SMOKE_PID_FILE' && exec env \
    NODE_ENV=production HEYA_INSTANCE=smoke HOST=127.0.0.1 PORT='$SMOKE_PORT' \
    SQLITE_DB_PATH='$SMOKE_DIR/website_data.sqlite' \
    RENDER_DISK_MOUNT_PATH='$SMOKE_DIR' \
    CAREERS_UPLOAD_DIR='$SMOKE_DIR/uploads/careers' \
    SENDGRID_ENABLED=false \
    node server.js" > "$RELEASE/.smoke.log" 2>&1 ) &
if ! health_ok "http://127.0.0.1:$SMOKE_PORT/health" "$SMOKE_TIMEOUT"; then
  log "Smoke boot failed. Server output kept at $RELEASE/.smoke.log"
  false
fi
HOME_STATUS="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:$SMOKE_PORT/")"
[[ "$HOME_STATUS" == "200" ]] || { log "Smoke: GET / returned $HOME_STATUS"; false; }
log "Smoke boot healthy (/health OK, / 200)"
stop_smoke

# The new code has now run its startup migrations on the copy. Nothing may
# have been removed: tables, columns, indexes and rows must all still exist.
log "Comparing the smoke copy with the backup (schema and row counts)"
as_app bash -c "cd '$RELEASE' && node scripts/compare-schema.js '$BACKUP/website_data.sqlite' '$SMOKE_DIR/website_data.sqlite'" \
  || { log "New code changed or removed existing data on the copy; production was not touched."; false; }

# ---- 6. switch code ------------------------------------------------------
log "Switching $APP_DIR to $SHA"
SWITCHED=1
sync_code "$RELEASE"

# ---- 7. reload -----------------------------------------------------------
# No --update-env: PM2 keeps the process's stored script, cwd and environment.
log "pm2 reload $PM2_APP_NAME"
as_pm2 pm2 reload "$PM2_APP_NAME"

# ---- 8. health check -----------------------------------------------------
if ! health_ok "$HEALTH_URL" "$HEALTH_TIMEOUT"; then
  log "Health check failed on $HEALTH_URL"
  false
fi

log "Checking recorded documents against the pre-deploy baseline"
if ! as_app bash -c "cd '$APP_DIR' && node scripts/check-storage.js --db '$DATA_DB' --uploads '$UPLOADS_DIR' --baseline '$BACKUP/storage-before.json' --json '$BACKUP/storage-after.json'"; then
  log "Documents that were present before the deploy are now missing or changed."
  false
fi

trap - ERR
echo "$(date -u +%FT%TZ) $SHA $RELEASE $BACKUP" >> "$RELEASES_DIR/deployments.log"
log "Deploy OK: $SHA is live. Release: $RELEASE  Backup: $BACKUP"
