/**
 * topic-profiles.ts — shared English topic profiles and embedding scorer
 * (#1974).
 *
 * Sleep labels complete exchanges by comparing their user text with English
 * profile descriptions using the configured embedding model. The profile
 * source supplies one stable snapshot per pass; #1972 can supply declared
 * profiles through the same interface. Matching is chronological so a running
 * topic survives fillers and close competing profiles until a clear switch.
 */

import type Database from "better-sqlite3";
import type { IEmbeddingProvider } from "../embedding-provider.js";
import { cosineSimilarity } from "../ollama-embed.js";

/** Fallback label when no profile qualifies and no recent topic exists. */
export const GENERAL_TOPIC = "general";

/** Topic continuity horizon for a session's consecutive selected turns. */
export const TOPIC_GAP_MS = 60 * 60 * 1000;

/** Minimum cosine similarity for a profile to qualify at all. */
export const TOPIC_SIMILARITY_FLOOR = 0.45;

/** A challenger must beat a qualifying running topic by this margin. */
export const TOPIC_SWITCH_MARGIN = 0.08;

/** Bounded normalized turn text sent to the embedding model. */
export const MAX_TOPIC_TEXT_CHARS = 1200;

/** Finite labeling window for basic/native settlement, which has no cycle
 *  deadline of its own. Stepped settlement passes its remaining sleep deadline. */
export const TOPIC_LABELING_DEADLINE_MS = 60_000;

export interface TopicProfile {
  readonly label: string;
  readonly description: string;
}

/** One profile snapshot per pass. Declared profiles (#1972) arrive here. */
export interface TopicProfileSource {
  snapshot(): readonly TopicProfile[];
}

export interface TopicExchange {
  readonly userMessageId: number;
  readonly userTs: number;
  readonly sessionId: string;
  /** Original user text. Blank and attachment-only text is not embedded. */
  readonly text: string;
}

export interface TopicLabelingRequest {
  exchanges: readonly TopicExchange[];
  profiles: readonly TopicProfile[];
  /** `getAbmindEnv().embeddingEnabled` resolved before provider work. */
  enabled: boolean;
  provider: IEmbeddingProvider | null;
  /** Latest earlier episode topic for a session's first selected turn of the
   *  pass, or null when there is no eligible seed. */
  seedTopic?: (sessionId: string, atTs: number) => string | null;
  signal?: AbortSignal;
  /** Absolute labeling deadline. Existing requests are aborted by the provider. */
  deadlineAt?: number;
}

const BUILTIN_PROFILES: readonly TopicProfile[] = Object.freeze([
  Object.freeze({
    label: "coding",
    description:
      "Programming and software development: writing or debugging code, APIs, databases, tests, build tools, version control, and technical architecture.",
  }),
  Object.freeze({
    label: "finance",
    description:
      "Money and personal finance: budgets, expenses, salaries, prices, invoices, taxes, investments, and financial planning.",
  }),
  Object.freeze({
    label: "health",
    description:
      "Physical and mental health: symptoms, illness, doctors, medication, exercise, sleep, diet, and wellbeing.",
  }),
  Object.freeze({
    label: "security",
    description:
      "Computer and personal security: passwords, authentication, encryption, vulnerabilities, breaches, access control, and privacy.",
  }),
  Object.freeze({
    label: "personal",
    description:
      "Personal life and relationships: family, friends, partners, feelings, home, hobbies, and everyday experiences.",
  }),
  Object.freeze({
    label: "memory",
    description:
      "Memory and knowledge management: remembering, forgetting, recalling, notes, journals, and organizing information.",
  }),
  Object.freeze({
    label: "work",
    description:
      "Work and career: jobs, meetings, projects, deadlines, colleagues, managers, clients, and office life.",
  }),
]);

const BUILTIN_SOURCE: TopicProfileSource = Object.freeze({
  snapshot: () => BUILTIN_PROFILES,
});

/**
 * Built-in English profiles shared by stepped and basic/native sleep, plus
 * optional declared profiles (#1972). Invalid declarations are dropped before
 * the labeler sees them: #1974 treats any malformed snapshot entry as a whole
 * pass failure, so the source must filter rather than throw.
 */
export function builtinTopicProfileSource(declared: readonly TopicProfile[] = []): TopicProfileSource {
  if (declared.length === 0) return BUILTIN_SOURCE;
  const labels = new Set(BUILTIN_PROFILES.map((profile) => profile.label));
  const combined: TopicProfile[] = [...BUILTIN_PROFILES];
  for (const profile of declared) {
    if (combined.length >= 64) break;
    const label = profile.label.trim();
    const description = profile.description.trim();
    if (!label || !description || label === GENERAL_TOPIC || labels.has(label)) continue;
    labels.add(label);
    combined.push({ label, description: description.slice(0, MAX_TOPIC_TEXT_CHARS) });
  }
  const snapshot = Object.freeze(combined.map((profile) => Object.freeze(profile)));
  return Object.freeze({ snapshot: () => snapshot });
}

