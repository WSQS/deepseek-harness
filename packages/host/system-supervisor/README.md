# @deepseek-ai/dsh-host-system-supervisor

English | [中文](README.zh.md)

The Host-owned System Supervisor is a two-plane construct: one Host control-plane runtime plus one dedicated AI Supervisor Session. When enabled, the runtime maintains the session's durable identity, creates or resumes it, relays a bounded stream of other sessions' committed activity into its inbox, and injects Host-only discovery and command tools. A resumed identity must retain the reserved workspace, the `system-supervisor` preset, and top-level provenance; a mismatch fails startup. The preset supplies model behavior but never grants authority, so copying or selecting it cannot create another System Supervisor.

Observation and discovery cover every workspace of the current Host. `supervisor_list_sessions` returns a bounded, newest-first directory of live and persisted top-level, forked, and subagent sessions. The directory is read-only: it never resumes, wakes, writes, or reads a subject log beyond the title projection already owned by session-query.

The directory intentionally sends each listed session's absolute `cwd` and log-derived `title` to the Supervisor Session's configured model provider; it grants no file or log access beyond those fields. Interpret `parentSession` together with `origin`: when `origin === 'subagent'`, it is the durable direct subagent parent; otherwise it may describe fork lineage rather than a worker-tree edge.

`supervisor_send_message` sends one next-turn command to another live session. A live ordinary Agent whose waking sends remain open accepts through its inbox; a session-backed subagent routes through an exact-Supervisor-Agent-bound continuation capability and must be a live continuable subagent. Cold sessions, one-shot subagents, closing targets, and the Supervisor Session itself are rejected and never resumed. Caller abort or capability revocation while a continuable command waits for the child lock rejects promptly, and its retained FIFO slot later admits nothing. Acceptance durably inserts an identified inbox message with source `{ kind: 'supervisor', form: 'relay', senderSessionId, commandId }`; the ordinary-Agent path uses the Supervisor tool-call id, while the continuation manager mints the continuable-child command id and source internally. When the target claims it, the same message becomes its `user/message`. The tool returns after insertion, not after the target answers. Later target cancellation can discard unclaimed work, so execution is confirmed by terminal target text that returns only after its turn ends.

The target retains its existing sandbox, approval, filesystem, lifecycle, and settlement policy. A Supervisor command cannot widen authority, take parent ownership, redirect settlement, or bypass an `approval=never` decision. The command itself is excluded from observation to prevent echo. A later assistant answer contributes only its visible text when its successful or max-token turn ending commits; intermediate assistant tool-call steps are not reported as completion, and reasoning blocks from every observed user or assistant message are never relayed.

The supervisor identity is Host-owned and durable, not asserted by a log marker or preset. On first use the runtime mints a UUID, persists it in the `system-supervisor` settings section, and creates the session under that exact id. A later start resumes only when the persisted header still records the reserved Supervisor workspace, the `system-supervisor` preset, no fork or subagent lineage, and top-level delegation depth; otherwise startup fails without mounting the Agent. A scoped `agent/created` listener captures the exact published Agent and binds command authority before `agent/session-start`. The application root structurally owns the Agent handle, so plugin-effect teardown cannot race its ordered release. Owner unload closes root work plus command and observation admission synchronously, including while Agent creation is pending; one teardown transaction then cancels the root, drains the Supervisor's continuable descendants child-first, joins startup, disposes the handle, and preserves independent cleanup failures. A root published after the cutoff receives no command authority, is cancelled, and joins the same descendant-drain transaction. Creation and resume never start a turn — only a user message or a real observation batch wakes the Supervisor.

The feature is **off by default** (`enabled: false`). With it disabled the plugin mounts no runtime, creates no session, and injects no tools, so ordinary session behavior remains unchanged.

## Enable

Override the shipped Web row in a profile or home patch layer, then restart the Host:

```yml
- id: system-supervisor
  config:
    enabled: true
```

The Supervisor uses the deployment's default model route. If no default route is configured, set both `provider` and `model` in the same row. After restart, the dedicated `system-supervisor` session appears in the ordinary session list and can be opened like any other session. If workspace grouping hides the reserved workspace, choose **View options → In one list**.

## Configuration

| Field | Default | Meaning |
|---|---:|---|
| `enabled` | `false` | Mount the runtime and dedicated session. |
| `provider`, `model` | deployment default | Explicit Supervisor model route; both are required for an override. |
| `maxBatchSize` | `64` | Maximum observation records per delivered message. |
| `maxBatchMs` | `500` | Maximum wait after the first record before batching. |
| `maxObservationChars` | `2000` | Character bound for each observed excerpt. |
| `maxPendingRecords` | `512` | Relay backlog bound before oldest-record dropping. |
| `minDeliveryIntervalMs` | `1000` | Minimum interval between observation deliveries. |

Observation selection covers other sessions' human, coordinator, subagent-report, and subagent-settled `user/message` events, terminal visible-text assistant answers selected at committed `turn/end`, and `goal/change` status mutations. Every reasoning block, intermediate assistant tool-call step, streaming chunk, tool event, synthetic plugin context, Supervisor command, the Supervisor Session itself, and Team Manager observation mirror is excluded. The relay de-duplicates by per-session sequence, drops the oldest records on overflow, and reports the dropped count in the next delivery.

## Model Experience

### Observation batch

#### What the model sees

One user-role message per delivery, sourced `{ kind: 'supervisor-observation', form: 'recall' }`, with a header and one labeled, bounded excerpt per observed record. The batch is a committed-activity signal, not a complete history replay; overflow disclosure tells the model when records were lost.

#### Token effect

A fixed header plus one excerpt line per record, each bounded by `maxObservationChars` and the delivery by `maxBatchSize`.

#### KV Cache effect

Append-only: every batch lands in the Supervisor Session's durable log and follows the ordinary request-header, compaction, and cache paths.

### Directory tool schema

#### What the model sees

The generated [`supervisor_list_sessions` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-system-supervisor): an empty parameter object returning `total`, `truncated`, and bounded session rows containing id, optional title, cwd, `parentSession`, origin, `agentPreset`, creation time, live/persisted flags, Agent status, and archived state.

#### Token effect

Fixed schema cost per request; result size grows with the bounded page (default 200 rows).

#### KV Cache effect

Prefix-stable; the schema does not change at runtime.

### Command tool schema

#### What the model sees

The generated [`supervisor_send_message(target_session_id, message)` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-system-supervisor). A successful result contains `commandId`, `messageId`, and `targetSessionId` and confirms durable insertion into the target's next-turn inbox; later cancellation can still discard it before claim. A failure states that nothing was delivered.

#### Token effect

Fixed schema cost plus the command message and a short acceptance or failure result. A terminal text target answer arrives later as a separate observation after its turn ending commits.

#### KV Cache effect

The command call and result append to the Supervisor Session; the accepted command appends to the target Session. Both use the ordinary durable history and compaction paths.

## Known Limitations and Deferred Work

- **Live command targets only** — cold sessions are discoverable but not resumed by Supervisor commands; one-shot subagents are never converted into continuable work.
- **No assignment ledger** — command ids provide durable correlation, but overlapping commands and cross-restart disposition aggregation remain the Supervisor Session's own goal/todo/log responsibility.
- **No dedicated RPC or GUI panel** — the usable surface is the dedicated session in the existing Web session list; `apiproxy` control operations and a supervision dashboard remain later work.
- **Live-append observation only** — the relay observes events appended after it arms; it does not replay a subject's earlier history.
- **One Host process** — identity, live Agent admission, and observation high-water marks do not coordinate multiple Host processes sharing storage.
