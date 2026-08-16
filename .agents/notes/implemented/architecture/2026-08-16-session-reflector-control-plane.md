# Agent Note: Session Reflector Host control plane

Status: implemented

English | [中文](2026-08-16-session-reflector-control-plane.zh.md)

## Problem

The System Supervisor pushes a bounded stream of other sessions' committed activity into one dedicated session and can queue work on another live Agent. That push relay and command surface are the wrong shape for on-demand, read-only analysis: an operator or model wants to inspect one session's complete committed log — its history, current goal, and loop-health signals — without waking it, writing it, or standing up a continuous observation relay.

## Decision

Session reflection is a pull-based, strictly read-only Host control plane with the same two-plane identity and lifecycle shape as the System Supervisor, minus command authority and observation delivery:

1. A Host-owned **Reflector Runtime** owns a persisted session id, create-or-resume with the same reserved-header validation (`agentPreset`, reserved workspace, no fork or subagent lineage, top-level delegation depth), and tool injection.
2. One dedicated AI **Reflector Session** composed from the `session-reflector` preset receives two Host-injected tools and performs the analysis.

`reflector_list_sessions` reuses the supervisor's `listSupervisorDirectory` fold and bound. `reflector_read_events` folds one subject log through `sessionQuery.readSession` into `{ mainSessionId, capturedThroughSeq, totalEvents, truncated, goal, signals, events }`. Every excerpt passes `visibleCrossSessionText`, so reasoning blocks, tool-result payloads, tool-call arguments, and image data stay in the source session; `goal` is the latest `goal/change` whole value (last-wins, null after a clear tombstone), and `signals` are seven deterministic health indicators computed over the complete log (goal-blocked, turn-blocked, turn-error, consecutive-failure, subagent-unfinished, repeat-tool-loop, repeat-tool-call), each threshold a validated Config field. Both tools fail closed outside the exact live Reflector Agent, and the read tool rejects the Reflector Session itself.

**Pull, not push.** The Reflector reads only when its tools are invoked, through the read-only `sessionQuery.readSession` primitive. It maintains no relay, no high-water marks, no batching, and no follow-up capability, so teardown is synchronous admission close plus handle disposal with no descendant drain. The System Supervisor remains the push observation plane; the two runtimes are independent and can be enabled separately.

**Zero write-back.** No tool appends, flushes, follows up, or injects into a subject session, and there is no `reflector/finding` event or new message source. The Reflector's only durable output is its own session log, produced as ordinary assistant text.

## Alternatives considered

### Reuse the System Supervisor's observation relay

Rejected. A push relay needs batching, de-duplication, backpressure, and delivery-rate bounds to stay bounded, and it backfills nothing before it arms. On-demand reads over a complete log need none of that, and folding the two semantics would couple a bounded live stream to a complete-history read.

### Add a read tool to the System Supervisor Session

Rejected. The supervisor is a management persona with command authority and live-command admission. Folding a whole-log privacy-filtered reader into it would widen its surface without separating the analysis-only trust boundary, which the Reflector exists to keep narrow.

### Write durable `reflector/finding` events or `Session.append` into subject sessions

Deferred. An ignorable `reflector/finding` event (or a subject-log `Session.append` annotation) would make findings machine-readable and replayable in the subject, but it also gives the Reflector a write path and requires an ignorable-event vocabulary decision before any consumer exists. The pull read returns findings as its own session's assistant output, which is sufficient for the read-only analysis MVP and keeps the write-back guarantee absolute.

## Consequences

- Reflection authority is fail-closed and Host-owned; copying a prompt or preset cannot create another Reflector, and redirecting the settings id cannot appoint one.
- The read fold is a pure function of the committed log, so its result is reconstructable from the source session alone and never mutates it.
- Reasoning and tool payloads stay private to their source sessions even though the Reflector reads complete logs, because excerpts pass the cross-session visibility filter.
- Signals are annotations, not interventions: the Reflector reports loop-health indicators and the model decides what they mean.
- The Reflector's findings are not durable machine-readable `reflector/*` events and are not annotated into subject logs; a future ignorable-event vocabulary can add that without changing the read-only surface.
- Identity and live admission are process-local and do not coordinate multiple Hosts sharing storage.

## Verification

- `packages/host/session-reflector/tests/reflect.spec.ts` proves the pure fold: range selection (full/last_n_turns/seq_range), type filtering, character bounds and truncation, privacy filtering, goal last-wins and clear tombstone, and every signal boundary including run resets.
- `packages/host/session-reflector/tests/read-events-tool.spec.ts` and `list-sessions-tool.spec.ts` prove exact-live-Agent fail-closed checks, self-exclusion, argument validation, and executor-level fold and privacy through the real tool registry.
- `packages/host/session-reflector/tests/reflector.spec.ts` proves first-use and restart identity, persisted-header redirection denial, startup rejection, idle dedicated-session creation without a turn, scoped tool injection, and tool-registration removal on fiber disposal.
- `apps/web/tests/session-reflector-flow.snapshot.ts` boots the shipped Web Loader composition keylessly with `enabled: true`, asserts the singleton session, settings persistence, tool scoping, and pins the assembled transcript (mode prompt section plus both tool schemas) through a real target session.

## References

- [System Supervisor Host control plane](2026-08-14-system-supervisor-control-plane.md)
- [`@deepseek-ai/dsh-host-session-reflector` README](../../../../packages/host/session-reflector/README.md)
