import repl from 'node:repl';
import { PassThrough } from 'node:stream';
import { inspect } from 'node:util';
import { detectImageMediaType, isBinaryData, toBuffer } from './images.mjs';

const DEFAULT_MAX_RESULT_CHARS = 80_000;

const IDENT_START_RE = /[$\p{ID_Start}_]/u;
const IDENT_CONT_RE = /[$\p{ID_Continue}\u200C\u200D]/u;

const REGEX_PREV_TOKENS = new Set([
  '(', '[', '{', '}', ',', ';', ':', '?', '!', '~', '=', '+', '-', '*', '/', '%',
  '&', '|', '^', '<', '>', '=>', '&&', '||', '??', '==', '!=', '===', '!==',
  '<=', '>=', '**', '<<', '>>', '>>>', '+=', '-=', '*=', '/=', '%=', '**=',
  '&=', '|=', '^=', '&&=', '||=', '??=', '<<=', '>>=', '>>>=',
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'in', 'instanceof',
  'of', 'await', 'yield', 'new', 'else', 'do',
]);

const CONTINUATION_PREV_TOKENS = new Set([
  '.', '?.', '=', ',', '(', '[', '+', '-', '*', '/', '%', '&', '|', '^',
  '!', '~', '?', ':', '=>', '&&', '||', '??', '==', '!=', '===', '!==',
  '<=', '>=', '**', '<<', '>>', '>>>', '+=', '-=', '*=', '/=', '%=', '**=',
  '&=', '|=', '^=', '&&=', '||=', '??=', '<<=', '>>=', '>>>=',
  'return', 'throw', 'await', 'yield', 'new', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'case', 'else', 'do', 'export', 'import',
]);

const MULTI_CHAR_OPS = [
  '>>>=', '===', '!==', '>>>', '&&=', '||=', '??=', '**=', '<<=', '>>=',
  '=>', '?.', '&&', '||', '??', '==', '!=', '<=', '>=', '**', '<<', '>>',
  '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

function isIdentStart(ch) {
  return Boolean(ch) && IDENT_START_RE.test(ch);
}

function isIdentContinue(ch) {
  return Boolean(ch) && IDENT_CONT_RE.test(ch);
}

function skipTrivia(source, start) {
  let pos = start;
  let hasNewline = false;
  const len = source.length;
  while (pos < len) {
    const ch = source[pos];
    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\uFEFF') {
      pos += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      hasNewline = true;
      pos += 1;
      continue;
    }
    if (ch === '/' && source[pos + 1] === '/') {
      pos += 2;
      while (pos < len && source[pos] !== '\n' && source[pos] !== '\r') pos += 1;
      continue;
    }
    if (ch === '/' && source[pos + 1] === '*') {
      pos += 2;
      while (pos < len && !(source[pos] === '*' && source[pos + 1] === '/')) {
        if (source[pos] === '\n' || source[pos] === '\r') hasNewline = true;
        pos += 1;
      }
      if (pos < len) pos += 2;
      continue;
    }
    break;
  }
  return { nextPos: pos, hasNewline };
}

function readIdent(source, start) {
  let end = start;
  if (!isIdentStart(source[end])) return null;
  end += 1;
  while (end < source.length && isIdentContinue(source[end])) end += 1;
  return { word: source.slice(start, end), end };
}

/**
 * Rewrite top-level `const` / `let` declarations to `var` (and top-level `class Name` to
 * `var Name = class Name`) so repeated `codex_browser_js` calls can redeclare bindings in the
 * persistent REPL context without triggering `SyntaxError: Identifier '...' has already been declared`.
 *
 * Scoped declarations inside blocks, functions, loops, template expressions, strings, comments,
 * and regex literals are left completely untouched.
 */
