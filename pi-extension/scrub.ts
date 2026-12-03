/**
 * Confidential-literal scrub and message text helpers for the Pi extension.
 *
 * After a class-3 memory_store, the stored literal never reaches a later
 * provider request in that session. Handlers replace string values in the
 * message graph; the model sees only the placeholder.
 */

export const CONFIDENTIAL_PLACEHOLDER = "[abmind confidential literal]";
/** Values shorter than this are not scrubbed: they would rewrite ordinary text. */
const SCRUB_MIN_LENGTH = 4;
const SCRUB_MAX_VALUES = 64;

export class ConfidentialScrubber {
  private readonly values = new Set<string>();

  add(value: string | undefined): void {
    if (value === undefined || value.length < SCRUB_MIN_LENGTH) return;
    this.values.add(value);
    while (this.values.size > SCRUB_MAX_VALUES) {
      const oldest = this.values.values().next();
      if (oldest.done) break;
      this.values.delete(oldest.value);
    }
  }

  get empty(): boolean {
    return this.values.size === 0;
  }

  scrubText(text: string): string {
    let result = text;
    for (const value of this.values) result = result.split(value).join(CONFIDENTIAL_PLACEHOLDER);
    return result;
  }

  /** Scrub every string in a message graph, preserving its shape. */
  scrubMessages(messages: readonly unknown[]): unknown[] {
    return scrubValue(messages, this) as unknown[];
  }
}

function scrubValue(value: unknown, scrubber: ConfidentialScrubber): unknown {
  if (typeof value === "string") return scrubber.scrubText(value);
  if (Array.isArray(value)) return value.map(entry => scrubValue(entry, scrubber));
  if (value === null || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) result[key] = scrubValue(entry, scrubber);
  return result;
}

/** Visible assistant text: text blocks only, joined verbatim. */
export function messageText(message: unknown): string {
  const content: unknown = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => (
      typeof block === "object"
      && block !== null
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string"
    ))
    .map(block => block.text)
    .join("");
}
