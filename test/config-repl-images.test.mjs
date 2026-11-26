import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserConfigStore, sanitizeCodexId } from '../src/config-store.mjs';
import { sanitizeResponseMeta } from '../src/node-repl-adapter.mjs';
import { ReplEvaluator } from '../src/repl-eval.mjs';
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

test('BrowserConfigStore persists per-session state inside DSH stateDir and blocks path traversal', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cbu-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store1 = new BrowserConfigStore({ stateDir: dir, persist: true });
  await store1.writeToml('browser/sessions/sess-a.toml', { 'https://example.com': 'approve' });
  await store1.writeToml('browser/sessions/sess-b.toml', { 'https://other.test': 'deny' });

  // Reopen fresh instance from disk to verify persistence and isolation.
  const store2 = new BrowserConfigStore({ stateDir: dir, persist: true });
  assert.deepEqual(await store2.readToml('browser/sessions/sess-a.toml'), { 'https://example.com': 'approve' });
  assert.deepEqual(await store2.readToml('browser/sessions/sess-b.toml'), { 'https://other.test': 'deny' });

  const reqs = await store2.readRequirements();
  assert.equal(reqs.requirements.browserUse.disableAutoReview, true);
  assert.equal(reqs.requirements.featureRequirements.browser_use_full_cdp_access, false);

  await assert.rejects(() => store2.readToml('../escape.toml'), /Invalid browser config key/);
  await assert.rejects(() => store2.writeToml('/etc/passwd', {}), /Invalid browser config key/);

  await store2.clearSession('sess-a');
  assert.deepEqual(await store2.readToml('browser/sessions/sess-a.toml'), {});
  assert.deepEqual(await store2.readToml('browser/sessions/sess-b.toml'), { 'https://other.test': 'deny' });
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
