package com.mashiro.sokami.localagent

import android.database.sqlite.SQLiteDatabase

/** SQLite DDL & idempotent migrations for [SqliteLocalAgentStore]. */
internal object LocalStoreSchema {
    const val SCHEMA_VERSION = 10

    fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE providers (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL,
                protocol TEXT NOT NULL,
                base_url TEXT NOT NULL,
                full_url INTEGER NOT NULL DEFAULT 0,
                auth_mode TEXT NOT NULL DEFAULT 'default',
                api_key_enc TEXT,
                api_key_hint TEXT,
                headers_json TEXT NOT NULL DEFAULT '{}',
                created_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE models (
                id TEXT PRIMARY KEY NOT NULL,
                provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
                model_id TEXT NOT NULL,
                name TEXT NOT NULL,
                protocol TEXT,
                base_url TEXT,
                full_url INTEGER NOT NULL DEFAULT 0,
                context_window INTEGER NOT NULL DEFAULT 128000,
                max_output_tokens INTEGER NOT NULL DEFAULT 8192,
                reasoning_json TEXT NOT NULL DEFAULT '[]',
                auth_mode TEXT
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                model_id TEXT NOT NULL,
                reasoning TEXT NOT NULL DEFAULT 'off',
                permission_mode TEXT NOT NULL DEFAULT 'workspace_auto',
                seq INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                last_activity_at INTEGER NOT NULL,
                last_turn_id TEXT,
                last_turn_status TEXT,
                last_turn_interrupt TEXT,
                read_only_reason TEXT,
                context_reset_turn_id TEXT,
                context_reset_item_seq INTEGER,
                pinned INTEGER NOT NULL DEFAULT 0,
                archived_at INTEGER,
                tags_json TEXT NOT NULL DEFAULT '[]',
                compaction_summary TEXT,
                parent_session_id TEXT
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX idx_models_provider ON models(provider_id)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_sessions_list ON sessions(archived_at, pinned DESC, last_activity_at DESC)")
        db.execSQL(
            """
            CREATE TABLE turns (
                id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                retry_of TEXT,
                status TEXT NOT NULL,
                interrupt_reason TEXT,
                error TEXT,
                started_at INTEGER NOT NULL,
                completed_at INTEGER
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX idx_turns_session ON turns(session_id, started_at)")
        db.execSQL(
            """
            CREATE TABLE items (
                id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
                seq INTEGER NOT NULL,
                started_at INTEGER NOT NULL,
                completed_at INTEGER,
                payload_json TEXT NOT NULL,
                sensitive_label TEXT,
                sensitive_enc TEXT
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX idx_items_turn ON items(turn_id, seq, started_at)")
        db.execSQL("CREATE INDEX idx_items_session ON items(session_id, seq, started_at)")
        // FTS5 full-text search index — stores ONLY non-sensitive content!
        runCatching {
            db.execSQL("CREATE VIRTUAL TABLE items_fts USING fts5(item_id UNINDEXED, session_id UNINDEXED, text)")
        }.onFailure {
            // Fallback for rare stripped Android builds lacking FTS5: FTS4 is universally built into Android SQLite.
            db.execSQL("CREATE VIRTUAL TABLE items_fts USING fts4(item_id, session_id, text)")
        }
        db.execSQL(
            """
            CREATE TABLE file_op_batches (
                id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT,
                summary TEXT NOT NULL,
                records_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                rolled_back_at INTEGER,
                saf_tree_uri TEXT
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE TABLE always_allow_tools (tool_name TEXT PRIMARY KEY NOT NULL)")
        db.execSQL(
            """
            CREATE TABLE mcp_servers (
                id TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL,
                url TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                auth_enc TEXT,
                auth_hint TEXT,
                ask_before_call INTEGER NOT NULL DEFAULT 1,
                headers_json TEXT NOT NULL DEFAULT '{}',
                cached_tools_json TEXT NOT NULL DEFAULT '[]'
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE drafts (
                session_key TEXT PRIMARY KEY NOT NULL,
                text TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        createSchemaV5Tables(db)
        createPendingInputs(db)
    }

    private fun createPendingInputs(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS pending_inputs (
                id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                retry_of TEXT,
                text TEXT NOT NULL,
                mode TEXT NOT NULL,
                attachments_json TEXT NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_pending_session ON pending_inputs(session_id)")
    }

    private fun createSchemaV5Tables(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS memories (
                slug TEXT PRIMARY KEY NOT NULL,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                type TEXT NOT NULL DEFAULT 'user',
                body TEXT NOT NULL,
                pinned INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS session_compactions (
                id TEXT PRIMARY KEY NOT NULL,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                after_turn_id TEXT,
                reset_after_seq INTEGER,
                status TEXT NOT NULL DEFAULT 'completed',
                trigger_kind TEXT NOT NULL DEFAULT 'manual',
                summary TEXT NOT NULL,
                tokens_before INTEGER,
                tokens_after INTEGER,
                created_at INTEGER NOT NULL,
                completed_at INTEGER
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_compactions_session ON session_compactions(session_id, created_at)")
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS agent_kv (
                k TEXT PRIMARY KEY NOT NULL,
                v TEXT NOT NULL
            )
            """.trimIndent(),
        )
    }

    private fun hasColumn(db: SQLiteDatabase, table: String, column: String): Boolean {
        db.rawQuery("PRAGMA table_info($table)", null).use { c ->
            val nameIdx = c.getColumnIndex("name")
            while (c.moveToNext()) {
                if (nameIdx >= 0 && c.getString(nameIdx) == column) return true
            }
        }
        return false
    }

    fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // Idempotent PRAGMA table_info checks without swallowing real SQL/IO errors (P2-33).
        if (oldVersion < 2) {
            if (!hasColumn(db, "sessions", "context_reset_turn_id")) {
                db.execSQL("ALTER TABLE sessions ADD COLUMN context_reset_turn_id TEXT")
            }
            if (!hasColumn(db, "file_op_batches", "saf_tree_uri")) {
                db.execSQL("ALTER TABLE file_op_batches ADD COLUMN saf_tree_uri TEXT")
            }
        }
        if (oldVersion < 3) {
            if (!hasColumn(db, "sessions", "context_reset_item_seq")) {
                db.execSQL("ALTER TABLE sessions ADD COLUMN context_reset_item_seq INTEGER")
            }
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider_id)")
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_items_session ON items(session_id, seq, started_at)")
        }
        if (oldVersion < 4) {
            if (!hasColumn(db, "sessions", "pinned")) {
                db.execSQL("ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
            }
            if (!hasColumn(db, "sessions", "archived_at")) {
                db.execSQL("ALTER TABLE sessions ADD COLUMN archived_at INTEGER")
            }
            if (!hasColumn(db, "sessions", "tags_json")) {
                db.execSQL("ALTER TABLE sessions ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'")
            }
            if (!hasColumn(db, "sessions", "compaction_summary")) {
                db.execSQL("ALTER TABLE sessions ADD COLUMN compaction_summary TEXT")
            }
            if (!hasColumn(db, "mcp_servers", "ask_before_call")) {
                db.execSQL("ALTER TABLE mcp_servers ADD COLUMN ask_before_call INTEGER NOT NULL DEFAULT 1")
            }
            if (!hasColumn(db, "mcp_servers", "headers_json")) {
                db.execSQL("ALTER TABLE mcp_servers ADD COLUMN headers_json TEXT NOT NULL DEFAULT '{}'")
            }
            if (!hasColumn(db, "mcp_servers", "cached_tools_json")) {
                db.execSQL("ALTER TABLE mcp_servers ADD COLUMN cached_tools_json TEXT NOT NULL DEFAULT '[]'")
            }
            db.execSQL(
                """
                CREATE TABLE IF NOT EXISTS drafts (
                    session_key TEXT PRIMARY KEY NOT NULL,
                    text TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """.trimIndent(),
            )
        }
        if (oldVersion < 5) {
            createSchemaV5Tables(db)
        }
        if (oldVersion < 6) {
            if (!hasColumn(db, "session_compactions", "reset_after_seq")) {
                db.execSQL("ALTER TABLE session_compactions ADD COLUMN reset_after_seq INTEGER")
            }
        }
        if (oldVersion < 7) {
            if (!hasColumn(db, "sessions", "parent_session_id")) {
                db.execSQL("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT")
            }
        }
        if (oldVersion < 8) createPendingInputs(db)
        if (oldVersion < 9) {
            if (!hasColumn(db, "turns", "retry_of")) db.execSQL("ALTER TABLE turns ADD COLUMN retry_of TEXT")
            if (!hasColumn(db, "pending_inputs", "retry_of")) db.execSQL("ALTER TABLE pending_inputs ADD COLUMN retry_of TEXT")
        }
        if (oldVersion < 10) {
            db.execSQL("CREATE INDEX IF NOT EXISTS idx_sessions_list ON sessions(archived_at, pinned DESC, last_activity_at DESC)")
        }
    }
}