export function rewriteTopLevelDeclarations(source) {
  if (typeof source !== 'string' || (!source.includes('const') && !source.includes('let') && !source.includes('class'))) {
    return source;
  }

  let out = '';
  let i = 0;
  const len = source.length;
  let parenDepth = 0;
  let bracketDepth = 0;
  const braceStack = [];
  let prevToken = null;
  let sawNewline = false;

  const isTopLevel = () => parenDepth === 0 && bracketDepth === 0 && braceStack.length === 0;
  const canStartDecl = () => (
    prevToken === null
    || prevToken === ';'
    || prevToken === '}'
    || (sawNewline && !CONTINUATION_PREV_TOKENS.has(prevToken))
  );

  const scanTemplatePart = start => {
    let pos = start;
    while (pos < len) {
      const ch = source[pos];
      if (ch === '\\' && pos + 1 < len) {
        out += source.slice(pos, pos + 2);
        pos += 2;
        continue;
      }
      if (ch === '`') {
        out += '`';
        prevToken = 'literal';
        sawNewline = false;
        return pos + 1;
      }
      if (ch === '$' && source[pos + 1] === '{') {
        out += '${';
        braceStack.push('template');
        prevToken = '{';
        sawNewline = false;
        return pos + 2;
      }
      out += ch;
      pos += 1;
    }
    prevToken = 'literal';
    sawNewline = false;
    return pos;
  };

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\uFEFF') {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      out += ch;
      sawNewline = true;
      i += 1;
      continue;
    }

    // Comments
    if (ch === '/' && source[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1;
      out += source.slice(start, i);
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n' || source[i] === '\r') sawNewline = true;
        i += 1;
      }
      if (i < len) i += 2;
      out += source.slice(start, i);
      continue;
    }

    // String literals
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        const cur = source[i];
        i += 1;
        if (cur === quote || cur === '\n' || cur === '\r') break;
      }
      out += source.slice(start, i);
      prevToken = 'literal';
      sawNewline = false;
      continue;
    }

    // Template literal
    if (ch === '`') {
      out += '`';
      i = scanTemplatePart(i + 1);
      continue;
    }

    // Regex literal vs division operator
    if (ch === '/' && (prevToken === null || REGEX_PREV_TOKENS.has(prevToken))) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < len) {
        const cur = source[i];
        if (cur === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (cur === '\n' || cur === '\r') break;
        if (cur === '[') inClass = true;
        else if (cur === ']') inClass = false;
        else if (cur === '/' && !inClass) {
          i += 1;
          while (i < len && /[a-zA-Z]/.test(source[i])) i += 1;
          break;
        }
        i += 1;
      }
      out += source.slice(start, i);
      prevToken = 'literal';
      sawNewline = false;
      continue;
    }

    // Number literals
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i += 1;
      while (i < len && /[0-9a-zA-Z_.]/.test(source[i])) {
        if ((source[i] === 'e' || source[i] === 'E') && (source[i + 1] === '+' || source[i + 1] === '-')) {
          i += 2;
          continue;
        }
        i += 1;
      }
      out += source.slice(start, i);
      prevToken = 'literal';
      sawNewline = false;
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      const { word, end } = readIdent(source, i);
      if (isTopLevel() && canStartDecl()) {
        if (word === 'const' || word === 'let') {
          const { nextPos } = skipTrivia(source, end);
          const nextCh = source[nextPos];
          if (nextCh === '{' || nextCh === '[' || isIdentStart(nextCh)) {
            out += 'var';
            prevToken = 'var';
            sawNewline = false;
            i = end;
            continue;
          }
        } else if (word === 'class') {
          const { nextPos } = skipTrivia(source, end);
          const nextIdent = readIdent(source, nextPos);
          if (nextIdent && nextIdent.word !== 'extends') {
            const afterName = skipTrivia(source, nextIdent.end);
            const afterCh = source[afterName.nextPos];
            const afterIdent = readIdent(source, afterName.nextPos);
            if (afterCh === '{' || afterIdent?.word === 'extends') {
              out += `var ${nextIdent.word} = class`;
              prevToken = 'class';
              sawNewline = false;
              i = end;
              continue;
            }
          }
        }
      }
      out += word;
      prevToken = word;
      sawNewline = false;
      i = end;
      continue;
    }

    // Grouping delimiters
    if (ch === '(') {
      parenDepth += 1;
      out += ch;
      prevToken = ch;
      sawNewline = false;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      out += ch;
      prevToken = ch;
      sawNewline = false;
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      out += ch;
      prevToken = ch;
      sawNewline = false;
      i += 1;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth -= 1;
      out += ch;
      prevToken = ch;
      sawNewline = false;
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceStack.push('brace');
      out += ch;
      prevToken = ch;
      sawNewline = false;
      i += 1;
      continue;
    }
    if (ch === '}') {
      out += ch;
      if (braceStack.length > 0 && braceStack.pop() === 'template') {
        i = scanTemplatePart(i + 1);
      } else {
        prevToken = ch;
        sawNewline = false;
        i += 1;
      }
      continue;
    }

    // Multi-char operators (avoid splitting `?.`, `=>`, `++`, `--`, etc.)
    let matchedOp = null;
    for (const op of MULTI_CHAR_OPS) {
      if (source.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      // `?.` followed by a digit (e.g. `cond ?.5 : 1`) is ternary `?` + `.5`, not optional chaining.
      if (matchedOp === '?.' && source[i + 2] >= '0' && source[i + 2] <= '9') {
        out += '?';
        prevToken = '?';
        sawNewline = false;
        i += 1;
      } else {
        out += matchedOp;
        prevToken = matchedOp;
        sawNewline = false;
        i += matchedOp.length;
      }
      continue;
    }

    out += ch;
    prevToken = ch;
    sawNewline = false;
    i += 1;
  }

  return out;
}