const ATTACHMENT_ONLY =
  /^(?:\[(?:image|photo|picture|file|document|attachment|audio|voice|video|sticker|media|gif)[^\]]*\]|<attachment[^>]*>|\s)+$/iu;

/**
 * Bound and normalize user text for embedding. Blank, attachment-only and
 * marker-only turns yield null: they are valid source evidence but carry no
 * semantic text to compare with a profile.
 */
export function normalizeTopicText(raw: string): string | null {
  const collapsed = raw.replace(/\u0000/g, " ").replace(/\s+/g, " ").trim();
  if (!collapsed || ATTACHMENT_ONLY.test(collapsed)) return null;
  return collapsed.slice(0, MAX_TOPIC_TEXT_CHARS);
}

function normalizedProfiles(profiles: readonly TopicProfile[]): TopicProfile[] {
  if (profiles.length === 0) throw new Error("topic labeling requires at least one profile");
  const labels = new Set<string>();
  return profiles.map((profile) => {
    const label = profile.label.trim();
    const description = profile.description.trim();
    if (!label) throw new Error("topic profile label is empty");
    if (label === GENERAL_TOPIC) throw new Error(`topic profile label "${GENERAL_TOPIC}" is reserved`);
    if (labels.has(label)) throw new Error(`duplicate topic profile label "${label}"`);
    if (!description) throw new Error(`topic profile "${label}" has no description`);
    labels.add(label);
    return { label, description };
  });
}

interface ProfileVector {
  profile: TopicProfile;
  vector: Float32Array;
}

function assertDeadline(signal: AbortSignal | undefined, deadlineAt: number | undefined): void {
  if (signal?.aborted) throw new Error("topic labeling aborted");
  if (deadlineAt !== undefined && Date.now() > deadlineAt) throw new Error("topic labeling deadline exceeded");
}

function assertVectors(
  vectors: Array<Float32Array | null>,
  expected: number,
  what: string,
  signal: AbortSignal | undefined,
  deadlineAt: number | undefined,
  expectedDimensions?: number,
): Float32Array[] {
  assertDeadline(signal, deadlineAt);
  if (vectors.length !== expected) {
    throw new Error(`${what} embeddings are incomplete (${vectors.length}/${expected})`);
  }
  let dimensions = expectedDimensions;
  const checked: Float32Array[] = [];
  for (let i = 0; i < vectors.length; i++) {
    const vector = vectors[i];
    if (!vector || vector.length === 0) throw new Error(`${what} embedding ${i} is missing`);
    if (dimensions === undefined) dimensions = vector.length;
    else if (vector.length !== dimensions) throw new Error(`${what} embeddings have inconsistent dimensions`);
    for (let j = 0; j < vector.length; j++) {
      if (!Number.isFinite(vector[j])) throw new Error(`${what} embedding ${i} contains a non-finite value`);
    }
    if (!vector.some(value => value !== 0)) throw new Error(`${what} embedding ${i} is a zero vector`);
    checked.push(vector);
  }
  return checked;
}

function chooseTopic(
  scores: ReadonlyMap<string, number>,
  profiles: readonly TopicProfile[],
  running: string | null,
): string {
  let bestLabel: string | null = null;
  let bestScore = -Infinity;
  for (const profile of profiles) {
    const score = scores.get(profile.label) ?? -Infinity;
    if (score < TOPIC_SIMILARITY_FLOOR) continue;
    // Stable profile order resolves ties: only a strictly better score replaces.
    if (score > bestScore) {
      bestLabel = profile.label;
      bestScore = score;
    }
  }
  if (bestLabel === null) return running ?? GENERAL_TOPIC;
  if (running === null || running === bestLabel) return bestLabel;
  const runningScore = scores.get(running);
  if (runningScore === undefined || runningScore < TOPIC_SIMILARITY_FLOOR) return bestLabel;
  return bestScore - runningScore > TOPIC_SWITCH_MARGIN ? bestLabel : running;
}

/**
 * Label selected exchanges in chronological order. Disabled installs assign
 * `general` without any provider request. Enabled passes embed the profile
 * snapshot first, then the unique non-empty turn texts; any missing or
 * incomplete vector fails the whole pass before an episode can be written.
 */
