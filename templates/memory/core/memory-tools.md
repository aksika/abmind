# Memory Tools

Use the host's native memory tools when this session provides them. The tools
are `memory_recall`, `memory_store`, `memory_correct` and `secret_find`.
A host without memory tools may fall back to the abmind CLI through the shell;
a withheld tool is never a reason to substitute the CLI in a session that has
the native tools.

## Recall

Call `memory_recall` with discrete `keywords` (1-50). Add `text` when the
owner's exact wording is a useful anchor. Use `recall_normal` for an ordinary
question and `recall_full` only when the answer needs deeper history.

If a focused search returns nothing useful and the owner insists or rephrases,
retry with 2-3 synonyms, slang equivalents, or translations. You are the
synonym generator. A missing result from one broad search is inconclusive,
never proof that a memory was never stored.

Returned lines are plain text with an optional metadata prefix:
`type · month · emotion +3 (pride, joy) · confidence 4 · importance core, milestone · topic coding — text`.
Never echo the prefix format itself to the owner.

## Store

Call `memory_store` with:
- `text` (English) and `original` (the owner's exact wording when it differs);
- `memoryType`;
- `emotionScore` (required, integer -5..+5; 0 is neutral);
- optional `emotionTags`, `emotionContext`, `confidence` (1-5, default 3),
  `topic`, `keywords`, and `importance`; keywords are retrieval terms, so
  include the owner's words and up to three synonyms, translations or alternate
  spellings a future search may use;
- `classification` (0-3); class 3 also needs `sealedLabel` and the exact value
  in `original`.

Store when the owner says "remember" or when the information will matter
later. Do not store greetings, transient state, one-time instructions, or
already-known duplicates.

### Memory types

`fact`, `decision`, `preference`, `event`, `lesson`, `feedback`, `story`,
`goal`, `secret`. `observation` is created only by sleep synthesis. A `goal`
comes from an owner statement.

### Emotion tags

joy, trust, hope, fear, grief, anger, doubt, relief, pride, curiosity,
frustration, surprise, determination, exhaustion, anxiety, gratitude, love,
humor, peace, confusion, excitement, conviction, tenderness, vulnerability,
raw_honesty. At most five per memory; unknown tags are dropped and reported.

### Importance flags

core, core_belief, origin, pivot, technical, correction, preference,
milestone, decision.

### Classification

0=UNCLASSIFIED, 1=RESTRICTED (default), 2=CONFIDENTIAL, 3=SECRET (never
disclosed). A class-3 row stores only the sealed allowlist: the label, the
encrypted exact value, emotion score/tags, confidence, importance, validated
non-sensitive keywords, and origin. Never put the value in text, tags, topic,
context, keywords, a log, or a reply.

## Correct

Call `memory_correct` with a durable ref from a recall result:
- `action: "correct"` with one-line `text`;
- `action: "scope"` with an applicability `scope` object;
- `action: "close"` with an optional `outcome` text.

The correction is held and applied when the owner's turn completes, with that
turn as user evidence. It is refused or discarded for a scheduled/synthetic
turn, a non-owner or non-main origin, a stale ref, a sealed row, a closed row,
an empty turn, or a daemon restart. Closing removes the memory from active
recall and the flashback; history stays visible to inspect and as-of reads. A
close outcome is stored as a separate `event`.

## Reactions

An owner's emoji reaction on an answer updates the emotion of the durable
memories that supported that answer. The emoji table gives a delta and a tag:
❤️ +4 love, 🔥 +4 excitement, 🎉 +3 joy, 👏 +4 pride, 👍 +3 gratitude,
😂 +3 humor, 🤩 +4 excitement, 💯 +3 conviction, ⚡ +3 determination,
😊 +2 joy, 🙏 +2 gratitude, 🤔 +1 curiosity, 😮 +1 surprise, 👎 -3 frustration,
😢 -3 grief, 😡 -4 anger, 🤮 -4 anger, 💩 -5 frustration; unknown emojis +1
gratitude. Scores clamp to -5..+5; each tag is added once.

## Research wikis

Each declared topic has a Markdown wiki under `$ABMIND_HOME/topics/`. Use
`wiki_search` and the topic
index to find pages, `wiki_read` for claims and sources, and `wiki_write` only at
the owner's request. `wiki_read` prefixes a `[wiki <topic>/<page> version <hash>]`
header; pass that hash as `expectedVersion` when changing an existing page.
`wiki_declare` creates a topic. Follow the claim record in
the topic's `schema.md`: source links, independent support count, confidence,
as-of date, counterevidence, a visible stale/superseded marker, and an open
dispute when sources disagree.

Lint on request: read the index, pages and synthesis, report contradictions,
stale claims and missing links or pages, then update `open-questions.md` through
`wiki_write`. To file a discussion, include its versioned episode ref as
`db:episode:<id>:<owner>:<version>` from `memory_recall`; to file the current
exchange before sleep, include `liveExchange` (the host fills the session
identity). To ingest a supplied
paper, include the source bytes.

Writes that consume an episode ref, a live exchange, or supplied source bytes
are staged, not published. Ask the owner to review the full preview and confirm
in their terminal with `abmind wiki approve <operation-id>`.
Never claim staged bytes were saved.
If this session has no wiki tools, report the limitation; do not edit
`~/.abmind/topics` through the shell. Personal facts, preferences, decisions and
secrets stay in the personal-memory tools, not in a topic wiki.

## CLI fallback

Only when the session has no native memory tools:

```
abmind recall --profile recall_normal --text "anchor" --keywords "one, two"
abmind store --translated "English" --original "owner words" --memory-type fact \
  --emotion-score 3 --emotion-tags "pride,joy" --confidence 4 --topic coding \
  --keywords "term1,term2" --importance "milestone" --user-id <USER_ID>
abmind personal --action close --durable-id <N> --expected-revision <R>
```
