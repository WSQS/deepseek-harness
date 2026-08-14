# Agent Note: System Supervisor 薄型任务分派账本

Status: proposed

[English](2026-08-14-system-supervisor-assignment-ledger.md) | 中文

## 问题

[System Supervisor 控制平面](../../implemented/architecture/2026-08-14-system-supervisor-control-plane.md)需要记住自己命令了哪个会话或 agent、归属于哪个目标，以及这项工作是否落地，同时又不能再造一个第二调度器。持久化的 Session 日志已经拥有消息、目标、todo、subagent 描述符、报告与 job；一个新的命令与状态存储会重复它们。缺失的是一层很小的关联关系，它把监督者发出的[命令](../../../../docs/glossary.md#command)或一个被委派的工作单元绑定到目标，并随进展记录其处置状态，这样 Supervisor 就能在重启后跨多个会话汇总进度，而不必从原始日志推导一切。

## 提案

交付一个由 Supervisor Runtime 所有的薄型跨会话 [Assignment](../../../../docs/glossary.md#assignment) 账本。它是任务编排唯一新增的持久状态：记录监督者、目标、[Workstream](../../../../docs/glossary.md#workstream)、命令 id、修订号与处置状态，并把每一份运行态都交由目标会话。Workstream 只是一个分组键，用来指明一个目标及其 assignments；它不是新的持久实体。

账本并不取代 goal、todo、subagent 描述符、report 或 job 模型。Supervisor Session 继续用自己的 goal 承载顶层目标，每个 worker 继续维护自己的 todo 与 report/settlement，现有 job 注册表继续拥有后台工作。账本只把这些跨会话地关联起来。

### Assignment 身份与修订号

每个 assignment 都携带一个身份，由监督者会话、目标会话与每个 workstream 内的命令 id 组成，并以 `assignmentId@revision` 作为幂等键。重试或重新发出的命令是提升修订号，而不是创建第二个 assignment。投递对已记录的修订号做 compare-and-set，因此并发的或陈旧的写入无法静默覆盖更新的处置状态。

### 处置状态与运行态推导

assignment 记录它的处置状态——queued、delivered、acknowledged、failed 或 cancelled——以及它的审计历史。运行态事实从不被复制进来：当前状态、目标自己的 todo 状态以及它的 report 或 settlement 仍以目标会话及其 agent 为权威。Supervisor 通过把账本与目标会话和 agent 状态做关联来推导实时视图，而不是维护第二份副本。

### 陈旧报告与归档

针对旧修订号到达的报告不更新任何内容，也不改变当前处置状态。归档目标会话或某个 assignment 会为审计保留 assignment 历史，但停止该 assignment 产生新状态。

## 考虑过的替代方案

**完整的调度器数据库。** 被否决，因为它会重复持久化 Session 日志，并为现有 goal、todo、report 与 job 模型已经拥有的工作新增 envelope、确认、回放顺序与租约。

**不设账本，一切从原始日志推导。** 被否决，因为每次读取都从原始事件流重建跨会话关联既昂贵又脆弱（重启后尤甚），而且陈旧或重复的报告没有稳定的地方可被调和。

**把 assignments 编码为 Supervisor Session 日志内的事件。** 被否决，因为那会把账本耦合到一段对话及其压缩上；关联账本必须能经受 Supervisor Session 自身的生命周期与压缩，而不丢失 assignment 历史。

**每个持久 worker 会话一个 assignment。** 被否决，因为 assignment 是对既有目标的关联记录，不是一段对话；目标会话已经拥有这项工作，为每个 assignment 再开第二个会话会重复它。

**带 DAG 边、配额、重试与跨 Host 协调的丰富 assignment 模型。** 推迟到有真实消费方需要时再做；首个 Supervisor 需要的是关联、幂等与进度汇总，而非通用工作流引擎。

## 验收标准

- 一条监督者命令或一个被委派的工作单元对每个命令 id 恰好产生一个 assignment，重试是提升修订号而不是创建重复项。
- 账本记录监督者、目标、workstream、命令 id、修订号与处置状态，除此之外不再持久保存任何运行态。
- 当前运行态从目标的会话、agent、todo、report 与 job 记录推导，绝不来自第二份存储副本。
- 携带陈旧修订号的写入在 compare-and-set 上失败，且不覆盖当前处置状态。
- 针对旧修订号的陈旧报告不改变当前处置状态。
- 归档保留 assignment 历史，并停止进一步的状态产生。
- 账本经受 Supervisor 重启与重建，而不丢失关联或幂等键。
- 当 Supervisor 缺席时，已发布默认预设与普通会话行为零变化。

## 风险

由于运行态真相在他处，账本可能与目标的实际状态漂移。缓解措施是账本只存储处置状态与关联，实时视图始终从目标重新推导。

账本是另一个无界日志，因此需要有界保留与归档，而不是无界增长。

在命令发出与 assignment 提交之间被中断的 Supervisor 不得丢失或重复计入工作；命令 id 幂等键与 compare-and-set 修订号是恢复边界。

陈旧报告不得复活已取消或已被取代的 assignment；修订号检查与单向的处置状态迁移是防护手段。
