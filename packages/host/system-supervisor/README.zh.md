# @deepseek-ai/dsh-host-system-supervisor

[English](README.md) | 中文

由 Host 持有的 System Supervisor 是一个双平面构造：一个 Host 控制平面运行时加上一个专用 AI Supervisor Session。启用后，运行时维护该会话的持久身份、创建或恢复它、把其他会话已提交活动的有界流中继进它的 inbox，并注入仅由 Host 授予的发现与命令工具。恢复的身份必须继续使用保留工作区、`system-supervisor` preset 与顶层来源；不匹配时启动失败。preset 只提供模型行为，绝不授予权威，因此复制或选择它不能创建另一个 System Supervisor。

观察与发现覆盖当前 Host 的每个工作区。`supervisor_list_sessions` 返回一个有界、按最新创建时间优先排序的目录，其中包含存活与已持久化的顶层、fork 和 subagent 会话。该目录严格只读：它绝不恢复、唤醒或写入目标，也不读取 session-query 已拥有的 title 投影之外的目标日志。

该目录会有意把每个所列会话的绝对 `cwd` 与由日志推导的 `title` 发送给 Supervisor Session 所配置的模型提供方；这不会授予这些字段之外的文件或日志访问权。必须结合 `origin` 解释 `parentSession`：当 `origin === 'subagent'` 时，它是持久的 subagent 直接父边；否则它可能描述 fork 血缘，而不是工作者树边。

`supervisor_send_message` 向另一个存活会话发送一条下一轮命令。唤醒发送仍开放的存活普通 Agent 通过自身 inbox 接收；基于会话的 subagent 则经过绑定到确切 Supervisor Agent 的 continuation capability，并且必须是存活的 continuable subagent。冷会话、one-shot subagent、正在关闭的目标以及 Supervisor Session 自身都会被拒绝且绝不恢复。当 continuable 命令等待 child 锁时，调用方中止或 capability 撤销会立即拒绝，其保留的 FIFO 槽位稍后不会准入消息。准入成功会持久插入一条带标识的 inbox 消息，其来源为 `{ kind: 'supervisor', form: 'relay', senderSessionId, commandId }`；普通 Agent 路径使用 Supervisor 工具调用 id，而 continuation manager 会在内部铸造 continuable child 的 command id 与来源。目标领取该消息时，同一消息成为其 `user/message`。工具在插入后返回，不等待目标回答。目标之后的取消仍可能丢弃尚未领取的工作，因此要用目标 turn 结束后才返回的终态文本确认执行。

目标保留既有的 sandbox、approval、文件系统、生命周期与 settlement 策略。Supervisor 命令不能扩大权威、取得父级所有权、重定向 settlement，也不能绕过 `approval=never` 决定。命令本身被观察选择排除以防回声。后续 assistant 回答只会在其成功或达到 token 上限的 turn ending 提交时贡献可见文本；中间 assistant 工具调用步骤不会被报告为完成，任何被观察 user 或 assistant 消息中的 reasoning block 都绝不会被中继。

监督者身份由 Host 持有且持久，不通过日志标记或 preset 自证。首次使用时，运行时铸造一个 UUID，把它持久化进 `system-supervisor` settings 段，并以该精确 id 创建会话。之后启动时，只有当持久 header 仍记录保留的 Supervisor 工作区、`system-supervisor` preset、无 fork 或 subagent 血缘以及顶层委派深度时才会恢复；否则启动失败且不会挂载 Agent。一个作用域内的 `agent/created` listener 会在 `agent/session-start` 之前捕获确切已发布 Agent 并绑定命令权威。应用根结构性持有 Agent handle，因此 plugin effect teardown 不会与其有序释放竞争。owner unload 会同步关闭根工作以及命令与观察准入，即使 Agent 创建仍处于 pending；随后由单一 teardown 事务取消根、按 child-first 顺序 drain Supervisor 的 continuable descendants、等待启动收束、dispose handle，并保留彼此独立的清理失败。截止之后才发布的根不会获得命令权威，而会被取消并加入同一后代 drain 事务。创建与恢复都不会启动 turn——只有用户消息或真实观察批次才会唤醒 Supervisor。

该功能**默认关闭**（`enabled: false`）。关闭时插件不挂载运行时、不创建会话，也不注入工具，因此普通会话行为保持不变。

## 启用

在 profile 或 home patch 层覆盖已发布的 Web 行，然后重启 Host：

