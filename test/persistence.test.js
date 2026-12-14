// Isolated production-persistence integration tests.
//
//   npm test
//   HEYA_TEST_DB_COPY=/path/to/a/backup.sqlite npm test   # also run against a real copy
//
// Every test works in a fresh temporary directory. The live database is never
// opened: HEYA_INSTANCE=test makes storage.js refuse any path inside the
// production data roots, and HEYA_TEST_DB_COPY is COPIED before use.
// Outbound e-mail, AI, CRM and social integrations are disabled by
// environment for every server process started here.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { resolveStorageConfig, resolveUploadPathIn } from "../storage.js";
import { checkDatabase, snapshotSchema, diffSnapshots } from "../db-guard.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const esbuild = require("esbuild");
const sass = require("sass");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "heya-persist-"));
const ADMIN_EMAIL = "admin@example.test";
const ADMIN_PASSWORD = crypto.randomBytes(12).toString("hex");
const procs = new Set();

after(() => {
  for (const p of procs) { try { p.kill(); } catch { /* ignore */ } }
  if (!process.env.HEYA_TEST_KEEP_TMP) fs.rmSync(TMP, { recursive: true, force: true });
});

// ---------------------------------------------------------------- helpers --
const freePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.unref();
  srv.on("error", reject);
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A complete, isolated environment: every storage path in `dir`, every
// external integration switched off, the guard against live data enabled.
const isolatedEnv = (dir, extra = {}) => ({
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  NODE_ENV: "production",
  HEYA_INSTANCE: "test",
  HEYA_PRODUCTION_DATA_ROOTS: path.join(TMP, "LIVE-PRODUCTION-DO-NOT-TOUCH"),
  HOST: "127.0.0.1",
  SQLITE_DB_PATH: path.join(dir, "data", "website_data.sqlite"),
  RENDER_DISK_MOUNT_PATH: path.join(dir, "data"),
  CAREERS_UPLOAD_DIR: path.join(dir, "uploads", "careers"),
  DASHBOARD_ADMIN_EMAIL: ADMIN_EMAIL,
  DASHBOARD_ADMIN_PASSWORD: ADMIN_PASSWORD,
  SESSION_SECRET: "test-session-secret",
  JWT_SECRET: "test-jwt-secret",
  SENDGRID_ENABLED: "false",
  SENDGRID_API_KEY: "",
  OPENAI_API_KEY: "",
  PIPEDRIVE_API_TOKEN: "",
  PIPEDRIVE_API_KEY: "",
  MCP_ENDPOINT: "http://127.0.0.1:9",
  ROXANNE_MCP_ENDPOINT: "http://127.0.0.1:9",
  MCP_API_KEY: "",
  FACEBOOK_APP_ID: "",
  FACEBOOK_CLIENT_SECRET: "",
  LINKEDIN_CLIENT_ID: "",
  LINKEDIN_CLIENT_SECRET: "",
  DATABASE_URL: "",
  POSTGRES_URL: "",
  POSTGRESQL_URL: "",
  RENDER_DATA_DIR: "",
  SQLITE_OPEN_ATTEMPTS: "1",
  ...extra
});

const startServer = async (env) => {
  const port = await freePort();
  const child = spawn(process.execPath, ["server.js"], { cwd: ROOT, env: { ...env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  procs.add(child);
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const exited = new Promise((resolve) => child.on("exit", (code) => { procs.delete(child); resolve(code); }));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i += 1) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok && (await r.text()) === "OK") {
        return { base, child, exited, log: () => log, stop: async () => { child.kill(); await exited; } };
      }
    } catch { /* not up yet */ }
    await sleep(200);
  }
  child.kill();
  await exited;
  throw new Error(`server did not become healthy:\n${log}`);
};

const expectStartupFailure = async (env, pattern) => {
  const port = await freePort();
  const r = spawnSync(process.execPath, ["server.js"], { cwd: ROOT, env: { ...env, PORT: String(port) }, encoding: "utf8", timeout: 30000 });
  const output = `${r.stdout}\n${r.stderr}`;
  assert.notEqual(r.status, 0, `server should refuse to start, output:\n${output}`);
  assert.match(output, pattern);
  return output;
};

