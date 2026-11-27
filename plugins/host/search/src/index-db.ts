// Derived SQLite FTS5 index database (`<dataDir>/search-index.db`): self-healing schema, WAL mode, fast CTE BM25 recall.

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { isId, type ProjectId, type SessionId, type TurnId } from "@sokami/contracts";
import type { SearchDocKind, SearchHit } from "./protocol.ts";
import { buildCjkBigrams, buildFtsQuery, buildHighlightedSnippet } from "./text.ts";

export const SEARCH_DB_APPLICATION_ID = 0x534b4d53; // "SKMS"
export const SEARCH_DB_SCHEMA_VERSION = 2;

export interface IndexDocumentInput {
  sessionId: SessionId;
  projectId: ProjectId | null;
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

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS search_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS search_docs_raw (
  doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  project_id TEXT,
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
CREATE VIRTUAL TABLE IF NOT EXISTS search_docs USING fts5(
  title,
  title_cjk,
  content,
  cjk_bigrams,
  tokenize = 'unicode61 remove_diacritics 2'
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

export class SearchIndexDb {
  readonly dbPath: string;
  private db: DatabaseSync;
  private closed = false;
  private stmtFindExisting!: StatementSync;
  private stmtDeleteFtsById!: StatementSync;
  private stmtDeleteRawById!: StatementSync;
  private stmtInsertRaw!: StatementSync;
  private stmtInsertFts!: StatementSync;
  private stmtListSessionDocIds!: StatementSync;
  private stmtDeleteRawBySession!: StatementSync;
  private stmtUpdateSessionTitleRaw!: StatementSync;
  private stmtClearProjectId!: StatementSync;
  private stmtGetMeta!: StatementSync;
  private stmtSetMeta!: StatementSync;
  private stmtCountDocs!: StatementSync;
  private stmtCountSessions!: StatementSync;
  private stmtQueryFiltered!: StatementSync;

  /** True when the database was created fresh, recovered from corruption, or has an incomplete backfill. */
  needsBackfill = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = this.openOrRecreate();
    this.prepareStatements();
    if (this.getMeta("backfill_state") !== "complete") {
      this.needsBackfill = true;
    }
  }

  private openOrRecreate(): DatabaseSync {
    const existed = this.dbPath !== ":memory:" && existsSync(this.dbPath);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.dbPath, { timeout: 1000 });
      if (this.dbPath !== ":memory:") {
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = NORMAL");
      }
      if (existed) {
        const appRow = db.prepare("PRAGMA application_id").get() as { application_id?: number } | undefined;
        const verRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
        if (appRow?.application_id !== SEARCH_DB_APPLICATION_ID || verRow?.user_version !== SEARCH_DB_SCHEMA_VERSION) {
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
    } catch {
      if (db !== undefined) {
        try {
          db.close();
        } catch {
          // Ignore close error on corrupt handle.
        }
      }
      try {
        unlinkDbFiles(this.dbPath);
      } catch {
        // Best-effort unlink; createFresh will report if file remains locked.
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
    this.prepareStatements();
  }

  private prepareStatements(): void {
    this.stmtFindExisting = this.db.prepare(
      "SELECT doc_id FROM search_docs_raw WHERE session_id = ? AND seq = ? AND kind = ?",
    );
    this.stmtDeleteFtsById = this.db.prepare("DELETE FROM search_docs WHERE rowid = ?");
    this.stmtDeleteRawById = this.db.prepare("DELETE FROM search_docs_raw WHERE doc_id = ?");
    this.stmtInsertRaw = this.db.prepare(
      "INSERT INTO search_docs_raw (session_id, project_id, seq, turn_id, kind, tool_name, title, content, created_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.stmtInsertFts = this.db.prepare(
      "INSERT INTO search_docs (rowid, title, title_cjk, content, cjk_bigrams) VALUES (?, ?, ?, ?, ?)",
    );
    this.stmtListSessionDocIds = this.db.prepare("SELECT doc_id FROM search_docs_raw WHERE session_id = ?");
    this.stmtDeleteRawBySession = this.db.prepare("DELETE FROM search_docs_raw WHERE session_id = ?");
    this.stmtUpdateSessionTitleRaw = this.db.prepare("UPDATE search_docs_raw SET title = ? WHERE session_id = ?");
    this.stmtClearProjectId = this.db.prepare("UPDATE search_docs_raw SET project_id = NULL WHERE project_id = ?");
    this.stmtGetMeta = this.db.prepare("SELECT value FROM search_meta WHERE key = ?");
    this.stmtSetMeta = this.db.prepare("INSERT OR REPLACE INTO search_meta (key, value) VALUES (?, ?)");
    this.stmtCountDocs = this.db.prepare("SELECT count(*) AS cnt FROM search_docs_raw");
    this.stmtCountSessions = this.db.prepare("SELECT count(DISTINCT session_id) AS cnt FROM search_docs_raw");
    // Push all scope/kind/turn/title filters into SQL BEFORE LIMIT to avoid false 0-hit starvation!
    this.stmtQueryFiltered = this.db.prepare(
      "SELECT r.doc_id, r.session_id, r.project_id, r.seq, r.turn_id, r.kind, r.tool_name, r.title, r.content, r.created_at, " +
        "  bm25(search_docs, 6.0, 6.0, 2.0, 2.0) AS score " +
        "FROM search_docs " +
        "JOIN search_docs_raw r ON r.doc_id = search_docs.rowid " +
        "WHERE search_docs MATCH ? " +
        "  AND (? = 0 OR (? = 1 AND r.project_id IS NULL) OR (? = 2 AND r.project_id = ?)) " +
        "  AND (? = 1 OR r.kind != 'tool_output') " +
        "  AND (? IS NULL OR r.turn_id IS NULL OR r.turn_id != ?) " +
        "  AND (? IS NULL OR NOT (r.session_id = ? AND r.kind = 'title')) " +
        "ORDER BY score ASC, r.created_at DESC " +
        "LIMIT ?",
    );
  }

  getMeta(key: string): string | undefined {
    const row = this.stmtGetMeta.get(key) as { value?: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.stmtSetMeta.run(key, value);
  }

  setBackfillState(state: "in_progress" | "complete"): void {
    this.setMeta("backfill_state", state);
    this.needsBackfill = state !== "complete";
  }

  /** Resets all tables cleanly (used by `search/rebuild`). */
  clearAll(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM search_docs");
      this.db.exec("DELETE FROM search_docs_raw");
      this.stmtSetMeta.run("backfill_state", "in_progress");
      this.db.exec("COMMIT");
      this.needsBackfill = true;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  }

  private ftsColumnsFor(
    doc: IndexDocumentInput,
    cleanTitle: string,
    cleanContent: string,
  ): [string, string, string, string] {
    // Only index title tokens on `kind === "title"` rows so session renames NEVER leave stale title tokens
    // in message rows and non-title messages do not get spurious 6.0 title-column BM25 boosts!
    if (doc.kind === "title") {
      return [cleanTitle, buildCjkBigrams(cleanTitle), "", ""];
    }
    return ["", "", cleanContent, buildCjkBigrams(cleanContent)];
  }

  /** Inserts or replaces a single document atomically in raw + FTS5 tables. */
  upsertDocument(doc: IndexDocumentInput): void {
    const cleanTitle = doc.title.trim();
    const cleanContent = doc.content.trim();
    if (doc.kind === "title" ? cleanTitle === "" : cleanContent === "") return;

    const [ftsTitle, ftsTitleCjk, ftsContent, ftsCjkBigrams] = this.ftsColumnsFor(doc, cleanTitle, cleanContent);
    const existing = this.stmtFindExisting.get(doc.sessionId, doc.seq, doc.kind) as { doc_id?: number } | undefined;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (existing?.doc_id !== undefined) {
        this.stmtDeleteFtsById.run(existing.doc_id);
        this.stmtDeleteRawById.run(existing.doc_id);
      }
      const inserted = this.stmtInsertRaw.run(
        doc.sessionId,
        doc.projectId,
        doc.seq,
        doc.turnId,
        doc.kind,
        doc.toolName ?? null,
        cleanTitle,
        cleanContent,
        doc.createdAt,
      );
      const docId = Number(inserted.lastInsertRowid);
      this.stmtInsertFts.run(docId, ftsTitle, ftsTitleCjk, ftsContent, ftsCjkBigrams);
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

  /** Replaces all documents belonging to one session inside a single transaction. */
  replaceSessionDocuments(sessionId: SessionId, docs: readonly IndexDocumentInput[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingRows = this.stmtListSessionDocIds.all(sessionId) as Array<{ doc_id: number }>;
      for (const row of existingRows) {
        this.stmtDeleteFtsById.run(row.doc_id);
      }
      this.stmtDeleteRawBySession.run(sessionId);

      for (const doc of docs) {
        const cleanTitle = doc.title.trim();
        const cleanContent = doc.content.trim();
        if (doc.kind === "title" ? cleanTitle === "" : cleanContent === "") continue;
        const [ftsTitle, ftsTitleCjk, ftsContent, ftsCjkBigrams] = this.ftsColumnsFor(doc, cleanTitle, cleanContent);
        const inserted = this.stmtInsertRaw.run(
          doc.sessionId,
          doc.projectId,
          doc.seq,
          doc.turnId,
          doc.kind,
          doc.toolName ?? null,
          cleanTitle,
          cleanContent,
          doc.createdAt,
        );
        const docId = Number(inserted.lastInsertRowid);
        this.stmtInsertFts.run(docId, ftsTitle, ftsTitleCjk, ftsContent, ftsCjkBigrams);
      }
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

  /** Updates cached display title for all docs of a session and upserts/removes its dedicated `title` doc. */
  updateSessionTitle(sessionId: SessionId, projectId: ProjectId | null, title: string, updatedAt: number): void {
    const clean = title.trim();
    this.stmtUpdateSessionTitleRaw.run(clean, sessionId);
    if (clean === "") {
      const existing = this.stmtFindExisting.get(sessionId, 0, "title") as { doc_id?: number } | undefined;
      if (existing?.doc_id !== undefined) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.stmtDeleteFtsById.run(existing.doc_id);
          this.stmtDeleteRawById.run(existing.doc_id);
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
      return;
    }
    this.upsertDocument({
      sessionId,
      projectId,
      seq: 0,
      turnId: null,
      kind: "title",
      title: clean,
      content: clean,
      createdAt: updatedAt,
    });
  }

  /** Clears stale `project_id` references when a project is removed from the registry. */
  clearProjectId(projectId: ProjectId): void {
    this.stmtClearProjectId.run(projectId);
  }

  deleteSession(sessionId: SessionId): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.stmtListSessionDocIds.all(sessionId) as Array<{ doc_id: number }>;
      for (const row of rows) {
        this.stmtDeleteFtsById.run(row.doc_id);
      }
      this.stmtDeleteRawBySession.run(sessionId);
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

  /**
   * Runs a SQL-filtered BM25 FTS5 search and produces sentinel-highlighted excerpts.
   * - `projectId: undefined` searches all sessions across all projects.
   * - `projectId: null` restricts to unscoped sessions (`project_id IS NULL`).
   * - `projectId: ProjectId` restricts to that exact project.
   */
  query(options: {
    query: string;
    projectId?: ProjectId | null;
    includeToolOutputs?: boolean;
    excludeTurnId?: TurnId | null;
    excludeSessionIdForTitle?: SessionId | null;
    limit?: number;
    onError?: (error: unknown, isCorrupt: boolean) => void;
  }): { hits: SearchHit[]; totalMs: number } {
    const started = performance.now();
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const ftsQuery = buildFtsQuery(options.query);
    if (ftsQuery === null) {
      return { hits: [], totalMs: 0 };
    }

    const projectMode = options.projectId === undefined ? 0 : options.projectId === null ? 1 : 2;
    const projectVal = projectMode === 2 ? (options.projectId ?? null) : null;
    const includeToolsFlag = options.includeToolOutputs === false ? 0 : 1;
    const excludeTurn = options.excludeTurnId ?? null;
    const excludeTitleSession = options.excludeSessionIdForTitle ?? null;

    let rows: RawHitRow[];
    try {
      rows = this.stmtQueryFiltered.all(
        ftsQuery,
        projectMode,
        projectMode,
        projectMode,
        projectVal,
        includeToolsFlag,
        excludeTurn,
        excludeTurn,
        excludeTitleSession,
        excludeTitleSession,
        limit,
      ) as unknown as RawHitRow[];
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isCorrupt = /corrupt|malformed|vtab/i.test(msg);
      options.onError?.(error, isCorrupt);
      return { hits: [], totalMs: Math.round((performance.now() - started) * 100) / 100 };
    }

    const hits: SearchHit[] = [];
    for (const row of rows) {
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
        score: row.score,
        createdAt: row.created_at,
      });
    }

    return {
      hits,
      totalMs: Math.round((performance.now() - started) * 100) / 100,
    };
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
