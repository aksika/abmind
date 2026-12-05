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
import { generateSignature, hammingSimilarity } from "./signature-generator.js";
import { localDate } from "./local-time.js";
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
  parseEmotionScore,
  type DurableMetadata,
} from "./personal-metadata.js";
import {
  indexDurableDocument,
  dropSourceDocuments,
  validateGraphProposal,
  readStoredGraph,
  servingGeneration,
  deriveDurableGraphEdges,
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
  recall_count: number | null;
  last_recalled_at: number | null;
  recall_timestamps: string | null;
  cited_count: number | null;
  rejected_count: number | null;
  relevance_score: number | null;
  signature?: Buffer | null;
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
  const topicChanged = changed.includes("topic");
  db.transaction(() => {
    const info = db.prepare(
      `UPDATE long_term_memories SET ${sets.join(", ")}, updated_at = ? WHERE id = ? AND user_id = ?`,
    ).run(...values, Date.now(), opts.memoryId, opts.userId);
    if (info.changes !== 1) throw new Error("metadata update lost the row");
    if (keywordsChanged || topicChanged) {
      indexDurableDocument(db, opts.userId, opts.memoryId);
    }
  })();
  return { updated: true, changed };
}

/**
 * #1820 B14: backfill the usage columns through the metadata-only path.
 * Only NULL destinations are filled; an imported zero is a known value.
 */
export function fillDurableUsage(
  db: Database.Database,
  opts: {
    userId: string;
    memoryId: number;
    usage: {
      recallCount?: number | null;
      lastRecalledAt?: number | null;
      recallTimestamps?: number[] | null;
      citedCount?: number | null;
      rejectedCount?: number | null;
      relevanceScore?: number | null;
    };
  },
): { updated: boolean; changed: string[] } {
  requireReady(db);
  const row = getDurable(db, opts.userId, opts.memoryId);
  if (!row) throw new Error("durable memory not found");
  const sets: string[] = [];
  const values: unknown[] = [];
  const changed: string[] = [];
  const fill = (column: string, value: unknown, empty: boolean): void => {
    if (!empty || value === null || value === undefined) return;
    sets.push(`${column} = ?`);
    values.push(value);
    changed.push(column);
  };
  fill("recall_count", opts.usage.recallCount, row.recall_count === null);
  fill("last_recalled_at", opts.usage.lastRecalledAt, row.last_recalled_at === null);
  if (row.recall_timestamps === null && opts.usage.recallTimestamps && opts.usage.recallTimestamps.length > 0) {
    sets.push("recall_timestamps = ?");
    values.push(JSON.stringify([...opts.usage.recallTimestamps].sort((left, right) => left - right).slice(-20)));
    changed.push("recall_timestamps");
  }
  fill("cited_count", opts.usage.citedCount, row.cited_count === null);
  fill("rejected_count", opts.usage.rejectedCount, row.rejected_count === null);
  fill("relevance_score", opts.usage.relevanceScore, row.relevance_score === null);
  if (sets.length === 0) return { updated: false, changed: [] };
  const info = db.prepare(
    `UPDATE long_term_memories SET ${sets.join(", ")} WHERE id = ? AND user_id = ?`,
  ).run(...values, opts.memoryId, opts.userId);
  if (info.changes !== 1) throw new Error("usage backfill lost the row");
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
    /** #1820: false when this execution already counted the reaction. */
    countUsage?: boolean;
  },
): { applied: boolean; reason?: string } {
  requireReady(db);
  const row = getDurable(db, opts.userId, opts.memoryId);
  if (!row) return { applied: false, reason: "not_found" };
  if (row.revision !== opts.expectedRevision) return { applied: false, reason: "stale" };
  if (row.superseded_by_id !== null) return { applied: false, reason: "superseded" };
  if (row.classification >= 3 || row.encrypted !== 0) return { applied: false, reason: "sealed" };
  if ((row.valid_from !== null && row.valid_from > todayLocal())
    || (row.valid_to !== null && row.valid_to <= todayLocal())) return { applied: false, reason: "outside_validity" };
  if (isSuppressedByForget(db, opts.userId, { durableId: opts.memoryId })) return { applied: false, reason: "forgotten" };
  const nextScore = clampEmotionScore((row.emotion_score ?? 0) + opts.delta);
  const tags = decodeStringList(row.emotion_tags);
  if (!tags.includes(opts.tag)) tags.push(opts.tag);
  const cited = opts.delta > 0 && opts.countUsage !== false ? 1 : 0;
  const rejected = opts.delta < 0 && opts.countUsage !== false ? 1 : 0;
  const info = db.prepare(
    `UPDATE long_term_memories SET emotion_score = ?, emotion_tags = ?,
       cited_count = CASE WHEN ? > 0 THEN COALESCE(cited_count, 0) + ? ELSE cited_count END,
       rejected_count = CASE WHEN ? > 0 THEN COALESCE(rejected_count, 0) + ? ELSE rejected_count END,
       provenance = CASE
         WHEN ? > 0 THEN json_set(CASE WHEN json_valid(provenance) THEN provenance ELSE '{}' END,
                                  '$.usage.lastCitedAt', ?)
         WHEN ? > 0 THEN json_set(CASE WHEN json_valid(provenance) THEN provenance ELSE '{}' END,
                                  '$.usage.lastRejectedAt', ?)
         ELSE provenance END
     WHERE id = ? AND user_id = ?`,
  ).run(
    nextScore, encodeStringList(tags),
    cited, cited, rejected, rejected,
    cited, Date.now(),
    rejected, Date.now(),
    opts.memoryId, opts.userId,
  );
  return info.changes === 1 ? { applied: true } : { applied: false, reason: "not_found" };
}

