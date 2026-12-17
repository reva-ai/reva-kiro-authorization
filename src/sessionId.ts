// The session id as Reva sees it.
//
// Kiro Desktop and kiro-cli V3 name their sessions `sess_<uuid>`. The prefix
// carries no information for Reva, so it is dropped from every place the id
// leaves this plugin: `session.id`, `context.sessionId`, the
// `X-Reva-Thread-Id` header and the summarize `thread_id`. All four must use
// this one function so Reva sees one consistent id per session.
//
// Inside the plugin the id is kept exactly as Kiro sent it: Kiro's own session
// records are stored under the full `sess_<uuid>` name (kiroSession.ts), and
// local caches stay keyed by it. An id without the prefix (kiro-cli 2.x's
// KIRO_SESSION_ID) passes through unchanged.
export function revaSessionId(sessionId: string): string;
export function revaSessionId(sessionId: string | undefined): string | undefined;
export function revaSessionId(sessionId: string | undefined): string | undefined {
  if (!sessionId) return sessionId;
  const stripped = sessionId.replace(/^sess_/, '');
  // Never send an empty id for a session that had one.
  return stripped || sessionId;
}