const login = async (base) => {
  const r = await fetch(`${base}/api/dashboard/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
  });
  assert.equal(r.status, 200, "dashboard login");
  const cookie = (r.headers.getSetCookie?.() || [r.headers.get("set-cookie")]).filter(Boolean).map((c) => c.split(";")[0]).join("; ");
  assert.ok(cookie, "session cookie");
  return cookie;
};

const api = async (base, cookie, method, url, body) => {
  const r = await fetch(`${base}${url}`, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, headers: r.headers };
};

const openRO = (file) => new Database(file, { readonly: true, fileMustExist: true });
const snapshotFile = (file) => { const db = openRO(file); try { return snapshotSchema(db); } finally { db.close(); } };
const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

const makeDirs = (dir) => {
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  fs.mkdirSync(path.join(dir, "uploads", "careers"), { recursive: true });
};

// Copies a STOPPED instance. In WAL mode recent writes live in the -wal file
// until a checkpoint, so it is copied too (a live database must be copied
// with scripts/backup-sqlite.js instead).
const copyInstance = (fromDir, toDir) => {
  makeDirs(toDir);
  for (const suffix of ["", "-wal", "-shm"]) {
    const src = path.join(fromDir, "data", `website_data.sqlite${suffix}`);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(toDir, "data", `website_data.sqlite${suffix}`));
  }
  fs.copyFileSync(path.join(fromDir, "data", "dashboard-settings.json"), path.join(toDir, "data", "dashboard-settings.json"));
  fs.cpSync(path.join(fromDir, "uploads"), path.join(toDir, "uploads"), { recursive: true });
};

const pdfUpload = (name) => ({
  name,
  type: "application/pdf",
  contentBase64: Buffer.from(`%PDF-1.4\n% synthetic test document ${name} ${crypto.randomUUID()}\n%%EOF\n`).toString("base64")
});
const pngUpload = (name) => ({
  name,
  type: "image/png",
  contentBase64: fs.readFileSync(path.join(ROOT, "public", "imgs", "heya-talentcore-icon-32.png")).toString("base64")
});

// ---------------------------------------------------- fixture (synthetic) --
// A brand-new database is built by the application itself (development mode,
// empty directory), then filled through the public and admin APIs with
// clearly synthetic records. This is the "existing compatible database" for
// the production-mode tests below.
const FIX = path.join(TMP, "fixture");
const state = {};

test("setup: build a synthetic fixture database through the application", async () => {
  makeDirs(FIX);
  const dev = await startServer(isolatedEnv(FIX, { NODE_ENV: "development", DASHBOARD_SETTINGS_ALLOW_INIT: "" }));
  try {
    const cookie = await login(dev.base);
    const published = await api(dev.base, cookie, "POST", "/api/admin/careers/job-postings", {
      title: "Synthetic Published Role", client: "Test Client", location: "Port Moresby", status: "published", description: "synthetic"
    });
    assert.equal(published.status, 201, published.text);
    const draft = await api(dev.base, cookie, "POST", "/api/admin/careers/job-postings", {
      title: "Synthetic Draft Role", client: "Test Client", status: "draft", description: "synthetic"
    });
    assert.equal(draft.status, 201, draft.text);
    state.publishedId = Number(published.json.posting.id);
    state.draftId = Number(draft.json.posting.id);

    const apply = await api(dev.base, null, "POST", `/api/careers/jobs/${state.publishedId}/apply`, {
      fullName: "Synthetic Applicant", email: "applicant@example.test", phone: "70000000",
      cvUpload: pdfUpload("cv.pdf"), idPhotoUpload: pngUpload("photo.png"), coverLetterText: "synthetic"
    });
    assert.ok(apply.status === 200 || apply.status === 201, apply.text);

    const settings = await api(dev.base, cookie, "GET", "/api/admin/dashboard/settings");
    assert.equal(settings.status, 200, settings.text);
  } finally {
    await dev.stop();
  }
  const db = openRO(path.join(FIX, "data", "website_data.sqlite"));
  try {
    state.application = db.prepare("SELECT id, application_code, applicant_id, cv_file_id FROM career_job_applications ORDER BY id LIMIT 1").get();
    state.applicantCode = db.prepare("SELECT applicant_code FROM career_applicants WHERE id = ?").get(state.application.applicant_id).applicant_code;
    state.cvFile = db.prepare("SELECT id, relative_path, size_bytes FROM career_files WHERE id = ?").get(state.application.cv_file_id);
  } finally {
    db.close();
  }
  assert.ok(state.application?.application_code, "application stored");
  assert.ok(fs.existsSync(path.join(FIX, "uploads", "careers", state.cvFile.relative_path)), "CV stored under uploads root");
});

// ------------------------------------------------- storage configuration --
test("4/3. storage config: conflicts, relative, app-relative and Windows paths are rejected in production", () => {
  const base = {
    NODE_ENV: "production",
    SQLITE_DB_PATH: "/srv/heya/data/website_data.sqlite",
    RENDER_DISK_MOUNT_PATH: "/srv/heya/data",
    CAREERS_UPLOAD_DIR: "/srv/heya/uploads/careers"
  };
  const opts = { appRoot: "/srv/heya/app", platform: "linux" };
  const ok = resolveStorageConfig(base, opts);
  assert.equal(ok.dbPath, path.resolve("/srv/heya/data/website_data.sqlite"));
  assert.equal(ok.instance, "production");

  const rejects = (env, pattern) => assert.throws(() => resolveStorageConfig({ ...base, ...env }, opts), pattern);
  rejects({ SQLITE_DB_PATH: "" }, /SQLITE_DB_PATH must be set explicitly/);
  rejects({ CAREERS_UPLOAD_DIR: "" }, /CAREERS_UPLOAD_DIR must be set explicitly/);
  rejects({ SQLITE_DB_PATH: "data/website_data.sqlite" }, /must be an absolute path/);
  rejects({ SQLITE_DB_PATH: "C:\\Users\\dev\\website_data.sqlite" }, /Windows-style path/);
  rejects({ CAREERS_UPLOAD_DIR: "C:/heya/uploads" }, /Windows-style path/);
  rejects({ SQLITE_DB_PATH: "/srv/heya/app/website_data.sqlite", RENDER_DISK_MOUNT_PATH: "/srv/heya/app" }, /inside the application directory/);
  rejects({ DATABASE_URL: "sqlite:///srv/other/x.sqlite" }, /point at different databases/);
  rejects({ DATABASE_URL: "postgres://user@host/db" }, /PostgreSQL DATABASE_URL/);
  rejects({ RENDER_DATA_DIR: "/srv/other" }, /disagree/);
  rejects({ SQLITE_DB_PATH: "/srv/elsewhere/website_data.sqlite" }, /not inside RENDER_DISK_MOUNT_PATH/);

  // Staging must never open the live database.
  assert.throws(() => resolveStorageConfig({
    ...base, HEYA_INSTANCE: "staging", HEYA_PRODUCTION_DATA_ROOTS: "/srv/heya/data,/srv/heya/uploads"
  }, opts), /HEYA_INSTANCE=staging may not use live production storage/);
  // ...while an isolated staging location is fine.
  assert.doesNotThrow(() => resolveStorageConfig({
    NODE_ENV: "production", HEYA_INSTANCE: "staging",
    SQLITE_DB_PATH: "/var/heya/staging/data/website_data.sqlite", RENDER_DISK_MOUNT_PATH: "/var/heya/staging/data",
    CAREERS_UPLOAD_DIR: "/var/heya/staging/uploads/careers"
  }, opts));

  // Development keeps working with app-relative defaults.
  const dev = resolveStorageConfig({}, { appRoot: "/srv/heya/app", platform: "linux" });
  assert.equal(dev.dbPath, path.join("/srv/heya/app", "website_data.sqlite"));

  // Stored relative paths can never escape the uploads root.
  assert.equal(resolveUploadPathIn("/srv/u", "../../etc/passwd"), null);
  assert.equal(resolveUploadPathIn("/srv/u", "/etc/passwd"), null);
  assert.equal(resolveUploadPathIn("/srv/u", ""), null);
  assert.equal(resolveUploadPathIn("/srv/u", "job-application/1/cv.pdf"), path.resolve("/srv/u/job-application/1/cv.pdf"));
});

test("4. process refuses conflicting variables and staging pointed at live data", async () => {
  const dir = path.join(TMP, "conflict");
  copyInstance(FIX, dir);
  await expectStartupFailure(isolatedEnv(dir, { DATABASE_URL: `sqlite://${path.join(dir, "other.sqlite")}` }), /point at different databases/);
  await expectStartupFailure(isolatedEnv(dir, { DATABASE_URL: "postgres://u@h/db" }), /PostgreSQL DATABASE_URL/);
  await expectStartupFailure(isolatedEnv(dir, { HEYA_INSTANCE: "staging", HEYA_PRODUCTION_DATA_ROOTS: dir }), /may not use live production storage/);
});

