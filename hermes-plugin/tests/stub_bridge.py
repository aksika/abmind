#!/usr/bin/env python3
"""Stub abmind-client-bridge for contract tests: NDJSON JSON-RPC over stdio.

Responds to bridge.negotiate / abmind.call / bridge.close with scripted
results and appends every abmind.call to a request log file (env STUB_LOG).
Ignores its own argv. Stdlib only.
"""

from __future__ import annotations

import json
import os
import sys

METHODS = [
    "private.lifecycleStartSession",
    "private.lifecyclePrepareTurn",
    "private.lifecycleCompleteTurn",
    "private.lifecycleStore",
    "private.lifecycleCheckpoint",
    "private.lifecycleObserve",
    "operational.recall",
    "operational.submitDraft",
    "sleep.start",
    "sleep.status",
    "sleep.cancel",
    "sleep.resume",
    "sleep.runtime.open",
    "sleep.runtime.next",
    "sleep.runtime.complete",
    "sleep.runtime.fail",
    "sleep.runtime.close",
]

_next_polls = 0

LOG = os.environ.get("STUB_LOG", "")


def log_call(method, payload, key):
    if not LOG:
        return
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps({"method": method, "payload": payload,
                            "idempotencyKey": key}) + "\n")


LATE_PACKET_MARKER = "stub-late-packet"
OFFER_MARKER = "offer-question"
LOOP_MARKER = "offer-loop"
DREAM_SECTION = (
    "\n\n[Dreamy — memory maintenance]\n"
    "Dreamy needs the user's help with one memory. In this reply, ask the user:\n"
    "\"Which city do you live in now: Munich or Berlin?\""
)
LOOP_SECTION = (
    "\n\n[Open loop — follow-up]\n"
    "Earlier the user wanted to come back to this when it became relevant:\n"
    "\"revisit the sidecar installer after the migration\" "
    "(when: the migration is complete and verified). "
    "It looks relevant now: the migration completed.\n"
    "In this reply, briefly ask the user whether to pick it up."
)


def packet_text(base, text):
    """Stub transport echoes the owner text; with an offer marker it appends
    the same section shape the abmind core would."""
    if os.environ.get("STUB_OFFER_QUESTION") == "1" and OFFER_MARKER in (text or ""):
        return base + DREAM_SECTION
    if os.environ.get("STUB_OFFER_LOOP") == "1" and LOOP_MARKER in (text or ""):
        return base + LOOP_SECTION
    return base


def echoed_generation(payload, text):
    """Echo the declared session generation; a turn carrying the late-packet
    marker answers for the next generation, as if a reset landed mid-call."""
    generation = ((payload or {}).get("identity") or {}).get("generation", 0)
    return generation + 1 if LATE_PACKET_MARKER in (text or "") else generation


