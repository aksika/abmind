/**
 * personal-durable.ts — Durable learned knowledge layer (C2) with authority
 * classes, applicability scope, and revision-safe supersession (#1930 M2).
 *
 * Durable rows carry no age-based decay or expiry. New information updates
 * or supersedes applicable knowledge while preserving earlier history and
 * scoped exceptions. Consolidation/conversion cannot manufacture user
 * authority: only user evidence or explicit confirmation yields
 * user_statement/confirmed_decision.
 */

import type Database from "better-sqlite3";
import { generateSignature } from "./signature-generator.js";
import { createSealedProjection, SEALED_FORMAT_VERSION } from "./sealed-memory.js";
import { isPersonalReady } from "./personal-schema.js";
import type { AuthorityClass } from "./personal-episodes.js";
import { validateClassification, validatePersonalEvidence } from "./personal-evidence.js";
import { isSuppressedByForget } from "./personal-forget.js";
import {
  clampEmotionScore,
  decodeStringList,
  encodeStringList,
  isValidConfidence,
  isValidEmotionScore,
  normalizeKeywords,
  normalizeTopic,
  renderDurableMetadataPrefix,
  type DurableMetadata,
} from "./personal-metadata.js";
import {
  indexDurableDocument,
  dropSourceDocuments,
  validateGraphProposal,
  readStoredGraph,
  MAX_GRAPH_ENTITIES,
  MAX_GRAPH_RELATIONS,
} from "./recall-projection-build.js";
import type { GraphRelationInput } from "./recall-projection-build.js";

export type DurableGraphInput = {
  readonly entities?: readonly string[];
  readonly relations?: readonly GraphRelationInput[];
};

export type DurableInput = {
  userId: string;
  memoryType: string;
  content: string;
  contentOriginal?: string | null;
  authority: AuthorityClass;
  authorityBasis: string;
  applicabilityScope?: Record<string, unknown>;
  validFrom?: string | null;
  provenance?: Record<string, unknown>;
  evidence: Array<{ kind: string; ref: string; excerpt: string; classification: number }>;
  classification?: number;
  actorId: string;
} & DurableMetadata;

export type DurableRow = {
  id: number;
  user_id: string;
  memory_type: string;
  content: string;
  content_original: string | null;
  authority: AuthorityClass;
  applicability_scope: string;
  valid_from: string | null;
  valid_to: string | null;
  revision: number;
  supersedes_id: number | null;
  superseded_by_id: number | null;
  provenance: string;
  evidence: string;
  classification: number;
  semantic_revision: number;
  encrypted?: number;
  emotion_score: number | null;
  emotion_tags: string | null;
  emotion_context: string | null;
  confidence: number | null;
  importance_flags: string | null;
  topic: string | null;
  keywords: string | null;
  created_by: string | null;
  edited_by: string | null;
  edited_at: number | null;
};

/** Validate and encode bounded metadata before it reaches SQL. */
function metadataColumns(metadata: DurableMetadata): {
  emotionScore: number | null;
  emotionTags: string | null;
  emotionContext: string | null;
  confidence: number | null;
  importanceFlags: string | null;
  topic: string | null;
  keywords: string | null;
} {
  if (metadata.emotionScore !== undefined && metadata.emotionScore !== null && !isValidEmotionScore(metadata.emotionScore)) {
    throw new Error("emotion score must be an integer from -5 to 5");
  }
  if (metadata.confidence !== undefined && metadata.confidence !== null && !isValidConfidence(metadata.confidence)) {
    throw new Error("confidence must be an integer from 1 to 5");
  }
  const context = metadata.emotionContext?.trim() ?? "";
  return {
    emotionScore: metadata.emotionScore ?? null,
    emotionTags: encodeStringList(metadata.emotionTags ? [...metadata.emotionTags].slice(0, 5) : null),
    emotionContext: context ? context.slice(0, 300) : null,
    confidence: metadata.confidence ?? null,
    importanceFlags: encodeStringList(metadata.importanceFlags ? [...metadata.importanceFlags].slice(0, 9) : null),
    topic: normalizeTopic(metadata.topic),
    keywords: encodeStringList(normalizeKeywords(metadata.keywords)),
  };
}

