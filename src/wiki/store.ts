/**
 * wiki/store.ts — owner-scoped topic vault and staged write lifecycle (#1972).
 *
 * Topic pages are plain Markdown; the daemon owns versions, the change log and
 * the staged manifest that binds an owner-approved preview to exact bytes. All
 * paths resolve under one topic subtree and symlink components are refused.
 */

import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type Database from "better-sqlite3";
import { redactSecrets } from "../redact-secrets.js";
import { isSuppressedByForget } from "../personal-forget.js";
import { episodeSourceVersion } from "../recall-projection-build.js";
import {
  appendWikiLogRecord,
  hasWikiOperationRecord,
  readWikiLogRecords,
  wikiFiledEpisodeIds,
  wikiLogPath,
} from "./log.js";
import {
  atomicWriteWikiFile,
  ensurePrivateDir,
  hashWikiContent,
  listWikiFiles,
  readTopicFile,
  removeWikiFile,
  resolveTopicFile,
  resolveWikiRoots,
  validateTopicPath,
  wikiTopicDir,
} from "./paths.js";
import {
  WIKI_BUILTIN_LABELS,
  WIKI_LIVE_FILING_TTL_MS,
  WIKI_MAX_CHANGES,
  WIKI_MAX_FILES,
  WIKI_MAX_OFFER_EPISODES,
  WIKI_MAX_OFFER_TOPICS,
  WIKI_MAX_OPERATION_BYTES,
  WIKI_MAX_PAGE_BYTES,
  WIKI_MAX_PENDING_OPERATIONS,
  WIKI_MAX_PROFILE_CHARS,
  WIKI_MAX_SEARCH_PAGE_BYTES,
  WIKI_MAX_SEARCH_RESULTS,
  WIKI_MAX_SOURCE_BYTES,
  WIKI_MAX_SUMMARY_CHARS,
  WIKI_MAX_TOPIC_TITLE_CHARS,
  WIKI_MAX_TOPICS,
  WIKI_OPERATION_ID_RE,
  WIKI_PENDING_TTL_MS,
  WikiStoreError,
  isWikiTopicId,
  parseWikiEpisodeRef,
  wikiTopicIdFromTitle,
} from "./types.js";
import type {
  WikiApproveInput,
  WikiChange,
  WikiDeclareInput,
  WikiDeclareResult,
  WikiIdentity,
  WikiLiveExchange,
  WikiLiveFilingState,
  WikiLogRecord,
  WikiPendingInput,
  WikiPendingResult,
  WikiPendingSummary,
  WikiReadInput,
  WikiCitation,
  WikiReadResult,
  WikiRemoval,
  WikiSearchInput,
  WikiSearchResult,
  WikiSessionOffer,
  WikiSessionOfferTopic,
  WikiSourceInput,
  WikiTopicMeta,
  WikiWriteInput,
  WikiWriteResult,
} from "./types.js";

const SCHEMA_FILE = "schema.md";
const INDEX_FILE = "index.md";
const PENDING_DIR = "operations";
const LIVE_DIR = "live-filings";

interface PendingChange extends WikiChange {
  writtenVersion?: string;
}

interface PendingRemoval extends WikiRemoval {
  removed?: boolean;
}

interface PendingOperation {
  readonly version: 1;
  readonly operationId: string;
  readonly principal: string;
  readonly topic: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  status: "pending" | "applying" | "incomplete";
  readonly kind: WikiLogRecord["kind"];
  readonly changes: PendingChange[];
  readonly removals: PendingRemoval[];
  readonly source: WikiSourceInput | null;
  readonly episodes: number[];
  readonly episodeRefs: readonly string[];
  readonly live: WikiLiveExchange | null;
  readonly summary: string | null;
  readonly fingerprint: string;
  approved: boolean;
  publicationStarted?: boolean;
  /** Persisted message ids attached while approval is still pending. */
  liveMessageIds?: readonly number[];
}

export interface WikiStoreOptions {
  readonly owner: string;
  readonly topicsDir?: string;
  readonly stateDir?: string;
  readonly now?: () => number;
}

function controlFree(value: string): boolean {
  return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value);
}

function isHexVersion(value: string): boolean {
  return /^[a-f0-9]{64}$/u.test(value);
}

function boundedSummary(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = redactSecrets(value.trim()).replace(/\s+/gu, " ").slice(0, WIKI_MAX_SUMMARY_CHARS);
  return trimmed.length > 0 ? trimmed : null;
}

function topicTitleFromSchema(text: string, fallback: string): string {
  const line = text.split("\n").find((entry) => entry.startsWith("# "));
  const title = line?.slice(2).trim() ?? "";
  return title.length > 0 ? title.slice(0, WIKI_MAX_TOPIC_TITLE_CHARS) : fallback;
}

function lineField(text: string, name: string): string | null {
  const match = new RegExp(`^${name}:[ \\t]*(.+)$`, "mu").exec(text);
  const value = match?.[1]?.trim() ?? "";
  return value.length > 0 ? value : null;
}

export function readTopicMeta(topicsDir: string, topic: string): WikiTopicMeta | null {
  if (!isWikiTopicId(topic)) return null;
  try {
    const schemaFile = resolveTopicFile(topicsDir, topic, SCHEMA_FILE);
    const schema = readTopicFile(schemaFile.path, WIKI_MAX_PAGE_BYTES);
    const owner = lineField(schema, "Owner");
    if (owner === null) return null;
    return {
      topic,
      title: topicTitleFromSchema(schema, topic),
      profile: lineField(schema, "Profile"),
      owner,
      path: schemaFile.topicDir,
    };
  } catch {
    // Missing or malformed declarations cannot establish topic ownership.
    return null;
  }
}

