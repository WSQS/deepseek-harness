# Agent Note: Opt-in team manager observation over subagent Sessions

Status: implemented

English | [中文](2026-08-14-team-manager-subagent-observation.zh.md)

## Problem

The continuable-subagent graph already carries every direction needed for a managed team, but no one Session sees the whole conversation. A parent receives its direct children's explicit reports and settlement notices, and it can send later work through `send_message`; the browser can also open a child and let the user prompt it directly. Those direct user messages stay in the child Session, worker-to-worker coordinator messages stay at their target, and a nested child's report stops at its direct parent. A root acting as team manager can therefore make decisions from an incomplete view even though every original message is already durably recorded somewhere in the same Session tree.

The missing capability is observation, not another command authority or another storage system. Arbitrary cold-descendant delivery would weaken the exact-direct-parent authorization that makes continuations safe, while a second durable bus would duplicate Session logs and introduce acknowledgements, replay watermarks, deduplication, and cross-process leases before any current consumer needs them.

## Decision

A deployment opts into team-manager observation through an agent-preset contribution outside the shipped defaults. That contribution appends `subagent/manager-mode` to an ordinary root with `{ version: 1, managerSessionId: <that Session id> }`; matching the id prevents a fork-seeded child from inheriting the root role. The same preset composition may be inherited by continuable children, but its prompt assigns delegated Sessions the worker role and its marker listener skips `origin: 'subagent'` Sessions.

`SubagentRuntime` listens to the post-commit `session/event` feed while the Host `agents` service is available. For each descendant `user/message`, it walks the live durable `parentSession` chain to the nearest Session carrying its own valid manager marker. A Session carrying its own matching marker is a manager boundary and is never observed by an older marked fork ancestor. It mirrors four source classes into that manager's normal inbox:

- direct `{ kind: 'user' }` messages accepted by a worker;
- `{ kind: 'coordinator' }` messages whose sender is not the manager itself;
- nested `{ kind: 'subagent-report' }` messages;
- nested `{ kind: 'subagent-settled' }` messages.

The copied message carries `{ kind: 'manager-observation', form: 'relay', senderSessionId, targetSessionId, observedKind }`, prepends one model-facing route line, and projects cross-session content to non-whitespace text, tool-name markers, and image-presence markers. Reasoning, tool results, tool-call arguments, image data, and unknown blocks remain in the descendant. Contentless ordinary messages are omitted; a contentless runtime-authored settlement retains its summary. An idle manager receives the observation through `followup`; a running manager receives it through `steer`, so a concurrent batch joins the next step instead of opening one turn per observation.

Direct child reports and settlements already land in the root manager and therefore have no marked ancestor to relay through. Manager-origin coordinator messages are skipped, and `manager-observation` is outside the selected source set, so the relay cannot amplify itself. Ordinary sessions, unmarked roots, and the default presets keep their existing behavior.

### Storage and interface

The descendant's original Session and the manager's claimed observation are the only durable records. No storage domain, mailbox table, acknowledgement, or public RPC is added. The existing Web preset label identifies the selected manager preset, the existing subagent catalog remains the team tree, and opening a child retains the existing direct-user input path; no parallel management panel is introduced.

A flat pool of manager-owned continuable children is the preferred topology. It keeps every control target eligible for the existing direct-parent `send_message` operation. Nested agents remain observable, but direct manager delivery to an arbitrary cold nested descendant is not part of this capability.

## Alternatives considered

**Add a durable manager message bus.** Rejected because Session logs already own the messages and the current requirement is same-process coordination. A second store would need envelope ids, acknowledgements, replay ordering, deduplication, backpressure, and leases while duplicating content that is already durable.

**Authorize the manager to send to any descendant.** Rejected because `followup()` deliberately requires the exact live direct parent and uses that identity to cold-resume safely. Widening delivery authority would be a separate protocol with durable lineage authorization and contention rules; observation does not require it.

**Aggregate in the browser.** Rejected because a browser tab is neither the model's context nor an authoritative lifecycle owner. Closing or reconnecting the page would change what the manager knows, and headless sessions would lose the capability entirely.

**Enable the behavior in the standard preset.** Rejected because mirrored messages increase manager context and alter orchestration semantics. A separately authored preset makes the mode explicit per new session and leaves every existing preset unchanged.

## Consequences

- A marked manager sees user-to-worker, non-manager agent-to-agent, and nested report/settlement traffic without polling every transcript.
- The manager's token cost grows by each non-empty visible projection plus one short route line; the change is append-only and preserves existing KV-cache prefixes.
- The relay requires a live marked manager and a live parent chain in one process. If the manager inbox accepts a copy but the process crashes before the manager claims and logs it, the observation may be lost while the descendant's original durable message remains.
- No new control authority exists. A manager broadcasts by issuing one existing `send_message` call per direct worker, and nested cold delivery remains deferred.
- Focused unit coverage pins marker inheritance, source selection, visible projection and hidden-payload exclusion, contentless handling, both scheduling paths, nearest-manager traversal, loop suppression, missing/cyclic ancestry, every route label, and persistence cold-recovery at 100% per-file coverage. A real Loader composition pins the committed-message path and listener disposal.
