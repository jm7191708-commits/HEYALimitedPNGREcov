#!/usr/bin/env node
// Compares two copies of the database: typically the verified backup taken
// before a deploy and the smoke-boot copy after the new code started on it.
//
//   node scripts/compare-schema.js <before.sqlite> <after.sqlite>
//
// Both files are opened READ-ONLY. Additive changes (new tables, columns,
// indexes, rows) are listed and allowed. The command fails (exit 1) when
// anything was removed, a table lost rows, or the "after" copy fails the
// integrity / foreign key / required-schema checks. Only table and column
// names and row counts are printed, never row contents.
import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { checkDatabase, snapshotSchema, diffSnapshots } from "../db-guard.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const [beforeArg, afterArg] = process.argv.slice(2);
if (!beforeArg || !afterArg) {
  console.error("Usage: node scripts/compare-schema.js <before.sqlite> <after.sqlite>");
  process.exit(2);
}

const open = (file) => {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) { console.error(`[compare-schema] not found: ${resolved}`); process.exit(1); }
  const db = new Database(resolved, { readonly: true, fileMustExist: true });
  db.pragma("busy_timeout = 10000");
  return db;
};

const before = open(beforeArg);
const after = open(afterArg);
const diff = diffSnapshots(snapshotSchema(before), snapshotSchema(after));
const health = checkDatabase(after, { integrity: "full" });
before.close();
after.close();

for (const line of diff.added) console.log(`[compare-schema] ${line}`);
const failures = [...diff.regressions];
if (!health.integrityOk) failures.push(`integrity_check failed: ${health.integrityMessages.join("; ")}`);
if (health.fkViolations.length) failures.push(`${health.fkViolations.length} foreign key violation(s)`);
if (health.missingTables.length) failures.push(`missing tables: ${health.missingTables.join(", ")}`);
if (health.missingColumns.length) failures.push(`missing columns: ${health.missingColumns.join(", ")}`);

if (failures.length) {
  for (const line of failures) console.error(`[compare-schema] REGRESSION: ${line}`);
  process.exit(1);
}
console.log(`[compare-schema] ok: no tables, columns, indexes or rows lost (${diff.added.length} additive change(s)); integrity ok; 0 FK violations.`);
