# Agent Note: System Supervisor thin assignment ledger

Status: proposed

English | [中文](2026-08-14-system-supervisor-assignment-ledger.zh.md)

## Problem

The [System Supervisor control plane](../../implemented/architecture/2026-08-14-system-supervisor-control-plane.md) needs to remember which session or agent it commanded, under which objective, and whether that work landed, without inventing a second scheduler. The durable Session logs already own messages, goals, todos, subagent descriptors, reports, and jobs; a new command-and-status store would duplicate them. What is missing is a small correlation layer that ties a supervisor-issued [Command](../../../../docs/glossary.md#command) or a delegated work unit to its target and records the disposition over time, so the Supervisor can aggregate progress across many sessions after a restart without deriving everything from raw logs.

## Proposal

Ship a thin cross-session [Assignment](../../../../docs/glossary.md#assignment) ledger owned by the Supervisor Runtime. It is the only new durable state for task orchestration: it records supervisor, target, [Workstream](../../../../docs/glossary.md#workstream), command id, revision, and disposition, and it defers every piece of run-time state to the target session. A Workstream is only a grouping key that names an objective and its assignments; it is not a new persistent entity.

The ledger does not replace the goal, todo, subagent descriptor, report, or job model. The Supervisor Session keeps using its own goal for the top-level objective, each worker keeps its own todo and report/settlement, and the existing job registry keeps owning background work. The ledger only correlates these across sessions.

### Assignment identity and revision

Each assignment carries an identity composed of the supervisor session, the target session, and a per-workstream command id, and is keyed idempotently as `assignmentId@revision`. A retried or re-issued command bumps the revision rather than creating a second assignment. Delivery applies compare-and-set against the recorded revision, so a concurrent or stale write cannot silently overwrite a newer disposition.

### Disposition and run-time derivation

An assignment records its disposition — queued, delivered, acknowledged, failed, or cancelled — and its audit history. Run-time facts are never copied in: current status, the target's own todo state, and its report or settlement remain authoritative in the target session and its agent. The Supervisor derives the live view by joining the ledger against the target's session and agent status rather than maintaining a second copy.

### Stale reports and archiving

A report that arrives for an old revision updates nothing and leaves the current disposition untouched. Archiving a target session or an assignment preserves the assignment history for audit but stops the assignment from producing new state.

## Alternatives considered

**A full scheduler database.** Rejected because it would duplicate the durable Session logs and add envelopes, acknowledgements, replay ordering, and leases for work the existing goal, todo, report, and job models already own.

**No ledger; derive everything from raw logs.** Rejected because reconstructing cross-session correlation from raw event streams on every read is expensive and fragile after restart, and gives stale or duplicate reports no stable place to be reconciled.

**Encode assignments as events inside the Supervisor Session log.** Rejected because that couples the ledger to one conversation and its compaction; a correlation ledger must survive the Supervisor Session's own lifecycle and compaction without losing assignment history.

**One assignment per durable worker session.** Rejected because an assignment is a correlation record over an existing target, not a conversation; the target session already owns the work, and a second session per assignment would duplicate it.

**A rich assignment model with DAG edges, quotas, retries, and cross-Host coordination.** Deferred until a real consumer needs them; the first Supervisor needs correlation, idempotency, and progress aggregation, not a general workflow engine.

## Acceptance criteria

- A supervisor command or delegated work unit produces exactly one assignment per command id, and a retry bumps the revision instead of creating a duplicate.
- The ledger records supervisor, target, workstream, command id, revision, and disposition, and nothing else durable about run-time state.
- Current run-time status is derived from the target's session, agent, todo, report, and job records, never from a second stored copy.
- A write carrying a stale revision fails compare-and-set and does not overwrite the current disposition.
- A stale report for an old revision leaves the current disposition unchanged.
- Archiving preserves the assignment history and stops further state production.
- The ledger survives a Supervisor restart and reconstruction without losing correlation or idempotency keys.
- No change to the shipped default presets or to ordinary session behavior when the Supervisor is absent.

## Risks

The ledger can drift from the target's actual state, since run-time truth lives elsewhere. Mitigation is that the ledger stores only disposition and correlation, and the live view is always re-derived from the target.

The ledger is another unbounded log, so it needs bounded retention and archiving rather than unbounded growth.

A Supervisor that is interrupted between command issue and assignment commit must not lose or double-count work; the command-id idempotency key and compare-and-set revision are the recovery boundary.

A stale report must not resurrect a cancelled or superseded assignment; the revision check and the one-way disposition transitions are the guards.