/**
 * #1820 B4: count one delivered durable per execution. The caller has
 * already deduped by execution; this writer only applies the atomic metadata
 * increment against the exact delivered revision. Revision and both source
 * versions stay unchanged.
 */
export function recordDurableDelivery(
  db: Database.Database,
  opts: { userId: string; memoryId: number; expectedRevision: number; at?: number },
): { recorded: boolean } {
  requireReady(db);
  const now = opts.at ?? Date.now();
  const row = getDurable(db, opts.userId, opts.memoryId);
  if (!row || row.revision !== opts.expectedRevision) return { recorded: false };
  if (row.superseded_by_id !== null) return { recorded: false };
  if (row.classification >= 3) return { recorded: false };
  if (row.valid_to !== null && row.valid_to <= todayLocal()) return { recorded: false };
  let timestamps: number[] = [];
  try {
    const parsed: unknown = JSON.parse(row.recall_timestamps ?? "[]");
    if (Array.isArray(parsed)) {
      timestamps = parsed.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    }
  } catch {
    timestamps = [];
  }
  timestamps.push(now);
  timestamps.sort((left, right) => left - right);
  if (timestamps.length > 20) timestamps = timestamps.slice(-20);
  const info = db.prepare(
    `UPDATE long_term_memories
       SET recall_count = COALESCE(recall_count, 0) + 1,
           last_recalled_at = MAX(COALESCE(last_recalled_at, 0), ?),
           recall_timestamps = ?
     WHERE id = ? AND user_id = ? AND revision = ? AND superseded_by_id IS NULL`,
  ).run(now, JSON.stringify(timestamps), opts.memoryId, opts.userId, opts.expectedRevision);
  return { recorded: info.changes === 1 };
}

/**
 * #1820 B5: one answer citation or accepted positive reaction. The caller
 * dedupes per execution/evidence; the revision must still be the delivered
 * current revision.
 */
export function recordDurableCitation(
  db: Database.Database,
  opts: { userId: string; memoryId: number; expectedRevision: number; at?: number },
): { recorded: boolean } {
  requireReady(db);
  const row = getDurable(db, opts.userId, opts.memoryId);
  if (!row || row.revision !== opts.expectedRevision) return { recorded: false };
  if (row.superseded_by_id !== null || row.classification >= 3) return { recorded: false };
  if (row.valid_to !== null && row.valid_to <= todayLocal()) return { recorded: false };
  const now = opts.at ?? Date.now();
  const info = db.prepare(
    `UPDATE long_term_memories
       SET cited_count = COALESCE(cited_count, 0) + 1,
           provenance = json_set(CASE WHEN json_valid(provenance) THEN provenance ELSE '{}' END,
                                 '$.usage.lastCitedAt', ?)
     WHERE id = ? AND user_id = ? AND revision = ? AND superseded_by_id IS NULL`,
  ).run(now, opts.memoryId, opts.userId, opts.expectedRevision);
  return { recorded: info.changes === 1 };
}

