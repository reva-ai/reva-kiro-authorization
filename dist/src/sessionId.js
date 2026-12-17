"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.revaSessionId = revaSessionId;
function revaSessionId(sessionId) {
    if (!sessionId)
        return sessionId;
    const stripped = sessionId.replace(/^sess_/, '');
    // Never send an empty id for a session that had one.
    return stripped || sessionId;
}