export function listTopicMetas(topicsDir: string): WikiTopicMeta[] {
  let entries;
  try {
    if (!lstatSync(topicsDir).isDirectory()) return [];
    entries = readdirSync(topicsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const topics: WikiTopicMeta[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (topics.length >= WIKI_MAX_TOPICS) break;
    if (!entry.isDirectory() || !isWikiTopicId(entry.name)) continue;
    const meta = readTopicMeta(topicsDir, entry.name);
    if (meta !== null) topics.push(meta);
  }
  return topics;
}

function schemaTemplate(meta: WikiTopicMeta, profile: string): string {
  return [
    `# ${meta.title}`,
    "",
    `Owner: ${meta.owner ?? ""}`,
    `Profile: ${profile}`,
    `Topic: ${meta.topic}`,
    "",
    "## Page conventions",
    "",
    "Claims are one line:",
    "- `<claim>. Sources: <links>. Support: <n> independent. Confidence: low|medium|high. As-of: YYYY-MM-DD.`",
    "",
    "Counterevidence stays on its own line:",
    "- `Counter: <evidence>. Source: <link>.`",
    "",
    "Superseded claims stay visible and stale:",
    "- `~~<old claim>~~ Superseded YYYY-MM-DD by <link>; stale.`",
    "",
    "When sources disagree and neither settles the question, keep both claims and",
    "mark the open dispute; do not silently pick one.",
    "",
    "Pages live under `pages/`; admitted source text lives under `raw/`. The index",
    "links every page with a one-line summary.",
    "",
  ].join("\n");
}

function indexTemplate(meta: WikiTopicMeta, profile: string): string {
  return [
    `# ${meta.title} index`,
    "",
    profile,
    "",
    "## Pages",
    "- [Synthesis](synthesis.md) - Current thesis and supporting evidence.",
    "- [Open questions](open-questions.md) - Disputes, gaps and questions worth pursuing.",
    "",
  ].join("\n");
}

function synthesisTemplate(meta: WikiTopicMeta): string {
  return `# ${meta.title} synthesis\n\n_No synthesis yet._\n`;
}

function questionsTemplate(meta: WikiTopicMeta): string {
  return `# ${meta.title} open questions\n\n_No open questions yet._\n`;
}

function logTemplate(meta: WikiTopicMeta): string {
  return `# ${meta.title} change log\n\nAppend-only completed operation records.\n\n`;
}

function normalizeTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0 || trimmed.length > WIKI_MAX_TOPIC_TITLE_CHARS || !controlFree(trimmed) || /[\r\n]/u.test(trimmed)) {
    throw new WikiStoreError("invalid", `topic title must be 1-${WIKI_MAX_TOPIC_TITLE_CHARS} characters on one line`);
  }
  if (redactSecrets(trimmed) !== trimmed) throw new WikiStoreError("invalid", "topic title contains restricted text");
  return trimmed;
}

function normalizeProfile(profile: string | undefined): string | null {
  if (profile === undefined) return null;
  const trimmed = profile.trim();
  if (trimmed.length === 0 || trimmed.length > WIKI_MAX_PROFILE_CHARS || !controlFree(trimmed) || /[\r\n]/u.test(trimmed)) {
    throw new WikiStoreError("invalid", `profile must be 1-${WIKI_MAX_PROFILE_CHARS} characters on one line`);
  }
  if (redactSecrets(trimmed) !== trimmed) throw new WikiStoreError("invalid", "topic profile contains restricted text");
  return trimmed;
}

function assertSchemaOwner(content: string, principal: string): void {
  const owner = lineField(content, "Owner");
  if (owner !== principal) {
    throw new WikiStoreError("unauthorized", "schema.md owner does not match the wiki principal");
  }
}

function renderPreview(operation: PendingOperation): string {
  const lines: string[] = [`Topic: ${operation.topic}`, `Operation: ${operation.operationId}`];
  if (operation.episodes.length > 0) lines.push(`Episodes: ${operation.episodes.join(", ")}`);
  if (operation.live !== null) lines.push(`Live exchange: ${operation.live.conversation}`);
  for (const change of operation.changes) {
    lines.push("", `--- ${change.page} (${change.expectedVersion === undefined ? "new" : "expected " + change.expectedVersion.slice(0, 12)}) ---`, change.content);
  }
  for (const removal of operation.removals) {
    lines.push("", `--- remove ${removal.page} ---`);
  }
  if (operation.source !== null) {
    lines.push("", `--- raw/${operation.source.filename} ---`, operation.source.content);
  }
  if (operation.summary !== null) lines.push("", `Change log summary: ${operation.summary}`);
  return lines.join("\n");
}

function previewVersion(operation: PendingOperation, preview: string): string {
  return hashWikiContent(JSON.stringify([
    operation.operationId, operation.principal, operation.topic, operation.createdAt,
    operation.fingerprint, preview, operation.episodeRefs,
    ...operation.changes.map(({ expectedVersion }) => expectedVersion),
    ...operation.removals.map(({ expectedVersion }) => expectedVersion),
  ]));
}

function fingerprintOf(input: {
  changes: readonly WikiChange[];
  removals: readonly WikiRemoval[];
  source: WikiSourceInput | null;
  episodeRefs: readonly string[];
  live: WikiLiveExchange | null;
  summary: string | null;
  identity: WikiIdentity;
}): string {
  return hashWikiContent(JSON.stringify({
    changes: input.changes.map((change) => ({
      page: change.page,
      content: change.content,
      expectedVersion: change.expectedVersion ?? null,
    })),
    removals: input.removals.map((removal) => ({
      page: removal.page,
      expectedVersion: removal.expectedVersion ?? null,
    })),
    source: input.source,
    episodeRefs: input.episodeRefs,
    live: input.live,
    summary: input.summary,
    session: [input.identity.host, input.identity.conversation, input.identity.generation ?? 0, input.identity.execution],
  }));
}

const EPISODE_REF_RE = /db:episode:[1-9]\d*:[^\s]+?:[a-f0-9]{64}/gu;

export function citationStatuses(
  content: string,
  db: Database.Database,
  owner: string,
): WikiCitation[] {
  const refs = [...new Set(content.match(EPISODE_REF_RE) ?? [])].slice(0, 50);
  const out: WikiCitation[] = [];
  for (const ref of refs) {
    const parsed = parseWikiEpisodeRef(ref, owner);
    if (parsed === null) {
      out.push({ ref, status: "unavailable" });
      continue;
    }
    const row = db.prepare(
      "SELECT user_id, classification, topic, outcomes, unresolved, evidence_excerpts FROM short_term_memories WHERE id = ? AND user_id = ?",
    ).get(parsed.episodeId, owner) as
      | { user_id: string; classification: number; topic: string; outcomes: string | null; unresolved: string | null; evidence_excerpts: string }
      | undefined;
    if (row === undefined) {
      out.push({ ref, status: "unavailable" });
      continue;
    }
    if (row.user_id !== owner || row.classification > 1) {
      out.push({ ref, status: "restricted" });
      continue;
    }
    if (episodeSourceVersion(row.topic, row.outcomes, row.unresolved, row.evidence_excerpts) !== parsed.version) {
      out.push({ ref, status: "revised" });
      continue;
    }
    if (isSuppressedByForget(db, owner, { episodeId: parsed.episodeId })) {
      out.push({ ref, status: "forgotten" });
      continue;
    }
    out.push({ ref, status: "available" });
  }
  return out;
}