/** #1820 B6: bounded nightly relevance evidence, clamped -10..+10. */
export function applyRelevanceDelta(
  db: Database.Database,
  opts: { userId: string; memoryId: number; expectedRevision: number; delta: 1 | -1; at?: number },
): { applied: boolean; reason?: string } {
  requireReady(db);
  const row = getDurable(db, opts.userId, opts.memoryId);
  if (!row) return { applied: false, reason: "not_found" };
  if (row.revision !== opts.expectedRevision) return { applied: false, reason: "stale" };
  if (row.superseded_by_id !== null) return { applied: false, reason: "superseded" };
  if (row.classification >= 3) return { applied: false, reason: "sealed" };
  if (row.valid_to !== null && row.valid_to <= todayLocal()) return { applied: false, reason: "closed" };
  const info = db.prepare(
    `UPDATE long_term_memories
       SET relevance_score = MAX(-10, MIN(10, COALESCE(relevance_score, 0) + ?))
     WHERE id = ? AND user_id = ? AND revision = ? AND superseded_by_id IS NULL`,
  ).run(opts.delta, opts.memoryId, opts.userId, opts.expectedRevision);
  return info.changes === 1 ? { applied: true } : { applied: false, reason: "not_found" };
}

/** Local date of the owner message that evidences a change. */
function evidenceLocalDate(
  db: Database.Database,
  userId: string,
  evidence: DurableInput["evidence"],
): string | null {
  for (const entry of evidence) {
    const match = /^messages:([1-9]\d*)$/u.exec(entry.ref);
    if (!match) continue;
    const row = db.prepare("SELECT timestamp FROM messages WHERE id = ? AND user_id = ?")
      .get(Number(match[1]), userId) as { timestamp: number } | undefined;
    if (row && Number.isFinite(row.timestamp)) return localDate(new Date(row.timestamp));
  }
  return null;
}

/**
 * #1820 B10: close the replaced claim and link it to its replacement in one
 * writer transaction. The old row's validity ends where the replacement
 * starts so as-of reads have no gap or overlap.
 */
export function linkDurableSupersession(
  db: Database.Database,
  opts: {
    userId: string;
    oldId: number;
    newId: number;
    expectedOldRevision: number;
    expectedNewRevision: number;
    evidence: DurableInput["evidence"];
    actorId: string;
    validTo?: string;
  },
): { linked: boolean } {
  requireReady(db);
  if (opts.oldId === opts.newId) throw new Error("a durable cannot replace itself");
  const oldRow = getDurable(db, opts.userId, opts.oldId);
  const newRow = getDurable(db, opts.userId, opts.newId);
  if (!oldRow || !newRow) throw new Error("durable memory not found");
  if (oldRow.revision !== opts.expectedOldRevision) throw new Error(`revision conflict (old current=${oldRow.revision})`);
  if (newRow.revision !== opts.expectedNewRevision) throw new Error(`revision conflict (new current=${newRow.revision})`);
  if (oldRow.superseded_by_id !== null || newRow.superseded_by_id !== null) throw new Error("durable already superseded");
  if (oldRow.valid_to !== null && oldRow.valid_to <= todayLocal()) throw new Error("replaced durable is already closed");
  if (newRow.valid_to !== null && newRow.valid_to <= todayLocal()) throw new Error("replacement durable is closed");
  if (oldRow.classification >= 3 || newRow.classification >= 3) throw new Error("sealed durable supersession is refused");
  if (oldRow.memory_type !== newRow.memory_type) throw new Error("replacement must keep the claim type");
  if ((oldRow.topic ?? null) !== (newRow.topic ?? null)) throw new Error("replacement must keep the claim topic");
  if (oldRow.applicability_scope !== newRow.applicability_scope) throw new Error("replacement must keep the claim scope");
  const validTo = opts.validTo
    ?? newRow.valid_from
    ?? evidenceLocalDate(db, opts.userId, opts.evidence)
    ?? todayLocal();
  if (oldRow.valid_from !== null && validTo < oldRow.valid_from) {
    throw new Error("replacement starts before the replaced claim");
  }
  const patch = {
    supersession: {
      by: opts.newId,
      evidence: opts.evidence.map((entry) => ({ kind: entry.kind, ref: entry.ref, excerpt: entry.excerpt })),
      actor: opts.actorId,
    },
  };
  db.transaction(() => {
    if (newRow.valid_from === null) {
      const updated = db.prepare(
        "UPDATE long_term_memories SET valid_from = ? WHERE id = ? AND user_id = ? AND revision = ? AND valid_from IS NULL",
      )
        .run(validTo, opts.newId, opts.userId, opts.expectedNewRevision);
      if (updated.changes !== 1) throw new Error("replacement changed before its validity was set");
      indexDurableDocument(db, opts.userId, opts.newId);
    }
    closeDurable(db, {
      userId: opts.userId,
      memoryId: opts.oldId,
      expectedRevision: opts.expectedOldRevision,
      validTo,
      actorId: opts.actorId,
      supersededById: opts.newId,
      provenancePatch: patch,
    });
  })();
  return { linked: true };
}

