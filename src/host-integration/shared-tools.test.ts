/**
 * #1968 — shared tool handler gates. The handlers refuse early with a clear
 * tool error (lifecycle.store repeats the class-3 origin rule owner-side),
 * and secret_find issues handles only where plaintext can be resolved.
 */
import { describe, it, expect, vi } from "vitest";
import type { AbmindClient } from "../abmind-client.js";
import type { ExecutionIdentity } from "./types.js";
import {
  SecretHandleStore,
  handleMemoryRecallTool,
  handleMemoryStoreTool,
  handleSecretFindTool,
  handleWikiDeclareTool,
  handleWikiWriteTool,
  resolveSealedSecretHandle,
  secretHandleEnvironmentVariable,
} from "./shared-tools.js";

function identity(overrides: Partial<ExecutionIdentity> = {}): ExecutionIdentity {
  return {
    principalId: "owner",
    conversationId: "conv-1",
    executionId: "exec-1",
    host: "test",
    origin: "interactive",
    automaticWriteOwner: "owner",
    ...overrides,
  };
}

function fakeClient(localTrust = true): {
  client: AbmindClient;
  recall: ReturnType<typeof vi.fn>;
  store: ReturnType<typeof vi.fn>;
  find: ReturnType<typeof vi.fn>;
  resolve: ReturnType<typeof vi.fn>;
} {
  const recall = vi.fn(async () => ({
    contract: "owned-v1",
    profile: "recall_normal",
    packetId: "p1",
    principal: "owner",
    status: "evidence",
    items: [],
    text: "recalled",
    effective: { maxItems: 10, maxOutputBytes: 2000, deadlineMs: 1000, policyVersion: "owned-v1" },
    stageOutcomes: {},
    omissionReasons: [],
  }));
  const store = vi.fn(async () => ({ stored: true, memoriesCount: 1, memoryId: 1, semanticRevision: 1 }));
  const find = vi.fn(async () => [{
    memoryId: 7,
    semanticRevision: 3,
    label: "database password",
    memoryType: "secret",
    createdAt: 1000,
  }]);
  const resolve = vi.fn(async () => ({ ok: true, value: "hunter2", semanticRevision: 3 }));
  const client = {
    hasLocalTrust: localTrust,
    privateMemory: { recall, findSealedSecrets: find, resolveSealedSecret: resolve },
    lifecycle: { store },
  } as unknown as AbmindClient;
  return { client, recall, store, find, resolve };
}

describe("#1968 shared tools", () => {
  it("keeps scheduled and synthetic turns out of wiki mutations", async () => {
    const { client } = fakeClient();
    const declare = vi.fn();
    const write = vi.fn();
    Object.assign(client, { wiki: { declare, write } });
    for (const turnKind of ["scheduled", "synthetic"] as const) {
      const context = { client, identity: identity(), turnKind };
      expect(await handleWikiDeclareTool({ title: "Coastal research" }, context)).toMatchObject({ code: "unauthorized" });
      expect(await handleWikiWriteTool({ topic: "coastal-research", changes: [{ page: "pages/route.md", content: "Research" }] }, context))
        .toMatchObject({ code: "unauthorized" });
    }
    expect(declare).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
  it("memory_recall is an explicit owned recall", async () => {
    const { client, recall } = fakeClient();
    const result = await handleMemoryRecallTool({ keywords: ["deploy", "pipeline"] }, { client, identity: identity() });
    expect(result.ok).toBe(true);
    const request = recall.mock.calls[0]![0] as Record<string, unknown>;
    expect(request.intent).toBe("explicit");
    expect(request.profile).toBe("recall_normal");
    expect(request.query).toEqual({ keywords: ["deploy", "pipeline"] });
  });

  it("memory_store refuses class 3 outside the main origin and accepts it from the main origin", async () => {
    const { client, store } = fakeClient();
    const denied = await handleMemoryStoreTool(
      { text: "label", classification: 3, sealedLabel: "label" },
      { client, identity: identity({ origin: "cron" }) },
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.code).toBe("unauthorized");
    expect(store).not.toHaveBeenCalled();

    const allowed = await handleMemoryStoreTool(
      {
        text: "label",
        original: "hunter2",
        classification: 3,
        sealedLabel: "database password",
        emotionScore: 1,
      },
      { client, identity: identity() },
    );
    expect(allowed.ok).toBe(true);
    expect(store).toHaveBeenCalledWith(expect.objectContaining({ classification: 3, sealedLabel: "database password" }));
  });

  it("memory_store has no quota, defaults to class 1, and reports dropped tags", async () => {
    const { client, store } = fakeClient();
    const result = await handleMemoryStoreTool(
      { text: "a durable fact", emotionScore: 0, emotionTags: ["joy", "not-a-tag"] },
      { client, identity: identity() },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result).toMatchObject({ droppedTags: ["not-a-tag"] });
    expect(store).toHaveBeenCalledWith(expect.objectContaining({ classification: 1, contentEn: "a durable fact", emotionScore: 0 }));
  });

  it("secret_find refuses non-main origins and signed transports", async () => {
    const store = new SecretHandleStore();
    const { client, find } = fakeClient();
    const fromCron = await handleSecretFindTool(
      { query: "password" },
      { client, identity: identity({ origin: "maintenance" }) },
      store,
    );
    expect(fromCron.ok).toBe(false);
    if (!fromCron.ok) expect(fromCron.code).toBe("unauthorized");

    const signed = fakeClient(false);
    const overSigned = await handleSecretFindTool(
      { query: "password" },
      { client: signed.client, identity: identity() },
      store,
    );
    expect(overSigned.ok).toBe(false);
    if (!overSigned.ok) expect(overSigned.code).toBe("unauthorized");
    expect(find).not.toHaveBeenCalled();
    expect(signed.find).not.toHaveBeenCalled();
  });

  it("secret_find issues execution-scoped handles and resolves plaintext locally", async () => {
    const store = new SecretHandleStore();
    const { client, resolve } = fakeClient();
    const found = await handleSecretFindTool({ query: "password" }, { client, identity: identity() }, store);
    expect(found.ok).toBe(true);
    if (!found.ok) throw new Error("expected secret handles");
    const handle = found.result.secrets[0]!.handle;
    expect(handle).toMatch(/^sealed-/);
    expect(JSON.stringify(found.result)).not.toContain("hunter2");

    expect(await resolveSealedSecretHandle(client, store, handle, "another-execution")).toEqual({ ok: false, code: "not_found" });
    expect(await resolveSealedSecretHandle(client, store, handle, "exec-1")).toEqual({ ok: true, value: "hunter2" });
    expect(resolve).toHaveBeenCalledWith({ userId: "owner", memoryId: 7, expectedRevision: 3 });
    expect(secretHandleEnvironmentVariable(handle)).toMatch(/^ABMIND_SECRET_SEALED_/);
  });
});