export async function labelTopicExchanges(request: TopicLabelingRequest): Promise<Map<number, string>> {
  const { exchanges, profiles, enabled, provider, seedTopic, signal, deadlineAt } = request;
  const labels = new Map<number, string>();
  if (exchanges.length === 0) return labels;
  if (!enabled) {
    for (const exchange of exchanges) labels.set(exchange.userMessageId, GENERAL_TOPIC);
    return labels;
  }

  const snapshot = normalizedProfiles(profiles);
  const profileLabels = new Set(snapshot.map((profile) => profile.label));
  const texts = new Map<number, string | null>();
  const uniqueTexts = new Set<string>();
  for (const exchange of exchanges) {
    const text = normalizeTopicText(exchange.text);
    texts.set(exchange.userMessageId, text);
    if (text !== null) uniqueTexts.add(text);
  }

  let profileSnapshot: ProfileVector[] | null = null;
  if (uniqueTexts.size > 0) {
    if (!provider) throw new Error("topic labeling requires an embedding provider");
    assertDeadline(signal, deadlineAt);
    let rawProfiles: Array<Float32Array | null>;
    try {
      rawProfiles = await provider.batchEmbed(snapshot.map((profile) => profile.description), { signal, deadlineAt });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(`topic profile embedding failed: ${boundedMessage(err)}`);
    }
    const vectors = assertVectors(rawProfiles, snapshot.length, "topic profile", signal, deadlineAt);
    profileSnapshot = snapshot.map((profile, index) => ({ profile, vector: vectors[index]! }));
  }

  const unique = [...uniqueTexts];
  const exchangeVectors = new Map<string, Float32Array>();
  if (unique.length > 0) {
    if (!provider) throw new Error("topic labeling requires an embedding provider");
    assertDeadline(signal, deadlineAt);
    let rawExchanges: Array<Float32Array | null>;
    try {
      rawExchanges = await provider.batchEmbed(unique, { signal, deadlineAt });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(`topic exchange embedding failed: ${boundedMessage(err)}`);
    }
    const vectors = assertVectors(
      rawExchanges, unique.length, "topic exchange", signal, deadlineAt, profileSnapshot?.[0]?.vector.length,
    );
    for (let i = 0; i < unique.length; i++) exchangeVectors.set(unique[i]!, vectors[i]!);
  }

  const runningBySession = new Map<string, { topic: string; ts: number }>();
  const seenSessions = new Set<string>();
  for (const exchange of exchanges) {
    assertDeadline(signal, deadlineAt);
    const previous = runningBySession.get(exchange.sessionId);
    let running: string | null = null;
    if (previous && exchange.userTs - previous.ts <= TOPIC_GAP_MS) {
      running = previous.topic;
    } else if (!seenSessions.has(exchange.sessionId) && seedTopic) {
      const seeded = seedTopic(exchange.sessionId, exchange.userTs)?.trim() ?? "";
      if (seeded && profileLabels.has(seeded)) running = seeded;
    }
    seenSessions.add(exchange.sessionId);

    const text = texts.get(exchange.userMessageId) ?? null;
    let topic: string;
    if (text === null) {
      topic = running ?? GENERAL_TOPIC;
    } else {
      const vector = exchangeVectors.get(text);
      if (!vector || !profileSnapshot) throw new Error("topic labeling lost an exchange embedding");
      const scores = new Map<string, number>();
      for (const item of profileSnapshot) {
        scores.set(item.profile.label, cosineSimilarity(vector, item.vector));
      }
      topic = chooseTopic(scores, snapshot, running);
    }
    labels.set(exchange.userMessageId, topic);
    runningBySession.set(exchange.sessionId, { topic, ts: exchange.userTs });
  }
  return labels;
}

/**
 * Latest earlier episode topic for one owner and session, if it ended at or
 * before the turn and within the continuity gap. A label missing from the
 * current profile snapshot provides no seed.
 */
export function latestEpisodeTopicForSession(
  db: Database.Database,
  userId: string,
  sessionId: string,
  atTs: number,
  profiles: readonly TopicProfile[],
  gapMs = TOPIC_GAP_MS,
): string | null {
  const labels = new Set(profiles.map((profile) => profile.label.trim()).filter(Boolean));
  if (labels.size === 0) return null;
  const row = db.prepare(
    `SELECT topic FROM short_term_memories
     WHERE user_id = ? AND end_ts <= ? AND end_ts >= ? AND json_valid(session_ids)
       AND EXISTS (SELECT 1 FROM json_each(session_ids) WHERE value = ?)
     ORDER BY end_ts DESC, id DESC
     LIMIT 1`,
  ).get(userId, atTs, atTs - gapMs, sessionId) as { topic: string } | undefined;
  if (!row) return null;
  return labels.has(row.topic) ? row.topic : null;
}

function boundedMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, 200);
}