function normalizeMergeText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function negationPresent(text: string): boolean {
  return /\b(?:not|no|never|none|nobody|nothing|neither|nor|without|isn['’]?t|aren['’]?t|doesn['’]?t|don['’]?t|didn['’]?t|cannot|can['’]?t|won['’]?t|wouldn['’]?t)\b/i.test(text)
    || /\b(?:nem|nincs|soha|semmi|senki|egyik sem|nélkül)\b/i.test(text);
}

/** Normalized text equality or signature similarity of at least 0.95. */
export function claimsEquivalent(a: DurableRow, b: DurableRow): boolean {
  if (normalizeMergeText(a.content) === normalizeMergeText(b.content)) return true;
  if (negationPresent(a.content) !== negationPresent(b.content)) return false;
  if (!a.signature || !b.signature) return false;
  const sa = new Uint8Array(a.signature.buffer, a.signature.byteOffset, a.signature.byteLength);
  const sb = new Uint8Array(b.signature.buffer, b.signature.byteOffset, b.signature.byteLength);
  if (sa.length !== sb.length) return false;
  return hammingSimilarity(sa, sb) >= 0.95;
}

function sumKnown(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function latestTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function mergedTimestamps(a: string | null, b: string | null): string | null {
  const values: number[] = [];
  for (const raw of [a, b]) {
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) continue;
      for (const value of parsed) if (typeof value === "number" && Number.isFinite(value)) values.push(value);
    } catch {
      // Invalid histories stay unknown rather than fabricated.
    }
  }
  if (values.length === 0) return null;
  values.sort((x, y) => x - y);
  return JSON.stringify(values.slice(-20));
}

/**
 * #1820 B12: merge equivalent duplicates. Both current rows are verified,
 * the kept row absorbs the union metadata and usage counters, and the dropped
 * row is closed with the supersession link. Content, evidence and revision of
 * the kept row are untouched.
 */
