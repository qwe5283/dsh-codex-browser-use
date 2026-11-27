import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserConfigStore, sanitizeCodexId } from '../src/config-store.mjs';
import { sanitizeResponseMeta } from '../src/node-repl-adapter.mjs';
import { ReplEvaluator, rewriteTopLevelDeclarations, unwrapDisplayBridgeArg } from '../src/repl-eval.mjs';
import { detectImageMediaType, normalizeImageInput } from '../src/images.mjs';

const MINIMAL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
const MINIMAL_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

test('sanitizeCodexId preserves valid IDs and deterministically hashes invalid/long IDs', () => {
  assert.equal(sanitizeCodexId('session_123-abc'), 'session_123-abc');
  const weird = sanitizeCodexId('dsh:workspace/1:turn@2');
  assert.match(weird, /^[A-Za-z0-9_-]{1,128}$/);
  assert.equal(sanitizeCodexId('dsh:workspace/1:turn@2'), weird);
  const longId = sanitizeCodexId('a'.repeat(200));
  assert.match(longId, /^[A-Za-z0-9_-]{1,128}$/);
});

test('BrowserConfigStore isolates per-session state in memory and blocks path traversal', async () => {
  const store = new BrowserConfigStore();
  await store.writeToml('browser/sessions/sess-a.toml', { 'https://example.com': 'approve' });
  await store.writeToml('browser/sessions/sess-b.toml', { 'https://other.test': 'deny' });

  const readA = await store.readToml('browser/sessions/sess-a.toml');
  assert.deepEqual(readA, { 'https://example.com': 'approve' });
  readA['https://tampered.test'] = 'approve';
  assert.deepEqual(await store.readToml('browser/sessions/sess-a.toml'), { 'https://example.com': 'approve' });
  assert.deepEqual(await store.readToml('browser/sessions/sess-b.toml'), { 'https://other.test': 'deny' });
  assert.deepEqual(await store.readToml('browser/sessions/missing.toml'), {});

  const reqs = await store.readRequirements();
  assert.equal(reqs.requirements.browserUse.disableAutoReview, true);
  assert.equal(reqs.requirements.featureRequirements.browser_use_full_cdp_access, false);

  await assert.rejects(() => store.readToml('../escape.toml'), /Invalid browser config key/);
  await assert.rejects(() => store.writeToml('/etc/passwd', {}), /Invalid browser config key/);
});

test('ReplEvaluator supports persistent bindings, top-level await, trailing comments, errors, and implicit images', async t => {
  const logs = [];
  const emittedImages = [];
  const evaluator = new ReplEvaluator({
    agent: {
      async ping(n) { return n * 2; },
      async fail() { await new Promise(r => setTimeout(r, 15)); throw new Error('async-boom'); },
      async screenshot() { return MINIMAL_JPEG; },
    },
    sandboxNodeRepl: Object.freeze({
      write: v => logs.push(`write:${String(v)}`),
      emitImage: async img => { emittedImages.push(normalizeImageInput(img)); },
      emitContentItem: () => {},
    }),
    onLog: line => logs.push(line),
    onImplicitImage: buf => {
      const normalized = normalizeImageInput(buf);
      emittedImages.push(normalized);
      return { id: `shot-${emittedImages.length}`, mediaType: normalized.mediaType, bytes: normalized.bytes };
    },
  });
  t.after(() => evaluator.close());

  const r1 = await evaluator.evaluate('const value = await agent.ping(21);\nvalue // trailing comment');
  assert.equal(r1.hasValue, true);
  assert.equal(r1.value, 42);

  const r2 = await evaluator.evaluate('console.log("val", value); nodeRepl.write("ok"); value + 1');
  assert.equal(r2.value, 43);
  assert.ok(logs.includes('val 42'));
  assert.ok(logs.includes('write:ok'));

  // Async rejection must not crash or poison the REPL.
  await assert.rejects(() => evaluator.evaluate('await agent.fail()'), /async-boom/);
  const r3 = await evaluator.evaluate('value');
  assert.equal(r3.value, 42);

  // Returning raw JPEG bytes converts into an implicit screenshot attachment.
  const rImg = await evaluator.evaluate('await agent.screenshot()');
  assert.equal(rImg.value.type, 'image');
  assert.equal(rImg.value.mediaType, 'image/jpeg');
  assert.equal(emittedImages.length, 1);

  // Top-level object literal and top-level block statement with await both work.
  const rObj = await evaluator.evaluate('{ a: 1, b: 2 }');
  assert.deepEqual(rObj.value, { a: 1, b: 2 });

  const rBlock = await evaluator.evaluate('{\n  const doubled = await agent.ping(7);\n  nodeRepl.write("block:" + doubled);\n}');
  assert.equal(rBlock.hasValue, false);
  assert.ok(logs.includes('write:block:14'));

  // Sandbox nodeRepl must NOT expose privileged properties.
  const rPriv = await evaluator.evaluate('({ hasEnv: "env" in nodeRepl, hasRpc: "rpc" in nodeRepl })');
  assert.deepEqual(rPriv.value, { hasEnv: false, hasRpc: false });

  // Reset clears previous variable bindings.
  evaluator.reset();
  await assert.rejects(() => evaluator.evaluate('value'), /value is not defined/);
});

