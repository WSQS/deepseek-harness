# Agent Note: System Supervisor Host 控制平面

Status: implemented

[English](2026-08-14-system-supervisor-control-plane.md) | 中文

## 问题

会话级 Team Manager 只能协调自身的存活 subagent 树。它的权威、血缘、观察中继和 follow-up 操作被有意限制在该树中，因此 preset 或 prompt 无法安全地发现并指挥同一 Host 中的无关会话。

系统级管理者需要持久身份、Host 全局发现与已提交活动观察，以及一种受控方式把工作排入另一个存活 Agent，同时不继承该 Agent 的权限或生命周期所有权。在操作者显式启用该功能之前，部署行为还必须保持不变。

## 决策

系统监督是一个双平面构造：

1. 由 Host 持有的 **Supervisor Runtime** 负责身份、发现、观察、命令准入与生命周期。
2. 一个专用 AI **Supervisor Session** 接收 Host 注入的模型接口，并执行规划、委派、协调与汇总。

已发布的 Web profile 以 `enabled: false` 挂载 `@deepseek-ai/dsh-host-system-supervisor`。启用该行后，运行时会在 Host settings 中铸造并持久化一个 UUID，以该精确 id 创建会话，并在其 Agent scope 内挂载 `system-supervisor` preset。恢复前，持久 header 必须继续记录保留的 Supervisor 工作区、固定 preset、无 fork 或 subagent 血缘以及顶层委派深度；被重定向或过期的 settings id 会让启动失败，而恢复始终挂载固定 preset。一个作用域内的 `agent/created` listener 会在首个受支持的启动驱动扩展点 `agent/session-start` 之前捕获注册表已发布的确切 Agent，并绑定其 Supervisor capability。应用根结构性持有 Agent handle，因此 plugin effect teardown 不会与运行时的有序释放竞争。owner Fiber 的 dispose 通知会在 Agent 创建仍处于 pending 时同步关闭根工作以及命令与观察准入。teardown 事务会取消根、打开后代截止、按 child-first 顺序 drain Supervisor 持有的 continuable descendants，随后 dispose 根 handle。如果发布发生在更早的 owner 截止之后，创建 listener 不授予 capability，而会捕获并取消正在关闭的根、启动同一后代 drain，并让最终返回的 handle 加入该事务。preset 从不授予或证明 supervisor 权威，创建或恢复本身也不会启动模型 turn。

观察平面消费 Host 内其他所有会话已提交的 `session/event` 记录。它选择 human、coordinator、subagent-report 与 subagent-settled 输入中的有界可见文本、只在匹配 `turn/end` 提交时选取的终态可见文本 assistant 输出，以及 goal 状态变更；按目标序列号去重；施加批次、摘录、积压与投递间隔上限；并向 Supervisor Session 追加一条持久的 `supervisor-observation` user 消息。所有 reasoning block、中间 assistant 工具调用步骤、工具流、合成上下文、Supervisor 命令、Supervisor Session 自身与 Team Manager 镜像都会被排除，以防产生虚假完成信号、披露 reasoning、放大和回声。

`supervisor_list_sessions` 暴露一个严格只读、有界、按最新创建时间优先排序的目录，由每个工作区中的存活 Agent 状态与持久 session-query 记录组装而成。每行精确披露 liveness、persistence、archive 状态、Agent 状态、preset、origin、创建时间、cwd、title 与血缘元数据。只有当 `origin === 'subagent'` 时，`parentSession` 才是直接 subagent 父级；否则它可能是 fork 血缘。

`supervisor_send_message` 只接受来自精确专用 Supervisor Agent 的调用，并拒绝自身目标或缺失的存活 Agent。普通 Agent 准入会认证精确注册表条目并调用 `Agent.followup()`；其同步发送准入要么持久插入 FIFO 下一轮消息，要么在生命周期 dispose 开始后拒绝。注册表可能在 drain 期间仍保留 Agent 可见，因此仅凭注册表存活状态绝不授权插入。基于会话的 subagent 经过一个绑定到确切在线 Supervisor Agent 的可撤销 continuation capability 路由。continuation manager 在内部构造 sender 归因与 command 身份，在 child 锁内重新校验 capability 与确切 Agent 的存活状态，只接受存活 continuable activation，并拒绝 one-shot、正在关闭、冷态、陈旧 owner 与已 dispose capability 的目标。调用方中止或 capability dispose 会立即拒绝排队中的命令，其保留的 FIFO 槽位稍后不会执行任何准入。Host 会先 dispose 该 capability，再 dispose Supervisor Agent。

