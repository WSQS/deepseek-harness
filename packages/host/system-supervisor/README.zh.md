# @deepseek-ai/dsh-host-system-supervisor

[English](README.md) | 中文

宿主持有的系统监督者是一个双平面构造：一个控制平面运行时（`apply`，挂载在宿主上）加上一个专用的 AI 监督者会话。运行时维护监督者的持久身份，创建或恢复它的会话，并把其他每个存活会话已提交活动的只读、有界流式中继进它的 inbox。观察对当前宿主是全局的——另一个工作区中一个不相关的根会话与一个子代理一样被观察——并且严格只读：它从不修改被观察对象，其自身输出也永远不能回流进中继。

监督者身份由宿主持有且持久，不通过日志标记或 preset 自证：首次使用时运行时铸造一个 UUID，把它作为 `system-supervisor` settings 段的 `sessionId` 持久化，并以该精确 id 创建会话；之后启动时恢复同一会话。因此普通会话无法宣称这一角色，fork（会得到全新 id）也不继承它。创建与恢复都绝不启动 turn——只有真实的观察批次才会唤醒监督者。

该功能**默认关闭**（`enabled: false`）：关闭时插件不注入任何东西，默认模式行为与之前完全一致，因此禁用或移除它不留下任何残留。它不扩大 sandbox、approval 或文件权限策略；监督者的 turn 与其他任何会话遵守相同的权限边界。

观察选择覆盖其他会话的 `user/message`（human、coordinator、subagent-report 与 subagent-settled 来源）、最终的 `assistant/message` 以及 `goal/change` 状态变更。流式 chunk、工具事件、合成 plugin 上下文、监督者自身的会话以及 Team Manager 的 `manager-observation` 镜像都被排除。记录累积进一个有界批次（`maxBatchSize` 条记录或 `maxBatchMs` 毫秒，先到者为准），作为一条消息投递，其来源是专用的 `supervisor-observation` kind——它位于选择集合之外，因此无法被回流。

## 模型体验

专用会话由 shipped `system-supervisor` agent preset 组成，该 preset 提供完整的管理行为契约与标准工具目录；运行时本身不注入任何 prompt 段。有活动时，监督者每个 flush 收到一条 user 角色的观察批次消息。每个批次带一行头部，每条记录带一行带标签、被截断的摘录。观察是本包唯一额外新增的模型可见面；它自身不组装任何提供方请求。

#### KV Cache 影响

除普通请求组装外无额外影响。观察批次作为 user 消息追加到监督者会话自身的持久日志中；它不绕过会话日志、request-header 缓存或压缩路径。

## 已知限制与暂缓事项

- **无跨会话命令面**——本 landing 只负责发现与只读观察；任意会话命令、`apiproxy` RPC 面与 Web GUI 监督面板都留待后续 landing。
- **启用是部署步骤**——已发布的 Web 行挂载 `enabled: false`；让本用户部署真正启用及其宿主重启属于后续集成 landing。
- **模型路由**——监督者先从显式 `provider`/`model` 配置解析模型，再回落到部署默认模型；两者皆无时，监督者存在但无法应答，直到配置好路由。
- **仅实时追加**——中继只观察它在布防之后追加的事件；会话既有的历史不会重放进监督者。
