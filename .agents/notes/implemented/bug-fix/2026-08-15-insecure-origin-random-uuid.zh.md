# Agent Note：浏览器标识不依赖安全上下文 UUID API

Status: implemented

[English](2026-08-15-insecure-origin-random-uuid.md) | 中文

## 问题

从非 loopback HTTP 源打开的浏览器可能提供 `crypto.getRandomValues()`，但不提供 `crypto.randomUUID()`。浏览器侧的 rpcId、消息和草稿附件标识创建直接调用了 `randomUUID()`。因此，首次 `host.describe` 请求可能在发送前抛错；连接控制器随后关闭刚建立的 WebSocket 并不断重试，却始终收不到初始 Host 状态。

传输与 Host 信任检查本身仍可到达。故障来自浏览器便利 API 不可用，而不是源被拒绝或 WebSocket 升级失败。

## 决策

`@deepseek-ai/dsh-llm/message` 中的 `randomUuid()` 使用 `globalThis.crypto.getRandomValues()` 提供的十六个字节生成符合 RFC 4122 的版本 4 UUID。它设置版本位和 variant 位，并保留其余熵。消息构造、`AbstractApiClient` 的 rpcId 签发、client-connection 标识以及浏览器草稿附件都使用该辅助函数。

该辅助函数始终使用 `getRandomValues()`，而不是在可用时先走 `randomUUID()`。浏览器与 Node 因而共用一套经过测试的算法，不安全源也不会选择另一条低保障回退路径。缺少 Web Crypto 的环境会在标识操作处明确失败；不存在 `Math.random()` 路径。

实现位于不可变消息构造函数旁，因为这个依赖最少的入口已经负责浏览器安全的消息标识，并被受影响的包导入。connection 包保留本地 `random-uuid.ts` 名称作为 re-export，使其调用方无需直接依赖另一个包路径。不为一个基础函数单独新增 utility 包；若运行时标识策略扩展到该函数之外，可以重新考虑包边界。

## 安全边界

这项兼容行为不会让明文 HTTP 具备保密性或认证能力。它不改变绑定地址、trusted-host 检查、same-origin 检查、凭据或 WebSocket 策略。HTTPS 仍是首选部署；该辅助函数只为明确选择不安全可信网络的部署保留密码学随机标识。

## 备选方案

- **要求 `crypto.randomUUID()` 和 HTTPS。** 安全源会提供该 API，但拒绝所有可信 LAN HTTP 部署，会把 API 可用性细节变成新的部署策略。现有 Host 信任控制仍负责判定是否接受该源。
- **先调用 `randomUUID()`，再回退到 `getRandomValues()`。** 这会保留两套生成路径，却不会改善熵或标识语义。一套 `getRandomValues()` 实现更容易验证，并适用于两种上下文。
- **在每个浏览器包中复制回退实现。** 多套掩码与格式化实现可能漂移，每个新标识调用点也必须重新发现同一项浏览器限制。
- **缺少 Web Crypto 时使用 `Math.random()`。** 可预测标识会造成不必要的安全退化；不支持的运行时应明确失败。
- **新建零依赖 UUID 包。** 一个函数不足以抵消 package manifest、文档、构建产物与依赖图带来的新增范围。现有 message 入口已经提供所需的浏览器安全运行时叶节点；更广泛的标识策略才足以重新审视这一选择。

## 影响

提供 `getRandomValues()` 的 LAN HTTP 源可以在没有 `randomUUID()` 的情况下完成 `host.describe`、Session/Workspace baseline 请求、消息创建和草稿附件创建。安全源与 Node 使用相同的 UUID v4 表示。该辅助函数依赖 Web Crypto；所有受支持浏览器和 Node 引擎都提供它。

## 测试

单元测试把 `globalThis.crypto` 替换为只提供确定性 `getRandomValues()` 的对象，并固定消息、rpcId 和草稿附件标识，包括 UUID 版本位与 variant 位。一条 keyless Chromium 场景移除 `Crypto.prototype.randomUUID`，通过真实 HTTP 和 WebSocket 载体启动已交付 Web 组合，并快照验证 Host、Session 与 Workspace baseline 成功且没有页面错误。
