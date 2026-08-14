# @deepseek-ai/dsh-host-system-supervisor

English | [中文](README.zh.md)

The Host-owned system supervisor is a two-plane construct: a control-plane runtime (`apply`, mounted on the Host) plus one dedicated AI Supervisor Session. The runtime maintains the supervisor's durable identity, creates or resumes its session, and relays a read-only, bounded stream of every other live session's committed activity into its inbox. It also installs one Host-scoped, read-only directory tool (`supervisor_list_sessions`) into the dedicated session, so the supervisor can enumerate every live and persisted session — top-level and subagent — across all workspaces of the current Host. Observation is global across the current Host — an unrelated root session in another workspace is observed exactly like a subagent — and both surfaces are strictly read-only: they never mutate the observed subject, and the supervisor's own output can never re-enter the relay.

The supervisor identity is Host-owned and durable, not asserted by a log marker or a preset: on first use the runtime mints a UUID, persists it as the `system-supervisor` settings section's `sessionId`, and creates the session under that exact id; on a later start it restores that same session. An ordinary session therefore cannot claim the role, and a fork (which gets a fresh id) does not inherit it. Creation and resume never start a turn — only a real observation batch wakes the supervisor.

The feature is **off by default** (`enabled: false`): with it disabled the plugin injects nothing and the default mode behaves exactly as before, so disabling or removing it leaves no residue. It does not widen the sandbox, approval, or file-permission policy; a Supervisor turn obeys the same permission boundary as any other session.

Observation selection covers other sessions' `user/message` (human, coordinator, subagent-report, and subagent-settled sources), the final `assistant/message`, and `goal/change` status mutations. Streaming chunks, tool events, synthetic plugin context, the supervisor's own session, and Team Manager `manager-observation` mirrors are excluded. Records accumulate into a bounded batch (`maxBatchSize` records or `maxBatchMs` milliseconds, whichever is first), then a relay de-duplicates by per-session sequence, bounds the backlog (`maxPendingRecords`), and delivers at most `maxBatchSize` records per message at a minimum cadence (`minDeliveryIntervalMs`). Overflow drops the oldest records and folds the count into the next delivery so the supervisor can see that observations were lost. Each message's source is the dedicated `supervisor-observation` kind, which sits outside the selection set and therefore cannot be fed back.

## Model Experience

### Observation batch

#### What the model sees

One user-role message per flush, sourced `{ kind: 'supervisor-observation', form: 'recall' }`, with a one-line header plus one labeled, truncated excerpt per observed record — other sessions' user, coordinator, subagent-report, subagent-settled, final assistant, and goal-status activity. The runtime injects no prompt section; the dedicated session's prompt comes from the shipped `system-supervisor` preset.

#### Token effect

A fixed header plus one excerpt line per record, each bounded by `maxObservationChars`. The runtime assembles no provider request on its own.

#### KV Cache effect

Append-only: each batch lands as a user message in the supervisor's own durable log and does not bypass the session log, the request-header cache, or the compaction path.

### Directory tool schema

#### What the model sees

The generated [`supervisor_list_sessions` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-system-supervisor): an empty parameter object returning a bounded, deterministically ordered page of every live and persisted session across all workspaces — id, optional title, cwd, parent, origin, and preset, creation time, live/persisted flags, agent status, and archived state, plus `total` and `truncated`. It is injected only into the dedicated supervisor session, never by a preset.

#### Token effect

Fixed schema cost per call; the result grows with the bounded page (default 200 rows).

#### KV Cache effect

Prefix-stable; the schema does not change at runtime.

## Known Limitations and Deferred Work

- **No cross-session command surface** — this landing owns discovery (the read-only directory tool) and read-only observation only; arbitrary session commands, an `apiproxy` RPC surface, and the Web GUI supervision panel are deferred to later landings.
- **Enable is a deployment step** — the shipped Web row mounts `enabled: false`; opting this user deployment in and its Host restart belong to a later integration landing.
- **Model route** — the supervisor resolves its model from explicit `provider`/`model` config, then the deployment's default model; absent both, the supervisor exists but cannot answer until a route is configured.
- **Live-append only** — the relay observes events appended after it arms; a session's pre-existing history is not replayed into the supervisor.
