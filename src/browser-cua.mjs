/**
 * Thin MIT-licensed ergonomics layer over `@oai/browser-desktop`'s `agent` and `Tab.ax` APIs.
 *
 * Provides one-call browser/tab discovery, automatic user-tab claiming with initial AX state
 * emission, and direct `tab.getAXState()` / `tab.click(idx)` / `tab.paste(idx, text)` helpers
 * while preserving full compatibility with raw `agent` and `tab.ax` / `tab.playwright` calls.
 */

const NEW_TAB_URLS = new Set([
  'about:blank',
  'chrome://newtab',
  'chrome://newtab/',
  'edge://newtab',
  'edge://newtab/',
]);

function isNewTabUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  return NEW_TAB_URLS.has(url.trim().toLowerCase());
}

function normalizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();
  if (URL.canParse(trimmed)) return trimmed;
  const withHttps = `https://${trimmed}`;
  if (URL.canParse(withHttps)) return withHttps;
  throw new TypeError(`无效的 URL：${rawUrl}`);
}

function validateElementIndex(elementIndex) {
  if (elementIndex !== null && (!Number.isInteger(elementIndex) || elementIndex < 0)) {
    throw new TypeError('elementIndex 必须是来自最新 AX 树的非负整数编号，或传 null 使用当前焦点元素。');
  }
}

function normalizeDurationOptions(options) {
  if (!options || typeof options !== 'object') return options;
  if (options.durationMs === undefined) return options;
  const { durationMs, ...rest } = options;
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new RangeError('durationMs 必须是非负有限数值。');
  }
  return {
    ...rest,
    duration: durationMs / 1000,
  };
}

function requireAx(tab) {
  if (!tab?.ax) {
    throw new Error('当前标签页不支持无障碍树输入（Tab.ax 不可用），请改用 tab.playwright 或截图坐标操作。');
  }
  return tab.ax;
}

/**
 * Decorate an `@oai/browser-desktop` Tab instance with direct AX-first convenience methods.
 * Idempotent and non-destructive: never overwrites native `Tab` members.
 */
