import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildActionContext, buildInvokeAgentContext } from '../src/context';
import { normalizeInput } from '../src/host';
import { evaluate } from '../src/pdpClient';
import { revaSessionId } from '../src/sessionId';
import { directSessionFromTurn } from '../src/turnCache';
import { CedarRequest, RevaConfig } from '../src/types';

// Kiro Desktop and kiro-cli V3 name sessions `sess_<uuid>`; Reva gets the
// bare uuid. Inside the plugin the full id is kept (Kiro's own session
// records are stored under it).

const UUID = '733cf62b-540c-40b4-be30-6a999378280e';

test('revaSessionId drops a leading sess_ and nothing else', () => {
  assert.equal(revaSessionId(`sess_${UUID}`), UUID);
  assert.equal(revaSessionId(UUID), UUID);                       // already bare
  assert.equal(revaSessionId('cli-session-1'), 'cli-session-1'); // kiro-cli 2.x
  assert.equal(revaSessionId('my_sess_1'), 'my_sess_1');         // only a leading prefix
  assert.equal(revaSessionId('sess_sess_1'), 'sess_1');          // only once
  assert.equal(revaSessionId('sess_'), 'sess_');                 // never sent empty
  assert.equal(revaSessionId(''), '');
  assert.equal(revaSessionId(undefined), undefined);
});

test('the plugin keeps the full sess_ id internally', () => {
  const n = normalizeInput({ hook_event_name: 'PreToolUse', session_id: `sess_${UUID}`, cwd: '.' }, 'PreToolUse', {});
  assert.equal(n.sessionId, `sess_${UUID}`);
});

test('session.id on the evaluate body has no sess_ prefix', () => {
  assert.deepEqual(directSessionFromTurn(`sess_${UUID}`), { id: UUID });
  assert.deepEqual(directSessionFromTurn('cli-session-1'), { id: 'cli-session-1' });
});

test('context.sessionId has no sess_ prefix, for every action', () => {
  const currentSession = { sessionId: `sess_${UUID}`, entrypoint: 'Kiro Desktop', lastSeen: 1 };
  assert.equal(buildInvokeAgentContext(1, currentSession).sessionId, UUID);
  assert.equal(buildActionContext({ actionName: 'read' } as any, { currentSession }).sessionId, UUID);
  assert.equal(buildActionContext({ actionName: 'executeBash', command: 'ls' } as any, { currentSession }).sessionId, UUID);
});

test('X-Reva-Thread-Id has no sess_ prefix', async () => {
  const cfg = {
    pdpUrl: 'https://pdp.test/pdp/ai/access/ai/evaluation',
    pluginVersionUrl: 'https://pdp.test/pdp/ai/access/ai/plugin/version',
    authorization: 'test-token',
    agentId: 'agent-a',
    timeoutMs: 1000,
    ingestionUrl: 'https://pdp.test/ingestion/v2',
    policyStoreId: '',
    policyStoreHeader: 'policyStoreId',
    ingestionTimeoutMs: 1000,
    summarizeUrl: 'https://pdp.test/pdp/ai/access/ai/trace/summarize',
  } as RevaConfig;
  const request = {
    subject: { type: 'Agent', id: 'agent-a' },
    principal: { type: 'User', id: 'alice@example.com' },
    action: { name: 'read' },
    resource: { type: 'File', id: 'repo/a.ts' },
    context: { timestamp: 1 },
    transmission: { promptKey: 'userQuery', userQuery: 'read', role: 'assistant', contentType: 'text/plain' },
    session: { id: UUID },
  } as CedarRequest;
  const urls: string[] = [];
  let threadHeader: string | undefined;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: any, opts: any) => {
    urls.push(String(url));
    if (String(url) === cfg.pdpUrl) threadHeader = opts.headers['X-Reva-Thread-Id'];
    // Answers both the evaluate call and any plugin-version check.
    return new Response(JSON.stringify({ decision: true, supported: true }), { status: 200 });
  }) as any;
  try {
    await evaluate(cfg, request, '00-x-y-01', undefined, `sess_${UUID}`);
  } finally {
    globalThis.fetch = original;
  }
  assert.ok(urls.includes(cfg.pdpUrl), `evaluate was not called: ${urls.join(', ')}`);
  assert.equal(threadHeader, UUID);
});