export function markUnavailableWikiCitations(text: string, db: Database.Database, owner: string): string {
  const statuses = new Map(citationStatuses(text, db, owner).map(({ ref, status }) => [ref, status]));
  return text.replace(EPISODE_REF_RE, (ref) => statuses.get(ref) === "available" ? ref : `${ref} [citation unavailable]`);
}

export class WikiStore {
  readonly owner: string;
  readonly topicsDir: string;
  readonly stateDir: string;
  private readonly now: () => number;

  constructor(options: WikiStoreOptions) {
    const roots = resolveWikiRoots();
    this.owner = options.owner;
    this.topicsDir = resolveWikiFolder(options.topicsDir ?? roots.topicsDir, roots.topicsDir);
    this.stateDir = resolveWikiFolder(options.stateDir ?? roots.stateDir, roots.stateDir);
    this.now = options.now ?? Date.now;
  }

  listTopics(): WikiTopicMeta[] {
    return listTopicMetas(this.topicsDir).filter((meta) => meta.owner === null || meta.owner === this.owner);
  }

  declareTopic(input: WikiDeclareInput): WikiDeclareResult {
    this.assertPrincipal(input.identity);
    const title = normalizeTitle(input.title);
    const topic = wikiTopicIdFromTitle(title);
    if (WIKI_BUILTIN_LABELS.has(topic)) {
      throw new WikiStoreError("invalid", `topic id "${topic}" collides with a built-in profile`);
    }
    const existing = readTopicMeta(this.topicsDir, topic);
    if (existing !== null) {
      if (existing.owner !== null && existing.owner !== this.owner) {
        throw new WikiStoreError("unauthorized", "topic belongs to another owner");
      }
      return { status: "exists", topic, title: existing.title, path: existing.path };
    }
    const profile = normalizeProfile(input.profile) ?? `${title}. Declared research topic.`;
    const path = wikiTopicDir(this.topicsDir, topic);
    if (existsSync(path)) throw new WikiStoreError("conflict", "existing topic directory has no valid declaration");
    const meta: WikiTopicMeta = { topic, title, profile, owner: this.owner, path };
    ensurePrivateDir(meta.path);
    ensurePrivateDir(join(meta.path, "pages"));
    ensurePrivateDir(join(meta.path, "raw"));
    atomicWriteWikiFile(join(meta.path, SCHEMA_FILE), schemaTemplate({ ...meta, owner: this.owner }, profile));
    atomicWriteWikiFile(join(meta.path, INDEX_FILE), indexTemplate(meta, profile));
    atomicWriteWikiFile(join(meta.path, "synthesis.md"), synthesisTemplate(meta));
    atomicWriteWikiFile(join(meta.path, "open-questions.md"), questionsTemplate(meta));
    atomicWriteWikiFile(wikiLogPath(meta.path), logTemplate(meta));
    return { status: "created", topic, title, path: meta.path };
  }

  read(input: WikiReadInput, db?: Database.Database): WikiReadResult {
    this.assertPrincipal(input.identity);
    const meta = this.requireTopic(input.topic);
    const page = validateTopicPath(input.page ?? INDEX_FILE, { allowRaw: true, allowLog: true });
    const resolved = resolveTopicFile(this.topicsDir, meta.topic, page, { allowRaw: true, allowLog: true });
    if (!existsSync(resolved.path)) throw new WikiStoreError("not_found", `wiki page not found: ${meta.topic}/${page}`);
    const content = readTopicFile(resolved.path);
    return {
      topic: meta.topic,
      title: meta.title,
      page,
      content,
      version: hashWikiContent(content),
      incomplete: this.incompleteTopics().has(meta.topic),
      files: listWikiFiles(meta.path, WIKI_MAX_FILES),
      citations: db === undefined ? [] : citationStatuses(content, db, this.owner),
    };
  }

