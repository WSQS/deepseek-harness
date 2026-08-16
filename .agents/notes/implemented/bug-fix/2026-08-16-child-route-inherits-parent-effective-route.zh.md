# Agent Note: 子模型路由继承父级有效路由

Status: implemented

[English](2026-08-16-child-route-inherits-parent-effective-route.md) | 中文

## Problem

`resolveChildAgentOptions` 此前从父级的静态 `Agent.options` 快照中为子级播种 provider/model。该快照只在会话创建/恢复时根据部署默认值写入一次，而会话的在线模型选择（UI 模型选择器）从不更新它。当用户切换运行中会话的模型时，`agent.options` 仍保留旧默认值，于是每个新委派的子级都解析到一个没有任何 adapter 服务的路由，并在第一次请求时因 `NO_ADAPTER` 在 adapter 内部失败。父级运行正常；子级在边界静默失败——父级只看到“subagent run failed”。

## Decision

子级继承父级的有效路由：先取最新记录的 `request/header` 配置，再回退到 seed 的 `options` 快照。`effectiveParentRoute(parent)` 读取 `parent.session.requestHeader()?.config`，并回退到 `parent.options.provider/model`；`resolveChildAgentOptions` 使用它，而 `maxTokens` 仍然只来自 `parent.options.maxTokens`（绝不取已记录 header 的物化值）。显式的逐子级 `agentOptions` 覆盖仍然优先。可继续描述符在创建时记录同一有效路由，因此冷恢复重建的是子级实际运行所依据的路由；字段语义不变，只有记录值的来源变了（[continuable background subagents](../feature/2026-07-21-continuable-background-subagents.md)）。

解析出的路由会在任何子级发布之前被断言：`assertChildRouteServed` 折叠进 `resolveChildAgentOptions`（仅进程内路径），并抛出 code 为 `CHILD_ROUTE_UNSERVED` 的 `SubagentError`，点名 provider、存在时的 model 以及已注册 provider 列表。一次性 spawn/fork 与可继续启动都经过 `resolveChildAgentOptions`，因此该折叠覆盖了每一条进程内路径；`SubagentRuntime.start` 与进程外 provider（ACP）不受影响。

## 与单一真相源重构的边界

这是较小的修复（决策 C），不是 seam 重构（决策 A）。它不把在线选择提升为 agent 的单一真相源，也不改动 `api-proxy` 的 `selectModel`/`agentOptions`/`selectionFor`。它让 subagent seam 与模型选择器已经记录的持久化选择层级对齐——见 [the default model follows the picker](../feature/2026-08-07-default-model-follows-the-picker.md)。`SUBAGENT_DESCRIPTOR_VERSION` 不 bump：描述符字段语义不变，只有记录值的来源变了。

## Alternatives considered

**把在线选择提升进 agent（决策 A）。** 最直观的跟随父级行为，但需要把选择从 api-proxy 的 WeakMap 移入 agent，并在恢复时重新播种 options——这是一个被推迟到本次修复之后的 seam 重构。

**放弃继承；子级路由 = 部署默认值 + 显式覆盖。** 可预测，但改变了已文档化的继承契约，并失去跟随父级的行为。

**在在线选择变化时同步 `agent.options` 并在恢复时重新播种。** 从源头消除漂移，但触及本次修复刻意回避的选择器/默认值机制。

## Consequences

子级现在跟随父级实际运行的路由，未被服务的路由会在委派边界、任何子级发布之前响亮失败，并给出可操作的提示。进程内 provider 通过构造被覆盖；进程外 provider 保持自己的路由。此改动并未消除 `agent.options` 中底层的快照漂移——决策 A 仍是后续工作。关联：WSQS #7。