export function formatConsoleArgs(args) {
  return args.map(arg => (
    typeof arg === 'string'
      ? arg
      : inspect(arg, { depth: 4, maxArrayLength: 50, maxStringLength: 4000, breakLength: 100 })
  )).join(' ');
}

/**
 * Unwrap `@oai/browser-desktop`'s `displayBridge.displayValue` envelope
 * (`{ type: 'value' | 'object' | 'error' | 'function', value }`) into plain text
 * so `tab.ax.write()` emits raw AX trees rather than an `util.inspect()` object dump.
 */
export function unwrapDisplayBridgeArg(arg) {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) return null;
  const keys = Object.keys(arg);
  if (keys.length !== 2 || !keys.includes('type') || !keys.includes('value')) return null;
  if (arg.type === 'value') {
    return typeof arg.value === 'string' ? arg.value : String(arg.value);
  }
  if (arg.type === 'object' && typeof arg.value === 'string') {
    return arg.value;
  }
  if (arg.type === 'error' && typeof arg.value === 'string') {
    return `[error] ${arg.value}`;
  }
  if (arg.type === 'function' && arg.value === undefined) {
    return '[Function]';
  }
  return null;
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
  constructor({
    agent,
    cua = null,
    sandboxNodeRepl,
    onLog = () => {},
    onImplicitImage = null,
    shouldSuppressResult = null,
  } = {}) {
    this.agent = agent;
    this.cua = cua;
    this.sandboxNodeRepl = sandboxNodeRepl;
    this.onLog = onLog;
    this.onImplicitImage = onImplicitImage;
    this.shouldSuppressResult = shouldSuppressResult;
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
      const formatted = formatConsoleArgs(args);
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
      ...(this.cua ? { cua: this.cua } : {}),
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

    // Rewrite top-level `const`/`let`/`class` to redeclarable `var` bindings so repeated
    // calls do not fail with `SyntaxError: Identifier '...' has already been declared`.
    const rewritten = rewriteTopLevelDeclarations(code);
    // Ensure a trailing newline so Node's internal processTopLevelAwait does not
    // append closing parens onto a trailing single-line `// comment`.
    const source = rewritten.endsWith('\n') ? rewritten : `${rewritten}\n`;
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

    if (typeof this.shouldSuppressResult === 'function' && this.shouldSuppressResult(rawResult)) {
      return { hasValue: false, value: null };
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
