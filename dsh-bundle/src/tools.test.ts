import { describe, expect, it } from "vitest";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import { scrubListener, SecretScrubber } from "./tools.js";

const SECRET = "s3cr3t-value";
const MASK = "[abmind sealed secret]";

function scrubber(...values: string[]): SecretScrubber {
  const instance = new SecretScrubber();
  for (const value of values) instance.add(value);
  return instance;
}

function result(text: string): ToolExecutionResult {
  return { isError: false, value: text, content: [{ type: "text", text }] };
}

async function scrub(instance: SecretScrubber, downstream: PostToolDecision, text = `token=${SECRET}`): Promise<PostToolDecision> {
  return scrubListener(instance)({} as ToolExecution, result(text), () => Promise.resolve(downstream));
}

describe("secret scrubber", () => {
  it("replaces every resolved value in text blocks and leaves other blocks alone", () => {
    const instance = scrubber(SECRET);
    expect(instance.scrub(`a ${SECRET} b ${SECRET}`)).toBe(`a ${MASK} b ${MASK}`);
    const image = { type: "image", attachment: {} } as never;
    expect(instance.scrubContent([{ type: "text", text: SECRET }, image])).toEqual([{ type: "text", text: MASK }, image]);
    expect(scrubber("ab").scrub("ab")).toBe("ab");
  });
});

describe("tool result scrub", () => {
  it("scrubs the accepted content, block feedback and added contexts of any tool", async () => {
    const instance = scrubber(SECRET);
    expect(await scrub(instance, { kind: "accept" })).toEqual({ kind: "accept", content: [{ type: "text", text: `token=${MASK}` }] });
    const context = createUserMessage({ content: [{ type: "text", text: SECRET }], source: { kind: "user" } });
    const blocked = await scrub(instance, { kind: "block", feedback: [{ type: "text", text: SECRET }], additionalContexts: [context] });
    expect(blocked).toMatchObject({ kind: "block", feedback: [{ type: "text", text: MASK }] });
    expect(blocked.additionalContexts?.[0]?.content).toEqual([{ type: "text", text: MASK }]);
  });

  it("passes decisions through untouched while no secret was resolved", async () => {
    const decision: PostToolDecision = { kind: "accept", value: "replacement" };
    expect(await scrub(scrubber(), decision)).toBe(decision);
    expect(await scrub(scrubber(SECRET), decision)).toEqual(decision);
  });
});
