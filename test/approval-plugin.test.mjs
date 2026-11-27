import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizeToolCall,
  createBrowserAccessApprover,
  createElicitationHandler,
  isFullAccessNoApproval,
  requestSandboxEscalation,
} from '../src/approval.mjs';
import { apply, storeScreenshots, renderResult } from '../src/index.mjs';
import { BrowserSessionManager } from '../src/client.mjs';

const makeExec = (sessionId, extra = {}) => ({
  agent: { session: { id: sessionId, turn: 1 } },
  signal: new AbortController().signal,
  callId: 'call-1',
  name: 'codex_browser_js',
  ...extra,
});

test('requestSandboxEscalation handles full-access passthrough, allowed-once, rejected, and unavailable', async () => {
  assert.equal(
    await requestSandboxEscalation(
      { requestedMode: 'danger-full-access', effectiveMode: 'danger-full-access', justification: 'test' },
      { approver: undefined, agent: undefined, callId: 'c1', toolName: 'codex_browser_setup' },
    ),
    'danger-full-access',
  );

  let requestedReason = null;
  const granted = await requestSandboxEscalation(
    { requestedMode: 'danger-full-access', effectiveMode: 'workspace-write', justification: 'connect edge' },
    {
      approver: {
        request: async req => {
          requestedReason = req.reason;
          return 'allowed-once';
        },
      },
      agent: { session: { id: 's1' } },
      callId: 'c1',
      toolName: 'codex_browser_setup',
    },
  );
  assert.equal(granted, 'danger-full-access');
  assert.match(requestedReason, /connect edge/);

  await assert.rejects(
    () => requestSandboxEscalation(
      { requestedMode: 'danger-full-access', effectiveMode: 'read-only', justification: 'connect edge' },
      { approver: { request: async () => 'rejected' }, agent: { session: { id: 's1' } }, callId: 'c1', toolName: 'codex_browser_setup' },
    ),
    /用户拒绝/,
  );

  await assert.rejects(
    () => requestSandboxEscalation(
      { requestedMode: 'danger-full-access', effectiveMode: 'read-only', justification: 'connect edge' },
      { approver: undefined, agent: { session: { id: 's1' } }, callId: 'c1', toolName: 'codex_browser_setup' },
    ),
    /未提供 approval 服务/,
  );
});

test('createBrowserAccessApprover enforces explicit consent, supports session vs turn scope, and isolates sessions', async () => {
  let selected = ['拒绝'];
  let askCount = 0;
  const ctx = {
    get: key => key === 'userQuestions'
      ? {
          ask: async req => {
            askCount += 1;
            return { answers: [{ id: req.questions[0].id, selected }] };
          },
        }
      : undefined,
  };

  const approve = createBrowserAccessApprover(ctx);
  await assert.rejects(() => approve(makeExec('s1'), { sessionId: 's1', turnId: 'turn-1' }), /用户拒绝/);
  assert.equal(askCount, 1);

  selected = ['仅允许本轮'];
  assert.deepEqual(await approve(makeExec('s1'), { sessionId: 's1', turnId: 'turn-1' }), { allowed: true, scope: 'turn' });
  assert.deepEqual(await approve(makeExec('s1'), { sessionId: 's1', turnId: 'turn-1' }), { allowed: true, scope: 'turn' });
  assert.equal(askCount, 2);

  selected = ['允许本次会话访问外部浏览器'];
  assert.deepEqual(await approve(makeExec('s1'), { sessionId: 's1', turnId: 'turn-2' }), { allowed: true, scope: 'session' });
  assert.deepEqual(await approve(makeExec('s1'), { sessionId: 's1', turnId: 'turn-3' }), { allowed: true, scope: 'session' });
  assert.equal(askCount, 3);

  assert.deepEqual(await approve(makeExec('s2'), { sessionId: 's2', turnId: 'turn-1' }), { allowed: true, scope: 'session' });
  assert.equal(askCount, 4);

  approve.clearSession('s1');
  await approve(makeExec('s1'), { sessionId: 's1', turnId: 'turn-4' });
  assert.equal(askCount, 5);
});