成功接收的命令会在目标 inbox 中持久插入一条带标识的消息，来源为 `{ kind: 'supervisor', form: 'relay', senderSessionId, commandId }`。普通 Agent 路径使用工具调用 `CallId`；continuable child 路径由 continuation manager 在内部铸造不透明 `CallId`。之后领取时，同一消息被记录为 `user/message`。工具报告 inbox 插入，而不是任务完成，目标之后的取消仍可能丢弃尚未领取的工作。目标保留既有 sandbox、approval、文件系统、生命周期、settlement 与父级所有权；后续终态可见文本回答会在其 turn ending 提交后通过普通观察中继返回。

Supervisor Session 的持久日志、goal 与 todo 状态仍是当前协调记录。独立 Assignment ledger、冷会话命令或恢复、跨进程协调、API 控制接口、scheduler 与专用 GUI 面板不属于本决策。

## 考虑过的替代方案

### 让 preset 声称 System Supervisor 身份

拒绝。prompt 文本是模型输入，不是权威来源，而且任何普通会话都能选择或复制它。

### 复用 Team Manager 的血缘与 follow-up 路由

拒绝。Team Manager 的存活后代范围与父级所有权是有意设置的安全属性；扩大它们会混淆会话级编排与 Host 控制平面权威。

### 直接写入冷会话日志

本次实现拒绝。仅持久追加无法拥有恢复、取消、activation、settlement 或命令去重策略。冷命令执行需要独立的生命周期决策。

### 在任何命令接口之前先增加 Assignment ledger

暂缓。持久 command id 与目标消息来源已经为可用的存活命令 MVP 提供足够关联。只有在重叠 assignment、重启重建与 disposition 查询一起实现时，ledger 才有充分依据。

### 把专用 GUI 作为第一个可用入口

暂缓。专用会话已经出现在现有 Web 会话列表中，并暴露面向模型的控制平面。dashboard 可以在后续消费状态与 assignment API，而无需阻塞核心能力。

## 后果

- 系统权威由 Host 持有且 fail-closed；复制 prompt、preset 或日志不能创建另一个 supervisor，把 settings id 重定向到元数据不匹配的持久会话也不能任命一个。
- 操作者可以启用一个可用的中央管理者，而功能关闭时普通会话行为保持不变。
- 发现覆盖存活与持久会话，而命令准入有意更窄，仅支持存活目标。
- 命令绝不操纵正在执行的 turn；它们插入后续 FIFO 工作，并保留目标既有的安全与所有权策略，包括取消未领取输入的能力。
- 命令 id 提供持久审计关联，但由于没有 assignment disposition ledger，Supervisor 必须避免会产生歧义的重叠命令。
- 观察是有界的已提交活动，不是完整历史重放；所有 reasoning block 都留在其来源会话内，终态 assistant 文本会等待权威 turn ending，溢出会被披露，目标更早的历史不会回填。
- 身份、存活准入、观察高水位与 capability 撤销都在进程内，不协调共享同一存储的多个 Host。

## 验证

- `packages/host/system-supervisor/tests/` 证明首次使用与重启身份、持久 header 重定向拒绝、启动拒绝与启动／dispose 回滚、`agent/session-start` 前的 capability／根捕获、延迟发布截止与后代 drain、Session 发布期间可重入截止的恢复、Supervisor 持有的 continuable descendant teardown、终态输出选择、经真实 provider request 验证的全部 reasoning block 排除、有界观察、完整目录渲染、scope 工具、精确调用方检查、直接 Agent 投递与绑定 capability 的 subagent 路由。
- `packages/subagent/subagent/tests/supervisor-followup.spec.ts` 证明确切 Agent capability 绑定、同步撤销、同 id 陈旧替换拒绝、原子存活 continuation 准入、在被占用 child 锁之后由调用方中止和 capability 撤销触发的立即结算、废弃槽位的 FIFO 健康与零准入、内部来源构造及持久 parent 的 settlement 所有权。
- `apps/cli/tests/web-agent-presets.e2e.ts` 证明 preset 提供行为但不授予 Host 专属工具。
- `apps/web/tests/system-supervisor-flow.snapshot.ts` 以 keyless 方式启动已发布 Web Loader 组合，并快照普通 Agent 与真实 continuable child 两条命令路由，包括运行时铸造的 continuation command 身份、在线 Activation 准入、FIFO 下一轮执行、持久 parent settlement、turn 完成后的终态观察，以及 Supervisor 日志与 provider request 对 reasoning 的排除。
- `packages/util/atomic-write/tests/atomic-write.spec.ts` 证明共享 writer 会对有界的瞬时目标句柄竞争重试；System Supervisor runtime 测试证明首次身份通过真实 settings provider 持久化并在重启后复用。

## 参考

- [Assignment ledger 后续](../../proposed/feature/2026-08-14-system-supervisor-assignment-ledger.md)
- [Team Manager subagent 观察](../feature/2026-08-14-team-manager-subagent-observation.md)
- [`@deepseek-ai/dsh-host-system-supervisor` README](../../../../packages/host/system-supervisor/README.md)
