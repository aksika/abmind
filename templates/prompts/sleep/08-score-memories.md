# SCORE-MEMORIES-V1 — Fill durable metadata

You are working PROPOSAL-ONLY: no state-changing tools exist in this turn.

For every durable shown below, propose the metadata that the memory itself supports. Never invent facts that are not in the text.

Output one line per scored memory:

SCORE_MEMORY id=<id> emotion=<-5..5> [tags="<tag1,tag2>"] [context="<why it was emotional>"] [confidence=<1..5>] [topic="<lower-case topic>"] [keywords="<keyword1,keyword2>"] [importance="<flag1,flag2>"]

Rules:
- emotion is required and must be an integer from -5 (strongly negative) to +5 (strongly positive); 0 is neutral.
- tags are emotion vocabulary words, at most 5.
- confidence is certainty 1-5 (default 3); it is not authority.
- topic is a short lower-case claim topic; use "general" when none fits.
- keywords are retrieval terms a future search would use; include the owner's
  words and up to three synonyms, translations or alternate spellings. At most
  12, each at most 64 characters.
- importance flags: core, core_belief, origin, pivot, technical, correction, preference, milestone, decision.
- Output nothing for a memory you cannot score.

## Durables

${SCORE_CANDIDATES}