export function mergeDurables(
  db: Database.Database,
  opts: {
    userId: string;
    keepId: number;
    dropId: number;
    expectedKeepRevision: number;
    expectedDropRevision: number;
    actorId: string;
  },
): { merged: boolean } {
  requireReady(db);
  if (opts.keepId === opts.dropId) throw new Error("cannot merge a durable with itself");
  const keep = getDurable(db, opts.userId, opts.keepId);
  const drop = getDurable(db, opts.userId, opts.dropId);
  if (!keep || !drop) throw new Error("durable memory not found");
  if (keep.revision !== opts.expectedKeepRevision) throw new Error(`revision conflict (keep current=${keep.revision})`);
  if (drop.revision !== opts.expectedDropRevision) throw new Error(`revision conflict (drop current=${drop.revision})`);
  for (const row of [keep, drop]) {
    if (row.superseded_by_id !== null) throw new Error("durable already superseded");
    if (row.classification >= 3) throw new Error("sealed durable merge is refused");
    if (row.valid_to !== null && row.valid_to <= todayLocal()) throw new Error("closed durable cannot merge");
  }
  if (keep.memory_type !== drop.memory_type) throw new Error("merge requires the same memory type");
  if (keep.applicability_scope !== drop.applicability_scope) throw new Error("merge requires the same scope");
  if (keep.classification !== drop.classification || (keep.encrypted ?? 0) !== (drop.encrypted ?? 0)) {
    throw new Error("merge requires the same visibility");
  }
  if (keep.authority !== drop.authority) throw new Error("merge cannot erase an authority difference");
  if (!claimsEquivalent(keep, drop)) throw new Error("merge requires equivalent claims");
  const keywords = [...new Set([...decodeStringList(keep.keywords), ...decodeStringList(drop.keywords)])].slice(0, 12);
  const tags = [...new Set([...decodeStringList(keep.emotion_tags), ...decodeStringList(drop.emotion_tags)])].slice(0, 5);
  const keepEmotion = parseEmotionScore(keep.emotion_score);
  const dropEmotion = parseEmotionScore(drop.emotion_score);
  const emotion = keepEmotion === null
    ? dropEmotion
    : dropEmotion === null
      ? keepEmotion
      : Math.abs(dropEmotion) > Math.abs(keepEmotion) ? dropEmotion : keepEmotion;
  const confidence = keep.confidence === null
    ? drop.confidence
    : drop.confidence === null
      ? keep.confidence
      : Math.max(keep.confidence, drop.confidence);
  const recallCount = sumKnown(keep.recall_count, drop.recall_count);
  const citedCount = sumKnown(keep.cited_count, drop.cited_count);
  const rejectedCount = sumKnown(keep.rejected_count, drop.rejected_count);
  const relevance = keep.relevance_score ?? drop.relevance_score;
  const lastRecalled = latestTimestamp(keep.last_recalled_at, drop.last_recalled_at);
  const recallTimestamps = mergedTimestamps(keep.recall_timestamps, drop.recall_timestamps);
  const now = Date.now();
  db.transaction(() => {
    const info = db.prepare(
      `UPDATE long_term_memories
         SET keywords = ?, emotion_tags = ?, emotion_score = ?, confidence = ?,
             recall_count = ?, cited_count = ?, rejected_count = ?, relevance_score = ?,
             last_recalled_at = ?, recall_timestamps = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND revision = ?`,
    ).run(
      encodeStringList(keywords), encodeStringList(tags), emotion, confidence,
      recallCount, citedCount, rejectedCount, relevance,
      lastRecalled, recallTimestamps, now,
      opts.keepId, opts.userId, opts.expectedKeepRevision,
    );
    if (info.changes !== 1) throw new Error("merge lost the kept row");
    const dropInfo = db.prepare(
      `UPDATE long_term_memories
         SET valid_to = ?, superseded_by_id = ?, provenance = json_set(
               CASE WHEN json_valid(provenance) THEN provenance ELSE '{}' END,
               '$.mergedInto', ?), updated_at = ?
       WHERE id = ? AND user_id = ? AND revision = ? AND superseded_by_id IS NULL`,
    ).run(todayLocal(), opts.keepId, opts.keepId, now, opts.dropId, opts.userId, opts.expectedDropRevision);
    if (dropInfo.changes !== 1) throw new Error("merge lost the dropped row");
    dropSourceDocuments(db, opts.userId, "durable", opts.dropId);
    indexDurableDocument(db, opts.userId, opts.keepId);
  })();
  return { merged: true };
}

const GRAPH_UNSETTLED = `json_extract(CASE WHEN json_valid(provenance) THEN provenance ELSE '{}' END, '$.graphExtractedAt') IS NULL`;

function mergeGraphProvenance(raw: string, graph: { entities: string[]; relations: GraphRelationInput[] }, at: number): string {
  let base: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
  } catch {
    base = {};
  }
  return JSON.stringify({ ...base, graph, graphExtractedAt: at });
}

/**
 * #1820 B13: persist a validated graph extraction without changing the
 * revision, then derive its edges in the same transaction.
 */
export function applyDurableGraphExtraction(
  db: Database.Database,
  opts: {
    userId: string;
    memoryId: number;
    expectedRevision: number;
    graph: { entities: string[]; relations: GraphRelationInput[] };
    actorId: string;
    at?: number;
  },
): { applied: boolean } {
  requireReady(db);
  const row = getDurable(db, opts.userId, opts.memoryId);
  if (!row) return { applied: false };
  if (row.revision !== opts.expectedRevision) return { applied: false };
  if (row.superseded_by_id !== null || row.classification >= 3) return { applied: false };
  if (row.valid_to !== null && row.valid_to <= todayLocal()) return { applied: false };
  const now = opts.at ?? Date.now();
  return db.transaction(() => {
    const info = db.prepare(
      `UPDATE long_term_memories SET provenance = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND revision = ? AND superseded_by_id IS NULL AND ${GRAPH_UNSETTLED}`,
    ).run(mergeGraphProvenance(row.provenance, opts.graph, now), now, opts.memoryId, opts.userId, opts.expectedRevision);
    if (info.changes === 0) return { applied: false };
    const gen = servingGeneration(db);
    if (gen !== null) deriveDurableGraphEdges(db, opts.userId, opts.memoryId, gen);
    return { applied: true };
  })();
}

