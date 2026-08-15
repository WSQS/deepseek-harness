# Agent Note: System Supervisor Host control plane

Status: implemented

English | [中文](2026-08-14-system-supervisor-control-plane.zh.md)

## Problem

A session-scoped Team Manager can coordinate only its own live subagent tree. Its authority, ancestry, observation relay, and follow-up operations deliberately remain inside that tree, so a preset or prompt cannot safely discover and direct unrelated sessions across one Host.

The system-level manager needs a durable identity, Host-wide discovery and committed-activity observation, and a controlled way to queue work on another live Agent without inheriting that Agent's permissions or lifecycle ownership. The deployment must also remain unchanged until an operator explicitly enables the feature.

## Decision

System supervision is a two-plane construct:

1. A Host-owned **Supervisor Runtime** owns identity, discovery, observation, command admission, and lifecycle.
2. One dedicated AI **Supervisor Session** receives the Host-injected model surface and performs planning, delegation, coordination, and synthesis.

The shipped Web profile mounts `@deepseek-ai/dsh-host-system-supervisor` with `enabled: false`. Enabling the row causes the runtime to mint and persist one UUID in Host settings, create the session under that exact id, and mount the `system-supervisor` preset inside its Agent scope. Resume first requires the persisted header to retain the reserved Supervisor workspace, the fixed preset, no fork or subagent lineage, and top-level delegation depth; a redirected or stale settings id fails startup, and resume always mounts the fixed preset. A scoped `agent/created` listener captures the exact registry-published Agent and binds its Supervisor capability before `agent/session-start`, the first supported startup-driving extension point. The application root structurally owns the Agent handle, so plugin-effect teardown cannot race the runtime's ordered release. The owner Fiber's disposal notification closes root work plus command and observation admission synchronously even while Agent creation is pending. The teardown transaction cancels the root, opens the descendant cutoff, drains Supervisor-owned continuable descendants child-first, and then disposes the root handle. If publication follows an earlier owner cutoff, the creation listener grants no capability, captures and cancels the closing root, starts the same descendant drain, and the eventual handle joins that transaction. A preset never grants or proves supervisor authority, and creation or resume alone never starts a model turn.

The observation plane consumes committed `session/event` records from every other session in the Host. It selects bounded visible text from human, coordinator, subagent-report, and subagent-settled input, terminal visible-text assistant output only when the matching `turn/end` commits, and goal-state changes; de-duplicates by subject sequence; applies batch, excerpt, backlog, and delivery-interval bounds; and appends one durable `supervisor-observation` user message to the Supervisor Session. Every reasoning block, intermediate assistant tool-call step, tool stream, synthetic context, Supervisor command, the Supervisor Session itself, and Team Manager mirror is excluded to prevent false completion signals, reasoning disclosure, amplification, and echo.

`supervisor_list_sessions` exposes a read-only, bounded, newest-first directory assembled from live Agent state and persisted session-query records across every workspace. Rows disclose exact liveness, persistence, archive state, Agent status, preset, origin, creation time, cwd, title, and lineage metadata. `parentSession` is a direct subagent parent only when `origin === 'subagent'`; otherwise it may be fork lineage.

`supervisor_send_message` accepts only from the exact dedicated Supervisor Agent and rejects self-targets or absent live Agents. Ordinary Agent admission authenticates the exact registry entry and calls `Agent.followup()`, whose synchronous send admission either durably inserts the FIFO next-turn message or rejects after lifecycle disposal begins. The registry may keep a draining Agent visible, so registry liveness alone never authorizes insertion. Session-backed subagents route through one revocable continuation capability bound to the exact live Supervisor Agent. The continuation manager constructs sender attribution and command identity internally, rechecks capability and exact-Agent liveness inside the child lock, accepts only live continuable activations, and rejects one-shot, closing, cold, stale-owner, and disposed-capability targets. Caller abort or capability disposal rejects a queued command promptly while its retained FIFO slot later performs no admission. The Host disposes the capability before disposing the Supervisor Agent.

An accepted command durably inserts an identified target inbox message with source `{ kind: 'supervisor', form: 'relay', senderSessionId, commandId }`. The ordinary-Agent path uses the tool-call `CallId`; the continuable-child path mints an opaque `CallId` inside the continuation manager. Claiming the message later records it as `user/message`. The tool reports inbox insertion rather than task completion, and later target cancellation can discard unclaimed work. The target retains its sandbox, approval, filesystem, lifecycle, settlement, and parent ownership; a later terminal visible-text answer returns through the ordinary observation relay after its turn ending commits.

