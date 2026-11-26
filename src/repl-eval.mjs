import repl from 'node:repl';
import { PassThrough } from 'node:stream';
import { inspect } from 'node:util';
import { detectImageMediaType, isBinaryData, toBuffer } from './images.mjs';

const DEFAULT_MAX_RESULT_CHARS = 80_000;

function formatArgs(args) {
  return args.map(arg => {
    if (typeof arg === 'string') return arg;
    return inspect(arg, { depth: 4, maxArrayLength: 50, maxStringLength: 4000, breakLength: 100 });
  }).join(' ');
}

export function serializeEvalValue(value, { onImplicitImage, maxChars = DEFAULT_MAX_RESULT_CHARS } = {}) {
  if (value === undefined) return { hasValue: false, value: null };
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return { hasValue: true, value };
  }
  if (typeof value === 'string') {
    if (value.length <= maxChars) return { hasValue: true, value };
    return {
      hasValue: true,
      value: `${value.slice(0, maxChars)}\n... [truncated ${value.length - maxChars} chars]`,
      truncated: true,
    };
  }
  if (isBinaryData(value)) {
    const buf = toBuffer(value);
    const mediaType = detectImageMediaType(buf);
    if (mediaType && typeof onImplicitImage === 'function') {
      const recorded = onImplicitImage(buf);
      return {
        hasValue: true,
        value: {
          type: 'image',
          ...recorded,
          note: '返回值本身是图片二进制，已自动作为 DSH 截图附件返回。',
        },
      };
    }
    return {
      hasValue: true,
      value: {
        type: 'binary',
        bytes: buf.length,
        previewBase64: buf.subarray(0, 64).toString('base64'),
      },
    };
  }

  try {
    const seen = new WeakSet();
    const json = JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return `${item}n`;
      if (isBinaryData(item)) {
        const b = toBuffer(item);
        return `[Binary ${b.length} bytes]`;
      }
      if (item && typeof item === 'object') {
        if (seen.has(item)) return '[Circular]';
        seen.add(item);
      }
      return item;
    });
    if (json !== undefined) {
      if (json.length <= maxChars) {
        return { hasValue: true, value: JSON.parse(json) };
      }
      return {
        hasValue: true,
        value: `${json.slice(0, maxChars)}... [truncated ${json.length - maxChars} chars]`,
        truncated: true,
      };
    }
  } catch {}

  const inspected = inspect(value, { depth: 4, maxArrayLength: 50, maxStringLength: 4000, breakLength: 100 });
  return {
    hasValue: true,
    value: inspected.length > maxChars ? `${inspected.slice(0, maxChars)}\n... [truncated]` : inspected,
    truncated: inspected.length > maxChars,
  };
}

/**
 * Persistent top-level-await JS evaluator for `codex_browser_js`.
 * Isolates user bindings inside a dedicated VM context while keeping `agent`
 * and a frozen safe `nodeRepl` facade accessible across calls in a session.
 */
export class ReplEvaluator {
  constructor({ agent, sandboxNodeRepl, onLog = () => {}, onImplicitImage = null } = {}) {
    this.agent = agent;
    this.sandboxNodeRepl = sandboxNodeRepl;
    this.onLog = onLog;
    this.onImplicitImage = onImplicitImage;
    this.server = null;
    this.closed = false;
    this.#createServer();
  }

  #createServer() {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const server = repl.start({
      input,
      output,
      terminal: false,
      useGlobal: false,
      ignoreUndefined: true,
      prompt: '',
    });

    const emitLog = (prefix, args) => {
      const formatted = formatArgs(args);
      this.onLog(prefix ? `${prefix} ${formatted}` : formatted);
    };

    const capturedConsole = Object.freeze({
      log: (...args) => emitLog('', args),
      info: (...args) => emitLog('', args),
      debug: (...args) => emitLog('[debug]', args),
      warn: (...args) => emitLog('[warn]', args),
      error: (...args) => emitLog('[error]', args),
      dir: (obj, opts) => this.onLog(inspect(obj, { depth: 4, ...opts })),
    });

    Object.assign(server.context, {
      agent: this.agent,
      nodeRepl: this.sandboxNodeRepl,
      console: capturedConsole,
      Buffer,
      Uint8Array,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      structuredClone,
      atob,
      btoa,
    });

    this.server = server;
  }

  setAgent(agent) {
    this.agent = agent;
    if (this.server) {
      this.server.context.agent = agent;
    }
  }

  reset() {
    if (this.closed) return;
    try {
      this.server?.close();
    } catch {}
    this.#createServer();
  }

  async evaluate(code, { signal } = {}) {
    if (this.closed || !this.server) {
      throw new Error('REPL evaluator is closed.');
    }
    if (typeof code !== 'string' || !code.trim()) {
      throw new TypeError('code 必须是非空 JavaScript 字符串。');
    }
    signal?.throwIfAborted();

    // Ensure a trailing newline so Node's internal processTopLevelAwait does not
    // append closing parens onto a trailing single-line `// comment`.
    const source = code.endsWith('\n') ? code : `${code}\n`;
    const server = this.server;

    const runEval = inputSource => new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        server._domain?.removeListener('error', onDomainError);
        signal?.removeEventListener('abort', onAbort);
        fn(val);
      };
      const onDomainError = error => done(reject, error);
      const onAbort = () => done(reject, signal.reason instanceof Error ? signal.reason : new Error('JS 执行已取消。'));

      server._domain?.once('error', onDomainError);
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        server.eval(inputSource, server.context, 'codex-browser-use.js', (err, result) => {
          if (err) done(reject, err);
          else done(resolve, result);
        });
      } catch (err) {
        done(reject, err);
      }
    });

    let rawResult;
    try {
      rawResult = await runEval(source);
    } catch (error) {
      // Node's REPL tries wrapping `{ ... }` in parens as an object literal before
      // block-statement parsing, which fails with a parse-time SyntaxError when the
      // block contains statements or top-level `await`. Retry with a leading `;`
      // so `{ ... }` is parsed strictly as a block statement (zero code ran before).
      const trimmed = source.trim();
      const isSyntaxError = error instanceof SyntaxError || error?.name === 'SyntaxError';
      if (isSyntaxError && trimmed.startsWith('{') && trimmed.endsWith('}')) {
        rawResult = await runEval(`;\n${source}`);
      } else {
        throw error;
      }
    }

    return serializeEvalValue(rawResult, { onImplicitImage: this.onImplicitImage });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.server?.close();
    } catch {}
    this.server = null;
  }
}