```yml
- id: system-supervisor
  config:
    enabled: true
```

Supervisor 使用部署的默认模型路由。如果没有默认路由，请在同一行同时设置 `provider` 与 `model`。重启后，专用 `system-supervisor` 会话会出现在普通会话列表中，可以像其他会话一样打开。如果工作区分组隐藏了保留工作区，请选择 **View options → In one list**。

## 配置

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `enabled` | `false` | 挂载运行时与专用会话。 |
| `provider`、`model` | 部署默认值 | 显式 Supervisor 模型路由；覆盖时必须同时提供。 |
| `maxBatchSize` | `64` | 每条投递消息最多包含的观察记录数。 |
| `maxBatchMs` | `500` | 第一条记录到达后等待成批的最长毫秒数。 |
| `maxObservationChars` | `2000` | 每条观察摘录的字符上限。 |
| `maxPendingRecords` | `512` | 丢弃最旧记录前的中继积压上限。 |
| `minDeliveryIntervalMs` | `1000` | 两次观察投递之间的最小毫秒间隔。 |

观察选择覆盖其他会话中来源为 human、coordinator、subagent-report 与 subagent-settled 的 `user/message`、在已提交 `turn/end` 上选取的终态可见文本 assistant 回答，以及 `goal/change` 状态变更。所有 reasoning block、中间 assistant 工具调用步骤、流式 chunk、工具事件、合成 plugin 上下文、Supervisor 命令、Supervisor Session 自身以及 Team Manager 观察镜像都会被排除。中继按每个会话的序列号去重，在溢出时丢弃最旧记录，并在下一次投递中报告丢弃数量。

## 模型体验

### 观察批次

#### 模型看到的内容

每次投递产生一条 user 角色消息，来源为 `{ kind: 'supervisor-observation', form: 'recall' }`，包含头部以及每条被观察记录的一段带标签、有界摘录。该批次是已提交活动信号，不是完整历史重放；发生溢出时，模型会看到记录丢失说明。

#### Token 影响

固定头部加上每条记录一行摘录；单条受 `maxObservationChars` 约束，整次投递受 `maxBatchSize` 约束。

#### KV Cache 影响

仅追加：每个批次都落入 Supervisor Session 的持久日志，并沿用普通 request-header、compaction 与缓存路径。

### 目录工具 schema

#### 模型看到的内容

已生成的 [`supervisor_list_sessions` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-system-supervisor)：一个空参数对象，返回 `total`、`truncated` 与有界会话行；每行包含 id、可选 title、cwd、`parentSession`、origin、`agentPreset`、创建时间、live/persisted 标志、Agent 状态与归档状态。

#### Token 影响

每个请求支付固定 schema 成本；结果大小随有界页面增长（默认 200 行）。

#### KV Cache 影响

前缀保持稳定；schema 不会在运行时改变。

### 命令工具 schema

#### 模型看到的内容

已生成的 [`supervisor_send_message(target_session_id, message)` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-system-supervisor)。成功结果包含 `commandId`、`messageId` 与 `targetSessionId`，并确认命令已持久插入目标的下一轮 inbox；之后的取消仍可能在领取前丢弃它。失败结果会明确说明没有投递任何内容。

#### Token 影响

固定 schema 成本，加上命令消息以及简短的准入成功或失败结果。目标的终态文本回答会在 turn ending 提交后作为独立观察到达。

#### KV Cache 影响

命令调用与结果追加到 Supervisor Session；成功接收的命令追加到目标 Session。二者都沿用普通持久历史与 compaction 路径。

## 已知限制与暂缓事项

- **仅支持存活命令目标**——冷会话可以被发现，但 Supervisor 命令不会恢复它们；one-shot subagent 也绝不会被转换为 continuable 工作。
- **没有 assignment ledger**——命令 id 提供持久关联，但重叠命令与跨重启处置聚合仍由 Supervisor Session 自身的 goal、todo 与日志承担。
- **没有专用 RPC 或 GUI 面板**——可用入口是现有 Web 会话列表中的专用会话；`apiproxy` 控制操作与监督仪表板留待后续。
- **观察仅覆盖实时追加**——中继只观察布防后追加的事件，不重放目标更早的历史。
- **仅限单 Host 进程**——身份、存活 Agent 准入与观察高水位不会协调共享同一存储的多个 Host 进程。
