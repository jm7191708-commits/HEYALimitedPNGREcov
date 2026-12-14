#!/usr/bin/env node
// Verifies that every document recorded in career_files exists on disk.
//
//   node scripts/check-storage.js [--db <file>] [--uploads <dir>]
//                                 [--json <report.json>] [--baseline <report.json>] [--strict]
//
// Paths default to the application's own storage configuration (storage.js),
// so it checks exactly what the server would use. The database is opened
// READ-ONLY; nothing is created, changed or deleted, including unreferenced
// files (they are only counted).
//
// Output never contains applicant names, e-mail addresses or file names:
// problems are reported by career_files.id, owner_type and field_name only.
//
// Exit codes:
//   0  no problems, or only problems that already existed in --baseline
//   1  new problems compared with --baseline (or any problem with --strict),
//      or the database could not be read
//   2  usage error
import fs from "fs";
import path from "path";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
for (const flag of ["--db", "--uploads", "--json", "--baseline"]) {
  if (args.includes(flag) && !opt(flag)) { console.error(`${flag} needs a value`); process.exit(2); }
}

let dbPath = opt("--db");
let uploadsRoot = opt("--uploads");
if (!dbPath || !uploadsRoot) {
  const { storage } = await import("../storage.js");
  dbPath = dbPath || storage.dbPath;
  uploadsRoot = uploadsRoot || storage.uploadsRoot;
}
dbPath = path.resolve(dbPath);
uploadsRoot = path.resolve(uploadsRoot);

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
};

if (!fs.existsSync(dbPath)) { console.error(`[check-storage] database not found: ${dbPath}`); process.exit(1); }
const uploadsExists = fs.existsSync(uploadsRoot) && fs.statSync(uploadsRoot).isDirectory();

let rows;
try {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma("busy_timeout = 10000");
  rows = db.prepare(
    "SELECT id, owner_type, owner_id, field_name, size_bytes, relative_path FROM career_files ORDER BY id"
  ).all();
  db.close();
} catch (err) {
  console.error(`[check-storage] could not read career_files: ${err.message}`);
  process.exit(1);
}

const problems = [];
const referenced = new Set();
let ok = 0;
for (const row of rows) {
  const tag = { id: row.id, ownerType: row.owner_type, field: row.field_name };
  const rel = String(row.relative_path || "");
  const absolute = rel && !path.isAbsolute(rel) && !/^[a-zA-Z]:/.test(rel) ? path.resolve(uploadsRoot, rel) : null;
  if (!absolute || !inside(absolute, uploadsRoot)) { problems.push({ ...tag, problem: "unsafe-path" }); continue; }
  referenced.add(absolute);
  let stats;
  try { stats = fs.statSync(absolute); } catch { problems.push({ ...tag, problem: "missing" }); continue; }
  if (!stats.isFile()) { problems.push({ ...tag, problem: "not-a-file" }); continue; }
  try { fs.accessSync(absolute, fs.constants.R_OK); } catch { problems.push({ ...tag, problem: "unreadable" }); continue; }
  if (Number.isFinite(row.size_bytes) && row.size_bytes > 0 && stats.size !== row.size_bytes) {
    problems.push({ ...tag, problem: "size-mismatch", recorded: row.size_bytes, actual: stats.size });
    continue;
  }
  ok += 1;
}

// Count (never delete) files on disk that no career_files row references.
let unreferenced = 0;
if (uploadsExists) {
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && !referenced.has(full)) unreferenced += 1;
    }
  };
  walk(uploadsRoot);
}

const keyOf = (p) => `${p.id}:${p.problem}`;
let baselineKeys = null;
const baselinePath = opt("--baseline");
if (baselinePath) {
  try {
    const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    baselineKeys = new Set((baseline.problems || []).map(keyOf));
  } catch (err) {
    console.error(`[check-storage] cannot read baseline ${baselinePath}: ${err.message}`);
    process.exit(2);
  }
}
const preExisting = baselineKeys ? problems.filter((p) => baselineKeys.has(keyOf(p))) : [];
const regressions = baselineKeys ? problems.filter((p) => !baselineKeys.has(keyOf(p))) : [];

const countBy = (list) => list.reduce((acc, p) => ({ ...acc, [p.problem]: (acc[p.problem] || 0) + 1 }), {});
const report = {
  checkedAt: new Date().toISOString(),
  uploadsRootExists: uploadsExists,
  records: rows.length,
  ok,
  problemCounts: countBy(problems),
  unreferencedFiles: unreferenced,
  problems,
  baseline: baselinePath ? { preExisting: preExisting.length, regressions: regressions.length } : null
};

const jsonPath = opt("--json");
if (jsonPath) fs.writeFileSync(jsonPath, `${JSON.stringify({ ...report, dbPath, uploadsRoot }, null, 2)}\n`, { mode: 0o640 });

console.log(`[check-storage] uploads root ${uploadsExists ? "present" : "MISSING"}; ${rows.length} file record(s): ${ok} ok, ${problems.length} with problems ${JSON.stringify(report.problemCounts)}; ${unreferenced} unreferenced file(s) on disk (left untouched).`);
const show = (label, list) => {
  if (!list.length) return;
  console.log(`[check-storage] ${label}:`);
  for (const p of list.slice(0, 50)) console.log(`  career_files.id=${p.id} owner=${p.ownerType} field=${p.field} -> ${p.problem}${p.problem === "size-mismatch" ? ` (recorded ${p.recorded}, actual ${p.actual})` : ""}`);
  if (list.length > 50) console.log(`  ... and ${list.length - 50} more (see --json report)`);
};
if (baselineKeys) {
  console.log(`[check-storage] compared with baseline: ${preExisting.length} pre-existing, ${regressions.length} new.`);
  show("NEW problems since baseline (deployment regressions)", regressions);
} else {
  show("problems", problems);
}

const failed = baselineKeys ? regressions.length > 0 : (args.includes("--strict") && problems.length > 0);
process.exit(failed ? 1 : 0);
