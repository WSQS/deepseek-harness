# Agent Note: child model routing inherits the parent effective route

Status: implemented

English | [中文](2026-08-16-child-route-inherits-parent-effective-route.zh.md)

## Problem

`resolveChildAgentOptions` seeded a child's provider/model from the parent's static `Agent.options` snapshot. That snapshot is written once at session create/resume from the deployment default, while the session's live model selection (the UI picker) never updates it. When a user switches a running session's model, `agent.options` keeps the old default, so every newly delegated child resolved to a route nothing served and failed inside the adapter with `NO_ADAPTER` on its first request. The parent ran fine; the child failed silently at the boundary — the parent only saw "subagent run failed".

## Decision

A child inherits the parent's effective route: the latest logged `request/header` config first, then the seeded `options` snapshot. `effectiveParentRoute(parent)` reads `parent.session.requestHeader()?.config` and falls back to `parent.options.provider/model`; `resolveChildAgentOptions` uses it while `maxTokens` still comes only from `parent.options.maxTokens` (never the logged header's materialized value). An explicit per-child `agentOptions` override still wins. The continuable descriptor records the same effective route at creation, so a cold resume rebuilds the route the child actually ran under; the field semantics are unchanged — only the recorded value source ([continuable background subagents](../feature/2026-07-21-continuable-background-subagents.md)).

The resolved route is asserted before any child is published: `assertChildRouteServed` folds into `resolveChildAgentOptions` (in-process only) and throws `SubagentError` code `CHILD_ROUTE_UNSERVED`, naming the provider, the model when present, and the registered provider list. One-shot spawn/fork and continuable starts both pass through `resolveChildAgentOptions`, so the fold covers every in-process path; `SubagentRuntime.start` and out-of-process providers (ACP) are untouched.

## Boundary with the single-source-of-truth refactor

This is the smaller fix (decision C), not the seam refactor (decision A). It does not promote the live selection into the agent as the single source of truth, and it does not touch `api-proxy`'s `selectModel`/`agentOptions`/`selectionFor`. It aligns the subagent seam with the durable-selection tier the picker already logs — see [the default model follows the picker](../feature/2026-08-07-default-model-follows-the-picker.md). `SUBAGENT_DESCRIPTOR_VERSION` is not bumped: the descriptor field semantics are unchanged, only the recorded value source.

## Alternatives considered

**Promote the live selection into the agent (decision A).** The most intuitive follow-the-parent behavior, but it requires moving the selection out of api-proxy's WeakMap into the agent and re-seeding options on resume — a seam refactor deferred behind this fix.

**Drop inheritance; child route = deployment default + explicit override only.** Predictable but changes the documented inheritance contract and loses follow-the-parent behavior.

**Sync `agent.options` when the live selection changes and re-seed on resume.** Removes the drift at its source but touches the picker/default machinery this fix deliberately avoids.

## Consequences

A child now follows the route the parent actually ran, and an unserved route fails loudly at the delegation boundary with an actionable message before any child is published. In-process providers are covered by construction; out-of-process providers keep their own routing. The change does not remove the underlying snapshot drift in `agent.options` — decision A remains the follow-up. Related: WSQS #7.
