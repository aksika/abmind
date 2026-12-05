import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { AbmindClient } from "../../src/abmind-client.js";
import { canonicalDatabaseIdentity } from "../../src/abmind-owner-lease.js";
import { getAbmindEnv } from "../../src/env-schema.js";
import { LocalTransport } from "../../src/local-transport.js";
import { logWarn } from "../../src/mem-logger.js";

/** A committed CLI write remains successful even if the daemon is offline. */
export async function notifyRecallVectorDaemon(memoryDir: string): Promise<void> {
  const client = new AbmindClient(new LocalTransport(getAbmindEnv().localEndpoint));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const databaseId = canonicalDatabaseIdentity(join(memoryDir, "memory.db"));
    const result = await Promise.race([
      client.operator.requestRecallVectors({ databaseId }, randomUUID()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("request timed out")), 2_000);
      }),
    ]);
    if (result.status === "wrong_database") {
      logWarn("personal", "vector upkeep was not scheduled: daemon owns a different memory database");
    } else if (result.status !== "scheduled") {
      logWarn("personal", "vector upkeep was not scheduled; it will retry on the next daemon trigger");
    }
  } catch {
    logWarn("personal", "vector upkeep was not scheduled; it will retry on the next daemon trigger");
  } finally {
    if (timer) clearTimeout(timer);
    try { await client.close(); } catch { /* The committed CLI write is already complete. */ }
  }
}
