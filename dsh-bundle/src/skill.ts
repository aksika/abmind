/**
 * The abmind skill: the model-facing description of what memory can do and
 * when to call the explicit tools. Registered per owner session, so sessions
 * without the memory tools never see it.
 */

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-skill";

const CONTENT = `# abmind memory

The owner's long-term memory is available through these model tools:

- \`memory_recall\` searches deliberately. Ask with the owner's own words. Use
  \`recall_normal\` for an ordinary question and \`recall_full\` only when the
  answer needs deeper history. Automatic recall happens before each owner
  message; a \`[MEMORY CONTEXT]\` packet is background, not a request.
- \`memory_store\` keeps one durable fact, decision, preference, event, lesson,
  feedback item, story, or sealed secret. There is no quota. Prefer the
  owner's original wording in \`original\`.
- \`secret_find\` returns opaque handles for sealed secrets. Pass a handle as an
  \`ABMIND_SECRET_*\` value in \`secret_env\` to \`secret_exec\` in the same turn;
  never paste a plaintext secret into a command or a reply.

Operator commands (no model turn): \`/memory\`, \`/memory facts\`,
\`/memory questions [dismiss <id>]\`, \`/memory recall <query>\`,
\`/memory store <text>\`, \`/sleep [status|now|resume]\`.

Sleep maintenance runs on its own schedule. Do not start it to refresh
context; the next turn after a completed run receives a refresh.
`;

export function registerMemorySkill(agentCtx: Context): void {
  // The agent's context does not inject `skills`; `get` reads it without the
  // inject requirement and still registers in that agent's own scope.
  agentCtx.get("skills")?.register({
    name: "abmind-memory",
    description: "Use the owner's abmind long-term memory: deliberate recall, durable stores, and sealed secrets.",
    whenToUse: "When the owner asks what was remembered, asks you to remember something, or a stored credential is needed for a command.",
    content: CONTENT,
    source: "bundled",
  });
}
