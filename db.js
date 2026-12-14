import "./env.js";
import sqlite3 from "better-sqlite3";
import path from "path";
import fs from "fs";

import { storage, describeStorage } from "./storage.js";
import { checkDatabase } from "./db-guard.js";

// The path comes only from storage.js; see docs/PRODUCTION-PERSISTENCE.md.
const dbPath = storage.dbPath;
const dbDir = path.dirname(dbPath);
const isProduction = storage.isProduction;

console.log(`[storage] ${describeStorage()}`);

const fatal = (message) => {
  console.error(`[sqlite] FATAL: ${message}`);
  console.error("[sqlite] Refusing to start so no replacement database is created. See docs/PRODUCTION-PERSISTENCE.md.");
  process.exit(1);
};

// Production only opens a database that already exists as a readable,
// writable regular file in a writable directory (WAL needs -wal/-shm files
// next to it). It never creates the directory or the file.
const assertProductionDatabaseFile = () => {
  let stats;
  try {
    stats = fs.statSync(dbPath);
  } catch (err) {
    return `database not found at ${dbPath} (${err.code || err.message})`;
  }
  if (!stats.isFile()) return `${dbPath} is not a regular file`;
  if (stats.size === 0) return `${dbPath} is an empty file, not the production database`;
  try {
    fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return `${dbPath} is not readable and writable by this user`;
  }
  try {
    fs.accessSync(dbDir, fs.constants.W_OK);
  } catch {
    return `${dbDir} is not writable by this user (SQLite WAL needs it)`;
  }
  return null;
};

const describePath = (targetPath) => {
  try {
    const stats = fs.statSync(targetPath);
    return {
      exists: true,
      isDirectory: stats.isDirectory(),
      isFile: stats.isFile(),
      size: stats.size
    };
  } catch (err) {
    return { exists: false, error: err.code || err.message };
  }
};

const wait = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const logDbDiagnostics = (label) => {
  console.log(`[sqlite] ${label}`);
  console.log(`[sqlite] SQLITE_DB_PATH=${process.env.SQLITE_DB_PATH || "(unset)"}`);
  console.log(`[sqlite] RENDER_DISK_MOUNT_PATH=${process.env.RENDER_DISK_MOUNT_PATH || "(unset)"}`);
  console.log(`[sqlite] resolved db path=${dbPath}`);
  console.log(`[sqlite] db directory=${dbDir} ${JSON.stringify(describePath(dbDir))}`);
  console.log(`[sqlite] db file=${JSON.stringify(describePath(dbPath))}`);
};

let db;
const maxAttempts = Number(process.env.SQLITE_OPEN_ATTEMPTS || 8);
for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
  try {
    if (isProduction) {
      // Retries cover a disk that is still being mounted; the file is never created.
      const problem = assertProductionDatabaseFile();
      if (problem) throw new Error(problem);
    } else {
      fs.mkdirSync(dbDir, { recursive: true });
    }
    db = new sqlite3(dbPath, { fileMustExist: isProduction });
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    logDbDiagnostics(`connected on attempt ${attempt}`);
    break;
  } catch (err) {
    console.error(`[sqlite] failed to connect on attempt ${attempt}/${maxAttempts}: ${err.message}`);
    logDbDiagnostics("connection failure diagnostics");
    if (attempt === maxAttempts) {
      if (isProduction) fatal(err.message);
      console.error("Failed to connect to SQLite DB:", err.message);
      process.exit(1);
    }
    wait(1000);
  }
}