// ------------------------------------------------------------- startup --
const PROD = path.join(TMP, "prod");
test("1/7/8/18. startup with an existing compatible database (production mode) changes nothing that exists", async () => {
  copyInstance(FIX, PROD);
  const dbFile = path.join(PROD, "data", "website_data.sqlite");
  const before = snapshotFile(dbFile);
  const srv = await startServer(isolatedEnv(PROD));
  try {
    const health = await fetch(`${srv.base}/health`);
    assert.equal(await health.text(), "OK");
    assert.match(srv.log(), /validation ok/);
  } finally {
    await srv.stop();
  }
  const afterSnap = snapshotFile(dbFile);
  const diff = diffSnapshots(before, afterSnap);
  assert.deepEqual(diff.regressions, [], "no table/column/index/row lost");
  const db = openRO(dbFile);
  try {
    const report = checkDatabase(db, { integrity: "full" });
    assert.ok(report.integrityOk, "integrity_check ok");
    assert.deepEqual(report.fkViolations, [], "no foreign key violations");
    assert.deepEqual(report.missingTables, []);
    assert.deepEqual(report.missingColumns, []);
    assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
  } finally {
    db.close();
  }
});

test("2. startup with a missing database is refused and no database is created", async () => {
  const dir = path.join(TMP, "missing-db");
  makeDirs(dir);
  fs.copyFileSync(path.join(FIX, "data", "dashboard-settings.json"), path.join(dir, "data", "dashboard-settings.json"));
  await expectStartupFailure(isolatedEnv(dir), /database not found/);
  assert.equal(fs.existsSync(path.join(dir, "data", "website_data.sqlite")), false, "no replacement database created");
});

