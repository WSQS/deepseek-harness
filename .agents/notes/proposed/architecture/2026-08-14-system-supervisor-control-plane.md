# Agent Note: System Supervisor control plane over all DSH Sessions and Agents

Status: proposed

English | [中文](2026-08-14-system-supervisor-control-plane.zh.md)

## Problem

The [session-scoped Team Manager mode](../../implemented/feature/2026-08-14-team-manager-subagent-observation.md) already lets one marked root observe its own subagent tree, but it is a session-scoped Team Manager, not a system-level supervisor. Its reach ends at its own descendants, it is created manually like any other session, and it disappears into the ordinary session list. The user wants one central manager that continuously discovers and observes every live and cold session and agent across all workspaces of the current DSH Host, routes controlled cross-session commands, aggregates status, and survives a Host restart — without widening any permission and without changing the default mode when the supervisor is absent.

## Proposal

Ship a System Supervisor as a two-plane hybrid: a Host-owned Supervisor Runtime (a control-plane service in the Host composition) plus one dedicated AI Supervisor Session. The Host creates the unique Supervisor Session automatically and restores it after a restart. When the supervisor is enabled, both observation and command scope are global across the current Host. The Team Manager name is reserved for the existing session-scoped preset, which keeps working but cannot assert system authority. See the [glossary](../../../../docs/glossary.md#system-supervision) for the canonical terms.

## Confirmed decisions

The following decisions are locked and must hold in every later implementation landing:

1. The System Supervisor is a hybrid of a Host service and an AI supervision Session — two planes, one construct.
2. The Host creates the unique dedicated Supervisor Session automatically and restores it after a restart.
3. Scope is every live and cold Session and Agent across all workspaces of the current DSH Host.
4. When enabled, both observation and command scope are global.
5. No command ever bypasses the sandbox, approval, or file-permission policy the target enforces; the current `approval=never` policy stays in force.
6. When no Supervisor is present, the default mode has zero behavior change and is fully rollback-able.
7. The old `manager-hub` capability is retained and renamed the session-level Team Manager; it cannot self-assert system authority.

## Safety invariants

- Observation is read-only: it relays activity and never mutates the observed subject.
- A command is always filtered through the target's existing sandbox, approval, and permission policy; the Supervisor cannot widen its own authority.
- There is exactly one Supervisor Session per Host; startup and recovery must not create a second authoritative session.
- Enabling the Supervisor changes nothing in the shipped default presets or in ordinary session behavior.
- Disabling or removing the Supervisor restores the previous behavior with no residue.

## Alternatives considered

**Keep the session-scoped star topology.** Rejected because it only observes one root's descendants and cannot reach sessions outside that tree, so it is not a system-level supervisor.

**A global broadcast message bus.** Rejected because the durable Session logs already own the messages; a second store would duplicate content and add envelope ids, acknowledgements, replay ordering, and leases.

**One supervisor per workspace.** Rejected because the confirmed scope is global across the current Host, and per-workspace supervisors would fragment status and authority.

**An always-on daemon outside the DSH Host.** Rejected because it would add a second lifecycle and control surface outside the Host's own permission and session model.

**A new durable command-and-status store.** Deferred: the Supervisor Runtime needs a minimal live registry for discovery and status, but commands and observations ride the existing session and message paths rather than a new mailbox protocol.

## Acceptance criteria

- The Host enumerates every live and cold Session and Agent across all workspaces, and the Supervisor Session receives a continuous read-only view of their activity.
- The Host creates the unique Supervisor Session and restores it after a restart without a second authoritative session appearing.
- A Supervisor command reaches a target Session or Agent only through the target's existing sandbox, approval, and permission policy, including `approval=never`.
- With no Supervisor present, default presets and ordinary sessions behave exactly as before, and disabling the Supervisor leaves no residue.
- The session-scoped Team Manager is renamed and cannot assert system authority.
- Implementation lands with the repository's translation, Agent Note format, and test gates green, and the existing Web GUI verifies the global supervision surface.

## Risks

The Supervisor concentrates cross-session visibility and control; a compromised or runaway Supervisor session is the worst case. Mitigations are read-only observation, fail-closed command filtering, a single authoritative session per Host, and unchanged default behavior.

Global observation may surface content across workspaces that previously stayed isolated, so the control plane must not leak one workspace's activity to an unrelated session.

Startup and recovery must be idempotent: a crash between session creation and marker commit must not yield two supervisors, and a stale supervisor marker must not resurrect authority after the feature is disabled.

Observation and command relaying reintroduce loop and amplification risks; the relay must reuse the existing loop suppression and never observe its own output.