const USER_AUTHORITATIVE: ReadonlySet<AuthorityClass> = new Set(["user_statement", "confirmed_decision"]);

export function isUserAuthoritative(authority: AuthorityClass): boolean {
  return USER_AUTHORITATIVE.has(authority);
}

function requireReady(db: Database.Database): void {
  if (!isPersonalReady(db)) {
    const row = db.prepare("SELECT state, reason FROM personal_model_state WHERE singleton = 1").get() as
      | { state: string; reason: string | null }
      | undefined;
    throw new Error(`personal serving refused: dataset is ${row?.state ?? "unknown"}`);
  }
}

function scopeKey(scope: Record<string, unknown>): string {
  return JSON.stringify(scope);
}

/** Local date (YYYY-MM-DD) for validity defaults. */
function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * #1928 C8: clean the step-04 proposal graph before storing it in
 * provenance. Entities/relations must appear in the content or evidence
 * excerpts; unknown labels coerce to `related`; counts are bounded.
 * Returns a storable `{entities, relations}` or null when nothing valid
 * remains. Never throws: invalid input yields no graph, never a write
 * refusal (extraction still stores the durable fact).
 */
function cleanGraphForStore(
  content: string,
  evidence: DurableInput["evidence"],
  provenance: Record<string, unknown> | undefined,
): { entities: string[]; relations: GraphRelationInput[] } | null {
  if (!provenance) return null;
  const raw = provenance["graph"];
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const entitiesRaw = Array.isArray(record["entities"]) ? (record["entities"] as unknown[]) : null;
  const relationsRaw = Array.isArray(record["relations"]) ? (record["relations"] as unknown[]) : null;
  if (!entitiesRaw && !relationsRaw) return null;
  const entities: string[] = [];
  if (entitiesRaw) {
    for (const e of entitiesRaw) {
      if (typeof e !== "string") continue;
      entities.push(e);
      if (entities.length >= MAX_GRAPH_ENTITIES) break;
    }
  }
  const relations: GraphRelationInput[] = [];
  if (relationsRaw) {
    for (const r of relationsRaw) {
      if (typeof r !== "object" || r === null) continue;
      const rec = r as Record<string, unknown>;
      if (typeof rec["a"] !== "string" || typeof rec["b"] !== "string" || typeof rec["rel"] !== "string") continue;
      relations.push({ a: rec["a"] as string, rel: rec["rel"] as string, b: rec["b"] as string });
      if (relations.length >= MAX_GRAPH_RELATIONS) break;
    }
  }
  const excerpts = evidence.map((e) => e.excerpt);
  const cleaned = validateGraphProposal(content, excerpts, entities.length > 0 ? entities : null, relations.length > 0 ? relations : null);
  if (cleaned.entities.length === 0 && cleaned.relations.length === 0) return null;
  return { entities: [...cleaned.entities], relations: [...cleaned.relations] };
}

/**
 * Store durable knowledge through the single personal writer. Unsupported
 * approval claims never gain user authority: callers requesting a
 * user-authoritative class must supply user evidence or explicit
 * confirmation in authorityBasis + evidence.
 */
