import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserSessionManager } from '../src/client.mjs';
import { discoverBrowserRuntime, inspectEnvironment } from '../src/runtime.mjs';

const MINIMAL_JPEG_B64 = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9,
]).toString('base64');

let hasLocalRuntime = false;
try {
  await discoverBrowserRuntime();
  hasLocalRuntime = true;
} catch {
  hasLocalRuntime = false;
}

test('P1A: inspectEnvironment reads runtime and Edge/Chrome prerequisites without touching live tabs', async () => {
  const report = await inspectEnvironment();
  assert.equal(report.liveBrowserVerified, false);
  assert.equal(typeof report.browsers.edge.diagnostic, 'string');
  assert.equal(typeof report.browsers.chrome.diagnostic, 'string');
  if (hasLocalRuntime) {
    assert.equal(report.runtimeFound, true);
    assert.ok(report.runtime.clientEntry);
    assert.ok(report.runtime.serviceEntry);
  }
});

test(
  'P1A: direct-embed setupBrowserRuntime + empty backend + Ed25519 broker + JS REPL + session isolation + turn cleanup',
  { skip: !hasLocalRuntime ? 'Local @oai/browser-desktop runtime not found' : false },
  async t => {
    const manager = new BrowserSessionManager({
      availableBackends: '',
      timeoutMs: 30_000,
    });
    t.after(() => manager.dispose());

    // 1. Setup with authorized turn grant succeeds with empty backends (zero live browser access).
    // Default setup omits bulky docs; passing include_docs: true fetches them on demand.
    const setupDefault = await manager.call('p1a-sess-a', 'setup', {}, {
      turnId: 'turn-1',
      grantAccess: true,
    });
    assert.equal(setupDefault.initialized, true);
    assert.equal(setupDefault.documentation, null);

    const setupA = await manager.call('p1a-sess-a', 'setup', { include_docs: true }, {
      turnId: 'turn-1',
      grantAccess: true,
    });
    assert.equal(setupA.initialized, true);
    assert.equal(setupA.available_backends, '');
    assert.equal(setupA.ax_enabled, true);
    assert.deepEqual(setupA.browsers, []);
    assert.equal(setupA.live_browser_verified, false);
    assert.equal(typeof setupA.documentation, 'string');
    assert.ok(setupA.documentation.length > 50);

    const statusA = manager.getSessionStatus('p1a-sess-a');
    assert.equal(statusA.running, true);
    assert.equal(statusA.brokerActive, true);
    assert.ok(statusA.brokerStats.approvedCount >= 1);

    // 2. Persistent REPL bindings, top-level await against real agent/cua, redeclarable top-level const, and screenshot emission.
    const js1 = await manager.call('p1a-sess-a', 'js', {
      code: `
        const listed = await agent.browsers.list();
        const secretSessionVar = "from-session-A";
        await nodeRepl.emitImage("data:image/jpeg;base64,${MINIMAL_JPEG_B64}");
        nodeRepl.write({ listedCount: listed.length });
        ({ count: listed.length, secretSessionVar })
      `,
    }, { turnId: 'turn-1', grantAccess: true });

    assert.equal(js1.ok, true);
    assert.deepEqual(js1.result, { count: 0, secretSessionVar: 'from-session-A' });
    assert.equal(js1.screenshots.length, 1);
    assert.equal(js1.screenshots[0].mediaType, 'image/jpeg');
    assert.ok(js1.outputs.some(line => line.includes('"listedCount": 0')));

    // Redeclaring `const listed` across calls succeeds and `cua.getState()` emits without duplicate result.
    const js1b = await manager.call('p1a-sess-a', 'js', {
      code: `
        const listed = await cua.getState();
        listed
      `,
    }, { turnId: 'turn-1', grantAccess: true });
    assert.equal(js1b.ok, true);
    assert.equal(js1b.has_result, false);
    assert.ok(js1b.outputs.some(line => line.includes('"browsers": []')));

    // 3. Session isolation: second DSH session gets its own worker, broker, and JS context.
    const setupB = await manager.call('p1a-sess-b', 'setup', { include_docs: false }, {
      turnId: 'turn-1',
      grantAccess: true,
    });
    assert.equal(setupB.initialized, true);
    assert.equal(manager.getSessionStatus('p1a-sess-b').activeSessions, 2);

    const jsB = await manager.call('p1a-sess-b', 'js', {
      code: 'typeof secretSessionVar',
    }, { turnId: 'turn-1', grantAccess: true });
    assert.equal(jsB.result, 'undefined');

    // 4. turn/end runs registered turn-ended hooks and revokes turn grant.
    const turnEndedA = await manager.endTurn('p1a-sess-a', 'turn-1');
    assert.ok(turnEndedA.ran >= 1, `expected >= 1 turn-ended handler, got ${turnEndedA.ran}`);
    assert.deepEqual(turnEndedA.errors, []);

    // 5. Stopping session A does not affect session B.
    assert.equal(await manager.stopSession('p1a-sess-a'), true);
    assert.equal(manager.getSessionStatus('p1a-sess-a').running, false);
    const jsB2 = await manager.call('p1a-sess-b', 'js', {
      code: '(await agent.browsers.list()).length',
    }, { turnId: 'turn-1', grantAccess: true });
    assert.equal(jsB2.result, 0);

    // 6. Unauthorized turn without grantAccess fails at browser_access_auth stage!
    const deniedManager = new BrowserSessionManager({
      availableBackends: '',
      timeoutMs: 20_000,
    });
    t.after(() => deniedManager.dispose());

    await assert.rejects(
      () => deniedManager.call('p1a-unauth', 'setup', { include_docs: false }, {
        turnId: 'turn-unauth',
        grantAccess: false,
      }),
      error => {
        assert.equal(error.stage, 'browser_access_auth');
        return true;
      },
    );
  },
);