  search(input: WikiSearchInput, db?: Database.Database): WikiSearchResult {
    this.assertPrincipal(input.identity);
    const query = input.query.trim();
    if (query.length === 0 || query.length > 4096) throw new WikiStoreError("invalid", "search query must be non-empty");
    const limit = Math.min(Math.max(input.limit ?? 10, 1), WIKI_MAX_SEARCH_RESULTS);
    const terms = searchTerms(query);
    const metas = input.topic === undefined
      ? this.listTopics()
      : [this.requireTopic(input.topic)];
    const matches: Array<WikiSearchResult["matches"][number] & { score: number }> = [];
    const incomplete = this.incompleteTopics();
    for (const meta of metas) {
      if (incomplete.has(meta.topic)) continue;
      const files = listWikiFiles(meta.path, WIKI_MAX_FILES).filter((file) =>
        file === INDEX_FILE || file === "synthesis.md" || file === "open-questions.md" || file.startsWith("pages/"));
      for (const file of files) {
        let content: string;
        try {
          const path = resolveTopicFile(this.topicsDir, meta.topic, file).path;
          content = readTopicFile(path, WIKI_MAX_SEARCH_PAGE_BYTES);
        } catch {
          continue;
        }
        const haystack = `${file}\n${meta.title}\n${content}`.toLocaleLowerCase();
        let score = 0;
        for (const term of terms) {
          const count = haystack.split(term).length - 1;
          score += count;
        }
        if (haystack.includes(query.toLocaleLowerCase())) score += 5;
        if (score <= 0) continue;
        matches.push({
          topic: meta.topic,
          title: meta.title,
          page: file,
          excerpt: excerptAround(content, terms),
          version: hashWikiContent(content),
          score,
        });
      }
    }
    matches.sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic) || a.page.localeCompare(b.page));
    return { matches: matches.slice(0, limit).map(({ score: _score, ...match }) => ({
      ...match,
      ...(db === undefined ? {} : { excerpt: markUnavailableWikiCitations(match.excerpt, db, this.owner) }),
    })) };
  }

  write(input: WikiWriteInput, revalidate?: (episodeRefs: readonly string[]) => void): WikiWriteResult {
    this.assertPrincipal(input.identity);
    const meta = this.requireTopic(input.topic);
    const operationId = input.operationId ?? randomUUID();
    if (!WIKI_OPERATION_ID_RE.test(operationId)) throw new WikiStoreError("invalid", "invalid operationId");
    const recorded = this.recordedResult(meta, operationId);
    if (recorded !== null) return recorded;
    const existing = this.loadOperation(operationId);
    if (existing !== null) {
      if (existing.principal !== this.owner) throw new WikiStoreError("unauthorized", "operation belongs to another owner");
      if (existing.topic !== meta.topic) throw new WikiStoreError("conflict", "operationId belongs to another topic");
      const fingerprint = this.fingerprintInput(input);
      if (fingerprint !== existing.fingerprint) {
        throw new WikiStoreError("conflict", `operationId ${operationId} is already staged with different bytes`);
      }
      if (existing.status === "pending") return this.pendingResult(existing);
      revalidate?.(existing.episodeRefs);
      return this.applyOperation(existing);
    }
    const changes = this.prepareChanges(input.changes ?? []);
    const removals = this.prepareRemovals(input.removals ?? []);
    const changed = new Set(changes.map(({ page }) => page.toLowerCase()));
    if (removals.some(({ page }) => changed.has(page.toLowerCase()))) {
      throw new WikiStoreError("invalid", "a page cannot be changed and removed in the same operation");
    }
    const source = input.source === undefined ? null : this.prepareSource(input.source);
    const episodeRefs = (input.episodeRefs ?? []).map((ref) => ref.trim()).filter((ref) => ref.length > 0);
    const episodes: number[] = [];
    for (const ref of episodeRefs) {
      const parsed = parseWikiEpisodeRef(ref, this.owner);
      if (parsed === null) throw new WikiStoreError("invalid", `invalid episode ref: ${ref}`);
      episodes.push(parsed.episodeId);
    }
    const live = input.liveExchange === undefined ? null : this.prepareLive(input.liveExchange);
    if (live !== null) {
      if (input.identity.conversation === undefined || live.conversation !== input.identity.conversation) {
        throw new WikiStoreError("unauthorized", "live exchange must match the current conversation");
      }
      if ((live.generation ?? 0) !== (input.identity.generation ?? 0)) {
        throw new WikiStoreError("unauthorized", "live exchange generation does not match the current session");
      }
      if (!input.identity.execution || live.execution !== input.identity.execution) {
        throw new WikiStoreError("unauthorized", "live exchange execution does not match the current turn");
      }
    }
    if (live !== null && changes.length === 0) {
      throw new WikiStoreError("invalid", "a live filing requires at least one page");
    }
    if (episodes.length > 0 && changes.length === 0) {
      throw new WikiStoreError("invalid", "an episode filing requires at least one page");
    }
    if (changes.length === 0 && removals.length === 0 && source === null) {
      throw new WikiStoreError("invalid", "wiki_write requires a change, removal or source");
    }
    if (changes.length + removals.length > WIKI_MAX_CHANGES * 2) throw new WikiStoreError("invalid", "too many changes");
    const totalBytes = changes.reduce((sum, change) => sum + Buffer.byteLength(change.content, "utf-8"), 0)
      + (source === null ? 0 : Buffer.byteLength(source.content, "utf-8"))
      + removals.length * 64;
    if (totalBytes > WIKI_MAX_OPERATION_BYTES) throw new WikiStoreError("too_large", "wiki operation exceeds its byte bound");

    const stagedConflict = this.findStagedConflict(meta, changes, removals, source);
    if (stagedConflict !== null) {
      return {
        status: "conflict",
        operationId,
        topic: meta.topic,
        conflictPage: stagedConflict.page,
        message: stagedConflict.message,
      };
    }
    // An inline citation is evidence even when the caller omits episodeRefs.
    // Retained citations stay as provenance and can be edited after a source disappears.
    const sourceRefs = new Set<string>(episodeRefs);
    for (const change of changes) {
      const refs: string[] = change.content.match(EPISODE_REF_RE) ?? [];
      if (refs.length === 0) continue;
      const path = resolveTopicFile(this.topicsDir, meta.topic, change.page).path;
      const earlier: string[] = existsSync(path)
        ? (readTopicFile(path).match(EPISODE_REF_RE) ?? [])
        : [];
      for (const ref of refs) if (!earlier.includes(ref)) sourceRefs.add(ref);
    }
    for (const ref of sourceRefs) {
      if (episodeRefs.includes(ref)) continue;
      const parsed = parseWikiEpisodeRef(ref, this.owner);
      if (parsed === null) throw new WikiStoreError("invalid", `invalid inline episode ref: ${ref}`);
      if (!episodes.includes(parsed.episodeId)) episodes.push(parsed.episodeId);
    }
    if (new Set(episodes).size !== episodes.length) throw new WikiStoreError("invalid", "duplicate episode refs");
    revalidate?.([...sourceRefs]);
    const summary = boundedSummary(input.summary);
    const kind: WikiLogRecord["kind"] = live !== null || episodes.length > 0
      ? "file"
      : source !== null
        ? "ingest"
        : "write";
    const manifest: PendingOperation = {
      version: 1,
      operationId,
      principal: this.owner,
      topic: meta.topic,
      createdAt: this.now(),
      expiresAt: this.now() + WIKI_PENDING_TTL_MS,
      status: "pending",
      kind,
      changes,
      removals,
      source,
      episodes,
      episodeRefs: [...sourceRefs],
      live,
      summary,
      fingerprint: this.fingerprintInput(input),
      approved: false,
    };
    const requiresApproval = sourceRefs.size > 0 || live !== null || source !== null;
    if (requiresApproval) {
      this.saveOperation(manifest);
      return this.pendingResult(manifest);
    }
    manifest.status = "applying";
    this.saveOperation(manifest);
    return this.applyOperation(manifest);
  }

  pending(input: WikiPendingInput): WikiPendingResult {
    this.assertPrincipal(input.identity);
    const wanted = input.operationId;
    const operations = this.loadAllOperations()
      .filter((operation) => operation.principal === this.owner)
      .filter((operation) => operation.approved || operation.expiresAt > this.now())
      .filter((operation) => wanted === undefined || operation.operationId === wanted)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, WIKI_MAX_PENDING_OPERATIONS)
      .map((operation) => this.summaryOf(operation, wanted === undefined ? 2048 : undefined));
    if (wanted !== undefined && operations.length === 0) throw new WikiStoreError("not_found", "pending operation not found");
    return { operations };
  }

  approve(input: WikiApproveInput, revalidate?: (episodeRefs: readonly string[]) => void): WikiWriteResult {
    this.assertPrincipal(input.identity);
    if (input.identity.origin !== "owner_cli") {
      throw new WikiStoreError("unauthorized", "wiki approval requires the local owner CLI");
    }
    const operation = this.loadOperation(input.operationId);
    if (operation === null) {
      for (const meta of this.listTopics()) {
        const recorded = this.recordedResult(meta, input.operationId);
        if (recorded !== null) return recorded;
      }
      throw new WikiStoreError("not_found", "pending operation not found");
    }
    if (operation.principal !== this.owner) throw new WikiStoreError("unauthorized", "operation belongs to another owner");
    const recorded = this.recordedResult(this.requireTopic(operation.topic), operation.operationId);
    if (recorded !== null) {
      this.deleteOperation(operation.operationId);
      return recorded;
    }
    if (!input.approve) {
      this.deleteOperation(operation.operationId);
      const message = operation.publicationStarted
        ? "operation abandoned; inspect pages already written before proposing a new edit"
        : "operation rejected";
      return { status: "rejected", operationId: operation.operationId, topic: operation.topic, message };
    }
    if (!operation.approved && operation.expiresAt <= this.now()) {
      this.deleteOperation(operation.operationId);
      return { status: "invalid", operationId: operation.operationId, topic: operation.topic, message: "preview expired; propose the change again" };
    }
    if (input.previewVersion !== previewVersion(operation, renderPreview(operation))) {
      throw new WikiStoreError("conflict", "preview changed or was not reviewed; show the current operation before approving");
    }
    revalidate?.(operation.episodeRefs);
    operation.status = "applying";
    operation.approved = true;
    this.saveOperation(operation);
    return this.applyOperation(operation);
  }

  /**
   * Attach persisted message ids to a pending live filing. Called from the
   * lifecycle after completeTurn; a failure never fails the turn.
   */
  attachLiveFiling(identity: WikiIdentity, messageIds: readonly number[]): number {
    if (messageIds.length === 0 || !identity.execution) return 0;
    let changed = 0;
    for (const operation of this.loadAllOperations()) {
      if (operation.principal !== identity.principal || operation.live === null) continue;
      if (operation.live.conversation !== identity.conversation || operation.live.execution !== identity.execution) continue;
      if ((operation.live.generation ?? 0) !== (identity.generation ?? 0)) continue;
      const merged = [...new Set([...(operation.liveMessageIds ?? []), ...messageIds])];
      if (merged.length === operation.liveMessageIds?.length) continue;
      operation.liveMessageIds = merged;
      this.saveOperation(operation);
      changed++;
    }
    for (const filing of this.loadLiveFilings()) {
      if (filing.principal !== identity.principal) continue;
      if (filing.conversation !== identity.conversation) continue;
      if (filing.generation !== (identity.generation ?? 0)) continue;
      if (filing.execution !== identity.execution) continue;
      const merged = [...new Set([...filing.messageIds, ...messageIds])];
      if (merged.length === filing.messageIds.length) continue;
      this.saveLiveFiling({ ...filing, messageIds: merged });
      changed++;
    }
    return changed;
  }

  /** Promote pending live filings once sleep has created their episode. */
  promoteLiveFilings(db: Database.Database): number {
    let promoted = 0;
    for (const filing of this.loadLiveFilings()) {
      if (filing.principal !== this.owner) continue;
      if (filing.approvedAt + WIKI_LIVE_FILING_TTL_MS < this.now()) {
        this.deleteLiveFiling(filing.operationId);
        continue;
      }
      const meta = readTopicMeta(this.topicsDir, filing.topic);
      if (meta?.owner !== this.owner) continue;
      const topicDir = meta.path;
      if (hasWikiOperationRecord(topicDir, filing.operationId, "completed")) {
        this.deleteLiveFiling(filing.operationId);
        continue;
      }
      const episodeId = this.findEpisodeForLiveFiling(db, filing);
      if (episodeId === null) continue;
      appendWikiLogRecord(topicDir, {
        operationId: filing.operationId,
        status: "completed",
        kind: "file",
        at: this.now(),
        pages: filing.pages,
        sources: filing.sources ?? [],
        episodes: [...new Set([...(filing.episodes ?? []), episodeId])],
        ...(filing.summary !== undefined ? { summary: filing.summary } : {}),
      });
      this.deleteLiveFiling(filing.operationId);
      promoted++;
    }
    return promoted;
  }

  buildSessionOffer(db: Database.Database): WikiSessionOffer {
    this.promoteLiveFilings(db);
    const filed = new Set<number>();
    const declared = new Map(this.listTopics().map((meta) => [meta.topic, meta]));
    for (const meta of declared.values()) {
      for (const id of wikiFiledEpisodeIds(meta.path)) filed.add(id);
    }
    if (declared.size === 0) return { topics: [], text: "" };
    const rows = db.prepare(
      `SELECT id, topic FROM short_term_memories WHERE user_id = ? AND classification <= 1
         AND topic IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))
       ORDER BY end_ts DESC, id DESC LIMIT ?`,
    ).all(this.owner, JSON.stringify([...declared.keys()]), JSON.stringify([...filed]), WIKI_MAX_OFFER_EPISODES) as Array<{ id: number; topic: string }>;
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (isSuppressedByForget(db, this.owner, { episodeId: row.id })) continue;
      counts.set(row.topic, (counts.get(row.topic) ?? 0) + 1);
    }
    const topics: WikiSessionOfferTopic[] = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, WIKI_MAX_OFFER_TOPICS)
      .map(([topic, count]) => ({ topic, title: declared.get(topic)?.title ?? topic, count }));
    if (topics.length === 0) return { topics: [], text: "" };
    return {
      topics,
      text: [
        "[Research wiki]",
        "Unfiled discussions:",
        ...topics.map((topic) => `- ${topic.title} (${ticketCount(topic.count)})`),
        "Ask the owner whether to file one; do not file without a request.",
      ].join("\n"),
    };
  }

  incompleteTopics(): Set<string> {
    const topics = new Set<string>();
    for (const operation of this.loadAllOperations()) {
      if (operation.principal !== this.owner) continue;
      if (operation.status !== "applying" && operation.status !== "incomplete") continue;
      try {
        if (hasWikiOperationRecord(wikiTopicDir(this.topicsDir, operation.topic), operation.operationId, "completed")) continue;
      } catch {
        // A missing/invalid topic still needs owner repair; keep it visible.
      }
      topics.add(operation.topic);
    }
    return topics;
  }

  private assertPrincipal(identity: WikiIdentity): void {
    if (identity.principal !== this.owner) {
      throw new WikiStoreError("unauthorized", "wiki request principal does not match the owner");
    }
  }

  private requireTopic(topic: string): WikiTopicMeta {
    const meta = readTopicMeta(this.topicsDir, topic);
    if (meta === null) throw new WikiStoreError("not_found", `topic not found: ${topic}`);
    if (meta.owner !== null && meta.owner !== this.owner) {
      throw new WikiStoreError("unauthorized", "topic belongs to another owner");
    }
    return meta;
  }

  private prepareChanges(input: readonly WikiChange[]): PendingChange[] {
    if (input.length > WIKI_MAX_CHANGES) throw new WikiStoreError("invalid", `at most ${WIKI_MAX_CHANGES} page changes are allowed`);
    const seen = new Set<string>();
    const changes: PendingChange[] = [];
    for (const change of input) {
      const page = validateTopicPath(change.page);
      if (seen.has(page.toLowerCase())) throw new WikiStoreError("invalid", `duplicate page change: ${page}`);
      seen.add(page.toLowerCase());
      if (Buffer.byteLength(change.content, "utf-8") > WIKI_MAX_PAGE_BYTES) {
        throw new WikiStoreError("too_large", `page ${page} exceeds ${WIKI_MAX_PAGE_BYTES} bytes`);
      }
      if (!controlFree(change.content) || redactSecrets(change.content) !== change.content) {
        throw new WikiStoreError("invalid", `page ${page} contains restricted text or control characters`);
      }
      if (page.toLowerCase() === SCHEMA_FILE) assertSchemaOwner(change.content, this.owner);
      const expectedVersion = change.expectedVersion;
      if (expectedVersion !== undefined && !isHexVersion(expectedVersion)) {
        throw new WikiStoreError("invalid", `invalid expected version for ${page}`);
      }
      changes.push({ page, content: change.content, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
    }
    return changes;
  }

  private prepareRemovals(input: readonly WikiRemoval[]): PendingRemoval[] {
    if (input.length > WIKI_MAX_CHANGES) throw new WikiStoreError("invalid", `at most ${WIKI_MAX_CHANGES} removals are allowed`);
    const seen = new Set<string>();
    const removals: PendingRemoval[] = [];
    for (const removal of input) {
      const page = validateTopicPath(removal.page);
      if (!page.startsWith("pages/")) throw new WikiStoreError("invalid", "only pages/ files can be removed through wiki_write");
      if (seen.has(page.toLowerCase())) throw new WikiStoreError("invalid", `duplicate page removal: ${page}`);
      seen.add(page.toLowerCase());
      const expectedVersion = removal.expectedVersion;
      if (expectedVersion !== undefined && !isHexVersion(expectedVersion)) {
        throw new WikiStoreError("invalid", `invalid expected version for ${page}`);
      }
      removals.push({ page, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
    }
    return removals;
  }

  private prepareSource(input: WikiSourceInput): WikiSourceInput {
    const page = validateTopicPath(`raw/${input.filename}`, { allowRaw: true });
    const filename = page.slice("raw/".length);
    if (Buffer.byteLength(input.content, "utf-8") > WIKI_MAX_SOURCE_BYTES) {
      throw new WikiStoreError("too_large", `source exceeds ${WIKI_MAX_SOURCE_BYTES} bytes`);
    }
    if (input.content.trim().length === 0) throw new WikiStoreError("invalid", "source content is empty");
    if (!controlFree(input.content) || redactSecrets(input.content) !== input.content) {
      throw new WikiStoreError("invalid", "source contains restricted text or control characters");
    }
    const citation = input.citation?.trim();
    return {
      filename,
      content: input.content,
      ...(citation !== undefined && citation.length > 0 ? { citation: citation.slice(0, 2048) } : {}),
    };
  }

  private prepareLive(input: WikiLiveExchange): WikiLiveExchange {
    const conversation = input.conversation.trim();
    if (conversation.length === 0 || conversation.length > 256) {
      throw new WikiStoreError("invalid", "live exchange requires a conversation id");
    }
    const generation = input.generation ?? 0;
    if (!Number.isSafeInteger(generation) || generation < 0) {
      throw new WikiStoreError("invalid", "live exchange generation must be a non-negative integer");
    }
    return {
      conversation,
      generation,
      ...(input.execution !== undefined && input.execution.trim().length > 0 ? { execution: input.execution.trim() } : {}),
    };
  }

  private currentVersion(meta: WikiTopicMeta, page: string): string | undefined {
    const resolved = resolveTopicFile(this.topicsDir, meta.topic, page);
    if (!existsSync(resolved.path)) return undefined;
    return hashWikiContent(readTopicFile(resolved.path));
  }

  private findStagedConflict(
    meta: WikiTopicMeta,
    changes: readonly PendingChange[],
    removals: readonly PendingRemoval[],
    source: WikiSourceInput | null,
  ): { page: string; message: string } | null {
    for (const change of changes) {
      const current = this.currentVersion(meta, change.page);
      if (change.expectedVersion === undefined) {
        if (current !== undefined) return { page: change.page, message: "page already exists" };
      } else if (current !== change.expectedVersion) {
        return { page: change.page, message: "page changed since it was read" };
      }
    }
    for (const removal of removals) {
      const current = this.currentVersion(meta, removal.page);
      if (current === undefined) continue;
      if (removal.expectedVersion !== current) return { page: removal.page, message: "page changed before removal" };
    }
    if (source !== null) {
      const resolved = resolveTopicFile(this.topicsDir, meta.topic, `raw/${source.filename}`, { allowRaw: true });
      if (existsSync(resolved.path)) {
        const current = hashWikiContent(readTopicFile(resolved.path));
        if (current !== hashWikiContent(source.content)) {
          return { page: `raw/${source.filename}`, message: "source already exists with different bytes" };
        }
      }
    }
    return null;
  }

  private fingerprintInput(input: WikiWriteInput): string {
    return fingerprintOf({
      changes: input.changes ?? [],
      removals: input.removals ?? [],
      source: input.source ?? null,
      episodeRefs: input.episodeRefs ?? [],
      live: input.liveExchange ?? null,
      summary: boundedSummary(input.summary),
      identity: input.identity,
    });
  }

  private pendingResult(operation: PendingOperation): WikiWriteResult {
    return {
      status: "pending_approval",
      operationId: operation.operationId,
      topic: operation.topic,
      preview: this.cappedPreview(operation, 32 * 1024),
      message: `owner approval required: abmind wiki approve ${operation.operationId}`,
    };
  }

  private applyOperation(operation: PendingOperation): WikiWriteResult {
    const meta = this.requireTopic(operation.topic);
    const changes = operation.changes;
    const source = operation.source;
    const versions: Record<string, string> = {};
    // Recheck every expected version before the first write. A direct owner
    // edit observed here wins; no completed record is written for this attempt.
    for (const change of changes) {
      const current = this.currentVersion(meta, change.page);
      const intended = hashWikiContent(change.content);
      if (current === intended) {
        change.writtenVersion = intended;
        continue;
      }
      if (change.writtenVersion !== undefined) return this.conflict(operation, change.page, "page changed after it was written");
      if (change.expectedVersion === undefined) {
        if (current !== undefined) return this.conflict(operation, change.page, "page appeared after the preview");
      } else if (current !== change.expectedVersion) {
        return this.conflict(operation, change.page, "page changed after the preview");
      }
    }
    for (const removal of operation.removals) {
      const current = this.currentVersion(meta, removal.page);
      if (current === undefined) {
        removal.removed = true;
        continue;
      }
      if (removal.removed === true) return this.conflict(operation, removal.page, "page was recreated after removal");
      if (removal.expectedVersion !== current) return this.conflict(operation, removal.page, "page changed before removal");
    }
    if (source !== null) {
      const resolved = resolveTopicFile(this.topicsDir, meta.topic, `raw/${source.filename}`, { allowRaw: true });
      if (existsSync(resolved.path) && hashWikiContent(readTopicFile(resolved.path)) !== hashWikiContent(source.content)) {
        return this.conflict(operation, `raw/${source.filename}`, "source already exists");
      }
    }

    if (operation.publicationStarted !== true) {
      operation.publicationStarted = true;
      this.saveOperation(operation);
    }
    try {
      for (const change of changes) {
        const intended = hashWikiContent(change.content);
        if (change.writtenVersion === intended) {
          versions[change.page] = intended;
          continue;
        }
        const resolved = resolveTopicFile(this.topicsDir, meta.topic, change.page);
        if (this.currentVersion(meta, change.page) !== change.expectedVersion) {
          return this.conflict(operation, change.page, "page changed before publication");
        }
        versions[change.page] = atomicWriteWikiFile(resolved.path, change.content);
        change.writtenVersion = versions[change.page];
      }
      for (const removal of operation.removals) {
        if (removal.removed === true) continue;
        const resolved = resolveTopicFile(this.topicsDir, meta.topic, removal.page);
        if (this.currentVersion(meta, removal.page) !== removal.expectedVersion) {
          return this.conflict(operation, removal.page, "page changed before removal");
        }
        removeWikiFile(resolved.path);
        removal.removed = true;
      }
      if (source !== null) {
        const resolved = resolveTopicFile(this.topicsDir, meta.topic, `raw/${source.filename}`, { allowRaw: true });
        if (!existsSync(resolved.path)) {
          atomicWriteWikiFile(resolved.path, source.content);
        } else if (hashWikiContent(readTopicFile(resolved.path)) !== hashWikiContent(source.content)) {
          return this.conflict(operation, `raw/${source.filename}`, "source changed before publication");
        }
      }
    } catch (err) {
      operation.status = "incomplete";
      this.saveOperation(operation);
      return {
        status: "incomplete",
        operationId: operation.operationId,
        topic: operation.topic,
        versions,
        message: `wiki operation incomplete: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const topicDir = wikiTopicDir(this.topicsDir, meta.topic);
    const pages = [
      ...operation.changes.map((change) => change.page),
      ...operation.removals.map((removal) => removal.page),
    ];
    try {
      if (operation.live !== null) {
        this.saveLiveFiling({
          version: 1,
          operationId: operation.operationId,
          principal: this.owner,
          topic: meta.topic,
          pages,
          sources: source === null ? [] : [`raw/${source.filename}`],
          episodes: operation.episodes,
          ...(operation.summary !== null ? { summary: operation.summary } : {}),
          conversation: operation.live.conversation,
          generation: operation.live.generation ?? 0,
          execution: operation.live.execution ?? null,
          proposedAt: operation.createdAt,
          approvedAt: this.now(),
          messageIds: operation.liveMessageIds ?? [],
        });
        if (!hasWikiOperationRecord(topicDir, operation.operationId, "pending-episode")) {
          appendWikiLogRecord(topicDir, {
            operationId: operation.operationId,
            status: "pending-episode",
            kind: "file",
            at: this.now(),
            pages,
            sources: source === null ? [] : [`raw/${source.filename}`],
            episodes: [],
          });
        }
        this.deleteOperation(operation.operationId);
        return {
          status: "pending_episode",
          operationId: operation.operationId,
          topic: operation.topic,
          versions,
          message: "pages saved; filing completes when sleep persists the episode",
        };
      }

      if (!hasWikiOperationRecord(topicDir, operation.operationId, "completed")) {
        appendWikiLogRecord(topicDir, {
          operationId: operation.operationId,
          status: "completed",
          kind: operation.kind,
          at: this.now(),
          pages,
          sources: source === null ? [] : [`raw/${source.filename}`],
          episodes: operation.episodes,
          ...(operation.summary !== null ? { summary: operation.summary } : {}),
        });
      }
      this.deleteOperation(operation.operationId);
      return {
        status: "applied",
        operationId: operation.operationId,
        topic: operation.topic,
        versions,
      };
    } catch (err) {
      operation.status = "incomplete";
      this.saveOperation(operation);
      return {
        status: "incomplete",
        operationId: operation.operationId,
        topic: operation.topic,
        versions,
        message: `wiki operation incomplete at its log record: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private conflict(operation: PendingOperation, page: string, message: string): WikiWriteResult {
    if (operation.publicationStarted === true || operation.approved === true) {
      operation.status = operation.publicationStarted === true ? "incomplete" : "pending";
      this.saveOperation(operation);
    } else {
      this.deleteOperation(operation.operationId);
    }
    return {
      status: "conflict",
      operationId: operation.operationId,
      topic: operation.topic,
      conflictPage: page,
      message,
    };
  }

  private cappedPreview(operation: PendingOperation, limit: number): string {
    const preview = renderPreview(operation);
    return preview.length <= limit ? preview : `${preview.slice(0, limit)}\n[preview truncated]`;
  }

  private summaryOf(operation: PendingOperation, previewLimit: number | undefined): WikiPendingSummary {
    const preview = renderPreview(operation);
    return {
      operationId: operation.operationId,
      topic: operation.topic,
      createdAt: operation.createdAt,
      expiresAt: operation.expiresAt,
      pages: operation.changes.map((change) => change.page),
      ...(operation.source !== null ? { source: `raw/${operation.source.filename}` } : {}),
      episodes: operation.episodes,
      live: operation.live !== null,
      preview: previewLimit === undefined || preview.length <= previewLimit ? preview : `${preview.slice(0, previewLimit)}\n[preview truncated]`,
      previewVersion: previewVersion(operation, preview),
    };
  }

  private operationDir(): string {
    return join(this.stateDir, PENDING_DIR);
  }

  private operationPath(operationId: string): string {
    return join(this.operationDir(), `${operationId}.json`);
  }

  private liveDir(): string {
    return join(this.stateDir, LIVE_DIR);
  }

  private livePath(operationId: string): string {
    return join(this.liveDir(), `${operationId}.json`);
  }

  private saveOperation(operation: PendingOperation): void {
    ensurePrivateDir(this.operationDir());
    atomicWriteWikiFile(this.operationPath(operation.operationId), JSON.stringify(operation));
  }

  private loadOperation(operationId: string): PendingOperation | null {
    if (!WIKI_OPERATION_ID_RE.test(operationId)) return null;
    const path = this.operationPath(operationId);
    if (!existsSync(path)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
      if (!isPendingOperation(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private loadAllOperations(): PendingOperation[] {
    let entries;
    try {
      entries = readdirSync(this.operationDir());
    } catch {
      return [];
    }
    const operations: PendingOperation[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const operation = this.loadOperation(entry.slice(0, -5));
      if (operation !== null) operations.push(operation);
    }
    return operations;
  }

  private deleteOperation(operationId: string): void {
    try {
      unlinkSync(this.operationPath(operationId));
    } catch {
      // Already removed by a completed retry; no state remains to clean up.
    }
  }

  private recordedResult(meta: WikiTopicMeta, operationId: string): WikiWriteResult | null {
    const records = readWikiLogRecords(meta.path).filter((entry) => entry.operationId === operationId);
    if (records.length === 0) return null;
    const completed = records.some((entry) => entry.status === "completed");
    return {
      status: completed ? "applied" : "pending_episode",
      operationId,
      topic: meta.topic,
      message: completed ? "operation already completed" : "live filing is waiting for its episode",
    };
  }

  private loadLiveFilings(): WikiLiveFilingState[] {
    let entries;
    try {
      entries = readdirSync(this.liveDir());
    } catch {
      return [];
    }
    const filings: WikiLiveFilingState[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(this.liveDir(), entry), "utf-8"));
        if (isLiveFiling(parsed)) filings.push(parsed);
      } catch {
        // A corrupt pending file is ignored; it can never suppress an offer.
      }
    }
    return filings;
  }

  private saveLiveFiling(filing: WikiLiveFilingState): void {
    ensurePrivateDir(this.liveDir());
    atomicWriteWikiFile(this.livePath(filing.operationId), JSON.stringify(filing));
  }

  private deleteLiveFiling(operationId: string): void {
    try {
      unlinkSync(this.livePath(operationId));
    } catch {
      // Already promoted by a concurrent scan; nothing remains.
    }
  }

  private findEpisodeForLiveFiling(db: Database.Database, filing: WikiLiveFilingState): number | null {
    if (filing.messageIds.length === 0) return null;
    const row = db.prepare(
      `SELECT id FROM short_term_memories
       WHERE user_id = ? AND classification <= 1 AND json_valid(source_message_ids)
         AND NOT EXISTS (SELECT value FROM json_each(?) EXCEPT SELECT value FROM json_each(source_message_ids))
       ORDER BY id DESC LIMIT 1`,
    ).get(this.owner, JSON.stringify(filing.messageIds)) as { id: number } | undefined;
    if (row === undefined) return null;
    if (isSuppressedByForget(db, this.owner, { episodeId: row.id })) return null;
    return row.id;
  }
}

function resolveWikiFolder(path: string, fallback: string): string {
  return path.length > 0 ? resolve(path) : fallback;
}

function searchTerms(query: string): string[] {
  const terms = query.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length >= 2);
  return [...new Set(terms)].slice(0, 8);
}

function excerptAround(content: string, terms: readonly string[]): string {
  const lower = content.toLocaleLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  const start = Math.max(0, at < 0 ? 0 : at - 120);
  const excerpt = content.slice(start, start + 360).replace(/\s+/gu, " ").trim();
  return redactSecrets(excerpt);
}

function ticketCount(count: number): string {
  return `${count} unfiled`;
}

function isPendingOperation(value: unknown): value is PendingOperation {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return v["version"] === 1
    && typeof v["operationId"] === "string"
    && typeof v["principal"] === "string"
    && typeof v["topic"] === "string"
    && typeof v["createdAt"] === "number"
    && typeof v["expiresAt"] === "number"
    && (v["status"] === "pending" || v["status"] === "applying" || v["status"] === "incomplete")
    && (v["kind"] === "write" || v["kind"] === "ingest" || v["kind"] === "file" || v["kind"] === "lint")
    && Array.isArray(v["changes"])
    && Array.isArray(v["removals"])
    && Array.isArray(v["episodes"])
    && Array.isArray(v["episodeRefs"])
    && typeof v["fingerprint"] === "string"
    && typeof v["approved"] === "boolean"
    && (v["liveMessageIds"] === undefined
      || (Array.isArray(v["liveMessageIds"]) && (v["liveMessageIds"] as unknown[]).every((id) => Number.isSafeInteger(id) && (id as number) > 0)));
}

function isLiveFiling(value: unknown): value is WikiLiveFilingState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return v["version"] === 1
    && typeof v["operationId"] === "string"
    && typeof v["principal"] === "string"
    && typeof v["topic"] === "string"
    && Array.isArray(v["pages"])
    && typeof v["conversation"] === "string"
    && typeof v["generation"] === "number"
    && typeof v["proposedAt"] === "number"
    && typeof v["approvedAt"] === "number"
    && Array.isArray(v["messageIds"]);
}
