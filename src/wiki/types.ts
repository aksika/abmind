/**
 * wiki/types.ts — #1972 topic wiki wire and storage types.
 *
 * The vault is owner-only Markdown under `$ABMIND_HOME/topics/`; operation and
 * pending-filing state lives beside it under `$ABMIND_HOME/wiki-state/`. The
 * daemon owns paths, versions and log records; the model only proposes pages.
 */

export interface WikiIdentity {
  /** Owner principal. Must match the authenticated transport principal. */
  readonly principal: string;
  /** Host-reported origin; `main`/`interactive` for owner agent turns. */
  readonly origin?: string;
  readonly host?: string;
  readonly conversation?: string;
  readonly execution?: string;
  readonly generation?: number;
}

export interface WikiChange {
  /** Topic-relative Markdown page path, for example `pages/attention.md`. */
  readonly page: string;
  readonly content: string;
  /** SHA-256 of the page the caller read, absent for a new page. */
  readonly expectedVersion?: string;
}

export interface WikiRemoval {
  readonly page: string;
  readonly expectedVersion?: string;
}

export interface WikiSourceInput {
  /** Raw file name under `raw/`, for example `attention-is-all-you-need.md`. */
  readonly filename: string;
  /** Explicitly supplied UTF-8 text or Markdown. */
  readonly content: string;
  /** Optional external citation shown in the source page or claim. */
  readonly citation?: string;
}

export interface WikiLiveExchange {
  readonly conversation: string;
  readonly generation?: number;
  readonly execution?: string;
}

export interface WikiDeclareInput {
  readonly identity: WikiIdentity;
  readonly title: string;
  readonly profile?: string;
}

export interface WikiDeclareResult {
  readonly status: "created" | "exists";
  readonly topic: string;
  readonly title: string;
  readonly path: string;
}

export interface WikiReadInput {
  readonly identity: WikiIdentity;
  readonly topic: string;
  /** Defaults to `index.md`. Raw, log and schema files are readable. */
  readonly page?: string;
}

export type WikiCitationStatus = "available" | "unavailable" | "restricted" | "revised" | "forgotten";

export interface WikiCitation {
  readonly ref: string;
  readonly status: WikiCitationStatus;
}

export interface WikiReadResult {
  readonly topic: string;
  readonly title: string;
  readonly page: string;
  readonly content: string;
  readonly version: string;
  readonly incomplete: boolean;
  readonly files: readonly string[];
  readonly citations: readonly WikiCitation[];
}

export interface WikiSearchInput {
  readonly identity: WikiIdentity;
  readonly query: string;
  readonly topic?: string;
  readonly limit?: number;
}

export interface WikiSearchMatch {
  readonly topic: string;
  readonly title: string;
  readonly page: string;
  readonly excerpt: string;
  readonly version: string;
}

export interface WikiSearchResult {
  readonly matches: readonly WikiSearchMatch[];
}

export type WikiWriteStatus =
  | "applied"
  | "pending_approval"
  | "pending_episode"
  | "conflict"
  | "incomplete"
  | "invalid"
  | "rejected";

export interface WikiWriteInput {
  readonly identity: WikiIdentity;
  readonly topic: string;
  /** Stable retry identity. Generated when absent and returned to the caller. */
  readonly operationId?: string;
  readonly changes?: readonly WikiChange[];
  readonly removals?: readonly WikiRemoval[];
  /** Owner-bound versioned episode refs (`db:episode:<id>:<owner>:<version>`). */
  readonly episodeRefs?: readonly string[];
  /** A live exchange filed before sleep has persisted its episode. */
  readonly liveExchange?: WikiLiveExchange;
  /** Explicit UTF-8 source bytes admitted to `raw/`. */
  readonly source?: WikiSourceInput;
  readonly summary?: string;
}

export interface WikiWriteResult {
  readonly status: WikiWriteStatus;
  readonly operationId: string;
  readonly topic: string;
  readonly versions?: Readonly<Record<string, string>>;
  readonly preview?: string;
  readonly message?: string;
  readonly conflictPage?: string;
}

export interface WikiPendingInput {
  readonly identity: WikiIdentity;
  readonly operationId?: string;
}

export interface WikiPendingSummary {
  readonly operationId: string;
  readonly topic: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly pages: readonly string[];
  readonly source?: string;
  readonly episodes: readonly number[];
  readonly live: boolean;
  readonly preview: string;
  readonly previewVersion: string;
}

