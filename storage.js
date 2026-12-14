// Central resolution of every persistent storage location used by the app.
//
// All backend modules (db.js, careers-db.js, dashboard-settings-store.js,
// server.js routes) and the maintenance scripts read paths from here, so the
// database, dashboard settings and uploaded documents can never be resolved
// differently in two places.
//
// Production (NODE_ENV=production) is strict: every location must be given
// explicitly as an absolute path outside the application directory, and
// conflicting variables stop the process instead of silently falling back to a
// new, empty store. Local development keeps the previous app-relative
// defaults (./website_data.sqlite, ./data/...).
//
// Non-production instances (HEYA_INSTANCE=staging | smoke | test) are refused if
// any path points into the live production data roots, so staging and deploy
// smoke boots can never open the live database by accident.
import "./env.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
export const APP_ROOT = path.dirname(__filename);

const DEFAULT_PRODUCTION_DATA_ROOTS = ["/var/heya/data", "/var/heya/uploads"];
const DB_FILE_NAME = "website_data.sqlite";
const SETTINGS_FILE_NAME = "dashboard-settings.json";

export class StorageConfigError extends Error {
  constructor(problems) {
    super(`Invalid storage configuration:\n  - ${problems.join("\n  - ")}`);
    this.name = "StorageConfigError";
    this.problems = problems;
  }
}

const clean = (value) => String(value ?? "").trim();
const looksLikeWindowsPath = (value) => /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("\\\\") || value.includes("\\");

const isInside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
};

// Resolve symlinks when the path (or its nearest existing parent) exists, so
// a symlink cannot be used to slip past the "inside X" checks.
const realish = (target) => {
  let current = target;
  const tail = [];
  while (current && !fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return target;
    tail.unshift(path.basename(current));
    current = parent;
  }
  try {
    return path.join(fs.realpathSync(current), ...tail);
  } catch {
    return target;
  }
};

/**
 * Pure resolver (no side effects) so it can be unit tested with any env.
 * Returns the resolved configuration or throws StorageConfigError.
 */
