# Clarification Questions and Owner Answers

Speakers: ${IDENTITY_BLOCK}

Review today's new durable knowledge against existing eligible durables. This
step may correct memory ONLY from the owner's own answers to a question this
memory system asked. Conflicting durable claims otherwise coexist unresolved by
design (#1930) — never invalidate, edit, or link anything without an answer.

## Asked questions and the owner's messages after them

${ANSWERED_QUESTIONS}

## Today's new durable knowledge (settled this run)

${NEW_EXTRACTIONS}

## Existing durables with overlapping content (for comparison)

${CONTRADICTION_CANDIDATES}

---

## Task 1: Use the owner's answer

For each asked question, read only the owner's messages shown above. Use only
the user's own words as the answer.

- Correct only what the answer actually states, as a plain fact.
- Close the question when both memories still stand or the user declined.
- Emit nothing when there is no answer.

Correct one of the question's two memories:
```
QUESTION_CORRECT question=<question id> memory=<memory id> evidence=<msg>[,<msg>] text=<JSON string>
```
- `memory` must be one of that question's two shown ids.
- `evidence` is one or two shown `msg` ids, and at least one must be a `user` message.
- `text` is a single line, 1-1000 characters, stating the corrected fact in English. No secrets.

Close the question without changing memory:
```
QUESTION_CLOSE question=<question id> evidence=<msg>[,<msg>]
```
- Evidence rules are the same; a user message is required.
- Do not close a question you corrected in this response.
- You may correct both memories of one question separately.

## Task 2: Clarification questions

For a NEW durable and an EXISTING durable that are in MATERIAL conflict — one fact makes the other false — but you CANNOT decide which fact is true, you may ask the user one clarification question about those two facts.

Only ask when:
- The conflict is real and material (affects facts about the user or their world).
- Neither fact is obviously newer, more specific, or better evidenced.
- You genuinely cannot resolve it (never pick one on a guess).
- The Speakers line above does not already answer it (never ask the user who they are or what the assistant is called).

For each question, output exactly:
```
ASK old_id=<id of the EXISTING durable> new_id=<id of the NEW durable> question=<JSON string>
```

The `question` must be a single JSON-encoded string (quoted, with inner quotes escaped): one short direct user-facing sentence (20-300 characters) ending in `?`, addressed to the user, about ONLY those two facts. Do NOT include memory ids, internal details, or anything that reads like system output.

Emit at most three `ASK` lines. If you have no question: output `NO_QUESTIONS`
