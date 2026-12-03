/**
 * Text extraction shared by the dsh seams. dsh 0.2.3 exports
 * `extractTextContent` from `@deepseek-ai/dsh-llm/message`; dsh 0.2.2 does
 * not, so the bundle carries the same small helper to stay compatible with
 * both host versions.
 */

import type { ContentBlock } from "@deepseek-ai/dsh-llm";

/** Join only text blocks in content order; non-text blocks contribute nothing. */
export function extractTextContent(
  content: readonly ContentBlock[],
  options?: { separator?: string; trim?: boolean },
): string {
  let texts = content.filter(block => block.type === "text").map(block => block.text);
  if (options?.trim === true) texts = texts.map(text => text.trim()).filter(Boolean);
  return texts.join(options?.separator ?? "");
}