export const resolveStorageConfig = (env = process.env, { appRoot = APP_ROOT, platform = process.platform } = {}) => {
  const problems = [];
  const warnings = [];
  const isProduction = clean(env.NODE_ENV) === "production";
  const instance = (clean(env.HEYA_INSTANCE) || (isProduction ? "production" : "development")).toLowerCase();
  const isLiveInstance = instance === "production";

  // Every path value is checked the same way before use.
  const checkPath = (name, raw) => {
    const value = clean(raw);
    if (!value) return null;
    if (platform !== "win32" && looksLikeWindowsPath(value)) {
      problems.push(`${name}="${value}" is a Windows-style path; this server needs a POSIX path.`);
      return null;
    }
    if (isProduction && !path.isAbsolute(value)) {
      problems.push(`${name}="${value}" must be an absolute path in production.`);
      return null;
    }
    return path.resolve(value);
  };

  // ---- data directory (settings live here; DB must too in production) ----
  const renderDisk = checkPath("RENDER_DISK_MOUNT_PATH", env.RENDER_DISK_MOUNT_PATH);
  const renderData = checkPath("RENDER_DATA_DIR", env.RENDER_DATA_DIR);
  if (renderDisk && renderData && renderDisk !== renderData) {
    problems.push(`RENDER_DISK_MOUNT_PATH (${renderDisk}) and RENDER_DATA_DIR (${renderData}) disagree; set only one.`);
  }
  const dataDir = renderDisk || renderData || null;

  // ---- database ----
  const databaseUrl = clean(env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRESQL_URL);
  let urlDbPath = null;
  if (/^postgres(?:ql)?:\/\//i.test(databaseUrl)) {
    const message = "A PostgreSQL DATABASE_URL is set, but this application stores data in SQLite only.";
    if (isProduction) problems.push(`${message} Remove it so it cannot be mistaken for the live database.`);
    else warnings.push(message);
  } else if (/^(sqlite|file):\/\//i.test(databaseUrl)) {
    urlDbPath = checkPath("DATABASE_URL", databaseUrl.replace(/^(sqlite|file):\/\//i, ""));
  } else if (databaseUrl) {
    problems.push("DATABASE_URL is set to an unrecognised value; use SQLITE_DB_PATH instead.");
  }
  const envDbPath = checkPath("SQLITE_DB_PATH", env.SQLITE_DB_PATH);
  if (urlDbPath && envDbPath && urlDbPath !== envDbPath) {
    problems.push(`DATABASE_URL (${urlDbPath}) and SQLITE_DB_PATH (${envDbPath}) point at different databases; set only SQLITE_DB_PATH.`);
  }

  let dbPath = envDbPath || urlDbPath;
  let dbSource = envDbPath ? "SQLITE_DB_PATH" : urlDbPath ? "DATABASE_URL" : null;
  if (!dbPath) {
    if (isProduction) {
      problems.push("SQLITE_DB_PATH must be set explicitly in production (e.g. /var/heya/data/website_data.sqlite).");
    } else if (dataDir) {
      dbPath = path.join(dataDir, DB_FILE_NAME);
      dbSource = "RENDER_DISK_MOUNT_PATH";
    } else {
      dbPath = path.join(appRoot, DB_FILE_NAME);
      dbSource = "development default";
    }
  }

  // ---- dashboard settings ----
  const explicitSettings = checkPath("DASHBOARD_SETTINGS_PATH", env.DASHBOARD_SETTINGS_PATH);
  let settingsPath = explicitSettings;
  let settingsSource = explicitSettings ? "DASHBOARD_SETTINGS_PATH" : null;
  if (!settingsPath) {
    if (dataDir) {
      settingsPath = path.join(dataDir, SETTINGS_FILE_NAME);
      settingsSource = "RENDER_DISK_MOUNT_PATH";
    } else if (isProduction) {
      problems.push("Set RENDER_DISK_MOUNT_PATH (or DASHBOARD_SETTINGS_PATH) in production so dashboard settings are found.");
    } else {
      settingsPath = path.join(appRoot, "data", SETTINGS_FILE_NAME);
      settingsSource = "development default";
    }
  }

  // ---- uploads ----
  let uploadsRoot = checkPath("CAREERS_UPLOAD_DIR", env.CAREERS_UPLOAD_DIR);
  let uploadsSource = uploadsRoot ? "CAREERS_UPLOAD_DIR" : null;
  if (!uploadsRoot) {
    if (isProduction) {
      problems.push("CAREERS_UPLOAD_DIR must be set explicitly in production (e.g. /var/heya/uploads/careers).");
    } else {
      uploadsRoot = path.join(appRoot, "data", "uploads", "careers");
      uploadsSource = "development default";
    }
  }

  // ---- production-only consistency rules ----
  if (isProduction) {
    const located = [
      ["SQLITE_DB_PATH", dbPath],
      ["dashboard settings", settingsPath],
      ["CAREERS_UPLOAD_DIR", uploadsRoot],
      ["RENDER_DISK_MOUNT_PATH", dataDir]
    ];
    for (const [name, value] of located) {
      if (value && isInside(realish(value), realish(appRoot))) {
        problems.push(`${name} (${value}) is inside the application directory (${appRoot}); production data must live outside it so code updates cannot replace it.`);
      }
    }
    if (dbPath && dataDir && path.dirname(dbPath) !== dataDir) {
      problems.push(`SQLITE_DB_PATH (${dbPath}) is not inside RENDER_DISK_MOUNT_PATH (${dataDir}); the settings and database would be split across locations.`);
    }
    if (dbPath && uploadsRoot && isInside(dbPath, uploadsRoot)) {
      problems.push("SQLITE_DB_PATH must not be inside CAREERS_UPLOAD_DIR.");
    }
  }

  // ---- staging / smoke / test must never touch live data ----
  if (!isLiveInstance) {
    const protectedRoots = (clean(env.HEYA_PRODUCTION_DATA_ROOTS)
      ? clean(env.HEYA_PRODUCTION_DATA_ROOTS).split(/[,:]/).map(clean).filter(Boolean)
      : DEFAULT_PRODUCTION_DATA_ROOTS).map((root) => path.resolve(root));
    for (const [name, value] of [["database", dbPath], ["dashboard settings", settingsPath], ["uploads", uploadsRoot], ["data dir", dataDir]]) {
      if (!value) continue;
      const resolved = realish(value);
      const hit = protectedRoots.find((root) => isInside(resolved, realish(root)));
      if (hit) {
        problems.push(`HEYA_INSTANCE=${instance} may not use live production storage: ${name} ${value} is inside ${hit}.`);
      }
    }
  }

  if (problems.length) throw new StorageConfigError(problems);

  return Object.freeze({
    isProduction,
    instance,
    appRoot,
    dataDir,
    dbPath,
    settingsPath,
    uploadsRoot,
    sources: Object.freeze({ db: dbSource, settings: settingsSource, uploads: uploadsSource }),
    warnings: Object.freeze(warnings)
  });
};

/**
 * Resolve a career_files.relative_path against the uploads root. Returns null
 * when the stored path is empty, absolute, or would escape the uploads root.
 */
export const resolveUploadPathIn = (uploadsRoot, relativePath) => {
  const rel = String(relativePath ?? "");
  if (!rel || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.includes("\0")) return null;
  const absolute = path.resolve(uploadsRoot, rel);
  return isInside(absolute, uploadsRoot) && absolute !== path.resolve(uploadsRoot) ? absolute : null;
};

const loadStorageConfig = () => {
  try {
    const config = resolveStorageConfig();
    for (const warning of config.warnings) console.warn(`[storage] warning: ${warning}`);
    return config;
  } catch (err) {
    console.error(`[storage] ${err.message}`);
    console.error("[storage] Refusing to start: fix the environment (see docs/PRODUCTION-PERSISTENCE.md).");
    process.exit(1);
  }
};

export const storage = loadStorageConfig();
export const resolveUploadPath = (relativePath) => resolveUploadPathIn(storage.uploadsRoot, relativePath);

export const describeStorage = (config = storage) =>
  `instance=${config.instance} production=${config.isProduction} ` +
  `db=${config.dbPath} (${config.sources.db}) settings=${config.settingsPath} (${config.sources.settings}) ` +
  `uploads=${config.uploadsRoot} (${config.sources.uploads})`;

export default storage;