export function decorateTab(tab, { write, emitImage, onAutoEmit } = {}) {
  if (!tab || typeof tab !== 'object') return tab;

  const defineIfMissing = (key, fn) => {
    if (tab[key] !== undefined) return;
    Object.defineProperty(tab, key, {
      value: fn,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  };

  defineIfMissing('getAXState', async (options = {}) => {
    let state;
    if (tab.ax) {
      const axOpts = options?.disableDiffing !== undefined
        ? { disableDiffing: Boolean(options.disableDiffing) }
        : undefined;
      state = await tab.ax.get('state', axOpts);
    } else if (typeof tab.playwright?.domSnapshot === 'function') {
      state = await tab.playwright.domSnapshot();
    } else {
      throw new Error(`标签页 ${tab.id ?? ''} 不支持无障碍状态或 DOM 快照。`);
    }
    if (options?.emit !== false) {
      write?.(state);
      onAutoEmit?.(state);
    }
    return state;
  });

  defineIfMissing('getScreenshot', async (options = {}) => {
    let bytes;
    if (tab.ax) {
      bytes = await tab.ax.get('screenshot');
    } else if (typeof tab.screenshot === 'function') {
      bytes = await tab.screenshot({});
    } else {
      throw new Error(`标签页 ${tab.id ?? ''} 不支持截图。`);
    }
    if (options?.emit !== false) {
      await emitImage?.(bytes);
      onAutoEmit?.(bytes);
    }
    return bytes;
  });

  defineIfMissing('getAXStateAndScreenshot', async (options = {}) => {
    let result;
    if (tab.ax) {
      const axOpts = options?.disableDiffing !== undefined
        ? { disableDiffing: Boolean(options.disableDiffing) }
        : undefined;
      result = await tab.ax.get('both', axOpts);
    } else {
      const [state, screenshot] = await Promise.all([
        typeof tab.playwright?.domSnapshot === 'function'
          ? tab.playwright.domSnapshot()
          : Promise.reject(new Error(`标签页 ${tab.id ?? ''} 不支持 DOM 快照。`)),
        typeof tab.screenshot === 'function'
          ? tab.screenshot({})
          : Promise.resolve(undefined),
      ]);
      result = screenshot === undefined ? { state } : { state, screenshot };
    }
    if (options?.emit !== false) {
      write?.(result.state);
      if (result.screenshot !== undefined) {
        await emitImage?.(result.screenshot);
      }
      onAutoEmit?.(result);
    }
    return result;
  });

  defineIfMissing('click', (target, options) => requireAx(tab).click(target, normalizeDurationOptions(options)));
  defineIfMissing('drag', (from, to) => requireAx(tab).drag(from, to));
  defineIfMissing('paste', (elementIndex, text, options) => {
    validateElementIndex(elementIndex);
    return requireAx(tab).paste(elementIndex, text, options);
  });
  defineIfMissing('typeText', (elementIndex, text) => {
    validateElementIndex(elementIndex);
    return requireAx(tab).typeText(elementIndex, text);
  });
  defineIfMissing('pressKey', (elementIndex, key, options) => {
    validateElementIndex(elementIndex);
    return requireAx(tab).pressKey(elementIndex, key, normalizeDurationOptions(options));
  });
  defineIfMissing('setValue', (elementIndex, value) => requireAx(tab).setValue(elementIndex, value));
  defineIfMissing('scroll', (target, direction, pages) => requireAx(tab).scroll(target, direction, pages));
  defineIfMissing('selectText', (elementIndex, text, options) => requireAx(tab).selectText(elementIndex, text, options));
  defineIfMissing('performSecondaryAction', (elementIndex, action) => requireAx(tab).performSecondaryAction(elementIndex, action));

  return tab;
}

function normalizeTabSummary(raw, { claimed }) {
  return {
    id: String(raw.id),
    ...(raw.providerTabId != null ? { providerTabId: raw.providerTabId } : {}),
    ...(raw.title != null ? { title: raw.title } : {}),
    ...(raw.url != null ? { url: raw.url } : {}),
    ...(raw.lastOpened != null ? { lastOpened: raw.lastOpened } : {}),
    ...(raw.tabGroup != null ? { tabGroup: raw.tabGroup } : {}),
    claimed,
  };
}

/**
 * Safely enumerate both already-claimed tabs (`browser.tabs.list()`) and user-open tabs
 * (`browser.user.openTabs()`), returning deduplicated summaries ordered by recency.
 */
export async function listBrowserOpenTabs(browserHandle) {
  if (!browserHandle || typeof browserHandle !== 'object') return [];

  const [managedRes, userRes] = await Promise.allSettled([
    typeof browserHandle.tabs?.list === 'function' ? browserHandle.tabs.list() : Promise.resolve([]),
    typeof browserHandle.user?.openTabs === 'function' ? browserHandle.user.openTabs() : Promise.resolve([]),
  ]);

  const managedTabs = managedRes.status === 'fulfilled' && Array.isArray(managedRes.value) ? managedRes.value : [];
  const userTabs = userRes.status === 'fulfilled' && Array.isArray(userRes.value) ? userRes.value : [];

  const managedIds = new Set(managedTabs.map(t => String(t.id)));
  const byId = new Map();

  for (const raw of userTabs) {
    if (raw?.id == null) continue;
    const id = String(raw.id);
    byId.set(id, normalizeTabSummary(raw, { claimed: managedIds.has(id) }));
  }

  for (const raw of managedTabs) {
    if (raw?.id == null) continue;
    const id = String(raw.id);
    const existing = byId.get(id);
    if (existing) {
      byId.set(id, {
        ...existing,
        ...(raw.title != null ? { title: raw.title } : {}),
        ...(raw.url != null ? { url: raw.url } : {}),
        claimed: true,
      });
    } else {
      byId.set(id, normalizeTabSummary(raw, { claimed: true }));
    }
  }

  return [...byId.values()];
}

function matchBrowserInfo(browsers, selector) {
  if (!Array.isArray(browsers) || browsers.length === 0) {
    throw new Error('当前没有可用的外部浏览器 backend。');
  }

  if (selector === undefined || selector === null || selector === '') {
    return browsers[0];
  }

  if (typeof selector === 'object') {
    if (selector.extensionInstanceId) {
      const matched = browsers.filter(b => b.metadata?.extensionInstanceId === selector.extensionInstanceId);
      if (matched.length === 0) {
        throw new Error(`未找到 extensionInstanceId="${selector.extensionInstanceId}" 对应的浏览器。`);
      }
      if (matched.length > 1) {
        throw new Error(`多个浏览器匹配 extensionInstanceId="${selector.extensionInstanceId}"，请改用精确 id。`);
      }
      return matched[0];
    }
    return matchBrowserInfo(browsers, selector.id ?? selector.browser ?? selector.family ?? selector.name);
  }

  const key = String(selector).trim();
  const byId = browsers.find(b => String(b.id) === key);
  if (byId) return byId;

  const byInstance = browsers.find(b => b.metadata?.extensionInstanceId === key);
  if (byInstance) return byInstance;

  const lower = key.toLowerCase();
  const byFamilyOrName = browsers.filter(b =>
    String(b.family || '').toLowerCase() === lower || String(b.name || '').toLowerCase() === lower,
  );
  if (byFamilyOrName.length === 1) return byFamilyOrName[0];
  if (byFamilyOrName.length > 1) {
    const ids = byFamilyOrName.map(b => `${b.id}(${b.profileName || b.name || b.family})`).join(', ');
    throw new Error(`多个浏览器匹配 "${key}"（${ids}），请传入精确的 browser id。`);
  }

  const available = browsers.map(b => `${b.id}:${b.name || b.family || b.type}`).join(', ');
  throw new Error(`未找到浏览器 "${key}"。当前可用：${available}`);
}

/**
 * Create a session-scoped `cua` facade over `@oai/browser-desktop`'s `agent`.
 */
export function createBrowserCua({ agent, write, emitImage, onAutoEmit } = {}) {
  const decoratorDeps = { write, emitImage, onAutoEmit };

  async function resolveBrowser(selector) {
    const browsers = await agent.browsers.list();
    const info = matchBrowserInfo(browsers, selector);
    const browser = await agent.browsers.get(info.id);
    return { info, browser };
  }

  async function collectBrowserCandidates(browserHandle) {
    const [managedRes, userRes] = await Promise.allSettled([
      typeof browserHandle.tabs?.list === 'function' ? browserHandle.tabs.list() : Promise.resolve([]),
      typeof browserHandle.user?.openTabs === 'function' ? browserHandle.user.openTabs() : Promise.resolve([]),
    ]);
    const managedTabs = managedRes.status === 'fulfilled' && Array.isArray(managedRes.value) ? managedRes.value : [];
    const userTabs = userRes.status === 'fulfilled' && Array.isArray(userRes.value) ? userRes.value : [];
    const managedById = new Map(managedTabs.map(t => [String(t.id), t]));
    const userById = new Map(userTabs.map(t => [String(t.id), t]));

    const combined = new Map();
    for (const u of userTabs) {
      const id = String(u.id);
      combined.set(id, { id, managed: managedById.get(id) ?? null, user: u });
    }
    for (const m of managedTabs) {
      const id = String(m.id);
      if (!combined.has(id)) {
        combined.set(id, { id, managed: m, user: userById.get(id) ?? null });
      }
    }
    return [...combined.values()];
  }

  function matchTabCandidate(candidate, reference) {
    const managed = candidate.managed;
    const user = candidate.user;
    if (typeof reference === 'string') {
      return (
        candidate.id === reference
        || (managed?.providerTabId != null && String(managed.providerTabId) === reference)
        || (user?.providerTabId != null && String(user.providerTabId) === reference)
      );
    }
    if (reference && typeof reference === 'object' && typeof reference.url === 'string') {
      return managed?.url === reference.url || user?.url === reference.url;
    }
    return false;
  }

  return Object.freeze({
    async getState(options = {}) {
      const listed = await agent.browsers.list();
      const browsers = await Promise.all(listed.map(async info => {
        try {
          const handle = await agent.browsers.get(info.id);
          const tabs = await listBrowserOpenTabs(handle);
          return { ...info, tabs };
        } catch {
          return { ...info, tabs: [] };
        }
      }));
      const state = { browsers };
      if (options?.emit !== false) {
        write?.(JSON.stringify(state, null, 2));
        onAutoEmit?.(state);
      }
      return state;
    },

    async listBrowsers(options = {}) {
      const browsers = await agent.browsers.list();
      if (options?.emit !== false) {
        write?.(JSON.stringify(browsers, null, 2));
        onAutoEmit?.(browsers);
      }
      return browsers;
    },

    async listTabs(options = {}) {
      let targets;
      if (options?.browser !== undefined) {
        targets = [await resolveBrowser(options.browser)];
      } else {
        const listed = await agent.browsers.list();
        targets = await Promise.all(listed.map(async info => ({
          info,
          browser: await agent.browsers.get(info.id),
        })));
      }
      const nested = await Promise.all(targets.map(async ({ info, browser }) => {
        const tabs = await listBrowserOpenTabs(browser);
        return tabs.map(t => ({ ...t, browserId: info.id }));
      }));
      const tabs = nested.flat();
      if (options?.emit !== false) {
        write?.(JSON.stringify(tabs, null, 2));
        onAutoEmit?.(tabs);
      }
      return tabs;
    },

    async getBrowser(selectorOrOptions) {
      const { browser } = await resolveBrowser(selectorOrOptions);
      return browser;
    },

    async getTab(reference, options = {}) {
      if (typeof reference === 'string') {
        if (!reference.trim()) {
          throw new TypeError('cua.getTab(tabId) 需要非空的标签页 ID。');
        }
      } else if (reference && typeof reference === 'object' && typeof reference.url === 'string') {
        if (!URL.canParse(reference.url)) {
          throw new TypeError(`cua.getTab({ url }) 需要完整的绝对 URL，收到：${reference.url}`);
        }
      } else {
        throw new TypeError('cua.getTab 的第一个参数必须是标签页 ID 字符串或 { url } 对象。');
      }

      const searchTargets = options?.browser !== undefined
        ? [await resolveBrowser(options.browser)]
        : await (async () => {
            const listed = await agent.browsers.list();
            if (listed.length === 0) throw new Error('当前没有可用的外部浏览器 backend。');
            return Promise.all(listed.map(async info => ({
              info,
              browser: await agent.browsers.get(info.id),
            })));
          })();

      const hits = [];
      for (const target of searchTargets) {
        const candidates = await collectBrowserCandidates(target.browser);
        for (const candidate of candidates) {
          if (matchTabCandidate(candidate, reference)) {
            hits.push({ ...target, candidate });
          }
        }
      }

      if (hits.length === 0) {
        const refLabel = typeof reference === 'string' ? reference : reference.url;
        throw new Error(`未找到匹配的标签页（${refLabel}）。请先通过 codex_browser_setup 或 cua.getState() 确认当前打开的标签页列表。`);
      }
      if (hits.length > 1) {
        const summary = hits.map(h => `browser=${h.info.id} tab=${h.candidate.id} (${h.candidate.user?.title || h.candidate.managed?.title || ''})`).join('; ');
        throw new Error(`多个标签页匹配该条件，请指定精确 browser 与 tabId：${summary}`);
      }

      const { info, browser, candidate } = hits[0];
      if (typeof options?.sessionName === 'string' && options.sessionName.trim() && typeof browser.nameSession === 'function') {
        await browser.nameSession(options.sessionName.trim());
      }

      let tab;
      if (candidate.managed) {
        tab = await browser.tabs.get(candidate.managed.id);
      } else {
        if (typeof browser.user?.claimTab !== 'function') {
          throw new Error(`浏览器 ${info.id} 不支持接管用户标签页（缺少 browser.user.claimTab）。`);
        }
        tab = await browser.user.claimTab(candidate.user);
      }

      decorateTab(tab, decoratorDeps);

      if (options?.emit !== false) {
        const currentUrl = candidate.managed?.url ?? candidate.user?.url ?? '';
        const currentTitle = candidate.managed?.title ?? candidate.user?.title ?? '';
        if (isNewTabUrl(currentUrl)) {
          write?.(JSON.stringify({ id: String(tab.id), browserId: info.id, title: currentTitle, url: currentUrl }, null, 2));
        } else {
          await tab.getAXState({ disableDiffing: true, emit: true });
        }
      }
      onAutoEmit?.(tab);
      return tab;
    },

    async createBrowserTab(browserSelector, urlOrOptions, maybeOptions) {
      let rawUrl = urlOrOptions;
      let options = maybeOptions || {};
      if (urlOrOptions && typeof urlOrOptions === 'object') {
        rawUrl = undefined;
        options = urlOrOptions;
      }

      const targetUrl = rawUrl !== undefined ? normalizeUrl(rawUrl) : null;
      const { browser } = await resolveBrowser(browserSelector);

      if (typeof options?.sessionName === 'string' && options.sessionName.trim() && typeof browser.nameSession === 'function') {
        await browser.nameSession(options.sessionName.trim());
      }
      if (typeof browser.tabs?.new !== 'function') {
        throw new Error('所选浏览器不支持新建标签页。');
      }

      const tab = await browser.tabs.new();
      decorateTab(tab, decoratorDeps);

      if (targetUrl) {
        const parsed = URL.parse(targetUrl);
        const isHttp = parsed?.protocol === 'http:' || parsed?.protocol === 'https:';
        if (tab.ax && isHttp) {
          await tab.goto(targetUrl, { prepareAccessibility: true });
        } else {
          await tab.goto(targetUrl);
        }
      }

      if (options?.emit !== false && targetUrl && !isNewTabUrl(targetUrl)) {
        await tab.getAXState({ disableDiffing: true, emit: true });
      }
      onAutoEmit?.(tab);
      return tab;
    },
  });
}