test('rewriteTopLevelDeclarations rewrites top-level const/let/class while preserving inner scopes, strings, templates, comments, and regexes', () => {
  assert.equal(rewriteTopLevelDeclarations('const a = 1;\nlet b = 2;'), 'var a = 1;\nvar b = 2;');
  assert.equal(
    rewriteTopLevelDeclarations('const { url, title } = obj\nlet [x, y] = arr'),
    'var { url, title } = obj\nvar [x, y] = arr',
  );
  assert.equal(
    rewriteTopLevelDeclarations('class Helper extends Base {\n  run() { const inner = 1; return inner; }\n}'),
    'var Helper = class Helper extends Base {\n  run() { const inner = 1; return inner; }\n}',
  );

  // Nested scopes, loops, strings, nested templates, comments, regexes, property access, and sloppy `let = 1` stay intact.
  const preserved = [
    'for (const item of list) { const k = item; }',
    'for (let i = 0; i < 3; i++) { let j = i; }',
    'function fn() { const local = 1; let other = 2; return local + other; }',
    'const msg = `const x = ${(() => { const y = 1; return `let z = ${y}`; })()}`;',
    'const re = /const x = 1[/]let y/gi; // const comment\n/* let block */',
    'const ratio = 10 / 2 / 5;',
    'const prop = obj.const + obj?.let;',
    'let = 5;',
  ].join('\n');
  const rewritten = rewriteTopLevelDeclarations(preserved);
  assert.ok(rewritten.includes('for (const item of list) { const k = item; }'));
  assert.ok(rewritten.includes('for (let i = 0; i < 3; i++) { let j = i; }'));
  assert.ok(rewritten.includes('function fn() { const local = 1; let other = 2; return local + other; }'));
  assert.ok(rewritten.includes('var msg = `const x = ${(() => { const y = 1; return `let z = ${y}`; })()}`;'));
  assert.ok(rewritten.includes('var re = /const x = 1[/]let y/gi; // const comment\n/* let block */'));
  assert.ok(rewritten.includes('var ratio = 10 / 2 / 5;'));
  assert.ok(rewritten.includes('var prop = obj.const + obj?.let;'));
  assert.ok(rewritten.includes('\nlet = 5;'));
});

test('ReplEvaluator supports redeclaring top-level const/let/class across calls, exposes cua, and suppresses auto-emitted duplicates', async t => {
  const autoEmitted = new Set();
  const evaluator = new ReplEvaluator({
    agent: { async fetchUrl(n) { return `https://example.com/${n}`; } },
    cua: Object.freeze({
      async getState() {
        const state = { browsers: [{ id: '1' }] };
        autoEmitted.add(state);
        return state;
      },
    }),
    sandboxNodeRepl: Object.freeze({ write: () => {}, emitImage: async () => {}, emitContentItem: () => {} }),
    shouldSuppressResult: value => autoEmitted.has(value),
  });
  t.after(() => evaluator.close());

  // Exact scenario from prior DSH session: redeclaring `const url` across consecutive calls with await.
  const c1 = await evaluator.evaluate('const url = await agent.fetchUrl(1);\nurl');
  assert.equal(c1.value, 'https://example.com/1');
  const c2 = await evaluator.evaluate('const url = await agent.fetchUrl(2);\nurl');
  assert.equal(c2.value, 'https://example.com/2');

  // Redeclaring destructured let & class across calls.
  await evaluator.evaluate('let { a, b } = await Promise.resolve({ a: 1, b: 2 });');
  const c3 = await evaluator.evaluate('let { a, b } = { a: 10, b: 20 }; a + b');
  assert.equal(c3.value, 30);

  await evaluator.evaluate('class Box { value() { return 1; } }');
  const c4 = await evaluator.evaluate('class Box { value() { return 2; } }\nnew Box().value()');
  assert.equal(c4.value, 2);

  // Auto-emitted return value is suppressed (no duplicate result), while cua remains accessible after reset().
  const suppressed = await evaluator.evaluate('await cua.getState()');
  assert.equal(suppressed.hasValue, false);

  evaluator.reset();
  const afterReset = await evaluator.evaluate('typeof cua.getState');
  assert.equal(afterReset.value, 'function');
});

