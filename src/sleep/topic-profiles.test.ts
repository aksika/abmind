import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import type { IEmbeddingProvider } from "../embedding-provider.js";
import {
  GENERAL_TOPIC,
  TOPIC_GAP_MS,
  TOPIC_LABELING_DEADLINE_MS,
  TOPIC_SIMILARITY_FLOOR,
  TOPIC_SWITCH_MARGIN,
  builtinTopicProfileSource,
  labelTopicExchanges,
  latestEpisodeTopicForSession,
  normalizeTopicText,
  type TopicExchange,
  type TopicProfile,
} from "./topic-profiles.js";

const PROFILES: readonly TopicProfile[] = [
  { label: "alpha", description: "profile alpha" },
  { label: "beta", description: "profile beta" },
];

type VectorMap = Record<string, number[]>;

function fakeProvider(vectors: VectorMap): { provider: IEmbeddingProvider; calls: string[][] } {
  const calls: string[][] = [];
  const provider: IEmbeddingProvider = {
    name: "fake",
    dimensions: 2,
    async embedText(text) {
      const vector = vectors[text];
      return vector ? new Float32Array(vector) : null;
    },
    async batchEmbed(texts) {
      calls.push([...texts]);
      return texts.map((text) => {
        const vector = vectors[text];
        return vector ? new Float32Array(vector) : null;
      });
    },
  };
  return { provider, calls };
}

function exchange(id: number, ts: number, text: string, sessionId = "s"): TopicExchange {
  return { userMessageId: id, userTs: ts, sessionId, text };
}

describe("normalizeTopicText", () => {
  it("trims, collapses whitespace, bounds text, and skips attachment-only turns", () => {
    expect(normalizeTopicText("  hello \n  world  ")).toBe("hello world");
    expect(normalizeTopicText("")).toBeNull();
    expect(normalizeTopicText("   ")).toBeNull();
    expect(normalizeTopicText("[image]")).toBeNull();
    expect(normalizeTopicText("[Photo: vacation]")).toBeNull();
    expect(normalizeTopicText("<attachment path='x'>")).toBeNull();
    expect(normalizeTopicText("x".repeat(5000))).toHaveLength(1200);
  });
});

