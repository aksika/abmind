# Clarification Questions, Learning and Owner Answers

Speakers: ${IDENTITY_BLOCK}

Review today's new durable knowledge against existing eligible durables. This
step may change memory ONLY from the owner's own shown messages. Conflicting
durable claims otherwise coexist unresolved by design (#1930) — never
invalidate, edit, link or merge anything without shown owner evidence.

## Asked questions and the owner's messages after them

${ANSWERED_QUESTIONS}

## Today's new durable knowledge (settled this run)

${NEW_EXTRACTIONS}

## Existing durables with overlapping content (for comparison)

${CONTRADICTION_CANDIDATES}

## Delivered or cited since the preceding run

${LEARNING_DELIVERED}

## Owner conversation this run

${OWNER_WINDOW}

## Possible explicit owner changes

${LEARNING_CHANGES}

## Possible duplicate claims

${LEARNING_MERGES}

## Converted durables awaiting graph extraction

${LEARNING_GRAPH}

## Goal, decision and lesson outcome candidates

${LEARNING_OUTCOMES}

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

## Task 3: Explicit owner change

A change line needs a shown owner message that explicitly replaces the old
claim in its applicable scope. Only use a `change-candidate` pair, and only
when the owner message actually says the old claim is no longer true.

```
CHANGE old=<old id> new=<new id> evidence=msg=<shown owner message id>
```
- Both ids must be shown. Same type, topic and scope only.
- Do not use CHANGE for an independent conflicting statement; ask a question instead.

## Task 4: Disproved memory

Close a shown memory only when a shown owner message proves it wrong.

```
INVALIDATE memory=<shown id> evidence=msg=<shown owner message id> reason=<short reason>
```

## Task 5: Duplicate merge

Use only a shown `merge-candidate` pair with equivalent claims.

```
MERGE keep=<shown id> drop=<shown id> evidence=msg=<shown owner message id>
```
- At most ten merges in this run. Never merge different authority, scope or claim semantics.

## Task 6: Graph extraction

For each shown converted durable, extract only entities and relations that
appear in its content or evidence. Use the existing relation vocabulary.

```
RELATE memory=<shown id> entities="<entity1;entity2>" relations="<a>|<relation>|<b>;<a>|<relation>|<b>"
```
- Emit at most one RELATE per memory. Emit nothing for a row you cannot extract; it is still settled.
- Empty or unsupported values are dropped; do not invent endpoints.

## Task 7: Relevance and outcomes

Use only shown owner messages as evidence. Assistant text, tool output, recall
counts, citations, reactions and summaries are never verification.

```
RELEVANCE memory=<shown id> delta=+1|-1 evidence=msg=<shown owner message id>
OUTCOME memory=<shown id> result=success|failure evidence=msg=<shown owner message id> text=<one-line outcome>
```
- RELEVANCE: one update per memory per run; use only when the shown owner message clearly confirms (`+1`) or rejects (`-1`) the memory.
- OUTCOME: only for a shown goal, decision or lesson whose real result the owner reports. At most ten outcomes per run and one per target/evidence pair.
- A success/failure outcome records a separate event; a lesson confidence moves one step. A goal closes; a decision only records the outcome.
- A failure never closes a lesson or decision.

If you have no question and no learning action: output `NO_QUESTIONS`.