export interface WikiPendingResult {
  readonly operations: readonly WikiPendingSummary[];
}

export interface WikiApproveInput {
  readonly identity: WikiIdentity;
  readonly operationId: string;
  /** False rejects and removes the staged operation without publishing. */
  readonly approve: boolean;
  readonly previewVersion?: string;
}

export interface WikiTopicMeta {
  readonly topic: string;
  readonly title: string;
  readonly profile: string | null;
  readonly owner: string | null;
  readonly path: string;
}

export interface WikiLogRecord {
  readonly operationId: string;
  readonly status: "completed" | "pending-episode";
  readonly kind: "write" | "ingest" | "file" | "lint";
  readonly at: number;
  readonly pages: readonly string[];
  readonly sources: readonly string[];
  readonly episodes: readonly number[];
  readonly summary?: string;
}

export interface WikiLiveFilingState {
  readonly version: 1;
  readonly operationId: string;
  readonly principal: string;
  readonly topic: string;
  readonly pages: readonly string[];
  readonly sources?: readonly string[];
  readonly episodes?: readonly number[];
  readonly summary?: string;
  readonly conversation: string;
  readonly generation: number;
  readonly execution: string | null;
  readonly proposedAt: number;
  readonly approvedAt: number;
  readonly messageIds: readonly number[];
}

export interface WikiSessionOfferTopic {
  readonly topic: string;
  readonly title: string;
  readonly count: number;
}

export interface WikiSessionOffer {
  readonly topics: readonly WikiSessionOfferTopic[];
  readonly text: string;
}

/** Built-in sleep labels that cannot be used as topic identifiers. */
export const WIKI_BUILTIN_LABELS: ReadonlySet<string> = new Set([
  "coding",
  "finance",
  "health",
  "security",
  "personal",
  "memory",
  "work",
  "general",
]);

export const WIKI_TOPIC_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const WIKI_OPERATION_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;
export const WIKI_MAX_TOPIC_TITLE_CHARS = 120;
export const WIKI_MAX_TOPIC_ID_CHARS = 64;
export const WIKI_MAX_PAGE_PATH_CHARS = 200;
export const WIKI_MAX_PAGE_BYTES = 64 * 1024;
export const WIKI_MAX_READ_BYTES = 128 * 1024;
export const WIKI_MAX_CHANGES = 20;
export const WIKI_MAX_OPERATION_BYTES = 192 * 1024;
export const WIKI_MAX_SOURCE_BYTES = 128 * 1024;
export const WIKI_MAX_SEARCH_RESULTS = 20;
export const WIKI_MAX_SEARCH_PAGE_BYTES = 16 * 1024;
export const WIKI_MAX_TOPICS = 100;
export const WIKI_MAX_FILES = 500;
export const WIKI_MAX_PROFILE_CHARS = 400;
export const WIKI_MAX_DECLARED_PROFILES = 50;
export const WIKI_MAX_SUMMARY_CHARS = 300;
export const WIKI_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
export const WIKI_LIVE_FILING_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const WIKI_MAX_PENDING_OPERATIONS = 50;
export const WIKI_MAX_OFFER_TOPICS = 5;
export const WIKI_MAX_OFFER_EPISODES = 200;

export class WikiStoreError extends Error {
  constructor(
    readonly code:
      | "invalid"
      | "not_found"
      | "conflict"
      | "unauthorized"
      | "too_large"
      | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "WikiStoreError";
  }
}

/** Parse a `db:episode:<id>:<owner>:<version>` record key. */
export function parseWikiEpisodeRef(
  ref: string,
  principal: string,
): { episodeId: number; owner: string; version: string } | null {
  const match = /^db:episode:([1-9]\d*):(.+):(.+)$/.exec(ref.trim());
  if (!match) return null;
  const episodeId = Number(match[1]);
  const owner = match[2] ?? "";
  const version = match[3] ?? "";
  if (!Number.isSafeInteger(episodeId) || owner !== principal || version.length === 0) return null;
  return { episodeId, owner, version };
}

export function isWikiTopicId(value: string): boolean {
  return WIKI_TOPIC_ID_RE.test(value);
}

export function wikiTopicIdFromTitle(title: string): string {
  const normalized = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, WIKI_MAX_TOPIC_ID_CHARS)
    .replace(/-+$/gu, "");
  if (normalized === "" || !WIKI_TOPIC_ID_RE.test(normalized)) {
    throw new WikiStoreError("invalid", "topic title must contain at least one letter or digit");
  }
  return normalized;
}
