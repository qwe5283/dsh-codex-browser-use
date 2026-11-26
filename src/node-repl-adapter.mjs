import net from 'node:net';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { BrowserConfigStore, sanitizeCodexId } from './config-store.mjs';
import { BrowserUseError, FAILURE_STAGES } from './errors.mjs';
import {
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES_PER_CALL,
  normalizeImageInput,
} from './images.mjs';

const MAX_OUTPUT_ITEMS = 200;
const MAX_NOTIFICATION_ITEMS = 64;
const MAX_OUTPUT_CHAR_BUDGET = 120_000;

function formatWriteValue(value) {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function truncateText(text, maxChars = 40_000) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

const MAX_RESPONSE_META_STRING = 8_192;
const MAX_RESPONSE_META_DEPTH = 8;
const BASE64_DATA_URL_RE = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i;

export function sanitizeResponseMeta(value, depth = 0, ancestors = new Set()) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return `${value}n`;
  }
  if (typeof value === 'string') {
    if (value.length > 256) {
      const match = BASE64_DATA_URL_RE.exec(value);
      if (match) {
        const mime = match[1];
        const compactLen = match[2].replace(/\s+/g, '').length;
        const approxBytes = Math.floor((compactLen * 3) / 4);
        return `[omitted data:${mime};base64, ~${approxBytes} bytes]`;
      }
    }
    if (value.length > MAX_RESPONSE_META_STRING) {
      return `${value.slice(0, MAX_RESPONSE_META_STRING)}... [truncated ${value.length - MAX_RESPONSE_META_STRING} chars]`;
    }
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return `[Binary ${value.byteLength} bytes]`;
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (depth >= MAX_RESPONSE_META_DEPTH) {
    return '[MaxDepth]';
  }
  if (ancestors.has(value)) {
    return '[Circular]';
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => sanitizeResponseMeta(item, depth + 1, ancestors));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeResponseMeta(v, depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function runWithTimeout(fn, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve().then(fn);
  }
  let timer;
  return Promise.race([
    Promise.resolve().then(fn),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Hook timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

function connectPipe(pipePath, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipePath);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`Timed out connecting to native pipe: ${pipePath}`));
    }, timeoutMs);

    const onConnect = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('error', onError);
      resolve(socket);
    };
    const onError = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('connect', onConnect);
      reject(error);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/**
 * DSH NodeRepl Host Adapter implementing the privileged `globalThis.nodeRepl`
 * contract expected by `@oai/browser-desktop`'s `browser-client.mjs` and
 * `browser-service-core.mjs`, without MCP or `node_repl.exe`.
 */
