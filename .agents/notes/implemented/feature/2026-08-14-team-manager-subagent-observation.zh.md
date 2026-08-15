# Agent Note: Opt-in team manager observation over subagent Sessions

Status: implemented

[English](2026-08-14-team-manager-subagent-observation.md) | 中文

## 问题

可继续 subagent 图已经具备受管理团队所需的每个消息方向，但没有任何一个 Session 能看到完整对话。父级会收到直接 child 的显式 report 和 settlement notice，也可以通过 `send_message` 发送后续工作；浏览器还可以打开 child，让用户直接向它发送提示。这些用户直发消息留在 child Session 中，worker-to-worker coordinator 消息留在目标 Session 中，嵌套 child 的 report 则止于其直接 parent。因此，充当团队管理者的根会话可能在视图不完整的情况下做决定，尽管每条原始消息都已持久记录在同一 Session 树的某个位置。

缺少的是观察能力，而不是新的命令权限或新的存储系统。允许任意冷后代投递会削弱继续执行赖以保持安全的确切直接父级授权；另建持久消息总线则会复制 Session 日志，并在当前消费方尚不需要时提前引入确认、回放水位、去重和跨进程租约。

## 决策

部署通过 shipped defaults 之外的 agent-preset contribution 显式启用团队管理者观察。该 contribution 会向普通根会话追加 `subagent/manager-mode`，载荷为 `{ version: 1, managerSessionId: <该 Session id> }`；id 必须匹配，因此由 fork 种子继承该事件的 child 不会继承根角色。同一 preset 组合可以被可继续 child 继承，但其提示会把 delegated Session 指定为 worker，而标记监听器会跳过 `origin: 'subagent'` Session。

当 Host `agents` 服务可用时，`SubagentRuntime` 会监听提交后的 `session/event` feed。对于每条后代 `user/message`，它沿在线的持久 `parentSession` 链向上查找最近一个携带自身有效管理者标记的 Session。携带自身匹配标记的 Session 是管理者边界，不会被更早的已标记 fork 祖先观察。它会把四类来源镜像到该管理者的普通 inbox：

- worker 接受的 `{ kind: 'user' }` 用户直发消息；
- 发送方不是管理者本人的 `{ kind: 'coordinator' }` 消息；
- 嵌套的 `{ kind: 'subagent-report' }` 消息；
- 嵌套的 `{ kind: 'subagent-settled' }` 消息。

复制消息携带 `{ kind: 'manager-observation', form: 'relay', senderSessionId, targetSessionId, observedKind }`，增加一条面向模型的路由行，并把跨会话内容投影为非空白文本、工具名称标记与图片存在标记。推理、工具结果、工具调用参数、图片数据及未知 block 留在后代中。投影为空的普通消息会被省略；投影为空且由运行时撰写的 settlement 则保留其 summary。空闲管理者通过 `followup` 接收观察，运行中的管理者通过 `steer` 接收，因此并发批次会进入下一个 step，而不是每条观察各开启一个轮次。

直接 child 的 report 和 settlement 本来就会到达根管理者，因此不存在需要继续中继的已标记祖先。管理者发出的 coordinator 消息会被跳过，`manager-observation` 也不属于被选择的来源集合，所以中继无法自我放大。普通会话、未标记根会话和默认 preset 保持原有行为。

### 存储与界面

后代的原始 Session 与管理者认领后的观察消息是仅有的持久记录。不新增 storage domain、mailbox 表、确认机制或公共 RPC。现有 Web preset 标签负责标识已选择的管理者 preset，现有 subagent 目录继续作为团队树，打开 child 后仍沿用现有用户直发输入路径；不会引入并行的管理面板。

推荐使用由管理者直接拥有的扁平可继续 worker 池。这样每个控制目标都仍可使用现有的直接父级 `send_message` 操作。嵌套 agent 仍可被观察，但管理者直接向任意冷嵌套后代投递不属于此能力。

## 考虑过的替代方案

**新增持久化管理者消息总线。** 拒绝，因为 Session 日志已经拥有这些消息，当前需求是同进程协调。第二套存储需要 envelope id、确认、回放顺序、去重、背压和租约，同时复制已经持久化的内容。

**授权管理者向任意后代发送消息。** 拒绝，因为 `followup()` 刻意要求确切在线直接父级，并以该身份安全执行冷恢复。扩大投递权限需要独立的持久谱系授权和竞争协议；观察能力并不需要它。

**在浏览器中聚合。** 拒绝，因为浏览器标签页既不是模型上下文，也不是权威生命周期所有者。关闭或重新连接页面会改变管理者所知内容，headless 会话也会完全失去该能力。

**在 standard preset 中默认启用。** 拒绝，因为镜像消息会增加管理者上下文并改变编排语义。独立创作的 preset 让每个新会话显式选择该模式，同时保持所有现有 preset 不变。

## 后果

- 已标记管理者无需轮询每份 transcript，即可看到用户到 worker、非管理者 agent 间以及嵌套 report／settlement 流量。
- 每条非空可见投影及一条简短路由行都会增加管理者 token 成本；变化仅追加，并保留既有 KV cache 前缀。
- 中继要求一个在线的已标记管理者，以及同一进程中的在线 parent 链。如果管理者 inbox 已接受副本，但进程在管理者认领并写入日志前崩溃，观察副本可能丢失，而后代中的原始持久消息仍保留。
- 不新增控制权限。管理者通过对每个直接 worker 分别调用现有 `send_message` 进行广播；嵌套冷投递继续暂缓。
- 聚焦单元覆盖以 100% per-file coverage 固定标记继承、来源选择、可见投影与隐藏 payload 排除、空内容处理、两种调度路径、最近管理者遍历、循环抑制、缺失／循环祖先链、每种路由行与持久化冷恢复。真实 Loader 组合固定已提交消息路径与监听器卸载。
