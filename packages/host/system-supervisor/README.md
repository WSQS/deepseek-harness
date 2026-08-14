# @deepseek-ai/dsh-host-system-supervisor

English | [中文](README.zh.md)

The Host-owned system supervisor is a two-plane construct: a control-plane runtime (`apply`, mounted on the Host) plus one dedicated AI Supervisor Session. The runtime maintains the supervisor's durable identity, creates or resumes its session, and relays a read-only, bounded stream of every other live session's committed activity into its inbox. Observation is global across the current Host — an unrelated root session in another workspace is observed exactly like a subagent — and it is strictly read-only: it never mutates the observed subject, and its own output can never re-enter the relay.

The supervisor identity is Host-owned and durable, not asserted by a log marker or a preset: on first use the runtime mints a UUID, persists it as the `system-supervisor` settings section's `sessionId`, and creates the session under that exact id; on a later start it restores that same session. An ordinary session therefore cannot claim the role, and a fork (which gets a fresh id) does not inherit it. Creation and resume never start a turn — only a real observation batch wakes the supervisor.

The feature is **off by default** (`enabled: false`): with it disabled the plugin injects nothing and the default mode behaves exactly as before, so disabling or removing it leaves no residue. It does not widen the sandbox, approval, or file-permission policy; a Supervisor turn obeys the same permission boundary as any other session.

Observation selection covers other sessions' `user/message` (human, coordinator, subagent-report, and subagent-settled sources), the final `assistant/message`, and `goal/change` status mutations. Streaming chunks, tool events, synthetic plugin context, the supervisor's own session, and Team Manager `manager-observation` mirrors are excluded. Records accumulate into a bounded batch (`maxBatchSize` records or `maxBatchMs` milliseconds, whichever is first) delivered as one message whose source is the dedicated `supervisor-observation` kind, which sits outside the selection set and therefore cannot be fed back.

## Model Experience

The dedicated session is composed from the shipped `system-supervisor` agent preset, which supplies the full management-behavior contract and the standard tool catalog; the runtime itself injects no prompt section. On activity, the supervisor receives one user-role observation-batch message per flush. Each batch carries a one-line header and one labeled, truncated excerpt per record. Observation is the only additional model-visible surface this package adds; it assembles no provider request on its own.

#### KV Cache effect

None beyond ordinary request assembly. Observation batches append to the supervisor session's own durable log as user messages; they do not bypass the session log, the request-header cache, or the compaction path.

## Known Limitations and Deferred Work

- **No cross-session command surface** — this landing owns discovery and read-only observation only; arbitrary session commands, an `apiproxy` RPC surface, and the Web GUI supervision panel are deferred to later landings.
- **Enable is a deployment step** — the shipped Web row mounts `enabled: false`; opting this user deployment in and its Host restart belong to a later integration landing.
- **Model route** — the supervisor resolves its model from explicit `provider`/`model` config, then the deployment's default model; absent both, the supervisor exists but cannot answer until a route is configured.
- **Live-append only** — the relay observes events appended after it arms; a session's pre-existing history is not replayed into the supervisor.