test("2b. an empty file or a database without the production tables is refused", async () => {
  const dir = path.join(TMP, "empty-db");
  makeDirs(dir);
  fs.copyFileSync(path.join(FIX, "data", "dashboard-settings.json"), path.join(dir, "data", "dashboard-settings.json"));
  const dbFile = path.join(dir, "data", "website_data.sqlite");
  fs.writeFileSync(dbFile, "");
  await expectStartupFailure(isolatedEnv(dir), /empty file/);
  fs.rmSync(dbFile);
  const blank = new Database(dbFile);
  blank.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
  blank.close();
  const out = await expectStartupFailure(isolatedEnv(dir), /missing tables/);
  assert.doesNotMatch(out, /website running/);
  const check = openRO(dbFile);
  try {
    assert.deepEqual(check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name), ["unrelated"], "nothing was created in the wrong database");
  } finally {
    check.close();
  }
});

test("3. an incorrect (relative / app-relative) database path is refused", async () => {
  const dir = path.join(TMP, "bad-path");
  copyInstance(FIX, dir);
  await expectStartupFailure(isolatedEnv(dir, { SQLITE_DB_PATH: "data/website_data.sqlite" }), /must be an absolute path/);
  await expectStartupFailure(isolatedEnv(dir, {
    SQLITE_DB_PATH: path.join(ROOT, "website_data.sqlite"), RENDER_DISK_MOUNT_PATH: ROOT
  }), /inside the application directory/);
  assert.equal(fs.existsSync(path.join(ROOT, "website_data.sqlite")), false);
});

