# Open Loops

Speakers: ${IDENTITY_BLOCK}

Review the owner's active open loops against this run's owner conversation and
durables. A loop is something the owner still means to do, with the condition
that makes it relevant again. Loops are not facts: never cite, correct, merge,
or invalidate memory from this step, and never record loop text as knowledge.

## Active loops

${ACTIVE_LOOPS}

## Recently closed loops (dedupe guidance only — never cite these)

${RECENTLY_CLOSED_LOOPS}

## Owner conversation this run

${LOOP_WINDOW}

## Durables created or revised this run

${LOOP_DURABLES}

---

## Task 1: Open a loop

Open a loop only from the owner's own words: a direct user statement, or an
assistant proposal the user explicitly confirmed. An agent suggestion the user
never confirmed is not a loop.

```
LOOP_OPEN authority=user_statement|confirmed_decision evidence=msg:<id> text=<JSON string> condition=<JSON string> [rationale=<JSON string>]
```

- `evidence` is one to three shown `msg` or `durable` refs, and at least one
  must be a user message.
- `text` is one line, 20-300 characters: what the owner means to do.
- `condition` is one line, 20-300 characters: what would make it relevant.
- `rationale` is optional, one line, at most 300 characters.
- Do not open a loop that duplicates an active or recently closed one.

## Task 2: Make an active loop eligible

Mark a loop eligible only when shown evidence proves its condition now holds.
An ambiguous or unrelated citation is not enough; leave the loop dormant.

```
LOOP_ELIGIBLE loop=<id> evidence=msg:<id>[,msg:<id>|durable:<id>] reason=<JSON string>
```

- `evidence` is one to three shown refs; either role may support eligibility.
- `reason` is one line, at most 200 characters, stating what now holds.
- Eligibility only permits one offer; it never closes the loop.

## Task 3: Close a loop from the owner's answer

After an offer, read the owner's messages after the offer.

- Resolve when the owner says it is done or addressed:
  `LOOP_RESOLVE loop=<id> evidence=<refs>`
- Dismiss when the owner declines or drops it:
  `LOOP_DISMISS loop=<id> evidence=<refs>`
- Supersede when the owner replaces it with a new intention:
  `LOOP_SUPERSEDE loop=<id> evidence=<refs> text=<JSON string> condition=<JSON string> [rationale=<JSON string>]`

Resolve and dismiss need at least one cited user message. Resolve may instead
cite a shown durable with `user_statement` or `confirmed_decision` authority.
Supersede needs a cited user message and creates the replacement atomically.

Rules for every operation:
- Every cited ref must appear above. Unshown, foreign, forgotten, or sealed
  ids are rejected.
- Each loop takes at most one transition in this response.
- Never modify a terminal loop.

If there is nothing to open, make eligible, or close, output exactly:

```
NO_LOOP_CHANGES
```
