# Memory Tools

Prefer the host's native memory tools when they exist (`memory_recall`,
`memory_store`). On hosts without them, run the abmind CLI through the shell
(`bash`, `execute_bash`, or equivalent).

## Recall (search memories)

Native: call `memory_recall` with the owner's own words. Use `recall_normal`
for an ordinary question and `recall_full` only when the answer needs deeper
history.

CLI:

```
abmind recall --profile recall_normal --text "explicit anchor" --keywords "keyword1, keyword2"
```

Returns the owner packet: status, owner-rendered text, and source-safe refs.
Use when the user asks about past conversations, stored facts, or you need
context. Fast (`recall_fast` with `--raw-turn`) is for automatic context only;
deliberate searches use `recall_normal` (or `recall_full` for breadth).

**If recall returns 0 useful results and the user insists or rephrases:** retry
with 2-3 synonyms, slang equivalents, or translations in `--text`/`--keywords`.
Example: "vasutas vicc" → retry with `--text "railway switchman train joke"`.
You ARE the synonym generator — expand the term yourself.

## Store (save a memory)

Native: call `memory_store` with `text`, `original` when the owner's wording
differs, and a `memoryType`.

CLI:

```
abmind store --translated "English content" --original "user's actual words" --memory-type fact --emotion-score 3 --emotion-tags "pride,satisfaction" --user-id <USER_ID>
```

Ordinary CLI stores require `--translated`, `--original`, `--memory-type`,
`--emotion-score`, and `--user-id`.

CLI memory types: `fact`, `decision`, `preference`, `event`. For a class-3
sealed secret, use `--classification 3 --sealed-label "<label>"` with
`--memory-type secret`, and put the secret value in `--original`, never in
`--translated`. Native `memory_store` tools may also accept `lesson`,
`feedback`, `story`, and `secret`; follow the tool schema.

`--emotion-score` is an integer from -5 (strongly negative) to +5 (strongly
positive); 0 is neutral. `--emotion-tags` is optional, comma-separated, and
describes the emotional tone: joy, trust, hope, fear, grief, anger, doubt,
relief, pride, curiosity, frustration, surprise, determination, exhaustion,
anxiety, gratitude, love, humor, peace, confusion, excitement, conviction,
tenderness.

## Correct (fix durable knowledge)

Direct memory edits are retired. Correct a durable through the owner
correction path:

```
abmind personal --action correct --durable-id <N> --expected-revision <R> [--content "<text>"] [--authority <class>] [--authority-basis "<why>"] --evidence-message-ids <a,b>
```

**CRITICAL:**
- `--original` = user's ACTUAL words in whatever language they used. Verbatim. If user spoke English, original is English.
- `--translated` = English search-optimized version. Not a word-for-word translation — include key facts, relevant keywords, and context that make this memory findable via search. This is the primary recall index. Write for searchability, not readability. Expand terse originals into self-contained English statements.
  - Stories: include the moral or lesson, not just the plot.
  - Jokes: explain what makes it funny (wordplay, cultural reference, setup/subversion).
  - Language jokes/puns: explain the mechanism in the source language so your future self can retell it. E.g. "plays on Hungarian 'X' sounding like 'Y' which means Z."

## Classification (0-3)
0=UNCLASSIFIED, 1=RESTRICTED (default), 2=CONFIDENTIAL, 3=SECRET (never disclosed).

## Trust (0-3)
3=owner, 2=self, 1=peer (read-only), 0=untrusted (report-only).

## When to store
Store when user says "remember" or info is important. Don't store greetings/small talk.

## Learning Signals — what to store and how

| Signal | Examples | Store as |
|--------|----------|----------|
| Correction | "No that's wrong", "I told you before", "Stop doing X", "Why do you keep..." | type=lesson, confidence=4. Contradicts prior → store it, the old one expires automatically. |
| Preference | "I like when you...", "Always do X", "Never do Y", "My style is..." | type=preference, confidence=3 |
| Explicit rule | "Remember that I always...", "For [project] use..." | type=fact, confidence=4 |
| Repeated praise | Same approach praised 3+ times | type=lesson, note what worked |

## Don't store

- One-time instructions — "do X now", "run this command", "fix this line"
- Context-specific — "in this file", "for this PR", "just this once"
- Hypotheticals — "what if...", "could you try..."
- Transient state — file contents, errors, build output, log snippets
- Already known — check recall before storing duplicates

Rule: "will this matter in a week?" No → don't store.

## ABM-L Format
Memory injection uses compact ABM-L format: `[TYPE+FLAGS|topic|emotion|confidence|date] content`
Types: F=fact D=decision P=preference E=event L=lesson. Flags: T=technical C=correction V=pivot O=origin M=milestone.

**NEVER include ABM-L tags, brackets, or metadata prefixes in your responses.** The format is internal context for YOU — never echo it to the user.
