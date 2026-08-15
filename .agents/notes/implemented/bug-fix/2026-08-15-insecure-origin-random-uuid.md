# Agent Note: Browser identities do not require secure-context UUID APIs

Status: implemented

English | [中文](2026-08-15-insecure-origin-random-uuid.zh.md)

## Problem

A browser opened from a non-loopback HTTP origin may expose `crypto.getRandomValues()` while omitting `crypto.randomUUID()`. Browser-side rpcId, message, and draft-attachment creation called `randomUUID()` directly. The first `host.describe` request could therefore throw before transmission, after which the connection controller closed its new WebSockets and retried without ever receiving the initial Host state.

The transport and Host trust checks were still reachable. The failure was an unavailable browser convenience API, not a rejected origin or a failed WebSocket upgrade.

## Decision

`randomUuid()` in `@deepseek-ai/dsh-llm/message` generates an RFC 4122 version 4 UUID from sixteen bytes supplied by `globalThis.crypto.getRandomValues()`. It masks the version and variant bits and preserves the remaining entropy. Message construction, `AbstractApiClient` rpcId minting, client-connection identity, and browser draft attachments use this helper.

The helper always uses `getRandomValues()` rather than branching through `randomUUID()` when available. Browser and Node callers therefore share one tested algorithm, and an insecure origin does not select a separate low-assurance fallback. An environment without Web Crypto fails at the identity operation; there is no `Math.random()` path.

The implementation lives beside the immutable message constructors because that dependency-minimal entry already owns browser-safe message identity and is imported by the affected packages. The connection package retains its local `random-uuid.ts` name as a re-export so its callers do not depend on another package path directly. A separate utility package is not introduced for one primitive; if runtime identity policy grows beyond this function, that package boundary can be reconsidered.

## Security boundary

This compatibility behavior does not make plain HTTP confidential or authenticated. It does not change bind addresses, trusted-host checks, same-origin checks, credentials, or WebSocket policy. HTTPS remains the preferred deployment; the helper only preserves cryptographically random identifiers for deployments that deliberately use an insecure trusted network.

## Alternatives considered

- **Require `crypto.randomUUID()` and HTTPS.** Secure origins provide the API, but rejecting all trusted-LAN HTTP deployments would turn an API availability detail into a new deployment policy. The existing Host trust controls remain the authority for whether that origin is accepted.
- **Call `randomUUID()` first and fall back to `getRandomValues()`.** This would preserve two generation paths without improving entropy or identifier semantics. One `getRandomValues()` implementation is easier to verify and works in both contexts.
- **Duplicate a fallback in each browser package.** Multiple masking and formatting implementations could drift, and every new identity call site would have to rediscover the same browser constraint.
- **Use `Math.random()` when Web Crypto is absent.** Predictable identifiers are an unnecessary security regression. Unsupported runtimes fail loud instead.
- **Create a zero-dependency UUID package.** A package would add manifests, documentation, build output, and dependency-graph surface for one function. The existing message entry already supplies the required browser-safe runtime leaf; broader identity policy would justify revisiting this choice.

## Consequences

LAN HTTP origins that provide `getRandomValues()` can complete `host.describe`, session/workspace baseline requests, message creation, and draft attachment creation without `randomUUID()`. Secure origins and Node use the same UUID v4 representation. The helper adds a runtime dependency on Web Crypto, which every supported browser and Node engine provides.

## Testing

Unit tests replace `globalThis.crypto` with an object that exposes only deterministic `getRandomValues()` and pin message, rpcId, and draft-attachment identities, including the UUID version and variant bits. A keyless Chromium scenario removes `Crypto.prototype.randomUUID`, boots the real shipped Web composition over its HTTP and WebSocket carriers, and snapshots the successful Host/session/workspace baseline with no page error.
