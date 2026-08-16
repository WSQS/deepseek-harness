# @deepseek-ai/dsh-host-session-reflector

English | [中文](README.zh.md)

The Host-owned Session Reflector maintains one dedicated read-only analysis Session plus two Host-injected read tools. When enabled, the runtime creates or resumes the session under a durable Host-owned identity, and injects `reflector_list_sessions` and `reflector_read_events` into that session only. A resumed identity must retain the reserved workspace, the `session-reflector` preset, and top-level provenance; a mismatch fails startup. The preset supplies the read-only analysis persona but never grants authority, so copying or selecting it cannot create another Session Reflector.

The reflector is strictly read-only toward every subject session. `reflector_list_sessions` reuses the system supervisor's bounded, newest-first directory fold and never resumes, wakes, or writes any listed session. `reflector_read_events` reads one main session through the read-only `sessionQuery.readSession` primitive and folds its committed log into a bounded page plus deterministic loop-health signals. The fold is a pure function of the source log: reasoning blocks, tool-result payloads, tool-call arguments, and image data never cross into the Reflector Session, and no tool ever appends, flushes, follows up, or injects into another session. The Reflector's only durable output is its own session log.

The reflector identity is Host-owned and durable, not asserted by a log marker or preset. On first use the runtime mints a UUID, persists it in the `session-reflector` settings section, and creates the session under that exact id. A later start resumes only when the persisted header still records the reserved workspace, the `session-reflector` preset, no fork or subagent lineage, and top-level delegation depth; otherwise startup fails without mounting the Agent. Owner unload closes tool admission synchronously and disposes the live handle; there is no descendant drain or follow-up capability to clean up. Creation and resume never start a turn — only a user message wakes the Reflector.

The feature is **off by default** (`enabled: false`). With it disabled the plugin mounts no runtime, creates no session, and injects no tools, so ordinary session behavior remains unchanged.

## Enable

Override the shipped Web row in a profile or home patch layer, then restart the Host:

```yml
- id: session-reflector
  config:
    enabled: true
```

The Reflector uses the deployment's default model route. If no default route is configured, set both `provider` and `model` in the same row. After restart, the dedicated `session-reflector` session appears in the ordinary session list and can be opened like any other session. If workspace grouping hides the reserved workspace, choose **View options → In one list**.

## Configuration

| Field | Default | Meaning |
|---|---:|---|
| `enabled` | `false` | Mount the runtime and dedicated session. |
| `provider`, `model` | deployment default | Explicit Reflector model route; both are required for an override. |
| `maxReadChars` | `4000` | Ceiling on the read tool's per-excerpt `max_chars` argument. |
| `consecutiveFailureTurns` | `3` | Consecutive blocked/error/max-token turns (no human message between) that raise `consecutive-failure`. |
| `repeatReminderCount` | `3` | Injected `repeat-tool-reminder` notices that raise `repeat-tool-loop`. |
| `repeatToolCallCount` | `3` | Consecutive identical tool calls that raise `repeat-tool-call`. |

## Model Experience

### Read-events tool schema

#### What the model sees

The generated [`reflector_read_events` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-session-reflector): a required `session_id` plus optional `range` (`full`/`last_n_turns`/`seq_range`, default `last_n_turns`), `n`, `from_seq`/`to_seq`, `event_types`, and `max_chars`. `last_n_turns` selects the `n` highest turns and excludes events appended before the first turn; a session with no turns returns its complete log. The result reports `mainSessionId`, `capturedThroughSeq`, `totalEvents`, `truncated`, the latest `goal` (last-wins, `null` after a clear), deterministic `signals`, and the selected `events`. `goal` and `signals` summarize the complete session log; `events` reflect the selected range. Every excerpt is privacy-filtered: reasoning, tool-result payloads, tool-call arguments, and image data stay in the source session.

#### Token effect

Fixed schema cost per request; result size grows with the selected range and the per-excerpt `max_chars` bound.

#### KV Cache effect

Prefix-stable; the schema does not change at runtime.

### List-sessions tool schema

#### What the model sees

The generated [`reflector_list_sessions` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-session-reflector): an empty parameter object returning `total`, `truncated`, and bounded session rows containing id, optional title, cwd, `parentSession`, origin, `agentPreset`, creation time, live/persisted flags, Agent status, and archived state.

#### Token effect

Fixed schema cost per request; result size grows with the bounded page (default 200 rows).

#### KV Cache effect

Prefix-stable; the schema does not change at runtime.

## Known Limitations and Deferred Work

- **No `reflector/*` events** — the Reflector's findings stay in its own session log as ordinary assistant output; there is no durable machine-readable `reflector/finding` event or a new message source that other sessions can consume.
- **No cross-session `Session.append`** — the Reflector cannot annotate a subject session's log; by design it never writes another session, so durable annotations on the subject remain future work.
- **Read-only pull** — the Reflector reads on request; it does not proactively observe sessions the way the system supervisor's relay does.
- **One Host process** — identity and live-Agent admission do not coordinate multiple Host processes sharing storage.
