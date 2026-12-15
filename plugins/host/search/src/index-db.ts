// Derived SQLite FTS5 index database (`<dataDir>/search-index.db`): self-healing schema, WAL mode, fast CTE BM25 recall.

import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { isId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import { cosineSimilarity, decodeFloat32Vector, encodeFloat32Vector, fuseWeightedRrf } from "./embeddings.ts";
import type { MemorySearchHit, SearchDocKind, SearchHit } from "./protocol.ts";
import {
  buildCjkBigrams,
  buildHighlightedPreview,
  buildHighlightedSnippet,
  buildStatisticalShapeDigest,
  chunkMarkdownDocument,
  extractIndentLineUnits,
  levenshteinDistance,
  parseFtsClauses,
  prepareFtsText,
  selectMmrUnits,
} from "./text.ts";

export const SEARCH_DB_APPLICATION_ID = 0x534b4d53; // "SKMS"
export const SEARCH_DB_SCHEMA_VERSION = 8;
export const TOOL_OUTPUT_REPLACE_TRIGGER_BYTES = 4096;
export const TOOL_OUTPUT_CAP_BYTES = 16_384;
const ORDERED_LINE_BACK_BYTES = 512;
const TYPO_MIN_LEN = 5;
const TYPO_MAX_DIST = 2;

export interface IndexedMemoryInput {
  readonly scope: "global" | "project";
  readonly projectId: ProjectId | null;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly type: string;
  readonly body: string;
  readonly contentHash: string;
  readonly updatedAt: number;
}

export interface ToolOutputIndexResult {
  readonly handleId: string;
  readonly totalBytes: number;
  readonly chunkCount: number;
  readonly unitCount: number;
  readonly shapeDigest: string | null;
}

export interface ToolOutputSearchResult {
  readonly handleId?: string;
  readonly mode: "search" | "ordered_read";
  readonly totalBytes?: number;
  readonly nextOffset?: number;
  readonly lostBetTriggered?: boolean;
  readonly matches: readonly {
    readonly handleId: string;
    readonly toolName: string;
    readonly ord: number;
    readonly title: string;
    readonly text: string;
  }[];
}

export interface IndexDocumentInput {
  sessionId: SessionId;
  projectId: ProjectId | null;
  isSubagent?: boolean;
  parentSessionId?: SessionId | null;
  isArchived?: boolean;
  seq: number;
  turnId: TurnId | null;
  kind: SearchDocKind;
  toolName?: string;
  title: string;
  content: string;
  createdAt: number;
}

export interface RawHitRow {
  doc_id: number;
  session_id: string;
  project_id: string | null;
  seq: number;
  turn_id: string | null;
  kind: string;
  tool_name: string | null;
  title: string;
  content: string;
  created_at: number;
  score: number;
}

const TOOL_OUTPUT_TABLE = `CREATE TABLE IF NOT EXISTS search_tool_outputs (
  handle_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  call_id TEXT NOT NULL,
  total_bytes INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  shape_digest TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, handle_id)
);`;
const DOCUMENT_FTS_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS search_docs USING fts5(
  title,
  title_cjk,
  content,
  cjk_bigrams,
  tokenize = 'porter unicode61 remove_diacritics 2'
);`;
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS search_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS search_docs_raw (
  doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  project_id TEXT,
  is_subagent INTEGER NOT NULL DEFAULT 0,
  parent_session_id TEXT,
  is_archived INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL,
  turn_id TEXT,
  kind TEXT NOT NULL,
  tool_name TEXT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(session_id, seq, kind)
);
CREATE INDEX IF NOT EXISTS idx_search_raw_session ON search_docs_raw(session_id);
CREATE INDEX IF NOT EXISTS idx_search_raw_project ON search_docs_raw(project_id);
CREATE INDEX IF NOT EXISTS idx_search_raw_parent ON search_docs_raw(parent_session_id);
${DOCUMENT_FTS_SQL}
CREATE VIRTUAL TABLE IF NOT EXISTS search_docs_trigram USING fts5(
  title,
  content,
  tokenize = 'trigram',
  content = ''
);
CREATE VIRTUAL TABLE IF NOT EXISTS search_docs_vocab USING fts5vocab(search_docs, row);

${TOOL_OUTPUT_TABLE}
CREATE INDEX IF NOT EXISTS idx_search_tool_outputs_session ON search_tool_outputs(session_id, created_at);

CREATE TABLE IF NOT EXISTS search_tool_chunks_raw (
  chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
  handle_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  byte_offset INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_tool_chunks_handle ON search_tool_chunks_raw(handle_id, ord);
CREATE INDEX IF NOT EXISTS idx_search_tool_chunks_session ON search_tool_chunks_raw(session_id);

CREATE VIRTUAL TABLE IF NOT EXISTS search_tool_chunks USING fts5(
  title,
  body,
  cjk_bigrams,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS search_tool_units_raw (
  unit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  handle_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  ord INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_tool_units_session ON search_tool_units_raw(session_id, created_at);

CREATE VIRTUAL TABLE IF NOT EXISTS search_tool_units USING fts5(
  body,
  cjk_bigrams,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS search_lost_bets (
  session_id TEXT NOT NULL,
  tool_key TEXT NOT NULL,
  marked_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, tool_key)
);

CREATE TABLE IF NOT EXISTS search_memories_raw (
  mem_id INTEGER PRIMARY KEY AUTOINCREMENT,
  mem_key TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  project_id TEXT,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  type TEXT NOT NULL,
  body TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_memories_scope ON search_memories_raw(scope, project_id);

CREATE VIRTUAL TABLE IF NOT EXISTS search_memories_fts USING fts5(
  name,
  name_cjk,
  description,
  body,
  body_cjk,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS search_memory_embeddings (
  mem_id INTEGER NOT NULL,
  vector_space TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  vector BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (mem_id, vector_space)
);
`;

function unlinkDbFiles(dbPath: string): void {
  if (dbPath === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${dbPath}${suffix}`;
    if (existsSync(file)) {
      rmSync(file, { force: true });
    }
  }
}

/** Quarantines a confirmed-corrupt SQLite database (and sidecars) by renaming aside before recreating fresh. */
function setAsideDbFiles(dbPath: string): void {
  if (dbPath === ":memory:") return;
  const stamp = `${Date.now()}-${process.pid}`;
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${dbPath}${suffix}`;
    if (!existsSync(file)) continue;
    try {
      renameSync(file, `${dbPath}.corrupt.${stamp}${suffix}`);
    } catch {
      rmSync(file, { force: true });
    }
  }
}

/**
 * Distinguishes true on-disk SQLite corruption (`SQLITE_CORRUPT=11`, `SQLITE_NOTADB=26`) from transient
 * operational errors (`BUSY=5`, `LOCKED=6`, `IOERR=10`, `FULL=13`, `CANTOPEN=14`, `READONLY=8`) so transient
 * I/O or lock faults NEVER wipe `search_tool_outputs`.
 */
export function isSqliteCorruptionError(error: unknown): boolean {
  const errcode = typeof error === "object" && error !== null ? (error as { errcode?: unknown }).errcode : undefined;
  if (errcode === 11 || errcode === 26) return true;
  if (typeof errcode === "number") return false;
  const msg = error instanceof Error ? error.message : String(error);
  return /database disk image is malformed|file is not a database|sqlite_corrupt|sqlite_notadb|malformed/i.test(msg);
}

interface MemoryQueryScope {
  readonly scope?: "global" | "project" | "all";
  readonly projectId?: ProjectId | null;
}

function memoryScopeFilter(options: MemoryQueryScope) {
  const scope = options.scope ?? "all";
  const projectId = options.projectId ?? null;

  const scopeWhere =
    scope === "global"
      ? "m.scope = 'global'"
      : scope === "project"
        ? "m.scope = 'project' AND m.project_id = ?"
        : "(m.scope = 'global' OR (m.scope = 'project' AND m.project_id = ?))";
  const scopeParams = scope === "global" ? [] : [projectId];
  return { scopeWhere, scopeParams };
}

export class SearchIndexDb {
  readonly dbPath: string;
  private db: DatabaseSync;
  private closed = false;
  private stmtFindExisting!: StatementSync;
  private stmtFindExistingWithText!: StatementSync;
  private stmtDeleteFtsById!: StatementSync;
  private stmtDeleteTrigramById!: StatementSync;
  private stmtDeleteRawById!: StatementSync;
  private stmtInsertRaw!: StatementSync;
  private stmtInsertFts!: StatementSync;
  private stmtInsertTrigram!: StatementSync;
  private stmtListSessionDocs!: StatementSync;
  private stmtDeleteRawBySession!: StatementSync;
  private stmtUpdateSessionTitleRaw!: StatementSync;
  private stmtUpdateSessionArchived!: StatementSync;
  private stmtClearProjectId!: StatementSync;
  private stmtGetMeta!: StatementSync;
  private stmtSetMeta!: StatementSync;
  private stmtCountDocs!: StatementSync;
  private stmtCountSessions!: StatementSync;
  private stmtQueryFiltered!: StatementSync;
  private stmtQueryTrigramFiltered!: StatementSync;
  private stmtQueryVocabByLen!: StatementSync;
  private stmtMatchSessionsForClause!: StatementSync;
  private stmtQueryTitleCandidates!: StatementSync;
  private porterDb: DatabaseSync | null = null;
  private stmtPorterClear: StatementSync | null = null;
  private stmtPorterInsert: StatementSync | null = null;
  private stmtPorterRead: StatementSync | null = null;

  /** True when the database was created fresh, recovered from corruption, or has an incomplete backfill. */
  needsBackfill = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = this.openOrRecreate();
    this.prepareStatements();
    if (
      this.getMeta("backfill_state") !== "complete" ||
      this.db.prepare("SELECT 1 FROM search_meta WHERE key GLOB 'pending_tool:*' LIMIT 1").get()
    ) {
      this.needsBackfill = true;
    }
  }

  private openOrRecreate(): DatabaseSync {
    const existed = this.dbPath !== ":memory:" && existsSync(this.dbPath);
    let db: DatabaseSync | undefined;
    let migrating = false;
    let downgradeError: Error | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { timeout: 1000 });
      if (this.dbPath !== ":memory:") {
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = NORMAL");
      }
      if (existed) {
        const appRow = db.prepare("PRAGMA application_id").get() as { application_id?: number } | undefined;
        const verRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
        const appId = appRow?.application_id;
        const userVersion = verRow?.user_version ?? 0;
        if (appId === SEARCH_DB_APPLICATION_ID && userVersion > SEARCH_DB_SCHEMA_VERSION) {
          // Schema version downgrade: NEVER wipe `search-index.db` (preserves unique legacy `search_tool_outputs`).
          downgradeError = new Error(
            `Search index schema version ${userVersion} is newer than supported version ${SEARCH_DB_SCHEMA_VERSION}; refusing to wipe database`,
          );
          throw downgradeError;
        }
        if (appId === SEARCH_DB_APPLICATION_ID && userVersion === 7) {
          // For v7 some outputs exist only in this table. Never discard it on a failed upgrade.
          migrating = true;
          db.exec(`BEGIN IMMEDIATE;
            ALTER TABLE search_tool_outputs RENAME TO tool_outputs_v7;
            ${TOOL_OUTPUT_TABLE}
            INSERT INTO search_tool_outputs SELECT * FROM tool_outputs_v7;
            DROP TABLE tool_outputs_v7;
            CREATE INDEX idx_search_tool_outputs_session ON search_tool_outputs(session_id, created_at);
            INSERT OR REPLACE INTO search_meta (key, value) VALUES ('backfill_state','in_progress');
            PRAGMA user_version = ${SEARCH_DB_SCHEMA_VERSION};
            COMMIT;`);
          return db;
        }
        if (appId !== SEARCH_DB_APPLICATION_ID || userVersion !== SEARCH_DB_SCHEMA_VERSION) {
          db.close();
          db = undefined;
          unlinkDbFiles(this.dbPath);
          return this.createFresh();
        }
        // Structural + FTS5 inverted-index integrity verification.
        db.prepare("SELECT count(*) FROM search_docs_raw").get();
        db.exec("INSERT INTO search_docs(search_docs) VALUES('integrity-check')");
        return db;
      }
      db.close();
      db = undefined;
      return this.createFresh();
    } catch (error) {
      if (db !== undefined) {
        try {
          db.close();
        } catch {
          // Ignore close error on corrupt handle.
        }
      }
      if (migrating || downgradeError !== undefined || !isSqliteCorruptionError(error)) {
        throw error;
      }
      try {
        setAsideDbFiles(this.dbPath);
      } catch {
        // Best-effort quarantine; createFresh will report if file remains locked.
      }
      return this.createFresh();
    }
  }

  private createFresh(): DatabaseSync {
    this.needsBackfill = true;
    const db = new DatabaseSync(this.dbPath, { timeout: 1000 });
    if (this.dbPath !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
    }
    db.exec(`PRAGMA application_id = ${SEARCH_DB_APPLICATION_ID}`);
    db.exec(`PRAGMA user_version = ${SEARCH_DB_SCHEMA_VERSION}`);
    db.exec(SCHEMA_SQL);
    db.prepare("INSERT OR REPLACE INTO search_meta (key, value) VALUES ('backfill_state', 'in_progress')").run();
    return db;
  }

  /** Tears down and recreates a corrupted DB handle at runtime so search self-heals without restart. */
  recreateFresh(): void {
    if (this.closed) return;
    try {
      this.db.close();
    } catch {
      // Ignore close failure on corrupt DB.
    }
    unlinkDbFiles(this.dbPath);
    this.db = this.createFresh();
    this.needsBackfill = true;
    this.prepareStatements();
  }

  private prepareStatements(): void {
    // Additive for existing indexes too. Short or sparse queries often need the
    // substring fallback, which must not sort or scan every message body.
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_search_raw_title_order ON search_docs_raw(created_at DESC) WHERE kind = 'title'",
    );
    // A session is hidden before its first page is changed. Startup restores the same
    // isolation from the committed per-session cursors before accepting any queries.
    this.db.exec("CREATE TEMP TABLE search_hidden(session_id TEXT PRIMARY KEY) WITHOUT ROWID");
    this.stmtFindExisting = this.db.prepare(
      "SELECT doc_id FROM search_docs_raw WHERE session_id = ? AND seq = ? AND kind = ?",
    );
    this.stmtFindExistingWithText = this.db.prepare(
      "SELECT doc_id, kind, title, content FROM search_docs_raw WHERE session_id = ? AND seq = ? AND kind = ?",
    );
    this.stmtDeleteFtsById = this.db.prepare("DELETE FROM search_docs WHERE rowid = ?");
    this.stmtDeleteTrigramById = this.db.prepare(
      "INSERT INTO search_docs_trigram(search_docs_trigram, rowid, title, content) VALUES('delete', ?, ?, ?)",
    );
    this.stmtDeleteRawById = this.db.prepare("DELETE FROM search_docs_raw WHERE doc_id = ?");
    this.stmtInsertRaw = this.db.prepare(
      "INSERT INTO search_docs_raw (session_id, project_id, is_subagent, parent_session_id, is_archived, seq, turn_id, kind, tool_name, title, content, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.stmtInsertFts = this.db.prepare(
      "INSERT INTO search_docs (rowid, title, title_cjk, content, cjk_bigrams) VALUES (?, ?, ?, ?, ?)",
    );
    this.stmtInsertTrigram = this.db.prepare(
      "INSERT INTO search_docs_trigram (rowid, title, content) VALUES (?, ?, ?)",
    );
    this.stmtListSessionDocs = this.db.prepare(
      "SELECT doc_id, kind, title, content FROM search_docs_raw WHERE session_id = ?",
    );
    this.stmtDeleteRawBySession = this.db.prepare("DELETE FROM search_docs_raw WHERE session_id = ?");
    this.stmtUpdateSessionTitleRaw = this.db.prepare("UPDATE search_docs_raw SET title = ? WHERE session_id = ?");
    this.stmtUpdateSessionArchived = this.db.prepare(
      "UPDATE search_docs_raw SET is_archived = ? WHERE session_id = ? OR parent_session_id = ?",
    );
    this.stmtClearProjectId = this.db.prepare("UPDATE search_docs_raw SET project_id = NULL WHERE project_id = ?");
    this.stmtGetMeta = this.db.prepare("SELECT value FROM search_meta WHERE key = ?");
    this.stmtSetMeta = this.db.prepare("INSERT OR REPLACE INTO search_meta (key, value) VALUES (?, ?)");
    this.stmtCountDocs = this.db.prepare("SELECT count(*) AS cnt FROM search_docs_raw");
    this.stmtCountSessions = this.db.prepare("SELECT count(DISTINCT session_id) AS cnt FROM search_docs_raw");
    const commonFilterWhere =
      " AND r.session_id NOT IN (SELECT session_id FROM search_hidden) " +
      "  AND (? = 0 OR (? = 1 AND r.project_id IS NULL) OR (? = 2 AND r.project_id = ?)) " +
      "  AND (? = 1 OR r.is_subagent = 0) " +
      "  AND (? = 1 OR r.is_archived = 0) " +
      "  AND (? IS NULL OR r.session_id = ? OR (? = 1 AND r.parent_session_id = ?)) " +
      "  AND ((? = 1 AND r.kind = 'title') OR (? = 1 AND r.kind = 'user') OR (? = 1 AND r.kind = 'assistant') OR (? = 1 AND r.kind = 'tool_output')) " +
      "  AND (? IS NULL OR r.turn_id IS NULL OR r.turn_id != ?) " +
      "  AND (? IS NULL OR NOT (r.session_id = ? AND r.kind = 'title')) ";
    const ftsFilterClause =
      "FROM search_docs " +
      "JOIN search_docs_raw r ON r.doc_id = search_docs.rowid " +
      "WHERE search_docs MATCH ? " +
      commonFilterWhere;
    this.stmtQueryFiltered = this.db.prepare(
      "SELECT r.doc_id, r.session_id, r.project_id, r.seq, r.turn_id, r.kind, r.tool_name, r.title, r.content, r.created_at, " +
        "  bm25(search_docs, 6.0, 6.0, 2.0, 2.0) AS score " +
        ftsFilterClause +
        "ORDER BY score ASC, r.created_at DESC " +
        "LIMIT ?",
    );
    this.stmtQueryTrigramFiltered = this.db.prepare(
      "SELECT r.doc_id, r.session_id, r.project_id, r.seq, r.turn_id, r.kind, r.tool_name, r.title, r.content, r.created_at, " +
        "  bm25(search_docs_trigram, 4.0, 1.0) AS score " +
        "FROM search_docs_trigram " +
        "JOIN search_docs_raw r ON r.doc_id = search_docs_trigram.rowid " +
        "WHERE search_docs_trigram MATCH ? " +
        commonFilterWhere +
        "ORDER BY score ASC, r.created_at DESC " +
        "LIMIT ?",
    );
    this.stmtQueryVocabByLen = this.db.prepare(
      "SELECT term, doc FROM search_docs_vocab " +
        "WHERE length(term) BETWEEN ? AND ? " +
        "  AND term NOT GLOB '*[^a-z0-9_-]*' " +
        "ORDER BY doc DESC LIMIT 400",
    );
    this.stmtMatchSessionsForClause = this.db.prepare(`SELECT DISTINCT r.session_id ${ftsFilterClause}LIMIT 200`);
    this.stmtQueryTitleCandidates = this.db.prepare(
      "SELECT r.doc_id, r.session_id, r.project_id, r.seq, r.turn_id, r.kind, r.tool_name, r.title, r.content, r.created_at, 0.0 AS score " +
        "FROM search_docs_raw r " +
        "WHERE r.kind = 'title' AND r.session_id NOT IN (SELECT session_id FROM search_hidden) " +
        "  AND (? = 0 OR (? = 1 AND r.project_id IS NULL) OR (? = 2 AND r.project_id = ?)) " +
        "  AND (? = 1 OR r.is_subagent = 0) " +
        "  AND (? = 1 OR r.is_archived = 0) " +
        "  AND (? IS NULL OR r.session_id = ? OR (? = 1 AND r.parent_session_id = ?)) " +
        "  AND (? IS NULL OR r.session_id != ?) " +
        "ORDER BY r.created_at DESC",
    );
  }

  getMeta(key: string): string | undefined {
    const row = this.stmtGetMeta.get(key) as { value?: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.stmtSetMeta.run(key, value);
  }

  markPendingOutput(sessionId: SessionId, pending: boolean): void {
    if (pending) this.setMeta(`pending_tool:${sessionId}`, "1");
    else this.db.prepare("DELETE FROM search_meta WHERE key=?").run(`pending_tool:${sessionId}`);
  }

  setBackfillState(state: "in_progress" | "complete"): void {
    if (state === "complete") this.setMeta("cursors_initialized", "1");
    this.setMeta("backfill_state", state);
    this.needsBackfill = state !== "complete";
  }

  /** A missing/invalid cursor is never treated as an empty session. */
  pendingSessions(heads: ReadonlyMap<SessionId, number>): Set<SessionId> {
    const pending = new Set<SessionId>();
    const cursors = new Map<SessionId, number>();
    for (const row of this.db
      .prepare("SELECT key, value FROM search_meta WHERE key GLOB 'through:*' OR key GLOB 'pending_tool:*'")
      .all()) {
      const key = String(row.key);
      const id = key.slice(key.indexOf(":") + 1);
      if (!isId("ses", id)) continue;
      if (key.startsWith("pending_tool:")) pending.add(id);
      else cursors.set(id, Number(row.value));
    }
    for (const [id, seq] of heads) if (seq !== cursors.get(id)) pending.add(id);
    for (const id of cursors.keys()) if (!heads.has(id)) pending.add(id);
    // Existing databases predating cursors can also have deleted orphan documents.
    if (!this.getMeta("cursors_initialized")) {
      for (const row of this.db
        .prepare(
          "SELECT DISTINCT session_id FROM search_docs_raw UNION SELECT DISTINCT session_id FROM search_tool_outputs",
        )
        .all()) {
        if (isId("ses", row.session_id) && !heads.has(row.session_id)) pending.add(row.session_id);
      }
    }
    return pending;
  }

  setBackgroundCheckpoint(active: boolean): void {
    // Leave a hard fallback for a worker failure or a long-lived reader.
    this.db.exec(
      active
        ? "PRAGMA cache_size=-16384; PRAGMA wal_autocheckpoint=8192"
        : "PRAGMA cache_size=-2000; PRAGMA wal_autocheckpoint=1000",
    );
  }

  hideSession(id: SessionId): void {
    this.db.prepare("INSERT OR IGNORE INTO search_hidden VALUES (?)").run(id);
    this.setMeta(`through:${id}`, "-1");
  }

  publishSession(id: SessionId, through: number): void {
    this.setMeta(`through:${id}`, String(through));
    this.db.prepare("DELETE FROM search_hidden WHERE session_id=?").run(id);
  }

  /** Only for a full replay, in the same transaction that invalidates every session cursor.
   * Row-by-row FTS deletes accumulate obsolete postings on every rebuild. Porter has its
   * own content table, so only the contentless trigram index supports FTS5 delete-all.
   * Keep tool output bodies (including legacy originals), memories and their indexes intact. */
  resetDocuments(): void {
    this.db.exec(`
      DROP TABLE search_docs;
      ${DOCUMENT_FTS_SQL}
      INSERT INTO search_docs_trigram(search_docs_trigram) VALUES('delete-all');
      DELETE FROM search_docs_raw;
    `);
  }

  /** Each page is committed separately so foreground writes can interleave with a long rebuild. */
  removeDocumentPage(id: SessionId, limit: number): boolean {
    const rows = this.db
      .prepare("SELECT doc_id, kind, title, content FROM search_docs_raw WHERE session_id=? LIMIT ?")
      .all(id, limit) as Array<{ doc_id: number; kind: string; title: string; content: string }>;
    if (!rows.length) return false;
    this.runInTx(() => {
      for (const row of rows) {
        this.deleteIndexedRow(row);
        this.stmtDeleteRawById.run(row.doc_id);
      }
    });
    return rows.length === limit;
  }

  runInTx(fn: () => void): void {
    if (this.db.isTransaction) {
      fn();
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  private trigramColumnsFor(kind: string, cleanTitle: string, cleanContent: string): [string, string] {
    return kind === "title" ? [cleanTitle, ""] : ["", cleanContent];
  }

  private deleteIndexedRow(row: { doc_id: number; kind: string; title: string; content: string }): void {
    this.stmtDeleteFtsById.run(row.doc_id);
    const [triTitle, triContent] = this.trigramColumnsFor(row.kind, row.title, row.content);
    this.stmtDeleteTrigramById.run(row.doc_id, triTitle, triContent);
  }

  private insertNormalizedDoc(doc: IndexDocumentInput, cleanTitle: string, cleanContent: string): void {
    const [ftsTitle, ftsTitleCjk, ftsContent, ftsCjkBigrams] = this.ftsColumnsFor(doc, cleanTitle, cleanContent);
    const [triTitle, triContent] = this.trigramColumnsFor(doc.kind, cleanTitle, cleanContent);
    const inserted = this.stmtInsertRaw.run(
      doc.sessionId,
      doc.projectId,
      doc.isSubagent === true ? 1 : 0,
      doc.parentSessionId ?? null,
      doc.isArchived === true ? 1 : 0,
      doc.seq,
      doc.turnId,
      doc.kind,
      doc.toolName ?? null,
      cleanTitle,
      cleanContent,
      doc.createdAt,
    );
    const rowid = Number(inserted.lastInsertRowid);
    this.stmtInsertFts.run(rowid, ftsTitle, ftsTitleCjk, ftsContent, ftsCjkBigrams);
    this.stmtInsertTrigram.run(rowid, triTitle, triContent);
  }

  private upsertTitleDoc(
    sessionId: SessionId,
    projectId: ProjectId | null,
    cleanTitle: string,
    createdAt: number,
    meta?: { isSubagent?: boolean; parentSessionId?: SessionId | null; isArchived?: boolean },
  ): void {
    this.upsertDocument({
      sessionId,
      projectId,
      isSubagent: meta?.isSubagent === true,
      parentSessionId: meta?.parentSessionId ?? null,
      isArchived: meta?.isArchived === true,
      seq: 0,
      turnId: null,
      kind: "title",
      title: cleanTitle,
      content: cleanTitle,
      createdAt,
    });
  }

  private ftsColumnsFor(
    doc: IndexDocumentInput,
    cleanTitle: string,
    cleanContent: string,
  ): [string, string, string, string] {
    // Only index title tokens on `kind === "title"` rows so session renames NEVER leave stale title tokens
    // in message rows and non-title messages do not get spurious 6.0 title-column BM25 boosts!
    // Separate CJK↔non-CJK boundaries in FTS columns so tokens like `在独立worktree里` remain searchable.
    if (doc.kind === "title") {
      return [prepareFtsText(cleanTitle), buildCjkBigrams(cleanTitle), "", ""];
    }
    return ["", "", prepareFtsText(cleanContent), buildCjkBigrams(cleanContent)];
  }

  /** Inserts or replaces a single document atomically in raw + FTS5 + trigram tables. */
  upsertDocument(doc: IndexDocumentInput): void {
    const cleanTitle = doc.title.trim();
    const cleanContent = doc.content.trim();
    if (doc.kind === "title" ? cleanTitle === "" : cleanContent === "") return;

    const existing = this.stmtFindExistingWithText.get(doc.sessionId, doc.seq, doc.kind) as
      | { doc_id: number; kind: string; title: string; content: string }
      | undefined;
    this.runInTx(() => {
      if (existing !== undefined) {
        this.deleteIndexedRow(existing);
        this.stmtDeleteRawById.run(existing.doc_id);
      }
      this.insertNormalizedDoc(doc, cleanTitle, cleanContent);
    });
  }

  /** Updates cached display title for all docs of a session and upserts/removes its dedicated `title` doc atomically. */
  updateSessionTitle(
    sessionId: SessionId,
    projectId: ProjectId | null,
    title: string,
    updatedAt: number,
    meta?: { isSubagent?: boolean; parentSessionId?: SessionId | null; isArchived?: boolean },
  ): void {
    const clean = title.trim();
    this.runInTx(() => {
      // Read and delete the OLD title doc BEFORE updating `search_docs_raw.title`, so contentless
      // `search_docs_trigram` receives the exact previously indexed title text for its `'delete'` command.
      const existing = this.stmtFindExistingWithText.get(sessionId, 0, "title") as
        | { doc_id: number; kind: string; title: string; content: string }
        | undefined;
      if (existing !== undefined) {
        this.deleteIndexedRow(existing);
        this.stmtDeleteRawById.run(existing.doc_id);
      }
      this.stmtUpdateSessionTitleRaw.run(clean, sessionId);
      if (clean !== "") {
        this.insertNormalizedDoc(
          {
            sessionId,
            projectId,
            isSubagent: meta?.isSubagent === true,
            parentSessionId: meta?.parentSessionId ?? null,
            isArchived: meta?.isArchived === true,
            seq: 0,
            turnId: null,
            kind: "title",
            title: clean,
            content: clean,
            createdAt: updatedAt,
          },
          clean,
          clean,
        );
      }
    });
  }

  /** Ensures a session's initial default title (derived from first message) is indexed as a `title` doc immediately. */
  ensureSessionTitle(
    sessionId: SessionId,
    projectId: ProjectId | null,
    title: string,
    createdAt: number,
    meta?: { isSubagent?: boolean; parentSessionId?: SessionId | null; isArchived?: boolean },
  ): void {
    const clean = title.trim();
    if (clean === "") return;
    const existing = this.stmtFindExisting.get(sessionId, 0, "title") as { doc_id?: number } | undefined;
    if (existing?.doc_id !== undefined) return;
    this.upsertTitleDoc(sessionId, projectId, clean, createdAt, meta);
  }

  /** Synchronizes archive visibility for a session and any child subagents referencing it. */
  updateSessionArchived(sessionId: SessionId, archived: boolean): void {
    this.stmtUpdateSessionArchived.run(archived ? 1 : 0, sessionId, sessionId);
  }

  /** Clears stale `project_id` references when a project is removed from the registry. */
  clearProjectId(projectId: ProjectId): void {
    this.stmtClearProjectId.run(projectId);
  }

  deleteSession(sessionId: SessionId): void {
    this.runInTx(() => {
      const rows = this.stmtListSessionDocs.all(sessionId) as Array<{
        doc_id: number;
        kind: string;
        title: string;
        content: string;
      }>;
      for (const row of rows) this.deleteIndexedRow(row);
      this.stmtDeleteRawBySession.run(sessionId);

      // Also drop per-session tool-output chunks, line units, and Lost-Bet marks.
      const chunkIds = this.db
        .prepare("SELECT chunk_id FROM search_tool_chunks_raw WHERE session_id = ?")
        .all(sessionId) as Array<{ chunk_id: number }>;
      const delChunkFts = this.db.prepare("DELETE FROM search_tool_chunks WHERE rowid = ?");
      for (const r of chunkIds) delChunkFts.run(r.chunk_id);
      this.db.prepare("DELETE FROM search_tool_chunks_raw WHERE session_id = ?").run(sessionId);

      const unitIds = this.db
        .prepare("SELECT unit_id FROM search_tool_units_raw WHERE session_id = ?")
        .all(sessionId) as Array<{ unit_id: number }>;
      const delUnitFts = this.db.prepare("DELETE FROM search_tool_units WHERE rowid = ?");
      for (const r of unitIds) delUnitFts.run(r.unit_id);
      this.db.prepare("DELETE FROM search_tool_units_raw WHERE session_id = ?").run(sessionId);

      this.db.prepare("DELETE FROM search_tool_outputs WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM search_hidden WHERE session_id=?").run(sessionId);
      this.db
        .prepare("DELETE FROM search_meta WHERE key IN (?,?)")
        .run(`through:${sessionId}`, `pending_tool:${sessionId}`);
      this.db.prepare("DELETE FROM search_lost_bets WHERE session_id = ?").run(sessionId);
    });
  }

  /** Stems a single word through a cached in-memory SQLite Porter tokenizer so typo matching aligns with `search_docs_vocab`. */
  private stemWordWithPorter(word: string): string {
    try {
      if (this.porterDb === null) {
        const mem = new DatabaseSync(":memory:");
        mem.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize = 'porter unicode61 remove_diacritics 2')");
        mem.exec("CREATE VIRTUAL TABLE v USING fts5vocab(t, row)");
        this.porterDb = mem;
        this.stmtPorterClear = mem.prepare("DELETE FROM t");
        this.stmtPorterInsert = mem.prepare("INSERT INTO t(x) VALUES (?)");
        this.stmtPorterRead = mem.prepare("SELECT term FROM v LIMIT 1");
      }
      this.stmtPorterClear?.run();
      this.stmtPorterInsert?.run(word);
      const row = this.stmtPorterRead?.get() as { term?: string } | undefined;
      return row?.term ?? word;
    } catch {
      return word;
    }
  }

  /** Resolves spelling typos (`>= 5` chars, Levenshtein `<= 2`) against ASCII `search_docs_vocab` while preserving CJK & short clauses. */
  private resolveTypoCorrectedQuery(rawQuery: string): string | null {
    const words = rawQuery
      .toLowerCase()
      .split(/\s+/u)
      .map((w) => w.replace(/[^a-z0-9_-]/gu, ""))
      .filter((w) => w.length >= TYPO_MIN_LEN);
    if (words.length === 0) return null;

    const stemmed = words.map((w) => this.stemWordWithPorter(w));
    const minLen = Math.max(3, Math.min(...stemmed.map((w) => w.length)) - TYPO_MAX_DIST);
    const maxLen = Math.max(...stemmed.map((w) => w.length)) + TYPO_MAX_DIST;
    const vocab = this.stmtQueryVocabByLen.all(minLen, maxLen) as Array<{ term: string; doc: number }>;
    if (vocab.length === 0) return null;

    let changed = false;
    const replacements = new Map<string, string>();
    for (let i = 0; i < words.length; i += 1) {
      const rawWord = words[i];
      const word = stemmed[i];
      if (rawWord === undefined || word === undefined) continue;
      let bestTerm: string | null = null;
      let bestDist = TYPO_MAX_DIST + 1;
      let bestDoc = -1;
      for (const v of vocab) {
        if (v.term === word) {
          bestTerm = word;
          bestDist = 0;
          break;
        }
        const d = levenshteinDistance(word, v.term, TYPO_MAX_DIST);
        if (
          d < bestDist ||
          (d === bestDist &&
            d <= TYPO_MAX_DIST &&
            (v.doc > bestDoc || (v.doc === bestDoc && (bestTerm === null || v.term < bestTerm))))
        ) {
          bestDist = d;
          bestDoc = v.doc;
          bestTerm = v.term;
        }
      }
      if (bestTerm !== null && bestTerm !== word) {
        changed = true;
        replacements.set(rawWord, `"${bestTerm}"*`);
      }
    }
    if (!changed) return null;

    const baseClauses = parseFtsClauses(rawQuery);
    const merged = baseClauses.map((clause) => {
      const match = /^"([^"]+)"\*?$/.exec(clause);
      if (match?.[1] !== undefined) {
        const key = match[1].toLowerCase().replace(/[^a-z0-9_-]/gu, "");
        const repl = replacements.get(key);
        if (repl !== undefined) return repl;
      }
      return clause;
    });
    return merged.join(" ");
  }

  /**
   * Builds a strict-AND trigram plan: tokens with `>= 3` code points drive FTS5 trigram lookup, while shorter
   * tokens (such as 2-char CJK words like `"配置"` in `"配置 worktree"`) are enforced as mandatory substrings.
   */
  private buildTrigramPlan(rawQuery: string): { query: string; requiredSubstrings: string[] } | null {
    const allTokens = rawQuery
      .trim()
      .replaceAll("\u0000", " ")
      .split(/\s+/u)
      .map((t) => t.replaceAll('"', "").trim())
      .filter((t) => t !== "");
    const trigramTokens = allTokens.filter((t) => Array.from(t).length >= 3);
    if (trigramTokens.length === 0) return null;
    const requiredSubstrings = allTokens.filter((t) => Array.from(t).length < 3).map((t) => t.toLowerCase());
    return {
      query: trigramTokens
        .slice(0, 6)
        .map((t) => `"${t}"`)
        .join(" "),
      requiredSubstrings,
    };
  }

  /**
   * Runs a SQL-filtered BM25 FTS5 search and produces sentinel-highlighted excerpts.
   * - `projectId: undefined` searches all sessions across all projects.
   * - `projectId: null` restricts to unscoped sessions (`project_id IS NULL`).
   * - `projectId: ProjectId` restricts to that exact project.
   * - `includeArchived: false` excludes archived sessions before `LIMIT`.
   * - `includeSubagents: false` excludes subagent sessions before `LIMIT`.
   */
  query(options: {
    query: string;
    projectId?: ProjectId | null;
    sessionId?: SessionId;
    includeToolOutputs?: boolean;
    includeArchived?: boolean;
    includeSubagents?: boolean;
    kinds?: readonly SearchDocKind[];
    excludeTurnId?: TurnId | null;
    excludeSessionIdForTitle?: SessionId | null;
    limit?: number;
    onError?: (error: unknown, isCorrupt: boolean) => void;
  }): { hits: SearchHit[]; totalMs: number; hasMore: boolean } {
    const started = performance.now();
    const trimmed = options.query.trim();
    if (trimmed === "") {
      return { hits: [], totalMs: 0, hasMore: false };
    }
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const clauses = parseFtsClauses(trimmed);
    const hasExplicitKinds = options.kinds !== undefined && options.kinds.length > 0;
    const allowTitle = hasExplicitKinds ? Number(options.kinds?.includes("title") === true) : 1;
    const allowUser = hasExplicitKinds ? Number(options.kinds?.includes("user") === true) : 1;
    const allowAssistant = hasExplicitKinds ? Number(options.kinds?.includes("assistant") === true) : 1;
    const allowTool = hasExplicitKinds
      ? Number(options.kinds?.includes("tool_output") === true)
      : options.includeToolOutputs === false
        ? 0
        : 1;
    if (clauses.length === 0 && allowTitle === 0) {
      return { hits: [], totalMs: 0, hasMore: false };
    }
    const ftsQuery = clauses.join(" ");

    const projectMode = options.projectId === undefined ? 0 : options.projectId === null ? 1 : 2;
    const projectVal = projectMode === 2 ? (options.projectId ?? null) : null;
    const allowSubagents = options.includeSubagents === false ? 0 : 1;
    const allowArchived = options.includeArchived === false ? 0 : 1;
    const targetSessionId = options.sessionId ?? null;
    const excludeTurn = options.excludeTurnId ?? null;
    const excludeTitleSession = options.excludeSessionIdForTitle ?? null;

    let rows: RawHitRow[] = [];
    let usedSessionFallback = false;
    try {
      const filterArgs = [
        projectMode,
        projectMode,
        projectMode,
        projectVal,
        allowSubagents,
        allowArchived,
        targetSessionId,
        targetSessionId,
        allowSubagents,
        targetSessionId,
        allowTitle,
        allowUser,
        allowAssistant,
        allowTool,
        excludeTurn,
        excludeTurn,
        excludeTitleSession,
        excludeTitleSession,
      ] as const;

      if (clauses.length > 0) {
        rows = this.stmtQueryFiltered.all(ftsQuery, ...filterArgs, limit + 1) as unknown as RawHitRow[];
      }

      // Fuse strict-AND Trigram mid-word / identifier hits via weighted RRF (`porter=2.0`, `trigram=1.0`).
      const trigramPlan = this.buildTrigramPlan(trimmed);
      if (trigramPlan !== null && rows.length < limit + 1) {
        try {
          const triFetchLimit = trigramPlan.requiredSubstrings.length > 0 ? Math.max((limit + 1) * 8, 64) : limit + 1;
          const rawTriRows = this.stmtQueryTrigramFiltered.all(
            trigramPlan.query,
            ...filterArgs,
            triFetchLimit,
          ) as unknown as RawHitRow[];
          const triRows =
            trigramPlan.requiredSubstrings.length === 0
              ? rawTriRows
              : rawTriRows
                  .filter((r) => {
                    const hay = (r.kind === "title" ? r.title : r.content).toLowerCase();
                    return trigramPlan.requiredSubstrings.every((sub) => hay.includes(sub));
                  })
                  .slice(0, limit + 1);
          if (triRows.length > 0) {
            if (rows.length === 0) {
              rows = triRows;
            } else {
              const byId = new Map<string, RawHitRow>();
              for (const r of rows) byId.set(String(r.doc_id), r);
              for (const r of triRows) {
                if (!byId.has(String(r.doc_id))) byId.set(String(r.doc_id), r);
              }
              const fused = fuseWeightedRrf([
                { weight: 2.0, ids: rows.map((r) => String(r.doc_id)) },
                { weight: 1.0, ids: triRows.map((r) => String(r.doc_id)) },
              ]);
              rows = fused
                .slice(0, limit + 1)
                .map((f) => byId.get(f.id))
                .filter((r): r is RawHitRow => r !== undefined);
            }
          }
        } catch {
          // Ignore trigram syntax edge cases (e.g. punctuation-only tokens).
        }
      }

      // `fts5vocab` Levenshtein typo fallback (only invoked when both Porter & Trigram returned 0 hits).
      if (rows.length === 0 && clauses.length > 0) {
        const typoQuery = this.resolveTypoCorrectedQuery(trimmed);
        if (typoQuery !== null) {
          rows = this.stmtQueryFiltered.all(typoQuery, ...filterArgs, limit + 1) as unknown as RawHitRow[];
        }
      }

      // Unicode case-insensitive substring fallback for session titles so mid-word/symbol queries (e.g. `6` in `demo666`
      // or `bar` in `foobar`) always recall cleanly under `title` / `all` without FTS5 token-boundary surprises.
      if (allowTitle === 1 && rows.length < limit + 1) {
        const needles = trimmed
          .toLowerCase()
          .split(/\s+/)
          .filter((t) => t !== "");
        if (needles.length > 0) {
          const seenDocIds = new Set(rows.map((r) => r.doc_id));
          const titleCandidates = this.stmtQueryTitleCandidates.iterate(
            projectMode,
            projectMode,
            projectMode,
            projectVal,
            allowSubagents,
            allowArchived,
            targetSessionId,
            targetSessionId,
            allowSubagents,
            targetSessionId,
            excludeTitleSession,
            excludeTitleSession,
          ) as unknown as Iterable<RawHitRow>;
          for (const cand of titleCandidates) {
            if (seenDocIds.has(cand.doc_id)) continue;
            const lowerTitle = cand.title.toLowerCase();
            if (needles.every((needle) => lowerTitle.includes(needle))) {
              rows.push(cand);
              seenDocIds.add(cand.doc_id);
              if (rows.length >= limit + 1) break;
            }
          }
        }
      }

      // Session-level co-occurrence fallback: when a multi-term query has 0 single-message hits (e.g.
      // "子代理" in user message and "worktree" in assistant reply of the same session), find sessions
      // matching ALL clauses across their eligible documents and return their top matching messages.
      if (rows.length === 0 && clauses.length >= 2 && clauses.length <= 8) {
        let intersected: Set<string> | null = null;
        for (const clause of clauses) {
          const matchedRows = this.stmtMatchSessionsForClause.all(
            clause,
            projectMode,
            projectMode,
            projectMode,
            projectVal,
            allowSubagents,
            allowArchived,
            targetSessionId,
            targetSessionId,
            allowSubagents,
            targetSessionId,
            allowTitle,
            allowUser,
            allowAssistant,
            allowTool,
            excludeTurn,
            excludeTurn,
            excludeTitleSession,
            excludeTitleSession,
          ) as Array<{ session_id: string }>;
          const ids = new Set(matchedRows.map((r) => r.session_id));
          if (intersected === null) {
            intersected = ids;
          } else {
            for (const sid of intersected) {
              if (!ids.has(sid)) intersected.delete(sid);
            }
          }
          if (intersected.size === 0) break;
        }
        if (intersected !== null && intersected.size > 0) {
          usedSessionFallback = true;
          const sessionIds = [...intersected].slice(0, 50);
          const placeholders = sessionIds.map(() => "?").join(", ");
          const orQuery = clauses.join(" OR ");
          const stmtFallback = this.db.prepare(
            "SELECT r.doc_id, r.session_id, r.project_id, r.seq, r.turn_id, r.kind, r.tool_name, r.title, r.content, r.created_at, " +
              "  bm25(search_docs, 6.0, 6.0, 2.0, 2.0) AS score " +
              "FROM search_docs " +
              "JOIN search_docs_raw r ON r.doc_id = search_docs.rowid " +
              "WHERE search_docs MATCH ? " +
              `  AND r.session_id IN (${placeholders}) ` +
              "  AND (? = 0 OR (? = 1 AND r.project_id IS NULL) OR (? = 2 AND r.project_id = ?)) " +
              "  AND (? = 1 OR r.is_subagent = 0) " +
              "  AND (? = 1 OR r.is_archived = 0) " +
              "  AND ((? = 1 AND r.kind = 'title') OR (? = 1 AND r.kind = 'user') OR (? = 1 AND r.kind = 'assistant') OR (? = 1 AND r.kind = 'tool_output')) " +
              "  AND (? IS NULL OR r.turn_id IS NULL OR r.turn_id != ?) " +
              "  AND (? IS NULL OR NOT (r.session_id = ? AND r.kind = 'title')) " +
              "ORDER BY score ASC, r.created_at DESC " +
              "LIMIT ?",
          );
          rows = stmtFallback.all(
            orQuery,
            ...sessionIds,
            projectMode,
            projectMode,
            projectMode,
            projectVal,
            allowSubagents,
            allowArchived,
            allowTitle,
            allowUser,
            allowAssistant,
            allowTool,
            excludeTurn,
            excludeTurn,
            excludeTitleSession,
            excludeTitleSession,
            limit + 1,
          ) as unknown as RawHitRow[];
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isCorrupt = /corrupt|malformed|vtab/i.test(msg);
      options.onError?.(error, isCorrupt);
      return { hits: [], totalMs: Math.round((performance.now() - started) * 100) / 100, hasMore: false };
    }

    const hasMore = rows.length > limit;
    const limitedRows = hasMore ? rows.slice(0, limit) : rows;

    const hits: SearchHit[] = [];
    for (const row of limitedRows) {
      if (!isId("ses", row.session_id)) continue;
      const kind = row.kind as SearchDocKind;
      if (kind !== "title" && kind !== "user" && kind !== "assistant" && kind !== "tool_output") continue;
      const projectId = row.project_id !== null && isId("prj", row.project_id) ? row.project_id : null;
      const turnId = row.turn_id !== null && isId("trn", row.turn_id) ? row.turn_id : null;

      hits.push({
        sessionId: row.session_id,
        projectId,
        sessionTitle: row.title,
        seq: row.seq,
        turnId,
        kind,
        ...(row.tool_name !== null ? { toolName: row.tool_name } : {}),
        snippet: buildHighlightedSnippet(row.content, options.query),
        preview: buildHighlightedPreview(row.content, options.query),
        ...(usedSessionFallback ? { matchMode: "session" as const } : {}),
        score: row.score,
        createdAt: row.created_at,
      });
    }

    return {
      hits,
      totalMs: Math.round((performance.now() - started) * 100) / 100,
      hasMore,
    };
  }

  // ── Tool-output FTS5 indexing, Lost-Bet breaker & post-compaction MMR recall ──────────────────

  legacyOutput(sessionId: SessionId, handleId: string): string | undefined {
    return this.db
      .prepare("SELECT raw_text FROM search_tool_outputs WHERE session_id=? AND handle_id=?")
      .get(sessionId, handleId)?.raw_text as string | undefined;
  }

  /** A fork can address the original handle without owning the source session's index rows. */
  reconcileToolOutputs(sessionId: SessionId, active: ReadonlySet<string>, rebuild = false): Set<string> {
    const retained = new Set<string>();
    const stale: string[] = [];
    for (const row of this.db.prepare("SELECT handle_id FROM search_tool_outputs WHERE session_id=?").all(sessionId)) {
      const id = String(row.handle_id);
      // Legacy handles may have no backing resource. Preserve their only copy across a manual rebuild.
      if (active.has(id) && (!rebuild || id.length === 20)) retained.add(id);
      else stale.push(id);
    }
    if (stale.length)
      this.runInTx(() => {
        for (const id of stale) this.deleteToolOutput(sessionId, id);
        this.clearSessionLostBets(sessionId);
      });
    return retained;
  }

  private deleteToolOutput(sessionId: SessionId, handleId: string): void {
    for (const [table, key] of [
      ["chunks", "chunk_id"],
      ["units", "unit_id"],
    ] as const) {
      const raw = `search_tool_${table}_raw`;
      const where = "WHERE session_id=? AND handle_id=?";
      this.db
        .prepare(`DELETE FROM search_tool_${table} WHERE rowid IN (SELECT ${key} FROM ${raw} ${where})`)
        .run(sessionId, handleId);
      this.db.prepare(`DELETE FROM ${raw} ${where}`).run(sessionId, handleId);
    }
    this.db.prepare("DELETE FROM search_tool_outputs WHERE session_id=? AND handle_id=?").run(sessionId, handleId);
  }

  /** Indexes a large tool output losslessly into code-fence-aware chunks + indent-aware `line_units`. */
  indexToolOutput(input: {
    readonly handleId: string;
    readonly sessionId: SessionId;
    readonly toolName: string;
    readonly callId: string;
    readonly text: string;
    readonly createdAt: number;
  }): ToolOutputIndexResult {
    const totalBytes = Buffer.byteLength(input.text, "utf8");
    const shapeDigest = buildStatisticalShapeDigest(input.text, 512);
    const chunks = chunkMarkdownDocument(input.text, { maxBytes: 4096, fallbackTitle: input.toolName });
    const units = extractIndentLineUnits(input.text, { maxUnitBytes: 2048, ancestorFactor: 2, maxUnits: 2000 });

    this.runInTx(() => {
      if (
        this.db
          .prepare("SELECT 1 FROM search_tool_outputs WHERE session_id=? AND handle_id=?")
          .get(input.sessionId, input.handleId)
      )
        this.deleteToolOutput(input.sessionId, input.handleId);
      this.db
        .prepare(
          "INSERT OR REPLACE INTO search_tool_outputs (handle_id, session_id, tool_name, call_id, total_bytes, raw_text, shape_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          input.handleId,
          input.sessionId,
          input.toolName,
          input.callId,
          totalBytes,
          input.text,
          shapeDigest,
          input.createdAt,
        );

      const insChunkRaw = this.db.prepare(
        "INSERT INTO search_tool_chunks_raw (handle_id, session_id, tool_name, ord, title, body, byte_offset, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insChunkFts = this.db.prepare(
        "INSERT INTO search_tool_chunks (rowid, title, body, cjk_bigrams) VALUES (?, ?, ?, ?)",
      );
      for (const ch of chunks) {
        const res = insChunkRaw.run(
          input.handleId,
          input.sessionId,
          input.toolName,
          ch.ord,
          ch.title,
          ch.body,
          ch.byteOffset,
          input.createdAt,
        );
        insChunkFts.run(
          Number(res.lastInsertRowid),
          prepareFtsText(ch.title),
          prepareFtsText(ch.body),
          buildCjkBigrams(`${ch.title} ${ch.body}`),
        );
      }

      const insUnitRaw = this.db.prepare(
        "INSERT INTO search_tool_units_raw (handle_id, session_id, tool_name, ord, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      );
      const insUnitFts = this.db.prepare("INSERT INTO search_tool_units (rowid, body, cjk_bigrams) VALUES (?, ?, ?)");
      for (const u of units) {
        const res = insUnitRaw.run(input.handleId, input.sessionId, input.toolName, u.ord, u.body, input.createdAt);
        insUnitFts.run(Number(res.lastInsertRowid), prepareFtsText(u.body), buildCjkBigrams(u.body));
      }
    });

    return {
      handleId: input.handleId,
      totalBytes,
      chunkCount: chunks.length,
      unitCount: units.length,
      shapeDigest,
    };
  }

  /** Marks a `(sessionId, toolKey)` pair as a Lost Bet so future outputs `<= 16 KiB` pass through whole. */
  markLostBet(sessionId: SessionId, toolKey: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO search_lost_bets (session_id, tool_key, marked_at) VALUES (?, ?, ?)")
      .run(sessionId, toolKey, Date.now());
  }

  hasLostBet(sessionId: SessionId, toolKey: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM search_lost_bets WHERE session_id = ? AND tool_key = ?")
      .get(sessionId, toolKey);
    return row !== undefined;
  }

  /** Clears per-session Lost-Bet marks after context compaction. */
  clearSessionLostBets(sessionId: SessionId): void {
    this.db.prepare("DELETE FROM search_lost_bets WHERE session_id = ?").run(sessionId);
  }

  /**
   * Dual tool-output query: runs FTS5 BM25 over indexed chunks; when targeting a named `handleId` with empty query
   * or 0 FTS hits (or explicit `offset`), serves byte-offset ordered read up to `16 KiB` (snapping to `\n` within 512 B)
   * and triggers the Lost-Bet breaker when `end * 2 >= totalBytes`.
   */
  searchToolOutput(options: {
    readonly sessionId: SessionId;
    readonly handleId?: string;
    readonly query?: string;
    readonly offset?: number;
    readonly limit?: number;
  }): ToolOutputSearchResult {
    const limit = Math.max(1, Math.min(20, options.limit ?? 8));
    const trimmed = (options.query ?? "").trim();
    const forceOrdered = options.offset !== undefined || trimmed === "";

    if (!forceOrdered) {
      const clauses = parseFtsClauses(trimmed);
      if (clauses.length > 0) {
        // Rewrite column prefix for search_tool_chunks (`cjk_bigrams` instead of `{title_cjk cjk_bigrams}`).
        const fts = clauses.map((c) => c.replace("{title_cjk cjk_bigrams}", "cjk_bigrams")).join(" OR ");
        try {
          const rows = (
            options.handleId !== undefined
              ? this.db
                  .prepare(
                    "SELECT r.handle_id, r.tool_name, r.ord, r.title, r.body " +
                      "FROM search_tool_chunks JOIN search_tool_chunks_raw r ON r.chunk_id = search_tool_chunks.rowid " +
                      "WHERE search_tool_chunks MATCH ? AND r.session_id = ? AND r.handle_id = ? " +
                      "ORDER BY bm25(search_tool_chunks, 1.5, 1.0, 1.0) ASC, r.ord ASC LIMIT ?",
                  )
                  .all(fts, options.sessionId, options.handleId, limit)
              : this.db
                  .prepare(
                    "SELECT r.handle_id, r.tool_name, r.ord, r.title, r.body " +
                      "FROM search_tool_chunks JOIN search_tool_chunks_raw r ON r.chunk_id = search_tool_chunks.rowid " +
                      "WHERE search_tool_chunks MATCH ? AND r.session_id = ? " +
                      "ORDER BY bm25(search_tool_chunks, 1.5, 1.0, 1.0) ASC, r.created_at DESC, r.ord ASC LIMIT ?",
                  )
                  .all(fts, options.sessionId, limit)
          ) as Array<{ handle_id: string; tool_name: string; ord: number; title: string; body: string }>;

          if (rows.length > 0) {
            return {
              ...(options.handleId !== undefined ? { handleId: options.handleId } : {}),
              mode: "search",
              matches: rows.map((r) => ({
                handleId: r.handle_id,
                toolName: r.tool_name,
                ord: r.ord,
                title: r.title,
                text: r.body,
              })),
            };
          }
        } catch {
          // Fall through to ordered read when handleId is given.
        }
      }
    }

    if (options.handleId !== undefined) {
      const row = this.db
        .prepare(
          "SELECT handle_id, tool_name, total_bytes, raw_text FROM search_tool_outputs WHERE handle_id = ? AND session_id = ?",
        )
        .get(options.handleId, options.sessionId) as
        | { handle_id: string; tool_name: string; total_bytes: number; raw_text: string }
        | undefined;
      if (row !== undefined) {
        const buf = Buffer.from(row.raw_text, "utf8");
        let start = Math.max(0, Math.min(buf.byteLength, Math.floor(options.offset ?? 0)));
        // Align start forward off any UTF-8 continuation byte (0b10xxxxxx).
        while (start < buf.byteLength && ((buf[start] as number) & 0xc0) === 0x80) {
          start += 1;
        }
        let end = Math.min(buf.byteLength, start + TOOL_OUTPUT_CAP_BYTES);
        if (end < buf.byteLength) {
          // Snap cut back to last newline within 512 B for clean line boundaries.
          let snapped = false;
          const minSnap = Math.max(start + 1, end - ORDERED_LINE_BACK_BYTES);
          for (let pos = end - 1; pos >= minSnap; pos -= 1) {
            if (buf[pos] === 0x0a) {
              end = pos + 1;
              snapped = true;
              break;
            }
          }
          // Avoid splitting a multi-byte UTF-8 codepoint when no newline was found.
          if (!snapped) {
            while (end > start && ((buf[end] as number) & 0xc0) === 0x80) {
              end -= 1;
            }
          }
        }
        let lostBetTriggered = false;
        if (row.total_bytes > 0 && end * 2 >= row.total_bytes) {
          this.markLostBet(options.sessionId, row.tool_name);
          lostBetTriggered = true;
        }
        return {
          handleId: row.handle_id,
          mode: "ordered_read",
          totalBytes: row.total_bytes,
          ...(end < buf.byteLength ? { nextOffset: end } : {}),
          ...(lostBetTriggered ? { lostBetTriggered: true } : {}),
          matches: [
            {
              handleId: row.handle_id,
              toolName: row.tool_name,
              ord: 0,
              title: `${row.tool_name} [${start}..${end}/${row.total_bytes}B]`,
              text: buf.subarray(start, end).toString("utf8"),
            },
          ],
        };
      }
    }

    return {
      ...(options.handleId !== undefined ? { handleId: options.handleId } : {}),
      mode: "search",
      matches: [],
    };
  }

  /**
   * Post-compaction push recall: retrieves pre-compaction indent-aware `line_units` matching the current prompt
   * and packs them with MMR (`λ = 0.7`) strictly within `budgetBytes` (default `2048 B`).
   */
  recallPreCompactionUnits(options: {
    readonly sessionId: SessionId;
    readonly query: string;
    readonly beforeTimestamp: number;
    readonly budgetBytes?: number;
    readonly seenKeys?: Set<string>;
  }): string | null {
    const clauses = parseFtsClauses(options.query);
    if (clauses.length === 0) return null;
    const fts = clauses
      .slice(0, 24)
      .map((c) => c.replace("{title_cjk cjk_bigrams}", "cjk_bigrams"))
      .join(" OR ");

    try {
      const rows = this.db
        .prepare(
          "SELECT r.unit_id, r.handle_id, r.tool_name, r.ord, r.body, -bm25(search_tool_units, 1.0, 1.0) AS rel " +
            "FROM search_tool_units JOIN search_tool_units_raw r ON r.unit_id = search_tool_units.rowid " +
            "WHERE search_tool_units MATCH ? AND r.session_id = ? AND r.created_at <= ? " +
            "ORDER BY bm25(search_tool_units, 1.0, 1.0) ASC LIMIT 64",
        )
        .all(fts, options.sessionId, options.beforeTimestamp) as Array<{
        unit_id: number;
        handle_id: string;
        tool_name: string;
        ord: number;
        body: string;
        rel: number;
      }>;
      if (rows.length === 0) return null;

      const candidates = rows
        .filter((r) => !options.seenKeys?.has(`${r.handle_id}:${r.ord}`))
        .map((r) => ({
          id: `${r.handle_id}:${r.ord}`,
          text: `@${r.tool_name} (${r.handle_id}) line ${r.ord + 1}:\n${r.body}`,
          score: Math.max(0.01, r.rel),
        }));
      if (candidates.length === 0) return null;

      const budget = Math.max(256, (options.budgetBytes ?? 2048) - 80);
      const picked = selectMmrUnits(candidates, { budgetBytes: budget, lambda: 0.7 });
      if (picked.length === 0) return null;
      for (const p of picked) options.seenKeys?.add(p.id);
      return `<indexed_tool_recall>\n${picked.map((p) => p.text).join("\n---\n")}\n</indexed_tool_recall>`;
    } catch {
      return null;
    }
  }

  // ── Hybrid Memory FTS5 + Optional Remote Embeddings Index ────────────────────────────────────

  private memoryKey(scope: "global" | "project", projectId: ProjectId | null, slug: string): string {
    return `${scope}:${scope === "project" ? (projectId ?? "") : ""}:${slug}`;
  }

  upsertMemoryDocument(doc: IndexedMemoryInput): number {
    const key = this.memoryKey(doc.scope, doc.projectId, doc.slug);
    let memId = 0;
    this.runInTx(() => {
      const existing = this.db.prepare("SELECT mem_id FROM search_memories_raw WHERE mem_key = ?").get(key) as
        | { mem_id?: number }
        | undefined;
      if (existing?.mem_id !== undefined) {
        this.db.prepare("DELETE FROM search_memories_fts WHERE rowid = ?").run(existing.mem_id);
        this.db
          .prepare("DELETE FROM search_memory_embeddings WHERE mem_id = ? AND content_hash != ?")
          .run(existing.mem_id, doc.contentHash);
        this.db
          .prepare(
            "UPDATE search_memories_raw SET name = ?, description = ?, type = ?, body = ?, content_hash = ?, updated_at = ? WHERE mem_id = ?",
          )
          .run(doc.name, doc.description, doc.type, doc.body, doc.contentHash, doc.updatedAt, existing.mem_id);
        memId = existing.mem_id;
      } else {
        const res = this.db
          .prepare(
            "INSERT INTO search_memories_raw (mem_key, scope, project_id, slug, name, description, type, body, content_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            key,
            doc.scope,
            doc.scope === "project" ? doc.projectId : null,
            doc.slug,
            doc.name,
            doc.description,
            doc.type,
            doc.body,
            doc.contentHash,
            doc.updatedAt,
          );
        memId = Number(res.lastInsertRowid);
      }
      this.db
        .prepare(
          "INSERT INTO search_memories_fts (rowid, name, name_cjk, description, body, body_cjk) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          memId,
          prepareFtsText(doc.name),
          buildCjkBigrams(doc.name),
          prepareFtsText(doc.description),
          prepareFtsText(doc.body),
          buildCjkBigrams(`${doc.description} ${doc.body}`),
        );
    });
    return memId;
  }

  deleteMemoryDocument(scope: "global" | "project", projectId: ProjectId | null, slug: string): void {
    const key = this.memoryKey(scope, projectId, slug);
    this.runInTx(() => {
      const existing = this.db.prepare("SELECT mem_id FROM search_memories_raw WHERE mem_key = ?").get(key) as
        | { mem_id?: number }
        | undefined;
      if (existing?.mem_id !== undefined) {
        this.db.prepare("DELETE FROM search_memories_fts WHERE rowid = ?").run(existing.mem_id);
        this.db.prepare("DELETE FROM search_memory_embeddings WHERE mem_id = ?").run(existing.mem_id);
        this.db.prepare("DELETE FROM search_memories_raw WHERE mem_id = ?").run(existing.mem_id);
      }
    });
  }

  /** Prunes indexed memories in `(scope, projectId)` whose slugs no longer exist on disk. */
  pruneMemoryScope(scope: "global" | "project", projectId: ProjectId | null, activeSlugs: ReadonlySet<string>): number {
    let removed = 0;
    for (const batch of this.pruneMemoryPages(scope, projectId, activeSlugs)) removed += batch;
    return removed;
  }

  /** Each yield releases the transaction and all read cursors before the next Host tick. */
  *pruneMemoryPages(scope: "global" | "project", projectId: ProjectId | null, activeSlugs: ReadonlySet<string>) {
    const page = this.db.prepare(
      "SELECT mem_id, slug FROM search_memories_raw WHERE scope = ? AND project_id IS ? AND mem_id > ? ORDER BY mem_id LIMIT 128",
    );
    const delFts = this.db.prepare("DELETE FROM search_memories_fts WHERE rowid = ?");
    const delEmb = this.db.prepare("DELETE FROM search_memory_embeddings WHERE mem_id = ?");
    const delRaw = this.db.prepare("DELETE FROM search_memories_raw WHERE mem_id = ?");
    let cursor = 0;
    while (true) {
      const rows = page.all(scope, scope === "global" ? null : projectId, cursor) as { mem_id: number; slug: string }[];
      const last = rows.at(-1);
      if (!last) return;
      cursor = last.mem_id;
      const stale = rows.filter((row) => !activeSlugs.has(row.slug));
      if (stale.length) {
        this.runInTx(() => {
          for (const row of stale) {
            delFts.run(row.mem_id);
            delEmb.run(row.mem_id);
            delRaw.run(row.mem_id);
          }
        });
      }
      yield stale.length;
    }
  }

  upsertMemoryEmbedding(memId: number, vectorSpace: string, contentHash: string, vector: Float32Array): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO search_memory_embeddings (mem_id, vector_space, content_hash, vector, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(memId, vectorSpace, contentHash, encodeFloat32Vector(vector), Date.now());
  }

  listMemoriesMissingEmbeddings(
    vectorSpace: string,
    options: MemoryQueryScope,
    limit = 64,
  ): Array<{
    readonly memId: number;
    readonly contentHash: string;
    readonly text: string;
  }> {
    const { scopeWhere, scopeParams } = memoryScopeFilter(options);
    const rows = this.db
      .prepare(
        "SELECT m.mem_id, m.content_hash, m.name, m.description, m.body " +
          "FROM search_memories_raw m " +
          "LEFT JOIN search_memory_embeddings e ON e.mem_id = m.mem_id AND e.vector_space = ? AND e.content_hash = m.content_hash " +
          `WHERE e.mem_id IS NULL AND ${scopeWhere} ORDER BY m.mem_id LIMIT ?`,
      )
      .all(vectorSpace, ...scopeParams, limit) as Array<{
      mem_id: number;
      content_hash: string;
      name: string;
      description: string;
      body: string;
    }>;
    return rows.map((r) => ({
      memId: r.mem_id,
      contentHash: r.content_hash,
      text: `${r.name}\n${r.description}\n${r.body}`.trim(),
    }));
  }

  /** Searches indexed Markdown memories using FTS5 BM25 + optional remote embedding cosine weighted RRF (`k = 60`). */
  queryMemories(
    options: MemoryQueryScope & {
      readonly query: string;
      readonly queryVector?: Float32Array;
      readonly vectorSpace?: string;
      readonly limit?: number;
    },
  ): MemorySearchHit[] {
    const trimmed = options.query.trim();
    if (trimmed === "") return [];
    const limit = Math.max(1, Math.min(50, options.limit ?? 15));
    const { scopeWhere, scopeParams } = memoryScopeFilter(options);

    interface RawMemRow {
      mem_id: number;
      scope: string;
      project_id: string | null;
      slug: string;
      name: string;
      description: string;
      type: string;
      body: string;
      updated_at: number;
      score: number;
    }

    const byId = new Map<string, RawMemRow>();
    const ftsIds: string[] = [];
    const clauses = parseFtsClauses(trimmed);
    if (clauses.length > 0) {
      const ftsQuery = clauses.map((c) => c.replace("{title_cjk cjk_bigrams}", "{name_cjk body_cjk}")).join(" ");
      const ftsOrQuery = clauses.map((c) => c.replace("{title_cjk cjk_bigrams}", "{name_cjk body_cjk}")).join(" OR ");
      const sql =
        "SELECT m.mem_id, m.scope, m.project_id, m.slug, m.name, m.description, m.type, m.body, m.updated_at, " +
        "  bm25(search_memories_fts, 4.0, 4.0, 2.0, 1.0, 1.0) AS score " +
        "FROM search_memories_fts JOIN search_memories_raw m ON m.mem_id = search_memories_fts.rowid " +
        `WHERE search_memories_fts MATCH ? AND ${scopeWhere} ` +
        "ORDER BY score ASC, m.updated_at DESC LIMIT ?";
      let ftsRows: RawMemRow[] = [];
      try {
        ftsRows = this.db.prepare(sql).all(ftsQuery, ...scopeParams, limit * 2) as unknown as RawMemRow[];
        if (ftsRows.length === 0 && clauses.length > 1) {
          ftsRows = this.db.prepare(sql).all(ftsOrQuery, ...scopeParams, limit * 2) as unknown as RawMemRow[];
        }
      } catch {
        ftsRows = [];
      }
      for (const r of ftsRows) {
        const id = String(r.mem_id);
        byId.set(id, r);
        ftsIds.push(id);
      }
    }

    // Optional vector cosine ranking fused via weighted RRF (`fts=2.0`, `vec=2.0`).
    const vecIds: string[] = [];
    if (options.queryVector !== undefined && options.vectorSpace !== undefined) {
      const embRows = this.db
        .prepare(
          "SELECT m.mem_id, m.scope, m.project_id, m.slug, m.name, m.description, m.type, m.body, m.updated_at, e.vector " +
            "FROM search_memory_embeddings e JOIN search_memories_raw m ON m.mem_id = e.mem_id AND e.content_hash = m.content_hash " +
            `WHERE e.vector_space = ? AND ${scopeWhere}`,
        )
        .all(options.vectorSpace, ...scopeParams) as unknown as Array<
        Omit<RawMemRow, "score"> & { vector: Uint8Array }
      >;
      const scored: Array<{ row: RawMemRow; sim: number }> = [];
      for (const r of embRows) {
        const vec = decodeFloat32Vector(r.vector);
        if (vec === null) continue;
        const sim = cosineSimilarity(options.queryVector, vec);
        if (sim > 0.15) {
          scored.push({ row: { ...r, score: sim }, sim });
        }
      }
      scored.sort((a, b) => b.sim - a.sim);
      for (const s of scored.slice(0, limit * 2)) {
        const id = String(s.row.mem_id);
        if (!byId.has(id)) byId.set(id, s.row);
        vecIds.push(id);
      }
    }

    const usedHybrid = vecIds.length > 0;
    const fused = usedHybrid
      ? fuseWeightedRrf([
          { weight: 2.0, ids: ftsIds },
          { weight: 2.0, ids: vecIds },
        ])
      : ftsIds.map((id, rank) => ({ id, score: 1 / (60 + rank + 1), bestRank: rank }));

    const hits: MemorySearchHit[] = [];
    for (const item of fused.slice(0, limit)) {
      const row = byId.get(item.id);
      if (row === undefined) continue;
      if (row.scope !== "global" && row.scope !== "project") continue;
      const pid = row.project_id !== null && isId("prj", row.project_id) ? row.project_id : null;
      hits.push({
        scope: row.scope,
        projectId: pid,
        slug: row.slug,
        name: row.name,
        description: row.description,
        type: row.type,
        snippet: buildHighlightedSnippet(`${row.description}\n${row.body}`, trimmed, 260),
        score: item.score,
        updatedAt: row.updated_at,
        matchSource: usedHybrid ? "hybrid" : "fts",
      });
    }
    return hits;
  }

  counts(): { documentCount: number; indexedSessions: number } {
    const docRow = this.stmtCountDocs.get() as { cnt?: number } | undefined;
    const sesRow = this.stmtCountSessions.get() as { cnt?: number } | undefined;
    return {
      documentCount: docRow?.cnt ?? 0,
      indexedSessions: sesRow?.cnt ?? 0,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.porterDb !== null) {
      try {
        this.porterDb.close();
      } catch {
        // Ignore porter cache DB close error.
      }
      this.porterDb = null;
      this.stmtPorterClear = null;
      this.stmtPorterInsert = null;
      this.stmtPorterRead = null;
    }
    try {
      if (this.dbPath !== ":memory:") {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      }
    } catch {
      // Ignore checkpoint error on shutdown.
    }
    try {
      this.db.close();
    } catch {
      // Ignore already closed.
    }
  }
}
