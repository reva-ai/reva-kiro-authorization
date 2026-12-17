"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ORIGIN_APP = void 0;
exports.evaluate = evaluate;
exports.summarizeTrace = summarizeTrace;
const debug_1 = require("./debug");
const pluginVersion_1 = require("./pluginVersion");
const pluginVersionGate_1 = require("./pluginVersionGate");
const pdpCircuitBreaker_1 = require("./pdpCircuitBreaker");
const rtgBody_1 = require("./rtgBody");
const sessionId_1 = require("./sessionId");
const PDP_UNAVAILABLE = 'PDP_UNAVAILABLE';
const PDP_TIMEOUT = 'PDP_TIMEOUT';
const UNAUTHORIZED = 'UNAUTHORIZED';
const PDP_SERVER_ERROR = 'PDP_SERVER_ERROR';
const PDP_FAILED_DEPENDENCY = 'PDP_FAILED_DEPENDENCY';
const PDP_PAYLOAD_TOO_LARGE = 'PDP_PAYLOAD_TOO_LARGE';
const PDP_NOT_FOUND = 'PDP_NOT_FOUND';
// Wire value for X-API-Origin-App — must match the enum Reva expects for this
// host, which is KIRO.
exports.ORIGIN_APP = 'KIRO';
class PdpTimeoutError extends Error {
}
function parseJson(text) {
    if (!text)
        return undefined;
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
function errorTypeOf(json) {
    const value = json != null && typeof json === 'object' && !Array.isArray(json) ? json.error_type : undefined;
    return typeof value === 'string' && value.trim() ? value : undefined;
}
function errorMessageOf(json) {
    if (json == null || typeof json !== 'object' || Array.isArray(json))
        return undefined;
    const contextReason = json.context?.reason;
    if (typeof contextReason === 'string' && contextReason.trim())
        return contextReason;
    for (const key of ['message', 'error', 'reason']) {
        const value = json[key];
        if (typeof value === 'string' && value.trim())
            return value;
    }
    return undefined;
}
function guardrailsOutcomeOf(json) {
    const guardrails = json != null && typeof json === 'object' && !Array.isArray(json) ? json.guardrails : undefined;
    if (guardrails == null || typeof guardrails !== 'object' || Array.isArray(guardrails))
        return {};
    return {
        outcome: typeof guardrails.outcome === 'string' ? guardrails.outcome : undefined,
        reason: typeof guardrails.reason === 'string' ? guardrails.reason : undefined,
    };
}
// The obligation contract (2026-11-23) that supersedes guardrailsOutcomeOf
// above: a 200 whose body carries a non-empty context.obligations[] means a
// human must confirm before proceeding — same "ask" treatment the legacy
// guardrails.outcome === "conditional_allow" signal got. Each obligation is
// { id, fulfillment, ask_details, policies[] }; ask_details is the
// human-readable reason when RTG supplied one. By design, just check
// presence/non-emptiness here, nothing fulfillment-specific — wait mode
// (the only mode these CLI plugins see) never settles an obligation
// mid-session the way a held/retried gateway call can.
function obligationsOf(json) {
    const context = json != null && typeof json === 'object' && !Array.isArray(json) ? json.context : undefined;
    const obligations = context != null && typeof context === 'object' && !Array.isArray(context) ? context.obligations : undefined;
    if (!Array.isArray(obligations) || obligations.length === 0)
        return { present: false };
    const first = obligations[0];
    const reason = first != null && typeof first === 'object' && typeof first.ask_details === 'string' && first.ask_details.trim()
        ? first.ask_details
        : undefined;
    return { present: true, reason };
}
async function postJson(cfg, url, body, traceparent, threadId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    try {
        let res;
        try {
            res = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-API-Origin-App': exports.ORIGIN_APP,
                    'X-Reva-Verification-Codes': 'CODE_USER_SCOPE',
                    ...(cfg.authorization ? { 'X-API-Token': cfg.authorization } : {}),
                    ...(cfg.policyStoreId ? { [cfg.policyStoreHeader]: cfg.policyStoreId } : {}),
                    ...(traceparent ? { traceparent } : {}),
                    ...(threadId ? { 'X-Reva-Thread-Id': (0, sessionId_1.revaSessionId)(threadId) } : {}),
                },
                body: JSON.stringify(body),
                signal: controller.signal,
            });
        }
        catch (err) {
            if (controller.signal.aborted) {
                throw new PdpTimeoutError(err?.message || 'PDP request timed out');
            }
            throw err;
        }
        const text = await res.text().catch(() => '');
        return { status: res.status, text, json: parseJson(text) };
    }
    finally {
        clearTimeout(timer);
    }
}
async function postToPdp(cfg, request, traceparent, threadId) {
    return postJson(cfg, cfg.pdpUrl, (0, rtgBody_1.buildRtgA2aBody)(request, pluginVersion_1.PLUGIN_VERSION), traceparent, threadId);
}
// Only 401 and 413 fail open — everything else operational (404, 424, 5xx)
// fails CLOSED. `inactive: true` is only set on the 401/413 branches. 401
// additionally latches the per-session circuit (pdpCircuitBreaker.ts).
function handleOperationalStatuses(res, pluginDataDir, sessionId) {
    if (res.status === 401) {
        const errorType = errorTypeOf(res.json) || UNAUTHORIZED;
        if (sessionId)
            (0, pdpCircuitBreaker_1.openCircuit)(sessionId, res.status, errorType, pluginDataDir);
        return {
            decision: 'deny',
            inactive: true,
            reason: `Reva authorization unavailable${errorType ? ` (${errorType})` : ''} — failing open for this request`,
            errorType,
            status: 401,
            raw: res.json ?? res.text,
        };
    }
    if (res.status === 413) {
        const errorType = errorTypeOf(res.json) || PDP_PAYLOAD_TOO_LARGE;
        return {
            decision: 'allow',
            inactive: true,
            reason: `Reva PDP rejected the request as too large (HTTP 413${errorType ? ` ${errorType}` : ''}) — failing open for this request`,
            errorType,
            status: 413,
            raw: res.json ?? res.text,
        };
    }
    if (res.status === 404) {
        const errorType = errorTypeOf(res.json) || PDP_NOT_FOUND;
        return {
            decision: 'deny',
            reason: errorMessageOf(res.json) ||
                `Reva PDP could not resolve this request (HTTP 404${errorType ? ` ${errorType}` : ''}) — blocked while Reva is unavailable`,
            errorType,
            status: 404,
            raw: res.json ?? res.text,
        };
    }
    if (res.status === 424) {
        const errorType = errorTypeOf(res.json) || PDP_FAILED_DEPENDENCY;
        return {
            decision: 'deny',
            reason: `Reva PDP error (HTTP 424${errorType ? ` ${errorType}` : ''}) — blocked while Reva is unavailable`,
            errorType,
            status: 424,
            raw: res.json ?? res.text,
        };
    }
    if (res.status >= 500 && res.status < 600) {
        const errorType = errorTypeOf(res.json) || PDP_SERVER_ERROR;
        return {
            decision: 'deny',
            reason: `Reva PDP error (HTTP ${res.status}${errorType ? ` ${errorType}` : ''}) — blocked while Reva is unavailable`,
            errorType,
            status: res.status,
            raw: res.json ?? res.text,
        };
    }
    return undefined;
}
function handleTransportFailure(err) {
    const timedOut = err instanceof PdpTimeoutError;
    const errorType = timedOut ? PDP_TIMEOUT : PDP_UNAVAILABLE;
    const status = timedOut ? 504 : 503;
    return {
        decision: 'deny',
        reason: `Reva PDP ${errorType === PDP_TIMEOUT ? 'timed out' : 'is unavailable'} — blocked while Reva is unavailable`,
        errorType,
        status,
        raw: { error_type: errorType },
    };
}
async function evaluate(cfg, request, traceparent, pluginDataDir, threadId) {
    const breaker = threadId ? (0, pdpCircuitBreaker_1.isCircuitOpen)(threadId, pluginDataDir) : { open: false };
    if (breaker.open) {
        (0, debug_1.debugLog)(`evaluate: PDP not called — circuit open for this session since ${new Date(breaker.openedAt).toISOString()} ` +
            `(HTTP ${breaker.triggeredStatus}${breaker.errorType ? ` ${breaker.errorType}` : ''}); a new session will call again`);
        return {
            decision: 'allow',
            inactive: true,
            reason: `Reva PDP is unavailable for this session (HTTP ${breaker.triggeredStatus}${breaker.errorType ? ` ${breaker.errorType}` : ''} at ${new Date(breaker.openedAt).toISOString()}) — failing open for this request`,
            errorType: breaker.errorType,
            status: breaker.triggeredStatus,
            raw: { circuitOpen: true, openedAt: breaker.openedAt },
        };
    }
    // PromptSubmit / evaluate may latch an outdated plugin. Evaluate only reads it.
    const versionGate = (0, pluginVersionGate_1.readPluginVersionGate)(threadId, pluginDataDir);
    if (versionGate.status === 'blocked') {
        (0, debug_1.debugLog)(`evaluate: PDP not called — plugin version blocked for this session (${versionGate.errorType})`);
        return {
            decision: 'deny',
            reason: versionGate.reason,
            errorType: versionGate.errorType,
            status: 403,
            raw: { pluginVersion: pluginVersion_1.PLUGIN_VERSION, gate: 'blocked' },
        };
    }
    try {
        (0, debug_1.debugLog)(`evaluate: POST ${cfg.pdpUrl} pluginVersion=${pluginVersion_1.PLUGIN_VERSION}`);
        const res = await postToPdp(cfg, request, traceparent, threadId);
        (0, debug_1.debugLog)(`evaluate: PDP responded HTTP ${res.status} ${JSON.stringify(res.json ?? res.text)}`);
        if (res.status === 200) {
            const guardrails = guardrailsOutcomeOf(res.json);
            const obligations = obligationsOf(res.json);
            if (obligations.present || guardrails.outcome === 'conditional_allow') {
                return {
                    decision: 'ask',
                    reason: obligations.reason || guardrails.reason || 'Reva governance requires manual review for this request',
                    status: 200,
                    raw: res.json,
                };
            }
            return {
                decision: 'allow',
                status: 200,
                raw: res.json,
            };
        }
        if (res.status === 403) {
            const errorType = errorTypeOf(res.json);
            if ((0, pluginVersion_1.isPluginVersionErrorType)(errorType)) {
                const versionErrorType = errorType;
                const reason = versionErrorType === pluginVersion_1.ERROR_TYPE_PLUGIN_VERSION_INVALID
                    ? (0, pluginVersion_1.invalidPluginVersionReason)()
                    : (0, pluginVersion_1.unsupportedPluginVersionReason)(pluginVersion_1.PLUGIN_VERSION);
                if (threadId)
                    (0, pluginVersionGate_1.markPluginVersionBlocked)(threadId, pluginDataDir, reason, versionErrorType);
                return {
                    decision: 'deny',
                    reason,
                    errorType: versionErrorType,
                    status: 403,
                    raw: res.json ?? res.text,
                };
            }
            return {
                decision: 'deny',
                reason: "Blocked by your organization's security policy.",
                errorType,
                status: 403,
                raw: res.json ?? res.text,
            };
        }
        const operational = handleOperationalStatuses(res, pluginDataDir, threadId);
        if (operational)
            return operational;
        return {
            decision: 'deny',
            reason: errorMessageOf(res.json) || `Reva PDP rejected the request (HTTP ${res.status}: ${res.text.slice(0, 300)})`,
            errorType: errorTypeOf(res.json),
            status: res.status,
            raw: res.json ?? res.text,
        };
    }
    catch (err) {
        (0, debug_1.debugLog)(`evaluate: PDP request failed — ${err?.message || String(err)}`);
        return handleTransportFailure(err);
    }
}
// Best-effort: closes one prompt trace so Reva can write its summary from the
// actions it already recorded. Never throws into the hook, and a failure here
// must never change what Kiro does next.
async function summarizeTrace(cfg, body) {
    const controller = new AbortController();
    // Fire-and-forget as far as the user is concerned, so keep it short.
    const timer = setTimeout(() => controller.abort(), Math.min(cfg.timeoutMs, 5000));
    try {
        const payload = JSON.stringify(body);
        (0, debug_1.debugLog)(`summarizeTrace: POST ${cfg.summarizeUrl} body=${payload}`);
        // No X-Reva-Verification-Codes: CODE_USER_SCOPE needs principal.id in the
        // request body, and summarize only sends trace_id/output/thread_id. The
        // API token alone authenticates it.
        const res = await fetch(cfg.summarizeUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-API-Origin-App': exports.ORIGIN_APP,
                ...(cfg.authorization ? { 'X-API-Token': cfg.authorization } : {}),
                ...(cfg.policyStoreId ? { [cfg.policyStoreHeader]: cfg.policyStoreId } : {}),
                ...(body.thread_id ? { 'X-Reva-Thread-Id': body.thread_id } : {}),
            },
            body: payload,
            signal: controller.signal,
        });
        const text = await res.text().catch(() => '');
        (0, debug_1.debugLog)(`summarizeTrace: HTTP ${res.status} ${text.slice(0, 200)}`);
        if (res.status === 202)
            return { ok: true, status: 202 };
        return { ok: false, status: res.status, reason: text.slice(0, 300) };
    }
    catch (err) {
        const reason = err?.message || String(err);
        (0, debug_1.debugLog)(`summarizeTrace: failed — ${reason}`);
        return { ok: false, reason };
    }
    finally {
        clearTimeout(timer);
    }
}
