#!/usr/bin/env node
/**
 * abmind-tools — language-neutral export of the canonical memory tool
 * definitions (#1980). Non-TypeScript hosts consume `abmind tools --json`.
 */

import { SHARED_TOOL_DEFINITIONS } from "../src/host-integration/shared-tools.js";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: abmind tools --json\n\nPrint the canonical memory tool definitions as JSON.");
  process.exit(0);
}
if (!args.includes("--json")) {
  console.error("Usage: abmind tools --json");
  process.exit(2);
}

const payload = {
  version: 1,
  tools: SHARED_TOOL_DEFINITIONS.map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
  })),
};
console.log(JSON.stringify(payload, null, 2));
