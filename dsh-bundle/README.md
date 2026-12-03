# abmind — DeepSeek Harness memory bundle

An in-process dsh bundle that gives dsh sessions the owner's abmind memory:
persona, session-start context, per-turn recall, turn capture, the memory
tools, sealed secrets, and sleep maintenance. The bundle only maps dsh seams to
abmind's universal host entry points; all memory behavior stays in the abmind
daemon. dsh is single-user: the bundle acts for one configured principal.

## Install

Requires a running abmind daemon on the same host (or a client profile, see
below) and dsh `>=0.2.2-rc.5`. dsh `0.2.3-alpha.3` is the primary target;
`0.2.2-rc.5` is supported for the desktop app. Newer dsh versions are allowed
rather than capped; rerun the bundle checks when the host API changes. The
bundle creates its maintenance session with the `subagent` origin on both host
versions; 0.2.2 has no `side` origin. It remains hidden from the Web UI session
tree; the bundle uses Host APIs rather than dsh's subagent routing.

```bash
abmind install-host dsh --profile web            # dsh plugin --profile web add abmind-dsh
abmind install-host dsh --profile web --bundle /path/to/dsh-bundle
abmind install-host dsh --profile web --uninstall
```

For the desktop app, quit it fully and use its bundled CLI, which is the dsh
version the app runs and can manage the app-owned `desktop` profile:

```bash
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add /path/to/abmind-dsh-0.3.5-alpha.0.tgz
```

The npm-installed `dsh` cannot manage the desktop profile. The app profile also
needs the matching `abmind` client package; install its tarball the same way
before the bundle.

The daemon must allow the principal's automatic lifecycle writes. Add the
principal to `~/.abmind/config/.env.memory` and restart the daemon, because the
managed service reads that file:

```bash
ABMIND_LIFECYCLE_WRITE_OWNERS=<principal>
abmind restart
```

## Configure

The bundle's patch reads `ABMIND_USER_ID` (required) and, for sleep,
`ABMIND_DSH_MAINTENANCE_PROVIDER` and `ABMIND_DSH_MAINTENANCE_MODEL`. Any
setting can also be set in the profile's `cordis.patch.yml` under the
`abmind-memory` entry:

| Setting | Default | Meaning |
|---|---|---|
| `principalId` | `ABMIND_USER_ID` | The abmind principal this dsh acts for |
| `maintenanceProvider`, `maintenanceModel` | unset | Model for sleep maintenance; without both, sleep is not served |
| `clientProfile` | unset (local socket) | A `client-profiles.json` profile over a signed WSS transport |
| `purpose`, `purposeByPreset`, `purposeByWorkspace` | per session class | Override the session purpose (`conversation` or `work`) |
| `memoryDir` | abmind's `loadMemoryConfig()` | The daemon's memory directory, when it runs with its own `ABMIND_HOME` |
| `rpcTimeoutMs` | `10000` | Bound for one abmind call |
| `sessionContextMaxChars` | `60000` | Session-start budget handed to abmind |

## What each session gets

| Session | Start blocks and recall | Capture | Tools |
|---|---|---|---|
| Workspace (Web UI, TUI, headless), purpose `work` | yes | yes | `memory_recall`, `memory_store`, `secret_find`, `secret_exec` |
| IM `conversation:` session bound only to direct chats, purpose `conversation` | yes | yes | same |
| IM group or topic chat, or the shared IM dispatcher | no | no | none |
| Subagent, IM task or one-shot | no | no | `memory_recall` |
| Schedule-sourced turn in an owner session | recall only (no Dreamy question) | no | same as the session; class-3 stores and `secret_find` are refused |

- The persona goes into a system-prompt section; the other start blocks enter
  as one message at the session's first step, and again after a compaction or
  once a daemon that was down is back. A resumed session still holding them in
  its transcript gets nothing new.
- Recall and the post-sleep refresh enter right before the owner's message.
  Owner text is passed verbatim; runtime context and reminders never are.
- Capture runs once per turn at `turn/end`, with the turn's owner text and
  visible assistant text. Tool output, reasoning and the bundle's own messages
  are never captured.
- `secret_exec` runs a bash command under the session's standing sandbox
  policy with sealed values only in its environment; every tool result is
  scrubbed of resolved values. Over a remote connection `secret_find` refuses
  and `secret_exec` is not offered.

## Commands

`/memory` (status, with the MEMORY_TEST banner), `/memory facts`,
`/memory questions [dismiss <id>]`, `/memory recall <query>`,
`/memory store <text>`, and `/sleep [status|now|resume]`. They run without a
model turn, and only in owner sessions.

## Sleep

abmind decides when to run. While dsh runs on the daemon's host with a
maintenance model, the bundle holds the standing sleep lease and runs each
completion as one turn of a hidden maintenance session (`side` origin): its
working directory is abmind's `daily/` folder, the sandbox is
`workspace-write`, approvals are refused without a prompt, proposal-only steps
see only `memory_recall`, and other steps add `memory_store` and the file
tools. When a run ends, its report is placed in the most recently active
workspace session without waking it; the next turn of an open session gets the
refreshed profile, notes and core facts once.

## Develop

```bash
npm ci && npm run build && npm test     # unit tests
npm run test:e2e                         # headless dsh + real daemon; build the abmind root first
```

The E2E (`tests/e2e/`) runs headless dsh with this bundle against a real
abmind daemon on a scratch home; the model is the only fixture
(`tests/fixtures/scripted-llm.mjs`). Re-pin `engines.dsh` and rerun it on every
dsh prerelease bump.
