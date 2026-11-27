import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserCua, decorateTab, listBrowserOpenTabs } from '../src/browser-cua.mjs';

const MINIMAL_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);

function createFakeAxTab(id, { withAx = true, url = 'https://example.com', title = 'Example' } = {}) {
  const calls = [];
  const tab = {
    id,
    calls,
    goto: async (targetUrl, opts) => {
      calls.push(['goto', targetUrl, opts]);
    },
    screenshot: async opts => {
      calls.push(['screenshot', opts]);
      return MINIMAL_JPEG;
    },
    title: async () => title,
    url: async () => url,
    playwright: {
      domSnapshot: async () => {
        calls.push(['domSnapshot']);
        return '- button "OK"';
      },
    },
  };
  if (withAx) {
    tab.ax = {
      get: async (mode, opts) => {
        calls.push(['ax.get', mode, opts]);
        if (mode === 'state') return `0 AXWebArea ${title}, URL: ${url}`;
        if (mode === 'screenshot') return MINIMAL_JPEG;
        return { state: `0 AXWebArea ${title}`, screenshot: MINIMAL_JPEG };
      },
      click: async (target, opts) => calls.push(['ax.click', target, opts]),
      drag: async (from, to) => calls.push(['ax.drag', from, to]),
      paste: async (idx, text, opts) => calls.push(['ax.paste', idx, text, opts]),
      typeText: async (idx, text) => calls.push(['ax.typeText', idx, text]),
      pressKey: async (idx, key, opts) => calls.push(['ax.pressKey', idx, key, opts]),
      setValue: async (idx, val) => calls.push(['ax.setValue', idx, val]),
      scroll: async (target, dir, pages) => calls.push(['ax.scroll', target, dir, pages]),
      selectText: async (idx, text, opts) => calls.push(['ax.selectText', idx, text, opts]),
      performSecondaryAction: async (idx, action) => calls.push(['ax.performSecondaryAction', idx, action]),
    };
  }
  return tab;
}

test('decorateTab wraps Tab.ax methods, converts durationMs, validates indices, and handles DOM-only fallback', async () => {
  const written = [];
  const images = [];
  const autoEmitted = [];
  const tab = createFakeAxTab('101');

  decorateTab(tab, {
    write: v => written.push(v),
    emitImage: async img => images.push(img),
    onAutoEmit: v => autoEmitted.push(v),
  });
  // Idempotent second decoration
  decorateTab(tab, { write: () => {} });

  const state1 = await tab.getAXState();
  assert.match(state1, /AXWebArea Example/);
  assert.equal(written.length, 1);
  assert.equal(autoEmitted.includes(state1), true);

  const stateNoEmit = await tab.getAXState({ emit: false, disableDiffing: true });
  assert.match(stateNoEmit, /AXWebArea Example/);
  assert.equal(written.length, 1);
  assert.deepEqual(tab.calls.at(-1), ['ax.get', 'state', { disableDiffing: true }]);

  const shot = await tab.getScreenshot();
  assert.equal(shot, MINIMAL_JPEG);
  assert.equal(images.length, 1);
  assert.equal(autoEmitted.includes(shot), true);

  const both = await tab.getAXStateAndScreenshot();
  assert.equal(both.screenshot, MINIMAL_JPEG);
  assert.equal(written.length, 2);
  assert.equal(images.length, 2);
  assert.equal(autoEmitted.includes(both), true);

  await tab.click(10, { durationMs: 500, mouseButton: 'left' });
  assert.deepEqual(tab.calls.at(-1), ['ax.click', 10, { mouseButton: 'left', duration: 0.5 }]);

  await tab.paste(311, '你好，世界', { format: 'text' });
  assert.deepEqual(tab.calls.at(-1), ['ax.paste', 311, '你好，世界', { format: 'text' }]);

  await tab.typeText(null, 'abc');
  assert.deepEqual(tab.calls.at(-1), ['ax.typeText', null, 'abc']);

  await tab.pressKey(null, 'Return', { durationMs: 250 });
  assert.deepEqual(tab.calls.at(-1), ['ax.pressKey', null, 'Return', { duration: 0.25 }]);

  await tab.setValue(12, 'https://example.com');
  await tab.scroll(12, 'down', 2);
  await tab.drag([1, 2], [3, 4]);
  await tab.selectText(12, 'hello', { selectionType: 'text' });
  await tab.performSecondaryAction(12, 'Expand');

  assert.throws(() => tab.paste(-1, 'x'), /非负整数/);
  assert.throws(() => tab.typeText('bad', 'x'), /非负整数/);
  assert.throws(() => tab.pressKey(1.5, 'Return'), /非负整数/);

  // DOM-only fallback when tab.ax is absent
  const domTab = createFakeAxTab('102', { withAx: false });
  decorateTab(domTab, { write: v => written.push(v), emitImage: async img => images.push(img) });
  const snap = await domTab.getAXState();
  assert.equal(snap, '- button "OK"');
  const domShot = await domTab.getScreenshot();
  assert.equal(domShot, MINIMAL_JPEG);
  assert.throws(() => domTab.click(1), /Tab\.ax 不可用/);
});