describe("labelTopicExchanges", () => {
  const vectors: VectorMap = {
    "profile alpha": [1, 0],
    "profile beta": [0, 1],
    "alpha one": [1, 0],
    "alpha paraphrase": [1, 0],
    filler: [-1, -1],
    close: [0.75, 0.8],
    switch: [0.2, 1],
  };

  it("keeps a paraphrase, filler and close competitor on the running topic, then switches", async () => {
    const { provider, calls } = fakeProvider(vectors);
    const labels = await labelTopicExchanges({
      exchanges: [
        exchange(1, 0, "alpha one"),
        exchange(2, 60_000, "filler"),
        exchange(3, 120_000, "close"),
        exchange(4, 180_000, "alpha paraphrase"),
        exchange(5, 240_000, "switch"),
      ],
      profiles: PROFILES,
      enabled: true,
      provider,
    });
    expect(labels.get(1)).toBe("alpha");
    expect(labels.get(2)).toBe("alpha");
    expect(labels.get(3)).toBe("alpha");
    expect(labels.get(4)).toBe("alpha");
    expect(labels.get(5)).toBe("beta");
    expect(calls).toHaveLength(2);
  });

  it("uses a seed only for a session's first selected turn and respects the one-hour gap", async () => {
    const seeds: Array<[string, number]> = [];
    const { provider } = fakeProvider(vectors);
    const labels = await labelTopicExchanges({
      exchanges: [
        exchange(1, 0, "filler", "a"),
        exchange(2, 10 * 60_000, "filler", "a"),
        exchange(3, TOPIC_GAP_MS + 20 * 60_000, "filler", "a"),
        exchange(4, 0, "filler", "b"),
      ],
      profiles: PROFILES,
      enabled: true,
      provider,
      seedTopic: (sessionId, atTs) => {
        seeds.push([sessionId, atTs]);
        return sessionId === "a" ? "alpha" : "missing-profile";
      },
    });
    expect(labels.get(1)).toBe("alpha");
    expect(labels.get(2)).toBe("alpha");
    expect(labels.get(3)).toBe(GENERAL_TOPIC);
    expect(labels.get(4)).toBe(GENERAL_TOPIC);
    // One lookup per session, at its first selected turn.
    expect(seeds).toEqual([["a", 0], ["b", 0]]);
  });

  it("normalizes declared profile labels and descriptions before matching", async () => {
    const { provider, calls } = fakeProvider({
      "profile alpha": [1, 0],
      "profile beta": [0, 1],
      "alpha one": [1, 0],
    });
    const labels = await labelTopicExchanges({
      exchanges: [exchange(1, 0, "alpha one")],
      profiles: [
        { label: " alpha ", description: " profile alpha " },
        { label: "beta ", description: "profile beta" },
      ],
      enabled: true,
      provider,
    });
    expect(labels.get(1)).toBe("alpha");
    expect(calls[0]).toEqual(["profile alpha", "profile beta"]);
  });

  it("uses stable profile order for equal scores", async () => {
    const { provider } = fakeProvider({
      "profile alpha": [1, 0],
      "profile beta": [1, 0],
      tie: [1, 0],
    });
    const labels = await labelTopicExchanges({
      exchanges: [exchange(1, 0, "tie")],
      profiles: PROFILES,
      enabled: true,
      provider,
    });
    expect(labels.get(1)).toBe("alpha");
  });

  it("assigns general with zero provider calls when disabled or when no text is embeddable", async () => {
    for (const enabled of [false, true]) {
      const { provider, calls } = fakeProvider(vectors);
      const labels = await labelTopicExchanges({
        exchanges: [exchange(1, 0, ""), exchange(2, 1, "[image]")],
        profiles: PROFILES,
        enabled,
        provider,
      });
      expect([...labels.values()]).toEqual([GENERAL_TOPIC, GENERAL_TOPIC]);
      expect(calls).toHaveLength(0);
    }
  });

  it("fails the pass when any profile or exchange vector is missing", async () => {
    const missingProfile = fakeProvider({ "profile alpha": [1, 0], "alpha one": [1, 0] }).provider;
    await expect(labelTopicExchanges({
      exchanges: [exchange(1, 0, "alpha one")],
      profiles: PROFILES,
      enabled: true,
      provider: missingProfile,
    })).rejects.toThrow("missing");

    const missingExchange = fakeProvider({ "profile alpha": [1, 0], "profile beta": [0, 1] }).provider;
    await expect(labelTopicExchanges({
      exchanges: [exchange(1, 0, "unknown")],
      profiles: PROFILES,
      enabled: true,
      provider: missingExchange,
    })).rejects.toThrow("missing");
  });

  it("fails the pass on zero vectors", async () => {
    const { provider } = fakeProvider({ ...vectors, "alpha one": [0, 0] });
    await expect(labelTopicExchanges({
      exchanges: [exchange(1, 0, "alpha one")],
      profiles: PROFILES,
      enabled: true,
      provider,
    })).rejects.toThrow("zero vector");
  });

  it("aborts before requesting when the labeling deadline has expired", async () => {
    const { provider, calls } = fakeProvider(vectors);
    await expect(labelTopicExchanges({
      exchanges: [exchange(1, 0, "alpha one")],
      profiles: PROFILES,
      enabled: true,
      provider,
      deadlineAt: Date.now() - 1,
    })).rejects.toThrow("deadline");
    expect(calls).toHaveLength(0);
  });

  it("exposes the built-in profiles and fixed matching constants", () => {
    const profiles = builtinTopicProfileSource().snapshot();
    expect(profiles.map((profile) => profile.label)).toEqual([
      "coding", "finance", "health", "security", "personal", "memory", "work",
    ]);
    expect(profiles.some((profile) => profile.label === GENERAL_TOPIC)).toBe(false);
    expect(TOPIC_SIMILARITY_FLOOR).toBeGreaterThan(0);
    expect(TOPIC_SWITCH_MARGIN).toBeGreaterThan(0);
    expect(TOPIC_LABELING_DEADLINE_MS).toBeGreaterThan(0);
  });
});

describe("latestEpisodeTopicForSession", () => {
  function dbWithEpisodes(): Database.Database {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE short_term_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      topic TEXT NOT NULL,
      end_ts INTEGER NOT NULL,
      session_ids TEXT NOT NULL
    )`);
    return db;
  }

  it("returns the latest earlier topic for the same owner and session inside the gap", () => {
    const db = dbWithEpisodes();
    try {
      const insert = db.prepare("INSERT INTO short_term_memories (user_id, topic, end_ts, session_ids) VALUES (?, ?, ?, ?)");
      insert.run("owner", "alpha", 1000, JSON.stringify(["s1"]));
      insert.run("owner", "beta", 2000, JSON.stringify(["s1"]));
      insert.run("owner", "alpha", 3000, JSON.stringify(["s2"]));
      expect(latestEpisodeTopicForSession(db, "owner", "s1", 4000, PROFILES)).toBe("beta");
      expect(latestEpisodeTopicForSession(db, "owner", "s1", 4000, [
        { label: " beta ", description: "profile beta" },
      ])).toBe("beta");
      // Different owner, different session, and an expired gap give no seed.
      expect(latestEpisodeTopicForSession(db, "other", "s1", 4000, PROFILES)).toBeNull();
      expect(latestEpisodeTopicForSession(db, "owner", "s3", 4000, PROFILES)).toBeNull();
      expect(latestEpisodeTopicForSession(db, "owner", "s1", 2000 + TOPIC_GAP_MS + 1, PROFILES)).toBeNull();
      // The latest episode's label is not in the current snapshot.
      insert.run("owner", "retired-topic", 5000, JSON.stringify(["s4"]));
      expect(latestEpisodeTopicForSession(db, "owner", "s4", 5001, PROFILES)).toBeNull();
    } finally {
      db.close();
    }
  });
});