test('authorizeToolCall enforces confirm=true even in danger-full-access mode', async () => {
  let asked = 0;
  const ctx = {
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    get: key => key === 'userQuestions'
      ? {
          ask: async req => {
            asked += 1;
            return { answers: [{ id: req.questions[0].id, selected: ['拒绝'] }] };
          },
        }
      : undefined,
  };

  await assert.rejects(
    () => authorizeToolCall(ctx, makeExec('s1'), { action: 'js', reason: '提交表单', confirm: true }),
    /用户未批准本次浏览器敏感操作/,
  );
  assert.equal(asked, 1);
});

test('createElicitationHandler maps origin approval and fails closed on browser_auth / OTP / form schemas', async () => {
  let nextChoice = '允许本次会话';
  const ctx = {
    get: key => key === 'userQuestions'
      ? {
          ask: async req => ({
            answers: [{ id: req.questions[0].id, selected: [nextChoice] }],
          }),
        }
      : undefined,
  };

  const handle = createElicitationHandler(ctx);

  const originAccept = await handle(makeExec('s1'), {
    message: 'Allow Microsoft Edge to access https://example.com?',
    meta: {
      tool_name: 'access_browser_origin',
      origin: 'https://example.com',
      connector_name: 'Microsoft Edge',
      persist: 'always',
    },
  });
  assert.deepEqual(originAccept, {
    action: 'accept',
    meta: { approvals_reviewer: 'user', persist: 'session' },
  });

  nextChoice = '拒绝';
  const declined = await handle(makeExec('s1'), {
    message: 'Allow WebMCP tool?',
    meta: { tool_name: 'webmcp_call', origin: 'https://example.com' },
  });
  assert.deepEqual(declined, {
    action: 'decline',
    meta: { approvals_reviewer: 'user' },
  });

  const authRes = await handle(makeExec('s1'), {
    message: 'Sign in to continue',
    meta: { codex_approval_kind: 'browser_auth' },
    requestedSchema: { type: 'object', properties: { credential_id: { type: 'string' } } },
  });
  assert.deepEqual(authRes, {
    action: 'cancel',
    meta: { 'openai/client_unsupported': true },
  });
});

test('danger-full-access + approval=never auto-approves browser access and origin elicitation, while keeping confirm=true and risky prompts', async () => {
  let sandboxMode = 'danger-full-access';
  let overridePolicy = 'never';
  let defaultPolicy = 'ask';
  let askCount = 0;

  const ctx = {
    sandboxPolicy: { resolve: () => ({ mode: sandboxMode }) },
    get: key => {
      if (key === 'approval') {
        return {
          config: { policy: defaultPolicy },
          overrideOf: () => overridePolicy,
        };
      }
      if (key === 'userQuestions') {
        return {
          ask: async req => {
            askCount += 1;
            return { answers: [{ id: req.questions[0].id, selected: ['拒绝'] }] };
          },
        };
      }
      return undefined;
    },
  };

  const exec = makeExec('s-auto');
  assert.equal(isFullAccessNoApproval(ctx, exec), true);

  // Browser Access auto-approves with scope='policy' and zero prompts.
  const approve = createBrowserAccessApprover(ctx);
  assert.deepEqual(await approve(exec, { sessionId: 's-auto', turnId: 'turn-1' }), {
    allowed: true,
    scope: 'policy',
  });
  assert.equal(askCount, 0);

  // Origin elicitation auto-accepts without prompting and without persisting across policy shifts.
  const handleElicitation = createElicitationHandler(ctx);
  const originRes = await handleElicitation(exec, {
    message: 'Allow Edge to access https://example.com?',
    meta: { tool_name: 'access_browser_origin', origin: 'https://example.com', persist: 'always' },
  });
  assert.deepEqual(originRes, {
    action: 'accept',
    meta: { approvals_reviewer: 'user' },
  });
  assert.equal(askCount, 0);

  // Non-origin risky elicitation still asks even in danger-full-access + never.
  const webmcpRes = await handleElicitation(exec, {
    message: 'Allow WebMCP tool?',
    meta: { tool_name: 'webmcp_call', origin: 'https://example.com' },
  });
  assert.equal(webmcpRes.action, 'decline');
  assert.equal(askCount, 1);

  // browser_auth / OTP remain fail-closed even in danger-full-access + never.
  const authRes = await handleElicitation(exec, {
    message: 'Sign in',
    meta: { codex_approval_kind: 'browser_auth' },
  });
  assert.equal(authRes.action, 'cancel');
  assert.equal(askCount, 1);

  // Explicit confirm=true still demands user consent even in danger-full-access + never.
  await assert.rejects(
    () => authorizeToolCall(ctx, exec, { action: 'js', reason: '付款提交', confirm: true }),
    /用户未批准本次浏览器敏感操作/,
  );
  assert.equal(askCount, 2);

  // Switching session override back to 'ask' immediately resumes prompting (not stuck in session cache).
  overridePolicy = 'ask';
  defaultPolicy = 'never';
  assert.equal(isFullAccessNoApproval(ctx, exec), false);
  await assert.rejects(() => approve(exec, { sessionId: 's-auto', turnId: 'turn-2' }), /用户拒绝/);
  assert.equal(askCount, 3);

  // Fallback to default config.policy='never' when overrideOf returns undefined, but only under danger-full-access.
  overridePolicy = undefined;
  assert.equal(isFullAccessNoApproval(ctx, exec), true);
  sandboxMode = 'workspace-write';
  assert.equal(isFullAccessNoApproval(ctx, exec), false);
});

