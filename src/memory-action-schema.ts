/**
 * memory-action-schema.ts — #1925 generic memory-action store DDL.
 *
 * Structural DDL for open-loop continuity: `memory_actions` holds the
 * constraint-checked lifecycle and `memory_action_refs` links an action to the
 * messages/episodes/durables it came from. The same constant is executed by the
 * fresh schema (memory-db.ts) and by a versioned migration entry so existing
 * installations converge on an identical shape.
 *
 * Terminal rows are retained so the dedupe key stays permanent.
 */

import type Database from "better-sqlite3";

export const MEMORY_ACTION_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS memory_actions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
    state TEXT NOT NULL CHECK (state IN ('open','eligible','offered','resolved','dismissed','superseded')),
    authority TEXT NOT NULL CHECK (authority IN ('user_statement','confirmed_decision','agent_proposal','inference')),
    text TEXT NOT NULL,
    condition TEXT,
    rationale TEXT,
    payload TEXT NOT NULL DEFAULT '{}',
    classification INTEGER NOT NULL DEFAULT 1 CHECK (classification BETWEEN 0 AND 2),
    dedupe_key TEXT NOT NULL,
    source_run_id TEXT,
    source_step TEXT,
    eligible_reason TEXT,
    offer_count INTEGER NOT NULL DEFAULT 0 CHECK (offer_count >= 0),
    delivery_key TEXT,
    superseded_by TEXT,
    close_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    checked_at INTEGER,
    eligible_at INTEGER,
    offered_at INTEGER,
    closed_at INTEGER,
    UNIQUE (user_id, kind, dedupe_key),
    CHECK ((state IN ('resolved','dismissed','superseded')) = (closed_at IS NOT NULL)),
    CHECK (state <> 'superseded' OR superseded_by IS NOT NULL),
    CHECK (state <> 'eligible' OR eligible_at IS NOT NULL),
    CHECK (state <> 'offered' OR (offered_at IS NOT NULL AND delivery_key IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_memory_actions_owner_state
    ON memory_actions(user_id, state, kind, created_at, id);

  CREATE TABLE IF NOT EXISTS memory_action_refs (
    action_id TEXT NOT NULL REFERENCES memory_actions(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    ref_kind TEXT NOT NULL CHECK (ref_kind IN ('raw','episode','durable')),
    ref_id INTEGER NOT NULL CHECK (ref_id >= 1),
    role TEXT NOT NULL CHECK (role IN ('source','evidence')),
    PRIMARY KEY (action_id, ref_kind, ref_id, role)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_action_refs_target
    ON memory_action_refs(user_id, ref_kind, ref_id);
`;

export function ensureMemoryActionSchema(db: Database.Database): void {
  db.exec(MEMORY_ACTION_SCHEMA_SQL);
}
