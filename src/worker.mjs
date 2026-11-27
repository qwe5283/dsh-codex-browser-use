import { randomUUID } from 'node:crypto';
import { createBrowserCua, decorateTab, listBrowserOpenTabs } from './browser-cua.mjs';
import { BrowserConfigStore } from './config-store.mjs';
import { BrowserUseError, FAILURE_STAGES, describeBrowserError } from './errors.mjs';
import { NodeReplAdapter, truncateText } from './node-repl-adapter.mjs';
import { ReplEvaluator, formatConsoleArgs, unwrapDisplayBridgeArg } from './repl-eval.mjs';
import { DEFAULT_CODEX_APP_VERSION, discoverBrowserRuntime, loadBrowserModules } from './runtime.mjs';

const MAX_DOC_CHARS = 120_000;

let runtime = null;
let codexAppVersion = null;
let adapter = null;
let agent = null;
let cua = null;
let evaluator = null;
let initializing = null;
let activeRequest = null;
let closing = false;
let queue = Promise.resolve();

const pendingElicitations = new Map();

// Capture main-realm console output produced by browser-client.mjs displayBridge
// (e.g. `tab.ax.write()` calls `console.log(l)` in the host realm).
const originalConsoleError = console.error.bind(console);

function forwardMainConsole(prefix, args) {
  if (!adapter?.activeCollector) return;
  if (!prefix && args.length === 1) {
    const unwrapped = unwrapDisplayBridgeArg(args[0]);
    if (unwrapped !== null) {
      adapter.recordOutput(unwrapped);
      return;
    }
  }
  const formatted = formatConsoleArgs(args);
  adapter.recordOutput(prefix ? `${prefix} ${formatted}` : formatted);
}

const WASI_EXPERIMENTAL_WARNING_RE = /ExperimentalWarning:\s*WASI is an experimental feature/i;

console.log = (...args) => forwardMainConsole('', args);
console.info = (...args) => forwardMainConsole('', args);
console.warn = (...args) => forwardMainConsole('[warn]', args);
console.error = (...args) => {
  if (adapter?.activeCollector) {
    const formatted = formatConsoleArgs(args);
    if (WASI_EXPERIMENTAL_WARNING_RE.test(formatted)) {
      return;
    }
    adapter.recordOutput(`[error] ${formatted}`);
  } else {
    originalConsoleError(...args);
  }
};

function sendIpc(payload) {
  if (!process.connected) return;
  try {
    process.send(payload);
  } catch {}
}

function requestHostElicitation(request) {
  return new Promise(resolve => {
    if (closing || !activeRequest || !process.connected) {
      resolve({ action: 'cancel' });
      return;
    }
    const elicitationId = randomUUID();
    pendingElicitations.set(elicitationId, resolve);
    process.send(
      {
        type: 'elicitation',
        id: activeRequest.id,
        elicitationId,
        request,
      },
      err => {
        if (err) {
          pendingElicitations.delete(elicitationId);
          resolve({ action: 'cancel' });
        }
      },
    );
  });
}