export function storeDurable(db: Database.Database, input: DurableInput): { id: number; revision: number } {
  requireReady(db);
  if (!input.userId.trim()) throw new Error("durable requires an owner principal");
  if (!input.content.trim()) throw new Error("durable requires content");
  const classification = input.classification ?? 1;
  validateClassification(classification);
  if (classification >= 3) throw new Error("sealed durable writes require the sealed mutation projection");
  const sourceClassification = validatePersonalEvidence(db, input.userId, input.evidence, isUserAuthoritative(input.authority));
  if (classification < sourceClassification) throw new Error("durable classification cannot downgrade its evidence");
  if (isSuppressedByForget(db, input.userId, { content: input.content, evidence: input.evidence })) throw new Error("durable source has been forgotten");
  if (isUserAuthoritative(input.authority)) {
    const hasUserEvidence = input.evidence.some((e) => e.kind === "user_message" || e.kind === "user_confirmation");
    if (!hasUserEvidence || !input.authorityBasis.trim()) {
      throw new Error("user authority requires user evidence and an authority basis");
    }
  }
  const now = Date.now();
  const scope = input.applicabilityScope ?? { scope: "general" };
  // C8: validate any step-04 proposal graph against content/evidence.
  const cleanedGraph = cleanGraphForStore(input.content.trim(), input.evidence, input.provenance);
  const provenanceToStore: Record<string, unknown> = { ...(input.provenance ?? {}) };
  // #1980: topic/actor moved to columns for new rows. The provenance keys
  // remain readable for converted rows and for the backfill fallback.
  delete provenanceToStore["topic"];
  if (cleanedGraph) provenanceToStore["graph"] = cleanedGraph;
  else delete provenanceToStore["graph"];
  const metadata = metadataColumns(input);
  // #1928 M2: the source insert and its retrieval projection share one
  // transaction, so a crash cannot leave a servable row unindexed.
  const id = db.transaction(() => {
    const result = db.prepare(
      `INSERT INTO long_term_memories
        (user_id, memory_type, content, content_original, authority, applicability_scope,
         valid_from, revision, provenance, evidence, classification, signature,
         emotion_score, emotion_tags, emotion_context, confidence, importance_flags,
         topic, keywords, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.userId,
      input.memoryType,
      input.content.trim(),
      input.contentOriginal ?? null,
      input.authority,
      scopeKey(scope),
      input.validFrom ?? todayLocal(),
      JSON.stringify({ ...provenanceToStore, authorityBasis: input.authorityBasis, actor: input.actorId }),
      JSON.stringify(input.evidence),
      classification,
      Buffer.from(generateSignature(input.content.trim())),
      metadata.emotionScore,
      metadata.emotionTags,
      metadata.emotionContext,
      metadata.confidence,
      metadata.importanceFlags,
      metadata.topic,
      metadata.keywords,
      input.actorId,
      now,
      now,
    );
    const newId = Number(result.lastInsertRowid);
    indexDurableDocument(db, input.userId, newId);
    return newId;
  })();
  return { id, revision: 1 };
}

/**
 * Sealed durable write (#1930 class-3 decision 2026-10-20). The exact value
 * lives only as decryptable ciphertext in `content_original`; the plaintext
 * `content` column holds the caller-supplied descriptive label. No serving
 * document is indexed — recall/projection surfaces only admit
 * `classification <= 2` rows, matching converted sealed rows — so the value
 * is retrievable only through the sealed path (`resolveSealedSecret`).
 * Evidence carries the label, never the value: sealed source values cannot
 * enter plaintext evidence. Redaction of raw sources is the caller's job
 * (the direct store forgets containing messages in the same operation).
 */
export type SealedDurableInput = {
  userId: string;
  memoryType: string;
  label: string;
  exactValue: string;
  keyword?: string;
  authority?: AuthorityClass;
  authorityBasis: string;
  applicabilityScope?: Record<string, unknown>;
  actorId: string;
} & Pick<DurableMetadata, "emotionScore" | "emotionTags" | "confidence" | "importanceFlags" | "keywords">;

export function storeSealedDurable(db: Database.Database, input: SealedDurableInput): { id: number; revision: number } {
  requireReady(db);
  if (!input.userId.trim()) throw new Error("sealed durable requires an owner principal");
  if (!input.memoryType.trim()) throw new Error("sealed durable requires a memory type");
  if (!input.authorityBasis.trim()) throw new Error("sealed durable requires an authority basis");
  const projection = createSealedProjection({ exactValue: input.exactValue, label: input.label });
  const keywords = normalizeKeywords([
    ...(input.keywords ?? []),
    ...(input.keyword?.trim() ? [input.keyword.trim()] : []),
  ]);
  const normalizedValue = input.exactValue.trim();
  if (keywords.some((keyword) => normalizedValue.length > 0 && keyword.includes(normalizedValue))) {
    throw new Error("sealed keywords must not contain the exact value");
  }
  // Class-3 allowlist: only closed vocabularies, confidence, validated
  // keywords and origin. Topic and emotion context are never stored.
  const metadata = metadataColumns({
    emotionScore: input.emotionScore,
    emotionTags: input.emotionTags,
    confidence: input.confidence,
    importanceFlags: input.importanceFlags,
    keywords,
  });
  const evidence: DurableInput["evidence"] = [{ kind: "direct", ref: "direct", excerpt: projection.contentEn, classification: 1 }];
  validatePersonalEvidence(db, input.userId, evidence, false);
  if (isSuppressedByForget(db, input.userId, { content: projection.contentEn, evidence })) throw new Error("sealed label has been forgotten");
  const now = Date.now();
  const scope = input.applicabilityScope ?? { scope: "general" };
  const id = db.transaction(() => {
    const result = db.prepare(
      `INSERT INTO long_term_memories
        (user_id, memory_type, content, content_original, authority, applicability_scope,
         valid_from, revision, provenance, evidence, classification, encrypted, sealed_format_version,
         signature, embedding, emotion_score, emotion_tags, confidence, importance_flags,
         keywords, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 3, 1, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.userId,
      input.memoryType,
      projection.contentEn,
      projection.contentOriginal,
      input.authority ?? "inference",
      scopeKey(scope),
      todayLocal(),
      JSON.stringify({ actor: input.actorId, direct: true }),
      JSON.stringify(evidence),
      SEALED_FORMAT_VERSION,
      metadata.emotionScore,
      metadata.emotionTags,
      metadata.confidence,
      metadata.importanceFlags,
      metadata.keywords,
      input.actorId,
      now,
      now,
    );
    return Number(result.lastInsertRowid);
  })();
  return { id, revision: 1 };
}

/**
 * Scoped correction/supersession: the new revision applies within the
 * overlapping scope/time interval; the prior row keeps its history with
 * valid_to closed and a superseded_by link. Ordinary correction appends;
 * nothing silently overwrites conflicting historical evidence.
 */
export function supersedeDurable(
  db: Database.Database,
  opts: {
    userId: string;
    memoryId: number;
    expectedRevision: number;
    content: string;
    authority: AuthorityClass;
    authorityBasis: string;
    applicabilityScope?: Record<string, unknown>;
    evidence: DurableInput["evidence"];
    actorId: string;
    graph?: DurableGraphInput;
  },
): { id: number; revision: number } {
  requireReady(db);
  const current = db.prepare("SELECT * FROM long_term_memories WHERE id = ? AND user_id = ?").get(
    opts.memoryId,
    opts.userId,
  ) as DurableRow | undefined;
  if (!current) throw new Error("durable memory not found");
  if (current.superseded_by_id !== null) throw new Error("durable memory already superseded");
  if (current.valid_to !== null && current.valid_to <= todayLocal()) throw new Error("closed memory cannot be corrected");
  if (current.revision !== opts.expectedRevision) throw new Error(`revision conflict (current=${current.revision})`);
  if (!opts.content.trim()) throw new Error("correction requires content");
  if (current.classification >= 3) throw new Error("sealed corrections require the sealed mutation projection");
  const sourceClassification = validatePersonalEvidence(db, opts.userId, opts.evidence, isUserAuthoritative(opts.authority));
  if (current.classification < sourceClassification) throw new Error("correction cannot downgrade its evidence");
  if (isSuppressedByForget(db, opts.userId, { durableId: current.id, content: opts.content, evidence: opts.evidence })) throw new Error("correction source has been forgotten");
  if (isUserAuthoritative(opts.authority)) {
    const hasUserEvidence = opts.evidence.some((e) => e.kind === "user_message" || e.kind === "user_confirmation");
    if (!hasUserEvidence || !opts.authorityBasis.trim()) {
      throw new Error("user authority requires user evidence and an authority basis");
    }
  }
  const now = Date.now();
  const scope = opts.applicabilityScope ?? JSON.parse(current.applicability_scope) as Record<string, unknown>;
  // C8: carry the stored proposal graph forward when the correction supplies
  // none, re-validated against the revised content/evidence; a supplied
  // graph replaces it. Stale endpoints drop out on re-derivation.
  const currentGraph = readStoredGraph(current.provenance);
  const incomingGraph: DurableGraphInput | undefined = opts.graph ?? (currentGraph ? { entities: currentGraph.entities, relations: currentGraph.relations } : undefined);
  const carriedGraph = incomingGraph
    ? cleanGraphForStore(opts.content.trim(), opts.evidence, { graph: { entities: [...(incomingGraph.entities ?? [])], relations: [...(incomingGraph.relations ?? [])] } })
    : null;
  if (scopeKey(scope) !== current.applicability_scope) {
    // A scoped exception must not replace the owner's general knowledge.
    return db.transaction(() => {
      // A scoped exception is a new row, not a revision of this one: it gains
      // edges only from an explicitly supplied graph, never by inheriting the
      // general claim's relations. The original row keeps its own edges.
      const scopedGraph = opts.graph
        ? cleanGraphForStore(opts.content.trim(), opts.evidence, {
            graph: { entities: [...(opts.graph.entities ?? [])], relations: [...(opts.graph.relations ?? [])] },
          })
        : null;
      const created = storeDurable(db, {
        ...opts,
        memoryType: current.memory_type,
        validFrom: todayLocal(),
        classification: current.classification,
        provenance: { scopedExceptionOf: current.id, ...(scopedGraph ? { graph: scopedGraph } : {}) },
        emotionScore: current.emotion_score,
        emotionTags: decodeStringList(current.emotion_tags),
        emotionContext: current.emotion_context,
        confidence: current.confidence,
        importanceFlags: decodeStringList(current.importance_flags),
        topic: current.topic,
        keywords: decodeStringList(current.keywords),
      });
      db.prepare("UPDATE long_term_memories SET supersedes_id = ? WHERE id = ? AND user_id = ?").run(current.id, created.id, opts.userId);
      return created;
    })();
  }
  const txn = db.transaction(() => {
    db.prepare(
      "INSERT INTO long_term_revisions (memory_id, user_id, revision, content, content_original, authority, applicability_scope, valid_from, valid_to, supersedes_id, provenance, evidence, classification, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      current.id,
      current.user_id,
      current.revision,
      current.content,
      current.content_original,
      current.authority,
      current.applicability_scope,
      current.valid_from,
      todayLocal(),
      current.supersedes_id,
      current.provenance,
      current.evidence,
      current.classification,
      now,
    );
    const info = db.prepare(
      `UPDATE long_term_memories SET content = ?, content_original = NULL, authority = ?, applicability_scope = ?,
        revision = revision + 1, semantic_revision = semantic_revision + 1,
        provenance = ?, evidence = ?, signature = ?, embedding = NULL,
        edited_by = ?, edited_at = ?, updated_at = ?,
        valid_from = ?, valid_to = NULL
       WHERE id = ? AND user_id = ? AND revision = ?`,
    ).run(
      opts.content.trim(),
      opts.authority,
      scopeKey(scope),
      JSON.stringify({
        ...(carriedGraph ? { graph: carriedGraph } : {}),
        authorityBasis: opts.authorityBasis,
        actor: opts.actorId,
        supersedes: current.id,
      }),
      JSON.stringify(opts.evidence),
      Buffer.from(generateSignature(opts.content.trim())),
      opts.actorId,
      now,
      now,
      todayLocal(),
      opts.memoryId,
      opts.userId,
      opts.expectedRevision,
    );
    if (info.changes !== 1) throw new Error("supersession lost the revision race");
    // #1928 M2: rotate the retrieval projection to the new revision in the
    // same transaction — a crash cannot serve the superseded content.
    dropSourceDocuments(db, opts.userId, "durable", opts.memoryId);
    indexDurableDocument(db, opts.userId, opts.memoryId);
  });
  txn();
  const after = db.prepare("SELECT revision FROM long_term_memories WHERE id = ?").get(opts.memoryId) as {
    revision: number;
  };
  return { id: opts.memoryId, revision: after.revision };
}

/**
 * Metadata-only fill (#1980 D4). Updates only empty metadata fields; never
 * content, authority, evidence, revision, semantic_revision or source
 * version. Re-indexes only when keywords changed because recall reads those
 * from the projection.
 */
export function fillDurableMetadata(
  db: Database.Database,
  opts: {
    userId: string;
    memoryId: number;
    expectedRevision?: number;
    metadata: DurableMetadata;
    /** Backfill-only origin columns; each fills only when still empty. */
    origin?: {
      createdBy?: string | null;
      editedBy?: string | null;
      editedAt?: number | null;
    };
  },
): { updated: boolean; changed: string[] } {
  requireReady(db);
  const current = getDurable(db, opts.userId, opts.memoryId);
  if (!current) throw new Error("durable memory not found");
  if (opts.expectedRevision !== undefined && current.revision !== opts.expectedRevision) {
    throw new Error(`revision conflict (current=${current.revision})`);
  }
  const metadata = metadataColumns(opts.metadata);
  const sets: string[] = [];
  const values: unknown[] = [];
  const changed: string[] = [];
  const fill = (column: string, value: unknown, empty: boolean): void => {
    if (!empty || value === null) return;
    sets.push(`${column} = ?`);
    values.push(value);
    changed.push(column);
  };
  fill("emotion_score", metadata.emotionScore, current.emotion_score === null);
  fill("emotion_tags", metadata.emotionTags, decodeStringList(current.emotion_tags).length === 0);
  fill("emotion_context", metadata.emotionContext, !current.emotion_context?.trim());
  fill("confidence", metadata.confidence, current.confidence === null);
  fill("importance_flags", metadata.importanceFlags, decodeStringList(current.importance_flags).length === 0);
  fill("topic", metadata.topic, !current.topic?.trim());
  const keywordsEmpty = decodeStringList(current.keywords).length === 0;
  fill("keywords", metadata.keywords, keywordsEmpty);
  fill("created_by", opts.origin?.createdBy ?? null, !current.created_by?.trim());
  fill("edited_by", opts.origin?.editedBy ?? null, !current.edited_by?.trim());
  fill("edited_at", opts.origin?.editedAt ?? null, current.edited_at === null);
  if (sets.length === 0) return { updated: false, changed: [] };
  const keywordsChanged = changed.includes("keywords");
  db.transaction(() => {
    const info = db.prepare(
      `UPDATE long_term_memories SET ${sets.join(", ")}, updated_at = ? WHERE id = ? AND user_id = ?`,
    ).run(...values, Date.now(), opts.memoryId, opts.userId);
    if (info.changes !== 1) throw new Error("metadata update lost the row");
    if (keywordsChanged) {
      dropSourceDocuments(db, opts.userId, "durable", opts.memoryId);
      indexDurableDocument(db, opts.userId, opts.memoryId);
    }
  })();
  return { updated: true, changed };
}

/** Reaction application (#1980 D7): delta on the score, tag added once. */
export function applyReactionToDurable(
  db: Database.Database,
  opts: {
    userId: string;
    memoryId: number;
    expectedRevision: number;
    emoji: string;
    delta: number;
    tag: string;
  },
): { applied: boolean; reason?: string } {
  requireReady(db);
  const row = getDurable(db, opts.userId, opts.memoryId);
  if (!row) return { applied: false, reason: "not_found" };
  if (row.revision !== opts.expectedRevision) return { applied: false, reason: "stale" };
  if (row.superseded_by_id !== null) return { applied: false, reason: "superseded" };
  if (row.classification >= 3) return { applied: false, reason: "sealed" };
  if (row.valid_to !== null && row.valid_to <= todayLocal()) return { applied: false, reason: "closed" };
  const nextScore = clampEmotionScore((row.emotion_score ?? 0) + opts.delta);
  const tags = decodeStringList(row.emotion_tags);
  if (!tags.includes(opts.tag)) tags.push(opts.tag);
  const info = db.prepare(
    "UPDATE long_term_memories SET emotion_score = ?, emotion_tags = ?, updated_at = ? WHERE id = ? AND user_id = ?",
  ).run(nextScore, encodeStringList(tags), Date.now(), opts.memoryId, opts.userId);
  return info.changes === 1 ? { applied: true } : { applied: false, reason: "not_found" };
}

/**
 * Close a durable (#1980 D6). Sets valid_to without touching content or
 * revision and removes the active projection document. Inspect and as-of
 * reads still see the row.
 */
export function closeDurable(
  db: Database.Database,
  opts: {
    userId: string;
    memoryId: number;
    expectedRevision?: number;
    validTo?: string;
    actorId: string;
  },
): { closed: boolean; alreadyClosed: boolean } {
  requireReady(db);
  const row = getDurable(db, opts.userId, opts.memoryId);
  if (!row) throw new Error("durable memory not found");
  if (opts.expectedRevision !== undefined && row.revision !== opts.expectedRevision) {
    throw new Error(`revision conflict (current=${row.revision})`);
  }
  if (row.classification >= 3) throw new Error("sealed durable close requires the sealed mutation projection");
  if (row.valid_to !== null && row.valid_to <= todayLocal()) return { closed: true, alreadyClosed: true };
  const validTo = opts.validTo ?? todayLocal();
  const now = Date.now();
  db.transaction(() => {
    const info = db.prepare(
      "UPDATE long_term_memories SET valid_to = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    ).run(validTo, now, opts.memoryId, opts.userId);
    if (info.changes !== 1) throw new Error("close lost the row");
    dropSourceDocuments(db, opts.userId, "durable", opts.memoryId);
  })();
  return { closed: true, alreadyClosed: false };
}

/** Build the plain prefix used by recall and flashback lines. */
export function durableDisplayPrefix(row: {
  memory_type?: string | null;
  created_at?: number | null;
  emotion_score?: number | null;
  emotion_tags?: string | null;
  confidence?: number | null;
  importance_flags?: string | null;
  topic?: string | null;
}): string {
  return renderDurableMetadataPrefix(row);
}

export function getDurable(db: Database.Database, userId: string, memoryId: number): DurableRow | undefined {
  return db.prepare("SELECT * FROM long_term_memories WHERE id = ? AND user_id = ?").get(memoryId, userId) as
    | DurableRow
    | undefined;
}

export function listDurable(
  db: Database.Database,
  userId: string,
  opts?: { memoryType?: string; includeSuperseded?: boolean; limit?: number },
): DurableRow[] {
  if (opts?.memoryType) {
    return db.prepare(
      "SELECT * FROM long_term_memories WHERE user_id = ? AND memory_type = ? ORDER BY created_at DESC LIMIT ?",
    ).all(userId, opts.memoryType, opts.limit ?? 50) as DurableRow[];
  }
  if (opts?.includeSuperseded) {
    return db.prepare("SELECT * FROM long_term_memories WHERE user_id = ? ORDER BY created_at DESC LIMIT ?").all(
      userId,
      opts.limit ?? 50,
    ) as DurableRow[];
  }
  return db.prepare(
    "SELECT * FROM long_term_memories WHERE user_id = ? AND superseded_by_id IS NULL ORDER BY created_at DESC LIMIT ?",
  ).all(userId, opts?.limit ?? 50) as DurableRow[];
}