test('listBrowserOpenTabs merges managed and user open tabs cleanly without failing on unsupported user APIs', async () => {
  const merged = await listBrowserOpenTabs({
    tabs: {
      list: async () => [
        { id: '20', title: 'Managed Only', url: 'https://managed.test' },
        { id: '10', title: 'Updated Claimed Title', url: 'https://yuanbao.tencent.com/new' },
      ],
    },
    user: {
      openTabs: async () => [
        { id: '10', providerTabId: '["inst","10"]', title: 'Old Title', url: 'https://yuanbao.tencent.com', lastOpened: '2026-11-27T07:40:00Z' },
        { id: '11', providerTabId: '["inst","11"]', title: 'Magpie', url: 'https://api.example.com', lastOpened: '2026-11-27T07:39:00Z' },
      ],
    },
  });

  assert.equal(merged.length, 3);
  assert.deepEqual(merged[0], {
    id: '10',
    providerTabId: '["inst","10"]',
    title: 'Updated Claimed Title',
    url: 'https://yuanbao.tencent.com/new',
    lastOpened: '2026-11-27T07:40:00Z',
    claimed: true,
  });
  assert.equal(merged[1].id, '11');
  assert.equal(merged[1].claimed, false);
  assert.equal(merged[2].id, '20');
  assert.equal(merged[2].claimed, true);

  const fallback = await listBrowserOpenTabs({
    tabs: { list: async () => [] },
    user: { openTabs: async () => { throw new Error('unsupported'); } },
  });
  assert.deepEqual(fallback, []);
});

test('createBrowserCua supports one-call getState, getTab (claimTab + nameSession + AX emit), and createBrowserTab', async () => {
  const written = [];
  const autoEmitted = [];
  const sessionNames = [];
  const claimedRaw = [];

  const userTab1 = {
    id: '1035216745',
    providerTabId: '["ext-1","1035216745"]',
    title: '腾讯元宝',
    url: 'https://yuanbao.tencent.com/chat/abc',
    lastOpened: '2026-11-27T07:42:00Z',
  };
  const newTabEntry = {
    id: '1035216999',
    providerTabId: '["ext-1","1035216999"]',
    title: 'New Tab',
    url: 'edge://newtab/',
  };

  const tabStore = new Map();
  const browser1 = {
    browserId: '1',
    nameSession: async name => { sessionNames.push(name); },
    tabs: {
      list: async () => [...tabStore.values()].map(t => ({ id: t.id, title: 'Claimed', url: 'https://yuanbao.tencent.com/chat/abc' })),
      get: async id => tabStore.get(String(id)),
      new: async () => {
        const created = createFakeAxTab('new-1', { url: 'https://example.com', title: 'Example' });
        tabStore.set(created.id, created);
        return created;
      },
    },
    user: {
      openTabs: async () => [userTab1, newTabEntry],
      claimTab: async raw => {
        claimedRaw.push(raw);
        const claimed = createFakeAxTab(String(raw.id), { url: raw.url, title: raw.title });
        tabStore.set(String(raw.id), claimed);
        return claimed;
      },
    },
  };

  const agent = {
    browsers: {
      list: async () => [{
        id: '1',
        family: 'edge',
        name: 'Edge',
        type: 'extension',
        metadata: { extensionInstanceId: 'inst-edge-1' },
      }],
      get: async id => {
        assert.equal(id, '1');
        return browser1;
      },
    },
  };

  const cua = createBrowserCua({
    agent,
    write: v => written.push(v),
    emitImage: async () => {},
    onAutoEmit: v => autoEmitted.push(v),
  });

  // 1. getState lists browsers with open tabs
  const state = await cua.getState();
  assert.equal(state.browsers.length, 1);
  assert.equal(state.browsers[0].tabs.length, 2);
  assert.equal(written.length, 1);
  assert.equal(autoEmitted.includes(state), true);

  // 2. getTab claims unclaimed user tab, names session, and emits full initial AX tree
  const tab = await cua.getTab('1035216745', { browser: 'edge', sessionName: '💬 腾讯元宝新建对话' });
  assert.deepEqual(sessionNames, ['💬 腾讯元宝新建对话']);
  assert.equal(claimedRaw.length, 1);
  assert.strictEqual(claimedRaw[0], userTab1);
  assert.equal(written.length, 2);
  assert.match(written[1], /AXWebArea 腾讯元宝/);
  assert.equal(autoEmitted.includes(tab), true);

  // 3. Re-fetching already claimed tab uses browser.tabs.get (does NOT re-claim)
  const sameTab = await cua.getTab({ url: 'https://yuanbao.tencent.com/chat/abc' }, { emit: false });
  assert.strictEqual(sameTab, tab);
  assert.equal(claimedRaw.length, 1);

  // 4. edge://newtab skips AX read and emits metadata instead
  const nt = await cua.getTab('1035216999', { browser: '1' });
  assert.equal(nt.calls.filter(c => c[0] === 'ax.get').length, 0);
  assert.match(written.at(-1), /edge:\/\/newtab\//);

  // 5. createBrowserTab normalizes bare hostname, passes prepareAccessibility: true, and emits initial AX tree
  const created = await cua.createBrowserTab('1', 'example.com', { sessionName: '🔎 Example' });
  assert.deepEqual(created.calls[0], ['goto', 'https://example.com', { prepareAccessibility: true }]);
  assert.match(written.at(-1), /AXWebArea Example/);

  // 6. Unknown tab fails closed
  await assert.rejects(() => cua.getTab('nonexistent-tab', { browser: '1' }), /未找到匹配的标签页/);
});
