# Agent Note: 覆盖所有 DSH 会话与 agent 的 System Supervisor 控制平面

Status: proposed

[English](2026-08-14-system-supervisor-control-plane.md) | 中文

## 问题

[会话级 Team Manager 模式](../../implemented/feature/2026-08-14-team-manager-subagent-observation.md)已经能让一个被标记的根会话观察自己的 subagent 树，但它是一个会话级 Team Manager，而非系统级监督者。它的作用范围止于自己的后代，像其他会话一样由人工创建，并消失在普通会话列表中。用户想要一个中央管理者，持续发现并观察当前 DSH Host 内所有工作区的全部 live 与 cold 会话及 agent，路由受控的跨会话命令，汇总状态，并在 Host 重启后存活——同时不扩大任何权限，也不在监督者缺席时改变默认模式。

## 提案

以双平面混合形态交付 System Supervisor：一个由 Host 所有的 Supervisor Runtime（Host 组合中的控制平面服务）加上一个专用的 AI Supervisor Session。Host 自动创建唯一的 Supervisor Session，并在重启后恢复它。当监督者启用时，观察与命令的作用范围在当前 Host 内都是全局的。Team Manager 这一名称保留给现有的会话级预设，它继续工作，但不能声称具有系统权威。规范术语见[术语表](../../../../docs/glossary.md#system-supervision)。

## 已确认决策

以下决策已锁定，且必须在后续每一次实现 landing 中成立：

1. System Supervisor 是 Host 服务与一个 AI 监督 Session 的混合体——两个平面，一个构造。
2. Host 自动创建唯一的专用 Supervisor Session，并在重启后恢复它。
3. 作用范围是当前 DSH Host 内所有工作区的全部 live 与 cold Session 及 Agent。
4. 启用后，观察与命令的作用范围均为全局。
5. 任何命令都绝不绕过目标执行的沙箱、审批或文件权限策略；当前的 `approval=never` 策略保持不变。
6. 当不存在 Supervisor 时，默认模式零行为变化，且完全可回退。
7. 旧 `manager-hub` 能力保留并更名为会话级 Team Manager；它不能自证系统权威。

## 安全不变量

- 观察是只读的：它中继活动，从不改变被观察对象。
- 命令始终经过目标现有的沙箱、审批与权限策略过滤；Supervisor 不能扩大自身权威。
- 每个 Host 恰好有一个 Supervisor Session；启动与恢复不得产生第二个权威会话。
- 启用 Supervisor 不改变已发布默认预设，也不改变普通会话行为。
- 禁用或移除 Supervisor 后，先前行为无残留地恢复。

## 考虑过的替代方案

**保留会话级星型拓扑。** 被否决，因为它只观察一个根会话的后代，无法触及该树之外的会话，因此不是系统级监督者。

**全局广播消息总线。** 被否决，因为持久化 Session 日志已经拥有这些消息；第二个存储会重复内容，并引入 envelope id、确认、回放顺序和租约。

**每个工作区一个监督者。** 被否决，因为已确认的作用范围是当前 Host 全局，按工作区拆分监督者会割裂状态与权威。

**DSH Host 之外的常驻守护进程。** 被否决，因为它会在 Host 自身的权限与会话模型之外新增第二套生命周期与控制面。

**新的持久化命令与状态存储。** 推迟：Supervisor Runtime 需要一个最小的 live 注册表用于发现与状态，但命令与观察沿用现有会话与消息路径，而非新的邮箱协议。

## 验收标准

- Host 枚举所有工作区中的全部 live 与 cold Session 及 Agent，Supervisor Session 持续获得其活动的只读视图。
- Host 创建唯一的 Supervisor Session，并在重启后恢复它，且不会出现第二个权威会话。
- Supervisor 命令只通过目标现有的沙箱、审批与权限策略（包括 `approval=never`）抵达目标 Session 或 Agent。
- 当不存在 Supervisor 时，默认预设与普通会话的行为与之前完全一致，禁用 Supervisor 不留残留。
- 会话级 Team Manager 完成更名，且不能自证系统权威。
- 实现以仓库的翻译、Agent Note 格式与测试门禁全部通过的状态落地，且现有 Web GUI 验证全局监督界面。

## 风险

Supervisor 集中了跨会话的可见性与控制权；最坏情况是 Supervisor 会话被攻陷或失控。缓解措施是只读观察、fail-closed 命令过滤、每个 Host 单一权威会话，以及默认行为不变。

全局观察可能让先前相互隔离的工作区内容暴露出来，因此控制平面不得把一个工作区的活动泄漏给无关会话。

启动与恢复必须幂等：会话创建与标记提交之间崩溃不得产生两个监督者，功能禁用后陈旧的监督者标记不得复活权威。

观察与命令中继会重新引入环路与放大风险；中继必须复用现有的环路抑制，并且绝不观察自身输出。
