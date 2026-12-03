import { describe, expect, it } from "vitest";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { extractTextContent } from "./text.js";

function content(...blocks: ContentBlock[]): ContentBlock[] {
  return blocks;
}

describe("extractTextContent", () => {
  it("joins only text blocks in content order", () => {
    expect(extractTextContent(content(
      { type: "text", text: "hello" },
      { type: "image" } as unknown as ContentBlock,
      { type: "text", text: " world" },
    ))).toBe("hello world");
  });

  it("trims and omits empty text when asked", () => {
    expect(extractTextContent(content(
      { type: "text", text: "  hello  " },
      { type: "text", text: "   " },
      { type: "text", text: " world " },
    ), { trim: true, separator: " | " })).toBe("hello | world");
  });

  it("returns an empty string when no text is present", () => {
    expect(extractTextContent(content(
      { type: "image" } as unknown as ContentBlock,
    ))).toBe("");
  });
});