/** Finish one shown legacy row even when it produced no accepted graph. */
export function markDurableGraphExtracted(
  db: Database.Database,
  opts: { userId: string; memoryId: number; expectedRevision: number; at?: number },
): { marked: boolean } {
  requireReady(db);
  const row = getDurable(db, opts.userId, opts.memoryId);
  if (!row || row.revision !== opts.expectedRevision) return { marked: false };
  if (row.superseded_by_id !== null || row.classification >= 3 || row.encrypted !== 0) return { marked: false };
  if (row.valid_to !== null && row.valid_to <= todayLocal()) return { marked: false };
  if (isSuppressedByForget(db, opts.userId, { durableId: opts.memoryId })) return { marked: false };
  const now = opts.at ?? Date.now();
  const info = db.prepare(
    `UPDATE long_term_memories
       SET provenance = json_set(CASE WHEN json_valid(provenance) THEN provenance ELSE '{}' END,
                                 '$.graphExtractedAt', ?), updated_at = ?
     WHERE id = ? AND user_id = ? AND revision = ? AND ${GRAPH_UNSETTLED}`,
  ).run(now, now, opts.memoryId, opts.userId, opts.expectedRevision);
  return { marked: info.changes === 1 };
}

/** Owner-message refs are the outcome's identity for replay dedupe. */
function sameEvidenceRefs(left: string[], right: string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((ref, index) => ref === b[index]);
}

/**
 * A replay or resumed run can reach the writer after the event committed but
 * before its receipt did. The event's provenance and evidence identify the
 * same target/evidence pair, so the consumer must not run twice.
 */
function findRecordedOutcome(
  db: Database.Database,
  userId: string,
  targetId: number,
  evidence: DurableInput["evidence"],
): number | null {
  const wanted = evidence.map((entry) => entry.ref);
  if (wanted.length === 0) return null;
  let rows: Array<{ id: number; evidence: string }>;
  try {
    rows = db.prepare(
      `SELECT id, evidence FROM long_term_memories
       WHERE user_id = ? AND memory_type = 'event'
         AND json_valid(provenance) AND json_extract(provenance, '$.outcomeOf') = ?
         AND EXISTS (
           SELECT 1 FROM json_each(long_term_memories.evidence) AS entry
           WHERE json_extract(entry.value, '$.ref') = ?
         )
       ORDER BY id DESC`,
    ).all(userId, targetId, wanted[0]) as Array<{ id: number; evidence: string }>;
  } catch {
    return null;
  }
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.evidence);
      if (!Array.isArray(parsed)) continue;
      const refs = parsed
        .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
        .map((entry) => (typeof entry["ref"] === "string" ? entry["ref"] : ""));
      if (sameEvidenceRefs(refs, wanted)) return row.id;
    } catch {
      // Malformed evidence is not this outcome's identity.
    }
  }
  return null;
}

/**
 * #1820 B16: record an owner-verified outcome event and apply its consumer
 * in one writer transaction. A lesson moves one confidence step; a goal
 * closes; a decision only records the event.
 */
