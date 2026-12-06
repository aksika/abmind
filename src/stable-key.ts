import { createHash } from "node:crypto";

/**
 * Length-prefixed SHA-256 key material. The encoding is unambiguous, so
 * `["ab", "c"]` and `["a", "bc"]` never collide; the digest is stable across
 * processes and carries no timestamps. Used for hook sidecar filenames and
 * lifecycle idempotency keys (#1981).
 */
export function stableKeyDigest(parts: readonly string[], hexChars = 64): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(String(Buffer.byteLength(part, "utf-8")));
    hash.update(":");
    hash.update(part);
  }
  return hash.digest("hex").slice(0, Math.max(1, Math.min(hexChars, 64)));
}
