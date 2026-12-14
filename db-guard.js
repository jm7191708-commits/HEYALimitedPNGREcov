// Structural checks shared by db.js (startup), scripts/check-storage.js,
// scripts/compare-schema.js and the persistence tests.
//
// REQUIRED_SCHEMA lists the tables and the identity / relationship columns
// that already exist in production. A production database missing any of
// them is not the live database (wrong path, empty file, or an old copy), so
// startup is refused instead of letting CREATE TABLE IF NOT EXISTS build an
// empty replacement next to it. Columns that later code adds with
// ALTER TABLE ... ADD COLUMN are deliberately NOT listed here.
//
// No check depends on record counts: production data changes every day.

export const REQUIRED_SCHEMA = Object.freeze({
  contact_enquiries: ["id", "full_name", "email", "message", "submitted_at"],
  vacancy_enquiries: ["id", "full_name", "company_name", "job_title", "email", "submitted_at"],
  career_applicants: ["id", "applicant_code", "full_name", "email", "normalized_email", "created_at"],
  career_job_postings: ["id", "reference_code", "title", "status", "company_logo_file_id", "cover_photo_file_id", "created_at"],
  career_job_applications: [
    "id", "application_code", "applicant_id", "job_posting_id", "full_name", "email", "status",
    "cv_file_id", "cover_letter_file_id", "id_photo_file_id", "created_at"
  ],
  career_files: ["id", "owner_type", "owner_id", "field_name", "stored_name", "size_bytes", "relative_path", "created_at"],
  career_offers: ["id", "application_id", "offer_status", "created_at"],
  career_screenings: ["id", "job_posting_id", "created_at"],
  career_screening_applicants: ["id", "screening_id", "application_id", "created_at"],
  shortlisted_applicants: ["id", "application_id", "applicant_id", "position_id", "status", "created_at"],
  career_messages: ["id", "kind", "status", "email", "linked_applicant_id", "linked_application_id", "created_at"],
  career_notifications: ["id", "type", "status", "related_type", "related_id", "created_at"],
  career_talent_pool_submissions: ["id", "submission_code", "applicant_id", "email", "cv_file_id", "created_at"],
  career_employer_submissions: ["id", "submission_code", "company_name", "email", "created_at"]
});

const quoteIdent = (name) => `"${String(name).replace(/"/g, "\"\"")}"`;

export const listTables = (db) => db.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
).all().map((row) => row.name);

export const tableColumns = (db, table) => db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((c) => c.name);

export const findMissingSchema = (db, required = REQUIRED_SCHEMA) => {
  const tables = new Set(listTables(db));
  const missingTables = [];
  const missingColumns = [];
  for (const [table, columns] of Object.entries(required)) {
    if (!tables.has(table)) { missingTables.push(table); continue; }
    const present = new Set(tableColumns(db, table));
    for (const column of columns) if (!present.has(column)) missingColumns.push(`${table}.${column}`);
  }
  return { missingTables, missingColumns };
};

/**
 * Run the structural checks. mode "quick" uses PRAGMA quick_check (fast,
 * O(N)); "full" uses integrity_check (also verifies index contents).
 * Never prints row contents: foreign key violations are reported as
 * table / rowid / parent table only.
 */
export const checkDatabase = (db, { integrity = "quick", required = REQUIRED_SCHEMA } = {}) => {
  const integrityRows = db.pragma(integrity === "full" ? "integrity_check" : "quick_check", { simple: false })
    .map((row) => Object.values(row)[0]);
  const integrityOk = integrityRows.length === 1 && integrityRows[0] === "ok";
  const fkViolations = db.prepare("PRAGMA foreign_key_check").all()
    .map((v) => ({ table: v.table, rowid: v.rowid, parent: v.parent }));
  const { missingTables, missingColumns } = findMissingSchema(db, required);
  return {
    integrityOk,
    integrityMessages: integrityOk ? [] : integrityRows.slice(0, 20),
    fkViolations,
    missingTables,
    missingColumns,
    tableCount: listTables(db).length
  };
};

/** Schema + per-table row counts, used to compare a database before/after startup. */
export const snapshotSchema = (db) => {
  const tables = {};
  for (const table of listTables(db)) {
    tables[table] = {
      columns: tableColumns(db, table),
      rows: db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`).get().n,
      maxId: (() => {
        try { return db.prepare(`SELECT MAX(rowid) AS m FROM ${quoteIdent(table)}`).get().m ?? 0; } catch { return null; }
      })()
    };
  }
  const indexes = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map((r) => r.name);
  return { tables, indexes };
};

/**
 * Compare two snapshots. Additive changes (new tables, columns, indexes, rows)
 * are reported as "added"; anything removed or any table that lost rows is a
 * "regression".
 */
export const diffSnapshots = (before, after) => {
  const regressions = [];
  const added = [];
  for (const [table, info] of Object.entries(before.tables)) {
    const next = after.tables[table];
    if (!next) { regressions.push(`table removed: ${table}`); continue; }
    for (const column of info.columns) if (!next.columns.includes(column)) regressions.push(`column removed: ${table}.${column}`);
    for (const column of next.columns) if (!info.columns.includes(column)) added.push(`column added: ${table}.${column}`);
    if (next.rows < info.rows) regressions.push(`rows lost: ${table} ${info.rows} -> ${next.rows}`);
    if (next.rows > info.rows) added.push(`rows added: ${table} ${info.rows} -> ${next.rows}`);
  }
  for (const table of Object.keys(after.tables)) if (!before.tables[table]) added.push(`table added: ${table}`);
  for (const index of before.indexes) if (!after.indexes.includes(index)) regressions.push(`index removed: ${index}`);
  for (const index of after.indexes) if (!before.indexes.includes(index)) added.push(`index added: ${index}`);
  return { regressions, added };
};