export function recordDurableOutcome(
  db: Database.Database,
  opts: {
    userId: string;
    targetId: number;
    expectedRevision: number;
    result: "success" | "failure";
    text: string;
    evidence: DurableInput["evidence"];
    actorId: string;
  },
): { eventId: number; applied: "lesson" | "goal" | "decision" } {
  requireReady(db);
  const target = getDurable(db, opts.userId, opts.targetId);
  if (!target) throw new Error("outcome target not found");
  if (target.memory_type !== "goal" && target.memory_type !== "decision" && target.memory_type !== "lesson") {
    throw new Error("outcome target must be a goal, decision or lesson");
  }
  const applied: "lesson" | "goal" | "decision" = target.memory_type === "lesson"
    ? "lesson"
    : target.memory_type === "goal"
      ? "goal"
      : "decision";
  const recorded = findRecordedOutcome(db, opts.userId, opts.targetId, opts.evidence);
  if (recorded !== null) return { eventId: recorded, applied };
  if (target.revision !== opts.expectedRevision) throw new Error(`revision conflict (current=${target.revision})`);
  if (target.superseded_by_id !== null) throw new Error("outcome target is superseded");
  if (target.classification >= 3) throw new Error("sealed outcome target is refused");
  if (target.valid_to !== null && target.valid_to <= todayLocal()) throw new Error("outcome target is closed");
  if (!opts.evidence.some((entry) => entry.kind === "user_message" || entry.kind === "user_confirmation")) {
    throw new Error("outcome requires owner evidence");
  }
  const scope = JSON.parse(target.applicability_scope) as Record<string, unknown>;
  const sourceClassification = opts.evidence.reduce((max, entry) => Math.max(max, entry.classification), 1);
  const classification = Math.max(target.classification, sourceClassification);
  let eventId = 0;
  db.transaction(() => {
    const event = storeDurable(db, {
      userId: opts.userId,
      memoryType: "event",
      content: opts.text.trim(),
      authority: "user_statement",
      authorityBasis: `owner-reported ${opts.result} outcome for durable ${opts.targetId}`,
      applicabilityScope: scope,
      provenance: { outcomeOf: opts.targetId, outcomeResult: opts.result },
      evidence: opts.evidence,
      classification,
      ...(target.topic ? { topic: target.topic } : {}),
      ...(decodeStringList(target.keywords).length > 0 ? { keywords: decodeStringList(target.keywords) } : {}),
      actorId: opts.actorId,
    });
    eventId = event.id;
    if (target.memory_type === "lesson") {
      const next = Math.max(1, Math.min(5, (target.confidence ?? 3) + (opts.result === "success" ? 1 : -1)));
      const info = db.prepare(
        "UPDATE long_term_memories SET confidence = ?, updated_at = ? WHERE id = ? AND user_id = ? AND revision = ?",
      ).run(next, Date.now(), target.id, opts.userId, opts.expectedRevision);
      if (info.changes !== 1) throw new Error("outcome lost the lesson row");
    } else if (target.memory_type === "goal") {
      closeDurable(db, {
        userId: opts.userId,
        memoryId: target.id,
        expectedRevision: opts.expectedRevision,
        actorId: opts.actorId,
        provenancePatch: { outcomeEventId: event.id, outcomeResult: opts.result },
      });
    }
  })();
  return { eventId, applied };
}

/**
 * Close a durable (#1980 D6, extended by #1820): closes validity without
 * touching content or revision, may link the replacement, merges provenance
 * evidence, and removes the active projection document. Inspect and as-of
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
    supersededById?: number;
    provenancePatch?: Record<string, unknown>;
    outcome?: { content: string; authorityBasis: string; evidence: DurableInput["evidence"] };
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
  let provenance = row.provenance;
  if (opts.provenancePatch) {
    try {
      const parsed: unknown = JSON.parse(row.provenance);
      const base = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
      provenance = JSON.stringify({ ...base, ...opts.provenancePatch });
    } catch {
      provenance = JSON.stringify(opts.provenancePatch);
    }
  }
  db.transaction(() => {
    const info = db.prepare(
      `UPDATE long_term_memories
         SET valid_to = ?, superseded_by_id = COALESCE(?, superseded_by_id), provenance = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
    ).run(validTo, opts.supersededById ?? null, provenance, now, opts.memoryId, opts.userId);
    if (info.changes !== 1) throw new Error("close lost the row");
    dropSourceDocuments(db, opts.userId, "durable", opts.memoryId);
    if (opts.outcome) {
      const { content, authorityBasis, evidence } = opts.outcome;
      storeDurable(db, {
        userId: opts.userId,
        memoryType: "event",
        content,
        authority: "user_statement",
        authorityBasis,
        evidence,
        applicabilityScope: JSON.parse(row.applicability_scope) as Record<string, unknown>,
        classification: Math.max(row.classification, ...evidence.map((entry) => entry.classification)),
        topic: row.topic,
        actorId: opts.actorId,
      });
    }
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