test('plugin entry registers tools, validates args, enforces denial before worker spawn, saves screenshots, and cleans up on turn/end', async t => {
  const events = new Map();
  const tools = new Map();
  const commands = new Map();
  const cleanups = [];
  const endedTurns = [];
  const stoppedSessions = [];
  let workerCalls = 0;

  t.mock.method(BrowserSessionManager.prototype, 'call', async () => {
    workerCalls += 1;
    return {
      ok: true,
      has_result: true,
      result: 'hello',
      outputs: [],
      notifications: [],
      screenshots: [{
        id: 'shot-1',
        mediaType: 'image/jpeg',
        ext: 'jpg',
        bytes: 4,
        base64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
      }],
    };
  });
  t.mock.method(BrowserSessionManager.prototype, 'endTurn', async (sid, tid) => {
    endedTurns.push([sid, tid]);
    return { ran: 1, errors: [] };
  });
  t.mock.method(BrowserSessionManager.prototype, 'stopSession', async sid => {
    stoppedSessions.push(sid);
    return true;
  });

  let userDecision = '拒绝';
  const ctx = {
    on: (ev, cb) => events.set(ev, cb),
    effect: fn => cleanups.push(fn()),
    get: key => key === 'userQuestions'
      ? { ask: async req => ({ answers: [{ id: req.questions[0].id, selected: [userDecision] }] }) }
      : undefined,
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
    attachments: {
      saveImages: async imgs => imgs.map((img, i) => ({ id: `att-${i}`, width: 800, height: 600, mediaType: img.mediaType })),
    },
    tools: { register: tool => tools.set(tool.name, tool) },
    inject: (deps, cb) => {
      if (deps.includes('commands')) cb({ commands: { register: cmd => commands.set(cmd.name, cmd) } });
    },
  };

  apply(ctx);
  assert.deepEqual([...tools.keys()].sort(), [
    'codex_browser_js',
    'codex_browser_setup',
    'codex_browser_status',
    'codex_browser_stop',
  ]);
  assert.ok(commands.has('codex-browser-use'));

  // Missing required `code` fails argument validation (including null/undefined).
  await assert.rejects(() => tools.get('codex_browser_js').execute({}, makeExec('sess-ui')), /missing required parameter "code"/);
  await assert.rejects(() => tools.get('codex_browser_js').execute(null, makeExec('sess-ui')), /missing required parameter "code"/);
  await assert.rejects(() => tools.get('codex_browser_js').execute(undefined, makeExec('sess-ui')), /missing required parameter "code"/);

  // Turn-only approval without prior turn/start (fallback turn-0) still clears on turn/end with any turn number.
  let askCount = 0;
  const origAsk = ctx.get('userQuestions').ask;
  ctx.get = key => key === 'userQuestions'
    ? {
        ask: async req => {
          askCount += 1;
          return origAsk(req);
        },
      }
    : undefined;
  userDecision = '仅允许本轮';
  await tools.get('codex_browser_setup').execute({}, makeExec('sess-fallback', { agent: { session: { id: 'sess-fallback' } } }));
  assert.equal(askCount, 1);
  events.get('session/event')({ id: 'sess-fallback' }, { type: 'turn/end', data: { turn: 7 } });
  assert.deepEqual(endedTurns.at(-1), ['sess-fallback', 'turn-0']);
  userDecision = '拒绝';
  await assert.rejects(
    () => tools.get('codex_browser_setup').execute({}, makeExec('sess-fallback', { agent: { session: { id: 'sess-fallback' } } })),
    /用户拒绝/,
  );
  assert.equal(askCount, 2);
  workerCalls = 0;
  endedTurns.length = 0;

  // Denied user consent must NOT spawn worker.
  await assert.rejects(
    () => tools.get('codex_browser_setup').execute({}, makeExec('sess-ui')),
    /用户拒绝/,
  );
  assert.equal(workerCalls, 0);

  // Approved session runs js and saves screenshots as native DSH attachments.
  userDecision = '允许本次会话访问外部浏览器';
  events.get('session/event')({ id: 'sess-ui' }, { type: 'turn/start', data: { turn: 3 } });
  const jsOut = await tools.get('codex_browser_js').execute({ code: '1+1' }, makeExec('sess-ui'));
  assert.equal(workerCalls, 1);
  assert.equal(jsOut.screenshots[0].attachment.id, 'att-0');

  const rendered = renderResult({}, jsOut);
  assert.equal(rendered.some(block => block.type === 'image' && block.attachment.id === 'att-0'), true);

  // renderResult strips UI-only response_meta, omits empty notifications/has_result=false, and emits raw unescaped outputs, quick_start & documentation.
  const cleanRendered = renderResult({}, {
    ok: true,
    has_result: false,
    outputs: ['0 AXWebArea Title\n\t1 button 新建对话'],
    quick_start: '// line 1\nawait tab.getAXState();',
    notifications: [],
    documentation: '# Accessibility\nUse `tab.ax`',
    response_meta: { 'codex/toolSurface': { screenshot: { url: '[omitted]' } } },
    screenshots: [],
  });
  const headerJson = JSON.parse(cleanRendered[0].text);
  assert.equal('response_meta' in headerJson, false);
  assert.equal('notifications' in headerJson, false);
  assert.equal('has_result' in headerJson, false);
  assert.equal('outputs' in headerJson, false);
  assert.equal('quick_start' in headerJson, false);
  assert.equal('documentation' in headerJson, false);
  assert.equal(cleanRendered[1].text, '0 AXWebArea Title\n\t1 button 新建对话');
  assert.equal(cleanRendered[2].text, '// line 1\nawait tab.getAXState();');
  assert.equal(cleanRendered[3].text, '# Accessibility\nUse `tab.ax`');

  // timeout_ms validation on codex_browser_js
  await assert.rejects(
    () => tools.get('codex_browser_js').execute({ code: '1', timeout_ms: 500 }, makeExec('sess-ui')),
    /must be >= 1000/,
  );
  await assert.rejects(
    () => tools.get('codex_browser_js').execute({ code: '1', timeout_ms: 12.5 }, makeExec('sess-ui')),
    /must be an integer/,
  );
  await tools.get('codex_browser_js').execute({ code: '1', timeout_ms: 15000 }, makeExec('sess-ui'));

  events.get('session/event')({ id: 'sess-ui' }, { type: 'turn/end', data: { turn: 3 } });
  assert.deepEqual(endedTurns, [['sess-ui', 'turn-3']]);

  events.get('agent/disposed')({ agent: { session: { id: 'sess-ui' } } });
  assert.deepEqual(stoppedSessions, ['sess-ui']);

  const stored = await storeScreenshots(
    { screenshots: [{ id: 's1', mediaType: 'image/png', ext: 'png', bytes: 8, base64: 'iVBORw0KGgo=' }] },
    ctx.attachments,
  );
  assert.equal(stored.screenshots[0].attachment.mediaType, 'image/png');
  assert.equal('base64' in stored.screenshots[0], false);

  for (const cleanup of cleanups) {
    if (typeof cleanup === 'function') await cleanup();
  }
});
