# @deepseek-ai/dsh-host-system-supervisor

[English](README.md) | 中文

宿主持有的系统监督者是一个双平面构造：一个控制平面运行时（`apply`，挂载在宿主上）加上一个专用的 AI 监督者会话。运行时维护监督者的持久身份，创建或恢复它的会话，并把其他每个存活会话已提交活动的只读、有界流式中继进它的 inbox。它还把一个宿主作用域、只读的目录工具（`supervisor_list_sessions`）注入专用会话，使监督者能枚举当前宿主全部工作区里每个存活与已持久化的会话——顶层与子代理皆然。观察对当前宿主是全局的——另一个工作区中一个不相关的根会话与一个子代理一样被观察——并且两个面都严格只读：它们从不修改被观察对象，监督者自身的输出也永远不能回流进中继。

监督者身份由宿主持有且持久，不通过日志标记或 preset 自证：首次使用时运行时铸造一个 UUID，把它作为 `system-supervisor` settings 段的 `sessionId` 持久化，并以该精确 id 创建会话；之后启动时恢复同一会话。因此普通会话无法宣称这一角色，fork（会得到全新 id）也不继承它。创建与恢复都绝不启动 turn——只有真实的观察批次才会唤醒监督者。

该功能**默认关闭**（`enabled: false`）：关闭时插件不注入任何东西，默认模式行为与之前完全一致，因此禁用或移除它不留下任何残留。它不扩大 sandbox、approval 或文件权限策略；监督者的 turn 与其他任何会话遵守相同的权限边界。

观察选择覆盖其他会话的 `user/message`（human、coordinator、subagent-report 与 subagent-settled 来源）、最终的 `assistant/message` 以及 `goal/change` 状态变更。流式 chunk、工具事件、合成 plugin 上下文、监督者自身的会话以及 Team Manager 的 `manager-observation` 镜像都被排除。记录累积进一个有界批次（`maxBatchSize` 条记录或 `maxBatchMs` 毫秒，先到者为准），随后中继按会话序列去重、约束积压（`maxPendingRecords`），并以最小节奏（`minDeliveryIntervalMs`）每条消息投递最多 `maxBatchSize` 条记录。溢出丢弃最旧记录，并把计数折叠进下一次投递，使监督者能看到观察已丢失。每条消息的来源是专用的 `supervisor-observation` kind——它位于选择集合之外，因此无法被回流。

## 模型体验

### 观察批次

#### 模型看到的内容

每个 flush 收到一条 user 角色消息，来源为 `{ kind: 'supervisor-observation', form: 'recall' }`，带一行头部，每条被观察记录带一行带标签、被截断的摘录——覆盖其他会话的 user、coordinator、subagent-report、subagent-settled、最终 assistant 与 goal-status 活动。运行时本身不注入 prompt 段；专用会话的 prompt 来自 shipped `system-supervisor` preset。

#### Token 影响

固定头部加上每条记录一行摘录，每条都受 `maxObservationChars` 限制。运行时自身不组装任何提供方请求。

#### KV Cache 影响

仅追加：每个批次作为 user 消息落入监督者自身的持久日志，不绕过会话日志、request-header 缓存或压缩路径。

### 目录工具 schema

#### 模型看到的内容

已生成的 [`supervisor_list_sessions` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-system-supervisor)：一个空参数对象，返回一个有界、确定性排序的页面，列出全部工作区的每个存活与已持久化会话——id、可选 title、cwd、parent、origin 与 preset、创建时间、live/persisted 标志、代理状态与归档状态，外加 `total` 与 `truncated`。它只注入进专用监督者会话，绝不通过 preset。

#### Token 影响

每次调用支付固定的 schema 成本；结果随有界页面增长（默认 200 行）。

#### KV Cache 影响

前缀保持稳定；schema 不会在运行时改变。

## 已知限制与暂缓事项

- **无跨会话命令面**——本 landing 只负责发现（只读目录工具）与只读观察；任意会话命令、`apiproxy` RPC 面与 Web GUI 监督面板都留待后续 landing。
- **启用是部署步骤**——已发布的 Web 行挂载 `enabled: false`；让本用户部署真正启用及其宿主重启属于后续集成 landing。
- **模型路由**——监督者先从显式 `provider`/`model` 配置解析模型，再回落到部署默认模型；两者皆无时，监督者存在但无法应答，直到配置好路由。
- **仅实时追加**——中继只观察它在布防之后追加的事件；会话既有的历史不会重放进监督者。
