import { describe, expect, it } from "vitest";
import { extractTextContent } from "@deepseek-ai/dsh-llm/message";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { SessionContextBlocks } from "abmind";
import { memoryProjectionDefinition } from "./projection.js";
import type { MemoryProjectionState } from "./projection.js";
import { placedVersion, recallCapacity, recallMessage, refreshMessage, startMessage } from "./placement.js";

function event(type: string, data: unknown): SessionEvent {
  return { type, seq: 1, time: 1, data } as unknown as SessionEvent;
}

function fold(events: SessionEvent[]): MemoryProjectionState {
  let state = memoryProjectionDefinition.init({} as never, 0 as never);
  for (const next of events) state = memoryProjectionDefinition.apply(state, next);
  return state;
}

const blocks: SessionContextBlocks = {
  persona: "soul",
  profile: "profile text",
  notes: "",
  coreFacts: "facts text",
  recall: "history text",
  wakeUp: "wake text",
  version: "4",
};

describe("memory projection", () => {
  it("holds the start blocks until a successful compaction and keeps the newest owner version", () => {
    const start = event("user/message", startMessage(blocks));
    expect(fold([start])).toEqual({ startBlocksInContext: true, ownerVersion: "4" });
    expect(fold([start, event("compaction/end", { compactionId: "c", turn: 1, error: "failed" })]).startBlocksInContext).toBe(true);
    expect(fold([start, event("compaction/end", { compactionId: "c", turn: 1 })])).toEqual({ startBlocksInContext: false, ownerVersion: "4" });
    const refresh = event("user/message", refreshMessage({ profile: "new profile", notes: "", coreFacts: "", version: "9" }));
    expect(fold([start, refresh]).ownerVersion).toBe("9");
    expect(fold([start, refresh, event("user/message", recallMessage("recall"))]).ownerVersion).toBe("9");
  });
});

describe("placement", () => {
  it("wraps owner text verbatim, omits empty blocks and keeps the persona out", () => {
    const text = extractTextContent(startMessage(blocks)!.content);
    for (const part of ["profile text", "facts text", "history text", "wake text"]) expect(text).toContain(part);
    expect(text).not.toContain("soul");
    expect(placedVersion(startMessage(blocks)!)).toBe("4");
    expect(placedVersion(recallMessage("x")!)).toBeUndefined();
    expect(extractTextContent(recallMessage("  owner\ttext  ")!.content)).toContain("  owner\ttext  ");
  });

  it("places nothing for empty text", () => {
    expect(recallMessage("  ")).toBeNull();
    expect(refreshMessage({ profile: "", notes: " ", coreFacts: "", version: "2" })).toBeNull();
    expect(startMessage({ ...blocks, profile: "", coreFacts: "", recall: "", wakeUp: "" })).toBeNull();
  });

  it("asks for recall within the fast bound less its own wrapper", () => {
    const { maxOutputBytes } = recallCapacity();
    expect(maxOutputBytes).toBeGreaterThan(1_900);
    expect(maxOutputBytes).toBeLessThan(2_000);
  });
});