def handle_abmind(method, payload):
    if method == "private.recall":
        profile = (payload or {}).get("profile", "recall_normal")
        return {"contract": "owned-v1", "profile": profile,
                "packetId": "stub-packet", "principal": "u1",
                "conversation": ((payload or {}).get("identity") or {}).get("conversation"),
                "generation": echoed_generation(payload, ((payload or {}).get("query") or {}).get("text")),
                "status": "evidence",
                "items": [{"ref": {"kind": "db", "layer": "durable", "recordId": 9,
                                   "owner": "u1", "version": "1"},
                           "excerpt": "test memory"}],
                "text": packet_text("[1] (db:durable:9:u1:1) test memory",
                                    ((payload or {}).get("query") or {}).get("text")),
                "effective": {"maxItems": 5, "maxOutputBytes": 2000,
                              "deadlineMs": 500, "policyVersion": "owned-v1"},
                "stageOutcomes": {}, "omissionReasons": []}
    if method == "private.lifecycleStartSession":
        return {"ok": True, "context": "wake hello", "diagnostics": []}
    if method == "private.lifecyclePrepareTurn":
        return {"packet": {
            "contract": "owned-v1",
            "profile": "recall_fast",
            "packetId": "stub-packet",
            "principal": "u1",
            "conversation": ((payload or {}).get("identity") or {}).get("conversationId"),
            "generation": echoed_generation(payload, (payload or {}).get("prompt")),
            "status": "evidence",
            "items": [{"ref": {"kind": "db", "layer": "durable", "recordId": 3,
                               "owner": "u1", "version": "1"},
                       "excerpt": "test memory"}],
            "text": packet_text("[1] (db:durable:3:u1:1) test memory",
                                (payload or {}).get("prompt")),
            "effective": {"maxItems": 5, "maxOutputBytes": 2000,
                          "deadlineMs": 500, "policyVersion": "owned-v1"},
            "stageOutcomes": {},
            "omissionReasons": [],
        }, "diagnostics": []}
    if method == "private.lifecycleCompleteTurn":
        return {"status": "recorded", "messageIds": [1, 2]}
    if method == "private.lifecycleStore":
        return {"stored": True, "memoriesCount": 1, "memoryId": 9, "semanticRevision": 1}
    if method == "private.lifecycleCheckpoint":
        return {"status": "checkpointed", "messageIds": [5], "rejected": 0}
    if method == "private.lifecycleObserve":
        return {"eventId": (payload or {}).get("eventId", ""),
                "consumer": "unsupported" if (payload or {}).get("kind") == "delegation-outcome" else "diagnostic-only",
                "status": "received", "reason": "stub receipt"}
    if method == "operational.recall":
        return {"ok": True, "hits": []}
    if method == "operational.submitDraft":
        return {"ok": True}
    if method == "sleep.start":
        return {"status": "accepted", "runId": "run-1"}
    if method == "sleep.status":
        return {"state": "terminal",
                "last": {"status": "completed", "completedSteps": 1, "failedSteps": 0}}
    if method == "sleep.cancel":
        return {"status": "cancelling"}
    if method == "sleep.resume":
        return {"status": "accepted", "runId": "run-1"}
    if method == "sleep.runtime.open":
        return {"status": "ok", "leaseId": "lease-1", "expiresAt": 0}
    if method == "sleep.runtime.next":
        global _next_polls
        _next_polls += 1
        if _next_polls == 1:
            try:
                deadline = int(os.environ.get("STUB_NEXT_DEADLINE_MS", "0") or 0)
            except ValueError:
                deadline = 0
            return {"status": "ok", "completionRequest": {
                "completionId": "comp-1", "runId": "run-1", "stepId": "step-1",
                "prompt": "Summarize the day", "deadline": deadline}}
        terminal = (os.environ.get("STUB_NEXT_TERMINAL", "") or "").strip()
        if terminal in ("closed", "lease_expired"):
            return {"status": terminal}
        return {"status": "no_request"}
    if method == "sleep.runtime.complete":
        return {"status": "ok"}
    if method == "sleep.runtime.fail":
        return {"status": "ok"}
    if method == "sleep.runtime.close":
        return {"status": "ok"}
    return {"error": f"stub: unsupported {method}"}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        method = req.get("method")
        params = req.get("params", {}) or {}
        req_id = req.get("id")
        try:
            if method == "bridge.negotiate":
                result = {"version": 1, "methods": METHODS,
                          "domains": ["private"], "features": {}}
            elif method == "bridge.close":
                result = {"status": "closed"}
            elif method == "abmind.call":
                inner = params.get("method", "")
                payload = params.get("payload", {})
                log_call(inner, payload, params.get("idempotencyKey"))
                result = handle_abmind(inner, payload)
            else:
                result = None
            if isinstance(result, dict) and "error" in result and len(result) == 1:
                sys.stdout.write(json.dumps(
                    {"jsonrpc": "2.0", "id": req_id,
                     "error": {"code": -32000, "message": result["error"]}}) + "\n")
            else:
                sys.stdout.write(json.dumps(
                    {"jsonrpc": "2.0", "id": req_id, "result": result}) + "\n")
            sys.stdout.flush()
        except BrokenPipeError:
            break


if __name__ == "__main__":
    main()