export class NodeReplAdapter {
  constructor({
    browserService,
    accessEnv,
    availableBackends = 'chrome',
    codexAppVersion = '26.1120.50957',
    codexAppBuildFlavor = 'prod',
    disableAmbientNetwork = true,
    accessibilityWasmPath = null,
    configStore = new BrowserConfigStore({ persist: false }),
    cwd = process.cwd(),
    tmpDir = join(tmpdir(), `dsh-browser-use-${process.pid}-${randomBytes(4).toString('hex')}`),
    onElicitation = null,
    maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
    maxImagesPerCall = DEFAULT_MAX_IMAGES_PER_CALL,
    extraEnv = {},
  } = {}) {
    if (!browserService || typeof browserService.handleRpc !== 'function') {
      throw new BrowserUseError('NodeReplAdapter 需要提供带 handleRpc 的 browserService。', {
        stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
      });
    }
    if (!accessEnv?.BROWSER_USE_ACCESS_EXECUTOR_ID || !accessEnv?.BROWSER_USE_ACCESS_PIPE_PATH || !accessEnv?.BROWSER_USE_ACCESS_VERIFYING_IDENTITY) {
      throw new BrowserUseError('NodeReplAdapter 缺少 Browser Access 环境变量（executorId / pipePath / verifyingIdentity）。', {
        stage: FAILURE_STAGES.BROWSER_ACCESS_AUTH,
      });
    }

    // Stage 1 explicitly excludes Codex IAB.
    const filteredBackends = String(availableBackends ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(s => s && s !== 'iab')
      .join(',');

    this.browserService = browserService;
    this.configStore = configStore;
    this.cwd = cwd;
    this.tmpDir = tmpDir;
    this.disableAmbientNetwork = Boolean(disableAmbientNetwork);
    this.onElicitation = onElicitation;
    this.maxImageBytes = maxImageBytes;
    this.maxImagesPerCall = maxImagesPerCall;

    this.env = Object.freeze({
      NODE_REPL_TRUSTED_SERVICES: JSON.stringify({ browser: '@oai/browser-desktop/service' }),
      BROWSER_USE_AVAILABLE_BACKENDS: filteredBackends,
      ...(this.disableAmbientNetwork ? { BROWSER_USE_DISABLE_AMBIENT_NETWORK: '1' } : {}),
      BROWSER_USE_CODEX_APP_BUILD_FLAVOR: String(codexAppBuildFlavor),
      BROWSER_USE_CODEX_APP_VERSION: String(codexAppVersion),
      CUA_REPL_ENABLED_SURFACES: 'browser',
      ...(accessibilityWasmPath ? { BROWSER_USE_ACCESSIBILITY_CORE_WASM_PATH: accessibilityWasmPath } : {}),
      ...accessEnv,
      ...extraEnv,
    });

    this.currentTurn = {
      rawSessionId: null,
      rawTurnId: null,
      sessionId: null,
      turnId: null,
      callId: null,
    };

    this.turnEndedHandlers = new Set();
    this.afterSubmittedCodeHooks = new Set();
    this.openSockets = new Set();
    this.activeCollector = null;
    this.installed = false;
    this.disposed = false;
    this.nodeReplObject = null;
  }

  get requestMeta() {
    if (!this.currentTurn.sessionId || !this.currentTurn.turnId) {
      return {};
    }
    return {
      'x-codex-turn-metadata': JSON.stringify({
        session_id: this.currentTurn.sessionId,
        turn_id: this.currentTurn.turnId,
      }),
      ...(this.currentTurn.callId ? { callId: this.currentTurn.callId } : {}),
    };
  }

  setTurnMeta({ sessionId, turnId, callId = null } = {}) {
    const safeSession = sessionId ? sanitizeCodexId(sessionId, 'dshs') : null;
    const safeTurn = turnId ? sanitizeCodexId(turnId, 'dsht') : null;
    this.currentTurn = {
      rawSessionId: sessionId ?? null,
      rawTurnId: turnId ?? null,
      sessionId: safeSession,
      turnId: safeTurn,
      callId,
    };
    return { sessionId: safeSession, turnId: safeTurn };
  }

  beginExecution() {
    const collector = {
      outputs: [],
      outputChars: 0,
      outputsTruncated: false,
      notifications: [],
      screenshots: [],
      screenshotsDropped: 0,
      responseMeta: {},
    };
    this.activeCollector = collector;
    return collector;
  }

  endExecution() {
    const collector = this.activeCollector;
    this.activeCollector = null;
    return collector || {
      outputs: [],
      outputChars: 0,
      outputsTruncated: false,
      notifications: [],
      screenshots: [],
      screenshotsDropped: 0,
      responseMeta: {},
    };
  }

  recordOutput(text) {
    const collector = this.activeCollector;
    if (!collector) return;
    if (collector.outputs.length >= MAX_OUTPUT_ITEMS || collector.outputChars >= MAX_OUTPUT_CHAR_BUDGET) {
      collector.outputsTruncated = true;
      return;
    }
    const normalized = truncateText(String(text));
    const remaining = MAX_OUTPUT_CHAR_BUDGET - collector.outputChars;
    const clipped = normalized.length > remaining ? `${normalized.slice(0, Math.max(0, remaining))}... [truncated]` : normalized;
    collector.outputs.push(clipped);
    collector.outputChars += clipped.length;
  }

  recordNotification(item) {
    const collector = this.activeCollector;
    if (!collector) return;
    if (collector.notifications.length >= MAX_NOTIFICATION_ITEMS) return;
    if (typeof item === 'string') {
      try {
        collector.notifications.push(JSON.parse(item));
        return;
      } catch {
        collector.notifications.push(truncateText(item, 16_000));
        return;
      }
    }
    collector.notifications.push(item);
  }

  recordImage(input) {
    const collector = this.activeCollector;
    const normalized = normalizeImageInput(input, { maxImageBytes: this.maxImageBytes });
    if (!collector) {
      return { mediaType: normalized.mediaType, bytes: normalized.bytes, recorded: false };
    }
    if (collector.screenshots.length >= this.maxImagesPerCall) {
      collector.screenshotsDropped += 1;
      return { mediaType: normalized.mediaType, bytes: normalized.bytes, recorded: false, dropped: true };
    }
    const id = `shot-${collector.screenshots.length + 1}`;
    collector.screenshots.push({
      id,
      mediaType: normalized.mediaType,
      ext: normalized.ext,
      bytes: normalized.bytes,
      base64: normalized.buffer.toString('base64'),
    });
    return { id, mediaType: normalized.mediaType, bytes: normalized.bytes, recorded: true };
  }

  recordResponseMeta(meta) {
    const collector = this.activeCollector;
    if (!collector || !meta || typeof meta !== 'object') return;
    Object.assign(collector.responseMeta, sanitizeResponseMeta(meta));
  }

  async install() {
    if (this.disposed) {
      throw new BrowserUseError('NodeReplAdapter 已释放，无法重新安装。', {
        stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
      });
    }
    if (this.installed) return this.nodeReplObject;
    if (globalThis.nodeRepl !== undefined) {
      throw new BrowserUseError('拒绝覆盖当前进程已存在的 globalThis.nodeRepl 环境。', {
        stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
      });
    }
    await mkdir(this.tmpDir, { recursive: true });

    const self = this;
    const nodeRepl = {
      env: this.env,
      cwd: this.cwd,
      tmpDir: this.tmpDir,
      config: this.configStore.toNodeReplConfig(),
      get requestMeta() {
        return self.requestMeta;
      },
      async rpc(service, request) {
        if (service !== 'browser') {
          throw new BrowserUseError(`不支持的 NodeRepl 受信任服务：${String(service)}`, {
            stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
          });
        }
        return await self.browserService.handleRpc(request);
      },
      nativePipe: {
        async createConnection(pipePath) {
          if (self.disposed) {
            throw new BrowserUseError('Browser runtime adapter is disposed', {
              stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
            });
          }
          const socket = await connectPipe(pipePath);
          self.openSockets.add(socket);
          socket.once('close', () => {
            self.openSockets.delete(socket);
          });
          return socket;
        },
      },
      async createElicitation(request) {
        if (self.disposed || typeof self.onElicitation !== 'function') {
          return { action: 'cancel', meta: { 'openai/client_unsupported': true } };
        }
        const response = await self.onElicitation(request);
        if (!response || typeof response !== 'object') {
          return { action: 'decline' };
        }
        return response;
      },
      addTurnEndedHandler(handler) {
        const entry = typeof handler === 'function' ? { run: handler, timeoutMs: 4000 } : handler;
        if (!entry || typeof entry.run !== 'function') {
          throw new TypeError('addTurnEndedHandler requires a handler with run()');
        }
        self.turnEndedHandlers.add(entry);
        return () => {
          self.turnEndedHandlers.delete(entry);
        };
      },
      addAfterSubmittedCodeHook(hook) {
        const entry = typeof hook === 'function' ? { run: hook, timeoutMs: 5000 } : hook;
        if (!entry || typeof entry.run !== 'function') {
          throw new TypeError('addAfterSubmittedCodeHook requires a hook with run()');
        }
        self.afterSubmittedCodeHooks.add(entry);
        return () => {
          self.afterSubmittedCodeHooks.delete(entry);
        };
      },
      setResponseMeta(meta) {
        self.recordResponseMeta(meta);
      },
      emitContentItem(item) {
        self.recordNotification(item);
      },
      async emitImage(image) {
        self.recordImage(image);
      },
      write(value) {
        self.recordOutput(formatWriteValue(value));
      },
      async fetch(url, init) {
        if (self.disableAmbientNetwork) {
          throw new BrowserUseError('已禁用环境隐式网络请求（BROWSER_USE_DISABLE_AMBIENT_NETWORK=1）。', {
            stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
          });
        }
        return await globalThis.fetch(url, init);
      },
      telemetry: {
        startSpan() {
          return { end() {} };
        },
        recordMetric() {},
      },
    };

    globalThis.nodeRepl = nodeRepl;
    this.nodeReplObject = nodeRepl;
    this.installed = true;
    return nodeRepl;
  }

  /**
   * Frozen convenience facade exposed to user JS running in `codex_browser_js`.
   * Guards against accidental access to privileged host fields (not a V8 security
   * boundary, since injected host objects share prototype chains with the host realm).
   */
  createSandboxNodeRepl() {
    return Object.freeze({
      write: value => {
        this.recordOutput(formatWriteValue(value));
      },
      emitImage: async image => {
        this.recordImage(image);
      },
      emitContentItem: item => {
        this.recordNotification(item);
      },
    });
  }

  async runAfterSubmittedCodeHooks() {
    const errors = [];
    for (const hook of [...this.afterSubmittedCodeHooks]) {
      try {
        await runWithTimeout(() => hook.run(), hook.timeoutMs ?? 5000);
      } catch (error) {
        errors.push(error.message);
      }
    }
    return { ran: this.afterSubmittedCodeHooks.size, errors };
  }

  async runTurnEnded({ sessionId, turnId } = {}) {
    const safeSession = sessionId ? sanitizeCodexId(sessionId, 'dshs') : this.currentTurn.sessionId;
    const safeTurn = turnId ? sanitizeCodexId(turnId, 'dsht') : this.currentTurn.turnId;
    if (!safeSession || !safeTurn) return { ran: 0, errors: [] };

    const errors = [];
    const handlers = [...this.turnEndedHandlers];
    for (const handler of handlers) {
      try {
        await runWithTimeout(
          () => handler.run({ session_id: safeSession, turn_id: safeTurn }),
          handler.timeoutMs ?? 4000,
        );
      } catch (error) {
        errors.push(error.message);
      }
    }
    return { ran: handlers.length, errors };
  }

  closeAllSockets() {
    for (const socket of this.openSockets) {
      try {
        socket.destroy();
      } catch {}
    }
    this.openSockets.clear();
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await this.runTurnEnded();
    } catch {}
    this.closeAllSockets();
    this.turnEndedHandlers.clear();
    this.afterSubmittedCodeHooks.clear();
    if (this.installed && globalThis.nodeRepl === this.nodeReplObject) {
      delete globalThis.nodeRepl;
    }
    this.installed = false;
    this.nodeReplObject = null;
    try {
      await rm(this.tmpDir, { recursive: true, force: true });
    } catch {}
  }
}