async function ensureInitialized({ config = {}, accessEnv, sessionId, turnId, callId }) {
  if (agent && adapter && evaluator) {
    adapter.setTurnMeta({ sessionId, turnId, callId });
    return;
  }
  if (!initializing) {
    initializing = (async () => {
      runtime = await discoverBrowserRuntime(config);
      codexAppVersion = runtime.codexAppVersion || DEFAULT_CODEX_APP_VERSION;

      const { browserService, browserClient } = await loadBrowserModules(runtime);
      adapter = new NodeReplAdapter({
        browserService,
        accessEnv,
        availableBackends: config.availableBackends ?? 'chrome',
        codexAppVersion,
        accessibilityWasmPath: runtime.accessibilityWasmPath,
        configStore: new BrowserConfigStore(),
        onElicitation: requestHostElicitation,
      });

      await adapter.install();
      adapter.setTurnMeta({ sessionId, turnId, callId });

      const cuaDisplayDeps = {
        write: value => adapter.recordOutput(typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
        emitImage: async image => {
          adapter.recordImage(image);
        },
        onAutoEmit: value => adapter.markAutoEmitted(value),
      };

      agent = await browserClient.setupBrowserRuntime({
        environment: 'codex-app',
        decorateTab: tab => decorateTab(tab, cuaDisplayDeps),
      });
      cua = createBrowserCua({ agent, ...cuaDisplayDeps });
      evaluator = new ReplEvaluator({
        agent,
        cua,
        sandboxNodeRepl: adapter.createSandboxNodeRepl(),
        onLog: text => adapter.recordOutput(text),
        onImplicitImage: buf => adapter.recordImage(buf),
        shouldSuppressResult: value => adapter.wasAutoEmitted(value),
      });
    })().catch(async error => {
      initializing = null;
      try {
        evaluator?.close();
      } catch {}
      evaluator = null;
      cua = null;
      agent = null;
      if (adapter) {
        try {
          await adapter.dispose();
        } catch {}
        adapter = null;
      }
      throw error;
    });
  }

  await initializing;
  adapter.setTurnMeta({ sessionId, turnId, callId });
}

const clipDoc = text => (typeof text === 'string' ? truncateText(text, MAX_DOC_CHARS) : null);

async function handleSetup(request) {
  await ensureInitialized(request);
  const args = request.args || {};
  const rawBrowsers = await agent.browsers.list();
  const handleCache = new Map();

  const browsers = await Promise.all(rawBrowsers.map(async info => {
    try {
      const handle = await agent.browsers.get(info.id);
      handleCache.set(String(info.id), handle);
      const openTabs = await listBrowserOpenTabs(handle);
      return { ...info, open_tabs: openTabs };
    } catch {
      return { ...info, open_tabs: [] };
    }
  }));

  let documentation = null;
  let documentationSource = null;
  let documentationError = null;

  if (typeof args.doc_name === 'string' && args.doc_name.trim()) {
    try {
      documentation = clipDoc(await agent.documentation.get(args.doc_name.trim()));
      documentationSource = `agent.documentation.get(${JSON.stringify(args.doc_name.trim())})`;
    } catch (error) {
      documentationError = error.message;
    }
  } else if (args.include_docs === true) {
    let targetBrowserId = typeof args.browser_id === 'string' && args.browser_id.trim()
      ? args.browser_id.trim()
      : null;
    if (!targetBrowserId && browsers.length === 1) {
      targetBrowserId = browsers[0].id;
    }
    if (targetBrowserId) {
      try {
        const browserHandle = handleCache.get(String(targetBrowserId)) ?? await agent.browsers.get(targetBrowserId);
        documentation = clipDoc(await browserHandle.documentation());
        documentationSource = `browser(${targetBrowserId}).documentation()`;
      } catch (error) {
        documentationError = error.message;
      }
    } else if (browsers.length === 0) {
      try {
        documentation = clipDoc(await agent.documentation.get('api-use-behavior'));
        documentationSource = 'agent.documentation.get("api-use-behavior")';
      } catch (error) {
        documentationError = error.message;
      }
    }
  }

  const availableBackends = adapter.env.BROWSER_USE_AVAILABLE_BACKENDS;
  return {
    initialized: true,
    runtime_version: runtime.version,
    runtime_source: runtime.source,
    codex_app_version: codexAppVersion,
    available_backends: availableBackends,
    ax_enabled: true,
    browsers,
    live_browser_verified: browsers.length > 0,
    documentation_source: documentationSource,
    documentation,
    ...(documentationError ? { documentation_error: documentationError } : {}),
    quick_start: [
      '// === 速查（优先使用 cua + AX 树，单次调用尽量合并操作与状态读取）===',
      '// 1. 接管用户已打开标签页（自动命名会话、claimTab 并输出带数字编号的初始 AX 树）：',
      'const tab = await cua.getTab(tabId, { browser: "1", sessionName: "🔎 任务名" });',
      '//    或新建标签页并导航（自动准备 AX 树并输出初始 AX 树）：',
      'const tab = await cua.createBrowserTab("1", "https://example.com", { sessionName: "🔎 任务名" });',
      '// 2. 合并动作 + 状态读取（内置稳定等待与增量 diff，无需 setTimeout，勿拆成两次工具调用）：',
      'await tab.click(10);',
      'await tab.getAXState(); // 自动输出增量 AX diff；需全量树传 { disableDiffing: true }；不发射传 { emit: false }',
      '// 3. 输入与提交（AX 树末尾 `The focused UI element is <id> container` 可直接粘贴/输入）：',
      'await tab.paste(185, "要输入的内容"); // 也可传 null 使用当前焦点；或 tab.typeText(idx, text) / tab.setValue(idx, val) / tab.pressKey(null, "Return")',
      'await tab.click(196);',
      'await tab.getAXState();',
      '// 4. 任务完成需保留页面时标记交付物（需用户接手登录/验证时用 tab.markHandoff()）：',
      'await tab.markDeliverable();',
      '// === 常见易错点 ===',
      '// - tab.getAXState() / tab.click() / tab.paste() 是 tab.ax 的直接封装，与 tab.ax.write() 等价；tab.ax.get("state"|"screenshot"|"both") 参数是模式名，不接受元素编号。',
      '// - tab.playwright 是对象属性而非函数（如 tab.playwright.locator(...)、tab.playwright.evaluate(...)、tab.playwright.domSnapshot()），不要调用 tab.playwright()。',
      '// - 仅在需要视觉核对或 AX 不可用时再调用 await tab.getScreenshot()（自动保存为 DSH 图片附件）或 tab.playwright。',
      '// - REPL 支持跨调用重声明顶层 const/let；常规 AX 任务直接操作即可，无需再调 codex_browser_setup 查文档。',
    ].join('\n'),
    note: browsers.length > 0
      ? `已初始化 Browser Runtime（已启用 Tab.ax 无障碍树模式）并发现 ${browsers.length} 个可用浏览器 backend（已附带各浏览器 open_tabs 摘要）。请在 codex_browser_js 中优先使用 cua.getTab / cua.createBrowserTab 与 AX 编号操作；切勿在未授权时接管用户既有标签页。`
      : availableBackends === ''
        ? '已使用空 backend（BROWSER_USE_AVAILABLE_BACKENDS=""）完成直嵌初始化与 Browser Access 校验；当前未连接真实浏览器。'
        : '已初始化 Browser Runtime，但未发现可用外部浏览器 backend。请确认目标浏览器（如 Edge）已打开、ChatGPT 扩展已启用且 com.openai.codexextension 正常工作。',
  };
}

async function handleJs(request) {
  const args = request.args || {};
  if (typeof args.code !== 'string' || !args.code.trim()) {
    throw new BrowserUseError('codex_browser_js 需要提供非空的 code 参数。', {
      stage: FAILURE_STAGES.BACKEND_COMMAND,
    });
  }

  await ensureInitialized(request);
  if (args.reset_repl === true) {
    evaluator.reset();
  }

  adapter.beginExecution();
  let evalOutcome = null;
  let evalError = null;
  let hookSummary = { ran: 0, errors: [] };

  try {
    evalOutcome = await evaluator.evaluate(args.code);
  } catch (error) {
    evalError = error;
  }

  try {
    hookSummary = await adapter.runAfterSubmittedCodeHooks();
  } catch (error) {
    hookSummary = { ran: 0, errors: [error.message] };
  }

  const collected = adapter.endExecution();

  if (evalError) {
    const described = describeBrowserError(evalError);
    described.details = {
      outputs: collected.outputs,
      notifications: collected.notifications,
      screenshots_count: collected.screenshots.length,
    };
    throw described;
  }

  return {
    ok: true,
    has_result: evalOutcome.hasValue,
    ...(evalOutcome.hasValue ? { result: evalOutcome.value } : {}),
    ...(evalOutcome.truncated ? { result_truncated: true } : {}),
    outputs: collected.outputs,
    ...(collected.outputsTruncated ? { outputs_truncated: true } : {}),
    notifications: collected.notifications,
    ...(Object.keys(collected.responseMeta).length > 0 ? { response_meta: collected.responseMeta } : {}),
    screenshots: collected.screenshots,
    ...(collected.screenshotsDropped > 0 ? { screenshots_dropped: collected.screenshotsDropped } : {}),
    ...(hookSummary.errors.length > 0 ? { hook_warnings: hookSummary.errors } : {}),
  };
}

async function shutdown() {
  if (closing) return;
  closing = true;
  for (const resolve of pendingElicitations.values()) {
    resolve({ action: 'cancel' });
  }
  pendingElicitations.clear();

  const deadline = setTimeout(() => process.exit(1), 4500);
  try {
    await initializing?.catch(() => {});
    evaluator?.close();
    if (adapter) {
      await adapter.dispose();
    }
  } catch {}
  finally {
    clearTimeout(deadline);
    process.exit(0);
  }
}

process.on('message', message => {
  if (message?.type === 'shutdown') {
    void shutdown();
    return;
  }
  if (closing) return;

  if (message?.type === 'elicitation-result') {
    const resolver = pendingElicitations.get(message.elicitationId);
    if (resolver) {
      pendingElicitations.delete(message.elicitationId);
      resolver(message.response ?? { action: 'cancel' });
    }
    return;
  }

  if (message?.type === 'turn-ended') {
    queue = queue.then(async () => {
      try {
        const result = adapter
          ? await adapter.runTurnEnded({ sessionId: message.sessionId, turnId: message.turnId })
          : { ran: 0, errors: [] };
        sendIpc({ type: 'turn-ended-result', id: message.id, result });
      } catch (error) {
        sendIpc({ type: 'turn-ended-result', id: message.id, result: { ran: 0, errors: [error.message] } });
      }
    });
    return;
  }

  if (message?.type !== 'call') return;

  queue = queue.then(async () => {
    if (closing) return;
    activeRequest = message;
    try {
      let value;
      if (message.action === 'setup') {
        value = await handleSetup(message);
      } else if (message.action === 'js') {
        value = await handleJs(message);
      } else {
        throw new BrowserUseError(`不支持的 worker 操作：${String(message.action)}`, {
          stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
        });
      }
      sendIpc({ type: 'result', id: message.id, value });
    } catch (error) {
      const described = describeBrowserError(error);
      sendIpc({
        type: 'error',
        id: message.id,
        error: described.message,
        stage: described.stage,
        ...(described.code ? { code: described.code } : {}),
        ...(described.details ? { details: described.details } : {}),
      });
    } finally {
      activeRequest = null;
    }
  });
});

process.on('disconnect', () => {
  void shutdown();
});