The Supervisor Session's durable log, goal, and todo state remain the current coordination record. A separate Assignment ledger, cold-session command or resume, cross-process coordination, API control surface, scheduler, and dedicated GUI panel are not part of this decision.

## Alternatives considered

### Let the preset assert System Supervisor status

Rejected. Prompt text is model input, not an authority source, and any ordinary session can select or copy it.

### Reuse Team Manager ancestry and follow-up routing

Rejected. Team Manager's live descendant scope and parent ownership are intentional safety properties; widening them would conflate session-local orchestration with Host control-plane authority.

### Write directly into cold session logs

Rejected for this landing. Durable append alone does not own resume, cancellation, activation, settlement, or duplicate-command policy. Cold command execution requires a separate lifecycle decision.

### Add an Assignment ledger before any command surface

Deferred. Durable command ids and target message sources provide enough correlation for the usable live-command MVP. A ledger becomes justified when overlapping assignments, restart reconstruction, and disposition queries are implemented together.

### Make a dedicated GUI the first usable surface

Deferred. The dedicated session already appears in the existing Web session list and exposes the model-facing control plane. A dashboard can consume later status and assignment APIs without gating the core capability.

## Consequences

- System authority is fail-closed and Host-owned; copying a prompt, preset, or log cannot create another supervisor, and redirecting the settings id to mismatched persisted metadata cannot appoint one.
- Operators can enable one usable central manager without changing ordinary session behavior while the feature remains disabled.
- Discovery covers live and persisted sessions, while command admission is intentionally narrower and live-only.
- Commands never steer an in-progress turn; they insert later FIFO work and preserve the target's existing safety and ownership policy, including its ability to cancel unclaimed input.
- Command ids provide durable audit correlation, but the Supervisor must avoid ambiguous overlapping commands because no assignment disposition ledger exists.
- Observation is bounded committed activity, not complete history replay; all reasoning blocks stay private to their source sessions, terminal assistant text waits for the authoritative turn ending, overflow is disclosed, and earlier subject history is not backfilled.
- Identity, live admission, observation high-water marks, and capability revocation are process-local and do not coordinate multiple Hosts sharing storage.

## Verification

- `packages/host/system-supervisor/tests/` proves first-use and restart identity, persisted-header redirection denial, startup rejection and startup/disposal rollback, capability/root capture before `agent/session-start`, late-publication cutoff and descendant drain, reentrant Session-publication cutoff recovery, Supervisor-owned continuable-descendant teardown, terminal-output selection, all-reasoning-block exclusion through the real provider request, bounded observation, complete directory rendering, scoped tools, exact caller checks, direct Agent delivery, and bound-capability subagent routing.
- `packages/subagent/subagent/tests/supervisor-followup.spec.ts` proves exact-Agent capability binding, synchronous revocation, stale replacement denial, atomic live-continuation admission, prompt caller-abort and capability-revocation settlement behind a held child lock, abandoned-slot FIFO health and non-admission, internal source construction, and durable-parent settlement ownership.
- `apps/cli/tests/web-agent-presets.e2e.ts` proves the preset supplies behavior without granting Host-only tools.
- `apps/web/tests/system-supervisor-flow.snapshot.ts` boots the shipped Web Loader composition keylessly and snapshots both ordinary-Agent and real continuable-child command routes, including runtime-minted continuation command identity, live Activation admission, FIFO next-turn execution, durable-parent settlement, terminal observation after turn completion, and reasoning exclusion from both the Supervisor log and provider request.
- `packages/util/atomic-write/tests/atomic-write.spec.ts` proves the shared writer retries bounded transient destination-handle contention; the System Supervisor runtime suite proves first-use identity persistence and restart reuse through the real settings provider.

## References

- [Assignment ledger follow-up](../../proposed/feature/2026-08-14-system-supervisor-assignment-ledger.md)
- [Team Manager subagent observation](../feature/2026-08-14-team-manager-subagent-observation.md)
- [`@deepseek-ai/dsh-host-system-supervisor` README](../../../../packages/host/system-supervisor/README.md)
