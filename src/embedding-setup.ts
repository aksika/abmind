/**
 * embedding-setup.ts — installer-owned EMBEDDING_ENABLED persistence (#1974).
 *
 * The env schema treats an absent flag as enabled. A fresh install that skips
 * embedding setup must therefore record the disabled state explicitly when no
 * provider was configured. Re-running install over an existing embedding
 * configuration never overwrites it with a guess.
 */

const EMBEDDING_CONFIG_KEYS = [
  "EMBEDDING_PROVIDER",
  "EMBEDDING_MODEL",
  "EMBEDDING_URL",
  "EMBEDDING_API_KEY",
] as const;

function activeSetting(content: string, key: string): RegExpMatchArray | null {
  return content.match(new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, "m"));
}

/**
 * Whether the file already carries an embedding choice or provider config.
 * Commented template lines do not count; an active non-empty value does.
 */
export function hasExplicitEmbeddingConfiguration(content: string): boolean {
  if (activeSetting(content, "EMBEDDING_ENABLED")) return true;
  return EMBEDDING_CONFIG_KEYS.some((key) => {
    const match = activeSetting(content, key);
    return match !== null && match[1]!.trim().length > 0;
  });
}

/** Force the active setting to `enabled`, replacing a commented template line. */
export function applyEmbeddingEnabledSetting(content: string, enabled: boolean): string {
  const line = `EMBEDDING_ENABLED=${enabled ? "true" : "false"}`;
  if (/^#?\s*EMBEDDING_ENABLED=.*/m.test(content)) {
    return content.replace(/^#?\s*EMBEDDING_ENABLED=.*/m, line);
  }
  return `${content.replace(/\s*$/, "")}\n${line}\n`;
}

/**
 * Record the disabled state after setup skipped embeddings. Existing explicit
 * configuration wins: an operator who configured a provider keeps their
 * setting even when local Ollama is unavailable at install time.
 */
export function applyEmbeddingDisabledIfUnconfigured(content: string): string {
  if (hasExplicitEmbeddingConfiguration(content)) return content;
  return applyEmbeddingEnabledSetting(content, false);
}
