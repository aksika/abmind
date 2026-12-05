/**
 * personal-emotion-1820.test.ts — tone, arcs, profile regeneration and
 * episode prominence decay (#1820 B3/B8/B9) over real SQLite.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { initializeDatabase } from "./memory-db.js";
import { ensureInitialized } from "./ensure-initialized.js";
import { setPersonalState } from "./personal-schema.js";
import { storeDurable } from "./personal-durable.js";
import { createEpisode, decayUndeliveredEpisodeProminence, getEpisode, recordEpisodeDelivery } from "./personal-episodes.js";
import {
  buildEmotionalProfileSection,
  durableTrend,
  listFlashbackCandidates,
  loadActiveTrends,
  loadSessionTone,
  pickEmotionalFlashback,
  regenerateEmotionalProfile,
  upsertGeneratedProfileSection,
} from "./personal-emotion.js";

const OWNER = "emotion-owner";
let tmpDir: string;
let db: Database.Database;

function seed(content: string, opts: {
  topic: string;
  tags: string[];
  emotion: number;
  context?: string;
  createdAt?: number;
}): number {
  const id = Number(db.prepare(
    "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 's1', 'user', ?, ?)",
  ).run(OWNER, content, opts.createdAt ?? Date.now()).lastInsertRowid);
  const stored = storeDurable(db, {
    userId: OWNER,
    memoryType: "event",
    content,
    authority: "user_statement",
    authorityBasis: "test",
    evidence: [{ kind: "user_message", ref: `messages:${id}`, excerpt: content, classification: 1 }],
    topic: opts.topic,
    emotionScore: opts.emotion,
    emotionTags: opts.tags,
    ...(opts.context !== undefined ? { emotionContext: opts.context } : {}),
    actorId: "test",
  });
  if (opts.createdAt !== undefined) {
    db.prepare("UPDATE long_term_memories SET created_at = ? WHERE id = ?").run(opts.createdAt, stored.id);
  }
  return stored.id;
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "emotion-1820-"));
  db = initializeDatabase(join(tmpDir, "memory.db"));
  ensureInitialized(db, tmpDir);
  setPersonalState(db, "ready", { reason: "emotion-1820" });
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("#1820 emotional context", () => {
  it("reads the prior session tone and topic trends", () => {
    const now = Date.now();
    seed("work felt joyful", { topic: "work", tags: ["joy", "pride"], emotion: 4, context: "shipped a release", createdAt: now - 1000 });
    seed("work felt hopeful", { topic: "work", tags: ["hope"], emotion: 3, context: "planned the next release", createdAt: now - 500 });
    seed("work felt joyful again", { topic: "work", tags: ["joy"], emotion: 4, createdAt: now });
    const tone = loadSessionTone(db, OWNER, now - 5000, now + 1000);
    expect(tone?.tags).toContain("joy");
    expect(tone?.contexts.length).toBeLessThanOrEqual(2);
    expect(durableTrend(db, OWNER, "work")).toMatch(/rising|falling|volatile|stable/);
  });

  it("counts a recall inside the session window when a later recall is outside it", () => {
    const now = Date.now();
    const id = seed("work felt joyful", {
      topic: "work", tags: ["joy"], emotion: 4, context: "shipped a release", createdAt: now - 10_000,
    });
    const second = seed("work felt hopeful", {
      topic: "work", tags: ["hope"], emotion: 3, createdAt: now - 9_000,
    });
    for (const memoryId of [id, second]) {
      db.prepare("UPDATE long_term_memories SET recall_timestamps = ? WHERE id = ?")
        .run(JSON.stringify([now - 1000, now + 10_000]), memoryId);
    }
    const tone = loadSessionTone(db, OWNER, now - 5000, now + 1000);
    expect(tone?.tags).toEqual(expect.arrayContaining(["joy", "hope"]));
    expect(tone?.contexts).toEqual(["shipped a release"]);
    expect(loadActiveTrends(db, OWNER, now - 5000, now + 1000).map((trend) => trend.topic)).toContain("work");
  });

  it("keeps scoped memories out of general emotional context", () => {
    const now = Date.now();
    seed("General joy", { topic: "shipping", tags: ["joy"], emotion: 3, createdAt: now - 1 });
    const restricted = seed("Scoped frustration", {
      topic: "shipping", tags: ["frustration"], emotion: -5, context: "private project", createdAt: now,
    });
    db.prepare("UPDATE long_term_memories SET applicability_scope = ? WHERE id = ?")
      .run('{"scope":"work"}', restricted);
    expect(loadSessionTone(db, OWNER, now - 100, now + 100)).toEqual({ tags: ["joy"], contexts: [] });
    expect(durableTrend(db, OWNER, "shipping")).toBeNull();
    expect(durableTrend(db, OWNER, "shipping", { scope: "work" })).not.toBeNull();
    expect(listFlashbackCandidates(db, OWNER).map((row) => row.id)).not.toContain(restricted);
    expect(buildEmotionalProfileSection(db, OWNER)?.lines.join("\n")).not.toContain("Scoped frustration");
  });

  it("picks an emotional flashback and falls back only to eligible rows", () => {
    const now = Date.now();
    seed("very emotional", { topic: "life", tags: ["joy"], emotion: 5, createdAt: now });
    seed("mildly emotional", { topic: "life", tags: ["hope"], emotion: 3, createdAt: now - 200 * 86_400_000 });
    const picked = pickEmotionalFlashback([
      { id: 1, emotion_score: 5, created_at: now },
      { id: 2, emotion_score: 3, created_at: now - 200 * 86_400_000 },
    ], now, () => 0);
    expect(picked?.id).toBe(1);
  });

  it("regenerates only the generated profile section with a version CAS", () => {
    const now = Date.now();
    seed("work felt joyful", { topic: "work", tags: ["joy", "pride"], emotion: 4, context: "shipped", createdAt: now });
    seed("work felt joyful again", { topic: "work", tags: ["joy"], emotion: 4, createdAt: now + 1 });
    const coreDir = join(tmpDir, "core");
    mkdirSync(coreDir, { recursive: true });
    const before = "# User Profile\n\n- Name: Test\n\n## Emotional Patterns (auto-generated)\n\n- **old**: stale\n\n## Notes\n\n- keep me\n";
    const path = join(coreDir, "user_profile.md");
    writeFileSync(path, before, "utf-8");

    const section = buildEmotionalProfileSection(db, OWNER);
    if (!section) throw new Error("profile inputs unavailable");
    expect(section.lines[0]).toBe("## Emotional Patterns (auto-generated)");
    const withoutOld = upsertGeneratedProfileSection(before, section.lines);
    expect(withoutOld.startsWith("# User Profile\n\n- Name: Test\n\n")).toBe(true);
    expect(withoutOld.endsWith("\n\n## Notes\n\n- keep me\n")).toBe(true);
    expect(withoutOld).not.toContain("**old**");

    const result = regenerateEmotionalProfile(db, OWNER, tmpDir);
    expect(result.updated).toBe(true);
    const after = readFileSync(path, "utf-8");
    expect(after).toContain("**work**");
    expect(after).toContain("## Notes");
    db.prepare("UPDATE long_term_memories SET applicability_scope = ? WHERE user_id = ?")
      .run('{"scope":"work"}', OWNER);
    expect(regenerateEmotionalProfile(db, OWNER, tmpDir).updated).toBe(true);
    expect(readFileSync(path, "utf-8")).not.toContain("Emotional Patterns");
    expect(readFileSync(path, "utf-8")).toContain("## Notes\n\n- keep me");
  });

  it("decays undelivered episodes once per interval and keeps delivered ones", () => {
    const u = Number(db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 's1', 'user', 'topic turn', 100)",
    ).run(OWNER).lastInsertRowid);
    const a = Number(db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 's1', 'assistant', 'reply turn', 200)",
    ).run(OWNER).lastInsertRowid);
    const undelivered = createEpisode(db, {
      userId: OWNER, topic: "work", startTs: 100, endTs: 200, sessionIds: ["s1"],
      sourceMessageIds: [u, a], evidenceExcerpts: [{ messageId: u, excerpt: "topic turn", classification: 1 }], actorId: "test",
    }).id;
    const b = Number(db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 's1', 'user', 'health turn', 300)",
    ).run(OWNER).lastInsertRowid);
    const c = Number(db.prepare(
      "INSERT INTO messages (user_id, session_id, role, content, timestamp) VALUES (?, 's1', 'assistant', 'health reply', 400)",
    ).run(OWNER).lastInsertRowid);
    const delivered = createEpisode(db, {
      userId: OWNER, topic: "health", startTs: 300, endTs: 400, sessionIds: ["s1"],
      sourceMessageIds: [b, c], evidenceExcerpts: [{ messageId: b, excerpt: "health turn", classification: 1 }], actorId: "test",
    }).id;
    recordEpisodeDelivery(db, OWNER, delivered, 1500);
    expect(decayUndeliveredEpisodeProminence(db, OWNER, 1000)).toBe(1);
    expect(getEpisode(db, OWNER, undelivered)?.prominence).toBeCloseTo(0.95);
    expect(getEpisode(db, OWNER, delivered)?.prominence).toBe(1);
    // Resume with the same cutoff is a no-op.
    expect(decayUndeliveredEpisodeProminence(db, OWNER, 1000)).toBe(0);
    // A later interval decays every episode not delivered since that cutoff.
    expect(decayUndeliveredEpisodeProminence(db, OWNER, 2000)).toBe(2);
    expect(getEpisode(db, OWNER, undelivered)?.prominence).toBeCloseTo(0.9025);
    expect(getEpisode(db, OWNER, delivered)?.prominence).toBeCloseTo(0.95);
  });
});