test("5. corrupted settings JSON: production refuses to start, development never overwrites it", async () => {
  const dir = path.join(TMP, "bad-settings");
  copyInstance(FIX, dir);
  const settingsFile = path.join(dir, "data", "dashboard-settings.json");
  fs.writeFileSync(settingsFile, "{ \"accountSettings\": { \"email\": ");
  const corrupted = sha256(settingsFile);
  await expectStartupFailure(isolatedEnv(dir), /not valid JSON/);
  assert.equal(sha256(settingsFile), corrupted, "file untouched by production startup");

  const dev = await startServer(isolatedEnv(dir, { NODE_ENV: "development" }));
  try {
    const cookie = await login(dev.base);
    const patch = await api(dev.base, cookie, "PATCH", "/api/admin/dashboard/settings", { accountSettings: { fullName: "Overwrite Attempt" } });
    assert.equal(patch.status, 503, patch.text);
    const account = await api(dev.base, cookie, "PATCH", "/api/settings/account", { fullName: "Overwrite Attempt", email: ADMIN_EMAIL });
    assert.equal(account.status, 503, account.text);
  } finally {
    await dev.stop();
  }
  assert.equal(sha256(settingsFile), corrupted, "malformed settings file never replaced");

  fs.rmSync(settingsFile);
  await expectStartupFailure(isolatedEnv(dir), /settings file not found/);
  assert.equal(fs.existsSync(settingsFile), false, "missing settings not silently recreated");
});

test("6. a missing upload directory is refused in production and not created", async () => {
  const dir = path.join(TMP, "no-uploads");
  copyInstance(FIX, dir);
  fs.rmSync(path.join(dir, "uploads"), { recursive: true, force: true });
  await expectStartupFailure(isolatedEnv(dir), /CAREERS_UPLOAD_DIR .* missing/);
  assert.equal(fs.existsSync(path.join(dir, "uploads", "careers")), false);
});

// ------------------------------------------------- live data + restart --
test("9-15. jobs, applicants, documents and settings persist across restarts", async () => {
  const dbFile = path.join(PROD, "data", "website_data.sqlite");
  const settingsFile = path.join(PROD, "data", "dashboard-settings.json");
  let srv = await startServer(isolatedEnv(PROD));
  let newJobId;
  try {
    // 9. public jobs: published only
    const pub = await api(srv.base, null, "GET", "/api/careers/jobs");
    assert.equal(pub.status, 200);
    const pubIds = pub.json.jobs.map((j) => Number(j.id));
    assert.ok(pubIds.includes(state.publishedId), "published job is public");
    assert.ok(!pubIds.includes(state.draftId), "draft job is not public");

    // 10. dashboard jobs: authenticated, same database, all statuses
    const anon = await api(srv.base, null, "GET", "/api/admin/careers/dashboard");
    assert.equal(anon.status, 401, "dashboard data needs auth");
    const cookie = await login(srv.base);
    const dash = await api(srv.base, cookie, "GET", "/api/admin/careers/dashboard");
    assert.equal(dash.status, 200, dash.text);
    assert.ok(dash.text.includes("Synthetic Published Role"), "dashboard has the published job");
    assert.ok(dash.text.includes("Synthetic Draft Role"), "dashboard has the draft job");

    // 11. applicant retrieval
    assert.ok(dash.text.includes(state.application.application_code), "dashboard has the application");

    // 12. document retrieval: bytes identical to the stored file
    const file = await fetch(`${srv.base}/api/admin/careers/files/${state.cvFile.id}/download`, { headers: { Cookie: cookie } });
    assert.equal(file.status, 200);
    const bytes = Buffer.from(await file.arrayBuffer());
    assert.equal(bytes.length, state.cvFile.size_bytes);
    assert.deepEqual(bytes, fs.readFileSync(path.join(PROD, "uploads", "careers", state.cvFile.relative_path)));

    // 13. settings persistence (atomic write, no temp files left behind)
    const patch = await api(srv.base, cookie, "PATCH", "/api/settings/account", { fullName: "Persistence Check Admin", email: ADMIN_EMAIL });
    assert.equal(patch.status, 200, patch.text);
    assert.deepEqual(fs.readdirSync(path.dirname(settingsFile)).filter((n) => n.endsWith(".tmp")), []);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).accountSettings.fullName, "Persistence Check Admin");
    // File keeps owner-only permissions after the atomic replace (POSIX only).
    if (process.platform !== "win32") assert.equal(fs.statSync(settingsFile).mode & 0o077, 0, "settings not readable by group/others");

    // 14. new record written before restart
    const created = await api(srv.base, cookie, "POST", "/api/admin/careers/job-postings", { title: "Written Before Restart", client: "Test Client", status: "published" });
    assert.equal(created.status, 201, created.text);
    newJobId = Number(created.json.posting.id);
  } finally {
    await srv.stop();
  }

  const beforeRestart = snapshotFile(dbFile);
  srv = await startServer(isolatedEnv(PROD));
  try {
    const cookie = await login(srv.base);
    const pub = await api(srv.base, null, "GET", "/api/careers/jobs");
    assert.ok(pub.json.jobs.some((j) => Number(j.id) === newJobId), "job created before restart still published");
    const account = await api(srv.base, cookie, "GET", "/api/settings/account");
    assert.equal(account.json.accountSettings.fullName, "Persistence Check Admin", "settings survived restart");
  } finally {
    await srv.stop();
  }

  // 15. existing records preserved: no row lost, identifiers unchanged
  const diff = diffSnapshots(beforeRestart, snapshotFile(dbFile));
  assert.deepEqual(diff.regressions, []);
  const db = openRO(dbFile);
  try {
    const app = db.prepare("SELECT id, application_code, applicant_id FROM career_job_applications WHERE id = ?").get(state.application.id);
    assert.equal(app.application_code, state.application.application_code);
    assert.equal(app.applicant_id, state.application.applicant_id);
    assert.equal(db.prepare("SELECT applicant_code FROM career_applicants WHERE id = ?").get(app.applicant_id).applicant_code, state.applicantCode);
  } finally {
    db.close();
  }
});

