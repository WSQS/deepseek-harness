# @deepseek-ai/dsh-host-session-reflector

[English](README.md) | 中文

由 Host 持有的 Session Reflector 维护一个专用只读分析 Session 与两个由 Host 注入的只读工具。启用后，运行时在持久身份下创建或恢复该会话，并仅向该会话注入 `reflector_list_sessions` 与 `reflector_read_events`。恢复的身份必须继续使用保留工作区、`session-reflector` preset 与顶层来源；不匹配时启动失败。preset 只提供只读分析人格，绝不授予权威，因此复制或选择它不能创建另一个 Session Reflector。

反思者对每个被观察会话严格只读。`reflector_list_sessions` 复用 system supervisor 的有界、按最新创建时间优先排序的目录 fold，绝不恢复、唤醒或写入任何被列会话。`reflector_read_events` 通过只读 `sessionQuery.readSession` 原语读取一个主会话，并把其已提交日志折叠成有界页面加确定性循环健康信号。该 fold 是源日志的纯函数：reasoning block、工具结果 payload、工具调用参数与图片数据绝不会跨入 Reflector Session，且任何工具都不会向其他会话 append、flush、followup 或注入。Reflector 唯一的持久产出是它自己的会话日志。

反思者身份由 Host 持有且持久，不通过日志标记或 preset 自证。首次使用时，运行时铸造一个 UUID，把它持久化进 `session-reflector` settings 段，并以该精确 id 创建会话。之后启动时，只有当持久 header 仍记录保留工作区、`session-reflector` preset、无 fork 或 subagent 血缘以及顶层委派深度时才会恢复；否则启动失败且不挂载 Agent。owner unload 会同步关闭工具准入并 dispose 存活 handle；没有 descendant drain 或 follow-up capability 需要清理。创建与恢复都不会启动 turn——只有用户消息才会唤醒 Reflector。

该功能**默认关闭**（`enabled: false`）。关闭时插件不挂载运行时、不创建会话，也不注入工具，因此普通会话行为保持不变。

## 启用

在 profile 或 home patch 层覆盖已发布的 Web 行，然后重启 Host：

```yml
- id: session-reflector
  config:
    enabled: true
```

Reflector 使用部署的默认模型路由。如果没有默认路由，请在同一行同时设置 `provider` 与 `model`。重启后，专用 `session-reflector` 会话会出现在普通会话列表中，可以像其他会话一样打开。如果工作区分组隐藏了保留工作区，请选择 **View options → In one list**。

## 配置

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `enabled` | `false` | 挂载运行时与专用会话。 |
| `provider`、`model` | 部署默认值 | 显式 Reflector 模型路由；覆盖时必须同时提供。 |
| `maxReadChars` | `4000` | 读取工具单条摘录 `max_chars` 参数的上限。 |
| `consecutiveFailureTurns` | `3` | 连续（中间无人工消息）blocked/error/max-token 轮次触发 `consecutive-failure` 的阈值。 |
| `repeatReminderCount` | `3` | 注入的 `repeat-tool-reminder` 通知触发 `repeat-tool-loop` 的阈值。 |
| `repeatToolCallCount` | `3` | 连续相同工具调用触发 `repeat-tool-call` 的阈值。 |

## 模型体验

### 读取事件工具 schema

#### 模型看到的内容

已生成的 [`reflector_read_events` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-session-reflector)：必填 `session_id`，可选 `range`（`full`/`last_n_turns`/`seq_range`，默认 `last_n_turns`）、`n`、`from_seq`/`to_seq`、`event_types` 与 `max_chars`。`last_n_turns` 选择最高的 `n` 个轮次，并排除首个轮次之前追加的事件；没有轮次的会话返回其完整日志。结果报告 `mainSessionId`、`capturedThroughSeq`、`totalEvents`、`truncated`、最新 `goal`（last-wins，清除后为 `null`）、确定性 `signals` 与所选 `events`。`goal` 与 `signals` 汇总完整会话日志；`events` 反映所选范围。每条摘录都经过隐私过滤：reasoning、工具结果 payload、工具调用参数与图片数据留在源会话中。

#### Token 影响

每个请求支付固定 schema 成本；结果大小随所选范围与单条摘录 `max_chars` 上限增长。

#### KV Cache 影响

前缀保持稳定；schema 不会在运行时改变。

### 列会话工具 schema

#### 模型看到的内容

已生成的 [`reflector_list_sessions` schema](../../../docs/tool-catalog.md#deepseek-aidsh-host-session-reflector)：一个空参数对象，返回 `total`、`truncated` 与有界会话行；每行包含 id、可选 title、cwd、`parentSession`、origin、`agentPreset`、创建时间、live/persisted 标志、Agent 状态与归档状态。

#### Token 影响

每个请求支付固定 schema 成本；结果大小随有界页面增长（默认 200 行）。

#### KV Cache 影响

前缀保持稳定；schema 不会在运行时改变。

## 已知限制与暂缓事项

- **没有 `reflector/*` 事件**——Reflector 的结论以普通 assistant 输出留在它自己的会话日志中；没有可供其他会话消费的持久、机器可读 `reflector/finding` 事件或新消息来源。
- **没有跨会话 `Session.append`**——Reflector 无法在被观察会话的日志中留下注释；按设计它绝不写入其他会话，因此对被观察会话的持久注释留待后续。
- **只读拉取**——Reflector 按请求读取；它不会像 system supervisor 的中继那样主动观察会话。
- **仅限单 Host 进程**——身份与存活 Agent 准入不会协调共享同一存储的多个 Host 进程。
