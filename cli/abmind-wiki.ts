#!/usr/bin/env node
/**
 * abmind wiki — owner CLI for #1972 topic wikis.
 *
 * This is the trusted approval surface for staged conversation-derived and
 * source-ingestion writes. It is deliberately separate from the model tools;
 * approval requires an interactive terminal and the owner_cli origin.
 */

import { createInterface } from "node:readline/promises";
import { runCliRaw } from "../src/cli-runner-raw.js";
import type { FlagSpec } from "../src/cli-flags.js";
import { AbmindClient } from "../src/abmind-client.js";
import { getAbmindEnv } from "../src/env-schema.js";
import { LocalTransport } from "../src/local-transport.js";
import { requirePrimaryUserId } from "../src/user-utils.js";
import type { WikiIdentity } from "../src/wiki/types.js";

const FLAGS: readonly FlagSpec[] = [
  { name: "profile", type: "string" },
  { name: "json", type: "boolean" },
];

function ownerIdentity(principal: string): WikiIdentity {
  return { principal, origin: "owner_cli" };
}

function client(): AbmindClient {
  return new AbmindClient(new LocalTransport(getAbmindEnv().localEndpoint));
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function confirm(promptText: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.error("wiki approval requires an interactive terminal; run it from the owner shell");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(promptText)).trim();
    return answer === "approve";
  } finally {
    rl.close();
  }
}

await runCliRaw(import.meta.url, {
  name: "abmind-wiki",
  help: `Usage:
  abmind wiki pending
  abmind wiki show <operation-id>
  abmind wiki approve <operation-id>
  abmind wiki reject <operation-id>
  abmind wiki declare "<title>" [--profile "<english profile>"]
  abmind wiki read <topic> [page]

Topic wikis live under $ABMIND_HOME/topics. Agent writes that consume an
episode, a live exchange or supplied source bytes are staged; show then approve
publishes the exact reviewed bytes. Approval requires an interactive terminal.`,
  flags: FLAGS,
  handler: async ({ args }) => {
    const argv = process.argv.slice(2);
    const verb = argv[0] ?? "pending";
    const flagAt = argv.findIndex((token) => token.startsWith("--"));
    const rest = flagAt === -1 ? argv.slice(1) : argv.slice(1, flagAt);
    const owner = requirePrimaryUserId();
    const identity = ownerIdentity(owner);
    const api = client();
      if (verb === "pending") {
        print(await api.wiki.pending({ identity }));
        return;
      }
      if (verb === "show") {
        const operationId = rest[0];
        if (!operationId) throw new Error("show requires an operation id");
        const result = await api.wiki.pending({ identity, operationId });
        const operation = result.operations[0];
        if (!operation) throw new Error("operation not found");
        console.log(operation.preview);
        return;
      }
      if (verb === "approve" || verb === "reject") {
        const operationId = rest[0];
        if (!operationId) throw new Error(`${verb} requires an operation id`);
        if (verb === "approve" && !(await confirm("Type approve to publish these exact bytes: "))) {
          console.error("approval cancelled");
          process.exitCode = 1;
          return;
        }
        if (verb === "reject" && !(await confirm("Type reject to discard these staged bytes: "))) {
          console.error("rejection cancelled");
          process.exitCode = 1;
          return;
        }
        const result = await api.wiki.approve({ identity, operationId, approve: verb === "approve" }, `wiki-${verb}-${operationId}`);
        print(result);
        return;
      }
      if (verb === "declare") {
        const title = rest.join(" ").trim();
        if (!title) throw new Error("declare requires a topic title");
        const profile = typeof args["profile"] === "string" ? args["profile"] : undefined;
        print(await api.wiki.declare({ identity, title, ...(profile !== undefined ? { profile } : {}) }));
        return;
      }
      if (verb === "read") {
        const topic = rest[0];
        const page = rest[1];
        if (!topic) throw new Error("read requires a topic");
        const result = await api.wiki.read({ identity, topic, ...(page !== undefined ? { page } : {}) });
        console.log(result.content);
        return;
      }
      throw new Error(`unknown wiki command: ${verb}`);
  },
});