// ---- structural validation (before any CREATE TABLE / ALTER TABLE runs) ----
// In production the existing database must already have the required tables
// and relationship columns, pass SQLite's integrity check and have no
// declared foreign key violations. Development only warns, because a fresh
// local database starts empty and is built by the CREATE statements below.
{
  const integrityMode = String(process.env.SQLITE_STARTUP_INTEGRITY || "quick").toLowerCase() === "full" ? "full" : "quick";
  const report = checkDatabase(db, { integrity: integrityMode });
  const problems = [];
  if (!report.integrityOk) problems.push(`integrity ${integrityMode}_check failed: ${report.integrityMessages.join("; ")}`);
  if (report.missingTables.length) problems.push(`missing tables: ${report.missingTables.join(", ")}`);
  if (report.missingColumns.length) problems.push(`missing columns: ${report.missingColumns.join(", ")}`);
  if (report.fkViolations.length) {
    const byTable = report.fkViolations.reduce((acc, v) => ({ ...acc, [v.table]: (acc[v.table] || 0) + 1 }), {});
    const summary = Object.entries(byTable).map(([t, n]) => `${t}=${n}`).join(", ");
    if (isProduction && process.env.SQLITE_ALLOW_FK_VIOLATIONS !== "1") {
      problems.push(`foreign key violations: ${summary} (set SQLITE_ALLOW_FK_VIOLATIONS=1 only after reviewing them)`);
    } else {
      console.warn(`[sqlite] warning: foreign key violations: ${summary}`);
    }
  }
  if (problems.length) {
    if (isProduction) fatal(problems.join(" | "));
    const fresh = report.tableCount === 0;
    if (!fresh) console.warn(`[sqlite] warning (development): ${problems.join(" | ")}`);
  } else {
    console.log(`[sqlite] validation ok (${integrityMode}_check, ${report.tableCount} tables, 0 FK violations)`);
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS contact_enquiries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    company_name TEXT,
    email TEXT NOT NULL,
    phone TEXT,
    service_needed TEXT,
    message TEXT NOT NULL,
    status TEXT DEFAULT 'new',
    source_path TEXT,
    ip_address TEXT,
    user_agent TEXT,
    submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS vacancy_enquiries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    company_name TEXT NOT NULL,
    job_title TEXT NOT NULL,
    industry TEXT,
    number_of_vacancies TEXT,
    location TEXT,
    employment_type TEXT,
    phone TEXT,
    email TEXT NOT NULL,
    package_interest TEXT,
    message TEXT,
    status TEXT DEFAULT 'new',
    source_path TEXT,
    ip_address TEXT,
    user_agent TEXT,
    submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

`);

const ensureColumn = (table, column, definition) => {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((item) => item.name);
  if (!columns.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
};

const ensureUpdatedAtColumn = (table, fallbackColumn = "submitted_at") => {
  ensureColumn(table, "updated_at", "TEXT");
  db.prepare(`
    UPDATE ${table}
    SET updated_at = COALESCE(updated_at, ${fallbackColumn}, CURRENT_TIMESTAMP)
    WHERE updated_at IS NULL OR trim(updated_at) = ''
  `).run();
};

[
  ["employment_type", "TEXT"],
  ["package_interest", "TEXT"],
  ["status", "TEXT DEFAULT 'new'"],
  ["source_path", "TEXT"],
  ["ip_address", "TEXT"],
  ["user_agent", "TEXT"]
].forEach(([column, definition]) => ensureColumn("vacancy_enquiries", column, definition));

[
  ["status", "TEXT DEFAULT 'new'"],
  ["source_path", "TEXT"],
  ["ip_address", "TEXT"],
  ["user_agent", "TEXT"]
].forEach(([column, definition]) => ensureColumn("contact_enquiries", column, definition));

ensureUpdatedAtColumn("vacancy_enquiries");
ensureUpdatedAtColumn("contact_enquiries");

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_contact_enquiries_status_submitted_at
  ON contact_enquiries(status, submitted_at);
  CREATE INDEX IF NOT EXISTS idx_contact_enquiries_updated_at
  ON contact_enquiries(updated_at);
  CREATE INDEX IF NOT EXISTS idx_vacancy_enquiries_status_submitted_at
  ON vacancy_enquiries(status, submitted_at);
  CREATE INDEX IF NOT EXISTS idx_vacancy_enquiries_updated_at
  ON vacancy_enquiries(updated_at);
`);

export const dbOps = {
  saveContactEnquiry: (data) => {
    const { fullName, companyName, email, phone, serviceNeeded, message, sourcePath, ipAddress, userAgent } = data;
    return db.prepare(`
      INSERT INTO contact_enquiries
      (full_name, company_name, email, phone, service_needed, message, source_path, ip_address, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      fullName,
      companyName || null,
      email,
      phone || null,
      serviceNeeded || null,
      message,
      sourcePath || null,
      ipAddress || null,
      userAgent || null
    );
  },

  getContactEnquiries: () => {
    return db.prepare("SELECT * FROM contact_enquiries ORDER BY id DESC").all();
  },

  getRecentContactEnquiries: (limit = 50) => {
    return db.prepare("SELECT * FROM contact_enquiries ORDER BY id DESC LIMIT ?").all(limit);
  },

  // Read/unread/archive state for the dashboard Messages page (uses the existing status column).
  setContactEnquiryStatus: (id, status) => {
    db.prepare("UPDATE contact_enquiries SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(status, id);
    return db.prepare("SELECT * FROM contact_enquiries WHERE id = ?").get(id);
  },

  setVacancyEnquiryStatus: (id, status) => {
    db.prepare("UPDATE vacancy_enquiries SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(status, id);
    return db.prepare("SELECT * FROM vacancy_enquiries WHERE id = ?").get(id);
  },

  saveVacancyEnquiry: (data) => {
    const {
      fullName,
      companyName,
      jobTitle,
      industry,
      numberOfVacancies,
      location,
      employmentType,
      phone,
      email,
      packageInterest,
      message,
      sourcePath,
      ipAddress,
      userAgent
    } = data;

    return db.prepare(`
      INSERT INTO vacancy_enquiries
      (full_name, company_name, job_title, industry, number_of_vacancies, location, employment_type, phone, email, package_interest, message, source_path, ip_address, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      fullName,
      companyName,
      jobTitle,
      industry || null,
      numberOfVacancies || null,
      location || null,
      employmentType || null,
      phone || null,
      email,
      packageInterest || null,
      message || null,
      sourcePath || null,
      ipAddress || null,
      userAgent || null
    );
  },

  getVacancyEnquiries: () => {
    return db.prepare("SELECT * FROM vacancy_enquiries ORDER BY id DESC").all();
  },

  getRecentVacancyEnquiries: (limit = 50) => {
    return db.prepare("SELECT * FROM vacancy_enquiries ORDER BY id DESC LIMIT ?").all(limit);
  },

  getSubmissionCounts: () => {
    const contactCount = db.prepare("SELECT COUNT(*) AS count FROM contact_enquiries").get().count;
    const vacancyCount = db.prepare("SELECT COUNT(*) AS count FROM vacancy_enquiries").get().count;
    return {
      contact: contactCount,
      vacancy: vacancyCount,
      total: contactCount + vacancyCount
    };
  }
};

export default db;