// ------------------------------------------------------ document checks --
test("check-storage: reports missing and unsafe documents, distinguishes pre-existing from new", () => {
  const dir = path.join(TMP, "storage-check");
  copyInstance(PROD, dir);
  const dbFile = path.join(dir, "data", "website_data.sqlite");
  const uploads = path.join(dir, "uploads", "careers");
  const run = (...args) => spawnSync(process.execPath, ["scripts/check-storage.js", "--db", dbFile, "--uploads", uploads, ...args], { cwd: ROOT, encoding: "utf8" });

  const clean = run("--strict", "--json", path.join(dir, "baseline.json"));
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /0 with problems/);

  // A pre-existing problem (unsafe path) recorded in the baseline...
  const rw = new Database(dbFile);
  rw.prepare("INSERT INTO career_files (owner_type, owner_id, field_name, original_name, stored_name, mime_type, size_bytes, relative_path) VALUES ('job-application', 1, 'cv', 'x', 'x', 'application/pdf', 1, '../../outside.pdf')").run();
  rw.close();
  const withOld = run("--json", path.join(dir, "baseline2.json"));
  assert.equal(withOld.status, 0);
  assert.match(withOld.stdout, /unsafe-path/);
  assert.doesNotMatch(withOld.stdout, /Synthetic Applicant|applicant@example\.test|cv\.pdf/, "no personal data printed");

  // ...then a document disappears: that one is a regression.
  fs.rmSync(path.join(uploads, state.cvFile.relative_path));
  const regress = run("--baseline", path.join(dir, "baseline2.json"));
  assert.equal(regress.status, 1, regress.stdout);
  assert.match(regress.stdout, /1 pre-existing, 1 new/);
  assert.match(regress.stdout, new RegExp(`career_files.id=${state.cvFile.id} .* missing`));
});