test('unwrapDisplayBridgeArg unwraps browser-client displayBridge envelopes and ignores unrelated objects', () => {
  assert.equal(
    unwrapDisplayBridgeArg({ type: 'value', value: '0 AXWebArea Title\n\t1 button OK' }),
    '0 AXWebArea Title\n\t1 button OK',
  );
  assert.equal(unwrapDisplayBridgeArg({ type: 'value', value: 42 }), '42');
  assert.equal(unwrapDisplayBridgeArg({ type: 'object', value: '{"a":1}' }), '{"a":1}');
  assert.equal(unwrapDisplayBridgeArg({ type: 'error', value: 'boom' }), '[error] boom');
  assert.equal(unwrapDisplayBridgeArg({ type: 'function', value: undefined }), '[Function]');

  // Non-matching shapes must return null so ordinary console.log objects stay intact.
  assert.equal(unwrapDisplayBridgeArg('raw string'), null);
  assert.equal(unwrapDisplayBridgeArg(null), null);
  assert.equal(unwrapDisplayBridgeArg({ type: 'value', value: 'x', extra: true }), null);
  assert.equal(unwrapDisplayBridgeArg({ type: 'custom', value: 'x' }), null);
  assert.equal(unwrapDisplayBridgeArg({ type: 'object', value: { nested: 1 } }), null);
});

test('sanitizeResponseMeta omits inline base64 data URLs while keeping useful metadata', () => {
  const bigBase64 = Buffer.alloc(1024, 0xaa).toString('base64');
  const raw = {
    'codex/browserUse': true,
    'codex/toolSurface': {
      browserId: '1',
      browserFamily: 'edge',
      openTabs: [{ id: 123, title: 'Example', url: 'https://example.com' }],
      screenshot: {
        tabId: '123',
        pageUrl: 'https://example.com',
        url: `data:image/jpeg;base64,${bigBase64}`,
      },
    },
  };
  const sanitized = sanitizeResponseMeta(raw);
  assert.equal(sanitized['codex/browserUse'], true);
  assert.equal(sanitized['codex/toolSurface'].browserFamily, 'edge');
  assert.equal(sanitized['codex/toolSurface'].screenshot.tabId, '123');
  assert.equal(sanitized['codex/toolSurface'].screenshot.pageUrl, 'https://example.com');
  assert.match(sanitized['codex/toolSurface'].screenshot.url, /^\[omitted data:image\/jpeg;base64, ~\d+ bytes\]$/);

  const cyclic = { name: 'root' };
  cyclic.self = cyclic;
  assert.deepEqual(sanitizeResponseMeta(cyclic), { name: 'root', self: '[Circular]' });
});

test('images.mjs detects JPEG/PNG and rejects invalid or oversized payloads', () => {
  assert.equal(detectImageMediaType(MINIMAL_JPEG), 'image/jpeg');
  assert.equal(detectImageMediaType(MINIMAL_PNG), 'image/png');

  const fromDataUrl = normalizeImageInput(`data:image/png;base64,${MINIMAL_PNG.toString('base64')}`);
  assert.equal(fromDataUrl.mediaType, 'image/png');
  assert.equal(fromDataUrl.ext, 'png');

  assert.throws(() => normalizeImageInput(Buffer.from('plain text')), /无法识别截图/);
  assert.throws(() => normalizeImageInput(MINIMAL_JPEG, { maxImageBytes: 4 }), /超过上限/);
});
