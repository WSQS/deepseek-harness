# Agent Note: Session Reflector Host control plane

Status: implemented

[English](2026-08-16-session-reflector-control-plane.md) | 中文

## Problem

System Supervisor 把其他会话已提交活动的有界流推送进一个专用会话，并能向另一个存活 Agent 排队工作。这种推送中继与命令表面对按需只读分析而言形态不对：操作者或模型想要检查一个会话完整的已提交日志——其历史、当前目标与循环健康信号——而不唤醒它、不写入它，也不架设一个持续观察中继。

## Decision

会话反思是一个拉取式、严格只读的 Host 控制平面，与 System Supervisor 共用同样的双平面身份与生命周期形态，但没有命令权威与观察投递：

1. 由 Host 持有的 **Reflector Runtime** 拥有持久会话 id、带同样保留 header 校验（`agentPreset`、保留工作区、无 fork 或 subagent 血缘、顶层委派深度）的创建或恢复，以及工具注入。
2. 一个由 `session-reflector` preset 组装的专用 AI **Reflector Session** 接收两个 Host 注入工具并完成分析。

`reflector_list_sessions` 复用 supervisor 的 `listSupervisorDirectory` fold 与上界。`reflector_read_events` 通过 `sessionQuery.readSession` 把一个被观察日志折叠为 `{ mainSessionId, capturedThroughSeq, totalEvents, truncated, goal, signals, events }`。每条摘录都经过 `visibleCrossSessionText`，因此 reasoning block、工具结果 payload、工具调用参数与图片数据留在源会话；`goal` 是最新 `goal/change` 全量值（last-wins，clear tombstone 后为 null），`signals` 是在完整日志上计算得到的七个确定性健康指标（goal-blocked、turn-blocked、turn-error、consecutive-failure、subagent-unfinished、repeat-tool-loop、repeat-tool-call），每个阈值都是校验过的 Config 字段。两个工具在精确存活 Reflector Agent 之外都 fail closed，且读取工具拒绝 Reflector Session 自身。

**拉取，而非推送。** Reflector 只在其工具被调用时通过只读 `sessionQuery.readSession` 原语读取。它不维护中继、高水位、批处理或 follow-up capability，因此 teardown 是同步准入关闭加 handle dispose，没有 descendant drain。System Supervisor 仍是推送观察平面；两个运行时彼此独立，可分别启用。

**零回投。** 任何工具都不向被观察会话 append、flush、followup 或注入，也没有 `reflector/finding` 事件或新消息来源。Reflector 唯一的持久产出是它自己的会话日志，以普通 assistant 文本产生。

## Alternatives considered

### 复用 System Supervisor 的观察中继

被否决。推送中继需要批处理、去重、背压与投递速率上界才能保持有界，而且它在布防之前不回填任何内容。对完整日志的按需读取完全不需要这些；把两种语义折叠在一起会把有界存活流与完整历史读取耦合起来。

### 给 System Supervisor Session 加一个读取工具

被否决。supervisor 是带有命令权威与存活命令准入的管理人格。把一个全量日志、经隐私过滤的读取器折叠进去会扩大它的表面，却不分离只读分析的信任边界——而 Reflector 的存在正是为了保持这条边界狭窄。

### 向被观察会话写入持久 `reflector/finding` 事件或 `Session.append`

暂缓。一个 ignorable 的 `reflector/finding` 事件（或对被观察日志的 `Session.append` 注释）会让结论机器可读并在被观察会话中可重放，但它同时给了 Reflector 一条写路径，并且需要先有一个 ignorable 事件词汇决策，之后才谈得上消费者。拉取读取把结论作为自身会话的 assistant 输出返回，这对只读分析 MVP 已经足够，并让写回保证保持绝对。

## Consequences

- 反思权威 fail-closed 且由 Host 持有；复制提示词或 preset 不能创建另一个 Reflector，重定向 settings id 也不能任命一个。
- 读取 fold 是已提交日志的纯函数，因此其结果可仅由源会话重建，且绝不改动源会话。
- 即使 Reflector 读取完整日志，reasoning 与工具 payload 仍对其源会话保持私有，因为摘录经过跨会话可见性过滤。
- 信号是标注而非干预：Reflector 报告循环健康指标，模型决定其含义。
- Reflector 的结论不是持久、机器可读的 `reflector/*` 事件，也不会注释进被观察日志；未来的 ignorable 事件词汇可以在不改变只读表面的情况下补上这点。
- 身份与存活准入是进程本地的，不会协调共享同一存储的多个 Host。

## Verification

- `packages/host/session-reflector/tests/reflect.spec.ts` 证明纯 fold：范围选择（full/last_n_turns/seq_range）、类型过滤、字符上界与截断、隐私过滤、goal last-wins 与 clear tombstone，以及包括 run 重置在内的每个信号边界。
- `packages/host/session-reflector/tests/read-events-tool.spec.ts` 与 `list-sessions-tool.spec.ts` 证明精确存活 Agent 的 fail-closed 校验、自排除、参数校验，以及通过真实工具注册表在 executor 层面的 fold 与隐私。
- `packages/host/session-reflector/tests/reflector.spec.ts` 证明首次使用与重启身份、持久 header 重定向拒绝、启动拒绝、无 turn 的空闲专用会话创建、作用域工具注入，以及 fiber dispose 时的工具注册移除。
- `apps/web/tests/session-reflector-flow.snapshot.ts` 以 `enabled: true` 无密钥启动已发布 Web Loader 组合，断言单例会话、settings 持久、工具作用域，并通过真实目标会话钉住组装转录（模式提示词段加两个工具 schema）。

## References

- [System Supervisor Host control plane](2026-08-14-system-supervisor-control-plane.md)
- [`@deepseek-ai/dsh-host-session-reflector` README](../../../../packages/host/session-reflector/README.md)