// ----------------------------------------------------- backup + compare --
test("19. backup creation and verification (WAL-safe, while the server is running)", async () => {
  const srv = await startServer(isolatedEnv(PROD));
  const backupFile = path.join(TMP, "backups", "website_data.sqlite");
  try {
    const r = spawnSync(process.execPath, ["scripts/backup-sqlite.js", path.join(PROD, "data", "website_data.sqlite"), backupFile], { cwd: ROOT, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /integrity ok/);
    const again = spawnSync(process.execPath, ["scripts/backup-sqlite.js", path.join(PROD, "data", "website_data.sqlite"), backupFile], { cwd: ROOT, encoding: "utf8" });
    assert.notEqual(again.status, 0, "never overwrites an existing backup");
  } finally {
    await srv.stop();
  }
  const cmp = spawnSync(process.execPath, ["scripts/compare-schema.js", backupFile, path.join(PROD, "data", "website_data.sqlite")], { cwd: ROOT, encoding: "utf8" });
  assert.equal(cmp.status, 0, cmp.stdout + cmp.stderr);

  // compare-schema catches lost rows / columns.
  const damaged = path.join(TMP, "backups", "damaged.sqlite");
  fs.copyFileSync(backupFile, damaged);
  const rw = new Database(damaged);
  rw.pragma("foreign_keys = OFF");
  rw.exec("DELETE FROM career_job_postings WHERE id = (SELECT MAX(id) FROM career_job_postings)");
  rw.exec("ALTER TABLE career_notifications DROP COLUMN detail");
  rw.close();
  const bad = spawnSync(process.execPath, ["scripts/compare-schema.js", backupFile, damaged], { cwd: ROOT, encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /rows lost: career_job_postings/);
  assert.match(bad.stderr, /column removed: career_notifications\.detail/);
});

// ------------------------------------------------ destructive migration --
test("migration safety: the table-rebuild migration never runs in production and keeps every column elsewhere", async () => {
  const dir = path.join(TMP, "legacy-fk");
  copyInstance(PROD, dir);
  const dbFile = path.join(dir, "data", "website_data.sqlite");
  // Recreate the legacy shape: career_job_applications without its FK, with
  // values in the columns the old rebuild used to drop.
  const rw = new Database(dbFile);
  rw.pragma("foreign_keys = OFF");
  const ddl = rw.prepare("SELECT sql FROM sqlite_master WHERE name = 'career_job_applications'").get().sql
    .replace(/REFERENCES\s+career_job_postings\s*\(\s*id\s*\)\s*ON DELETE CASCADE/i, "");
  rw.exec("BEGIN");
  rw.exec("ALTER TABLE career_job_applications RENAME TO __old_cja");
  rw.exec(ddl);
  rw.exec("INSERT INTO career_job_applications SELECT * FROM __old_cja");
  rw.exec("DROP TABLE __old_cja");
  rw.exec("COMMIT");
  rw.prepare("UPDATE career_job_applications SET pipedrive_person_id = 4242, rejection_notes = 'kept' WHERE id = ?").run(state.application.id);
  assert.equal(rw.prepare("PRAGMA foreign_key_list(career_job_applications)").all().length, 0);
  rw.close();

  const prodRun = await startServer(isolatedEnv(dir));
  await prodRun.stop();
  assert.match(prodRun.log(), /table-rebuild migration is disabled in production/);
  let db = openRO(dbFile);
  assert.equal(db.prepare("PRAGMA foreign_key_list(career_job_applications)").all().length, 0, "production left the table alone");
  db.close();

  const devRun = await startServer(isolatedEnv(dir, { NODE_ENV: "development" }));
  await devRun.stop();
  db = openRO(dbFile);
  try {
    assert.equal(db.prepare("PRAGMA foreign_key_list(career_job_applications)").all().length, 1, "FK added outside production");
    const row = db.prepare("SELECT application_code, pipedrive_person_id, rejection_notes FROM career_job_applications WHERE id = ?").get(state.application.id);
    assert.equal(row.application_code, state.application.application_code);
    assert.equal(row.pipedrive_person_id, 4242, "pipedrive column preserved by the rebuild");
    assert.equal(row.rejection_notes, "kept", "rejection column preserved by the rebuild");
  } finally {
    db.close();
  }
});

// ------------------------------------------------- 20. rollback (code) --
// The VPS rollback re-syncs the previous code and reloads PM2; it never
// restores data. This checks the part that can be checked off the VPS: the
// previous release (HEYA_ROLLBACK_REF, default: the commit before this work)
// starts on a database the new code has already used, and every record the
// new code wrote is still there afterwards.
test("20. rollback: previous code runs on data written by the new code, nothing is lost", async (t) => {
  const ref = process.env.HEYA_ROLLBACK_REF || "bf7f7ca";
  const hasRef = spawnSync("git", ["cat-file", "-e", `${ref}^{commit}`], { cwd: ROOT }).status === 0;
  if (!hasRef) { t.skip(`git ref ${ref} not available (shallow clone?)`); return; }
  const worktree = path.join(TMP, "previous-release");
  execFileSync("git", ["worktree", "add", "--detach", worktree, ref], { cwd: ROOT, stdio: "ignore" });
  try {
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(worktree, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    const dir = path.join(TMP, "rollback");
    copyInstance(PROD, dir);
    const dbFile = path.join(dir, "data", "website_data.sqlite");
    const before = snapshotFile(dbFile);
    const port = await freePort();
    const child = spawn(process.execPath, ["server.js"], { cwd: worktree, env: { ...isolatedEnv(dir), PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
    procs.add(child);
    let log = "";
    child.stdout.on("data", (d) => { log += d; });
    child.stderr.on("data", (d) => { log += d; });
    let healthy = false;
    for (let i = 0; i < 150 && child.exitCode === null; i += 1) {
      try { if ((await (await fetch(`http://127.0.0.1:${port}/health`)).text()) === "OK") { healthy = true; break; } } catch { /* starting */ }
      await sleep(200);
    }
    let jobsOk = false;
    if (healthy) {
      const jobs = await (await fetch(`http://127.0.0.1:${port}/api/careers/jobs`)).json();
      jobsOk = jobs.jobs.some((j) => j.title === "Written Before Restart");
    }
    child.kill();
    await new Promise((r) => child.exitCode !== null ? r() : child.on("exit", r));
    procs.delete(child);
    assert.ok(healthy, `previous release did not start:\n${log}`);
    assert.ok(jobsOk, "previous release serves records written by the new code");
    assert.deepEqual(diffSnapshots(before, snapshotFile(dbFile)).regressions, [], "rollback start lost nothing");
  } finally {
    try { fs.rmSync(path.join(worktree, "node_modules"), { force: true, recursive: false }); } catch { /* ignore */ }
    spawnSync("git", ["worktree", "remove", "--force", worktree], { cwd: ROOT });
  }
});

// ------------------------------------------------------ build assets ----
test("16. every dashboard JSX file compiles", () => {
  const dir = path.join(ROOT, "admin-dashboard", "frontend");
  const files = [path.join(dir, "app.jsx"), path.join(dir, "tweaks-panel.jsx"),
    ...fs.readdirSync(path.join(dir, "components")).filter((f) => f.endsWith(".jsx")).map((f) => path.join(dir, "components", f))];
  for (const file of files) esbuild.transformSync(fs.readFileSync(file, "utf8"), { loader: "jsx", sourcefile: file });
  assert.ok(files.length > 10);
});

test("17. dashboard SCSS compiles", () => {
  const out = sass.compile(path.join(ROOT, "admin-dashboard", "frontend", "scss", "main.scss"));
  assert.ok(out.css.length > 1000);
});

// ------------------------------------------- optional: real backup copy -
test("compatibility with a real production backup copy (HEYA_TEST_DB_COPY)", async (t) => {
  const source = process.env.HEYA_TEST_DB_COPY;
  if (!source) { t.skip("set HEYA_TEST_DB_COPY to a backup .sqlite file to run this"); return; }
  const dir = path.join(TMP, "real-copy");
  makeDirs(dir);
  const dbFile = path.join(dir, "data", "website_data.sqlite");
  fs.copyFileSync(source, dbFile);
  const settingsSource = process.env.HEYA_TEST_SETTINGS_COPY;
  if (settingsSource) fs.copyFileSync(settingsSource, path.join(dir, "data", "dashboard-settings.json"));
  else fs.copyFileSync(path.join(FIX, "data", "dashboard-settings.json"), path.join(dir, "data", "dashboard-settings.json"));
  const sourceHash = sha256(source);
  const before = snapshotFile(dbFile);
  const srv = await startServer(isolatedEnv(dir));
  try {
    const pub = await api(srv.base, null, "GET", "/api/careers/jobs");
    assert.equal(pub.status, 200);
    const cookie = await login(srv.base);
    assert.equal((await api(srv.base, cookie, "GET", "/api/admin/careers/dashboard")).status, 200);
  } finally {
    await srv.stop();
  }
  const diff = diffSnapshots(before, snapshotFile(dbFile));
  assert.deepEqual(diff.regressions, [], "startup on the real copy lost nothing");
  t.diagnostic(`additive changes on real copy: ${diff.added.length ? diff.added.join("; ") : "none"}`);
  const db = openRO(dbFile);
  try {
    const report = checkDatabase(db, { integrity: "full" });
    assert.ok(report.integrityOk);
    assert.deepEqual(report.fkViolations, []);
  } finally {
    db.close();
  }
  assert.equal(sha256(source), sourceHash, "the original backup file was not modified");
});
