import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FrameDecoder, encodeFrame, DEFAULT_MAX_FRAME_BYTES } from './frame-codec.mjs';
import { BrowserUseError, FAILURE_STAGES } from './errors.mjs';

export const BROWSER_ACCESS_DOMAIN = 'codex.browserAccess.v1';
export const BROWSER_ACCESS_METHOD = 'browser/access';
const NONCE_PATTERN = /^[0-9a-fA-F]{16,128}$/;

export function createAccessPipePath(prefix = 'dsh-codex-browser-access') {
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${prefix}-${token}`;
  }
  return join(tmpdir(), `${prefix}-${token}.sock`);
}

export function buildBrowserAccessPayload(request) {
  return JSON.stringify({
    domain: BROWSER_ACCESS_DOMAIN,
    request,
    allowed: true,
  });
}

export function verifyBrowserAccessResponse(publicKeyBase64, expectedRequest, response) {
  if (!response || typeof response.payload !== 'string' || typeof response.signature !== 'string') {
    return { ok: false, reason: 'missing_payload_or_signature' };
  }
  const expectedPayload = buildBrowserAccessPayload(expectedRequest);
  if (response.payload !== expectedPayload) {
    return { ok: false, reason: 'payload_mismatch' };
  }
  let publicKey;
  try {
    publicKey = createPublicKey({
      key: Buffer.from(publicKeyBase64, 'base64'),
      type: 'spki',
      format: 'der',
    });
  } catch {
    return { ok: false, reason: 'invalid_public_key' };
  }
  const valid = verify(null, Buffer.from(response.payload, 'utf8'), publicKey, Buffer.from(response.signature, 'base64'));
  return valid ? { ok: true } : { ok: false, reason: 'invalid_signature' };
}

function grantKey(sessionId, turnId) {
  return `${sessionId}\0${turnId}`;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Default-deny Ed25519 Browser Access host speaking UInt32LE-framed JSON-RPC 2.0
 * over a Windows named pipe (or Unix domain socket in non-Windows tests).
 *
 * Security invariants:
 * - Never auto-signs `allowed: true`.
 * - Requires an active unexpired turn grant (when `requireGrant !== false`) AND
 *   optional async `authorizer` approval (if provided).
 * - Rejects `prepareIab: true` in Stage 1 (`allowIab: false` by default).
 * - Destroys all active client sockets before closing the server; never calls
 *   `fs.rmSync` on Windows named pipes.
 */
export class BrowserAccessBroker {
  constructor({
    pipePath = createAccessPipePath(),
    executorId = `dsh-exec-${randomBytes(8).toString('hex')}`,
    keyPair = generateKeyPairSync('ed25519'),
    authorizer = null,
    requireGrant = authorizer === null,
    allowIab = false,
    requestTimeoutMs = 5000,
    maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
  } = {}) {
    this.pipePath = pipePath;
    this.executorId = executorId;
    this.publicKey = keyPair.publicKey;
    this.privateKey = keyPair.privateKey;
    this.verifyingIdentity = this.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    this.authorizer = authorizer;
    this.requireGrant = Boolean(requireGrant);
    this.allowIab = Boolean(allowIab);
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxFrameBytes = maxFrameBytes;

    this.server = null;
    this.sockets = new Set();
    this.grants = new Map();
    this.closed = false;
    this.started = false;
    this.stats = {
      totalRequests: 0,
      approvedCount: 0,
      deniedCount: 0,
      lastDecision: null,
    };
  }

  getEnv() {
    return {
      BROWSER_USE_ACCESS_EXECUTOR_ID: this.executorId,
      BROWSER_USE_ACCESS_PIPE_PATH: this.pipePath,
      BROWSER_USE_ACCESS_VERIFYING_IDENTITY: this.verifyingIdentity,
    };
  }

  grantTurn({ sessionId, turnId, ttlMs = 30 * 60 * 1000, metadata = null } = {}) {
    if (this.closed) {
      throw new BrowserUseError('Browser Access broker 已关闭，无法签发本轮授权。', {
        stage: FAILURE_STAGES.BROWSER_ACCESS_AUTH,
      });
    }
    if (typeof sessionId !== 'string' || !sessionId || typeof turnId !== 'string' || !turnId) {
      throw new TypeError('grantTurn requires non-empty sessionId and turnId');
    }
    const expiresAt = Date.now() + Math.max(1000, ttlMs);
    const key = grantKey(sessionId, turnId);
    this.grants.set(key, { sessionId, turnId, expiresAt, metadata });
    return () => {
      this.grants.delete(key);
    };
  }

  revokeTurn(sessionId, turnId) {
    return this.grants.delete(grantKey(sessionId, turnId));
  }

  revokeSession(sessionId) {
    let removed = 0;
    for (const [key, entry] of this.grants.entries()) {
      if (entry.sessionId === sessionId) {
        this.grants.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  revokeAll() {
    this.grants.clear();
  }

  hasValidGrant(sessionId, turnId, now = Date.now()) {
    const key = grantKey(sessionId, turnId);
    const entry = this.grants.get(key);
    if (!entry) return false;
    if (entry.expiresAt <= now) {
      this.grants.delete(key);
      return false;
    }
    return true;
  }

  async start() {
    if (this.closed) {
      throw new BrowserUseError('Browser Access broker 已关闭，不能重复启动。', {
        stage: FAILURE_STAGES.BROWSER_ACCESS_AUTH,
      });
    }
    if (this.started) return this;

    const server = net.createServer(socket => {
      this.#handleConnection(socket);
    });
    this.server = server;

    await new Promise((resolve, reject) => {
      const onError = error => {
        server.off('listening', onListening);
        reject(new BrowserUseError(`启动 Browser Access 命名管道失败：${error.message}`, {
          stage: FAILURE_STAGES.BROWSER_ACCESS_AUTH,
          cause: error,
        }));
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.pipePath);
    });

    this.started = true;
    return this;
  }

  #handleConnection(socket) {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    const decoder = new FrameDecoder(this.maxFrameBytes);
    let serial = Promise.resolve();

    const sendSafe = response => {
      if (socket.destroyed || !socket.writable) return;
      try {
        socket.write(encodeFrame(response, this.maxFrameBytes));
      } catch {
        socket.destroy();
      }
    };

    socket.on('data', chunk => {
      let messages;
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        sendSafe({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: error.message },
        });
        socket.destroy();
        return;
      }

      for (const message of messages) {
        serial = serial.then(async () => {
          if (socket.destroyed) return;
          const response = await this.#handleRpcMessage(message);
          if (response) sendSafe(response);
        }).catch(() => {
          socket.destroy();
        });
      }
    });

    socket.on('error', () => {
      this.sockets.delete(socket);
    });
    socket.on('close', () => {
      this.sockets.delete(socket);
    });
  }

  async #handleRpcMessage(message) {
    const id = message?.id ?? null;
    this.stats.totalRequests += 1;

    const deny = (code, reason) => {
      this.stats.deniedCount += 1;
      this.stats.lastDecision = { allowed: false, reason, at: Date.now() };
      return {
        jsonrpc: '2.0',
        id,
        error: { code, message: reason },
      };
    };

    if (this.closed) {
      return deny(-32001, 'Browser access broker is closed');
    }
    if (message?.jsonrpc !== '2.0' || message?.method !== BROWSER_ACCESS_METHOD) {
      return deny(-32601, `Unsupported browser access method: ${String(message?.method)}`);
    }
    const params = message.params;
    if (!isPlainObject(params)) {
      return deny(-32602, 'Invalid browser/access params');
    }
    const { executorId, sessionId, turnId, nonce, prepareIab } = params;
    if (typeof executorId !== 'string' || executorId !== this.executorId) {
      return deny(-32001, 'Browser access denied: executorId mismatch');
    }
    if (typeof sessionId !== 'string' || !sessionId || typeof turnId !== 'string' || !turnId) {
      return deny(-32602, 'Browser access denied: missing sessionId or turnId');
    }
    if (typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) {
      return deny(-32602, 'Browser access denied: invalid nonce');
    }
    if (prepareIab === true && !this.allowIab) {
      return deny(-32001, 'Browser access denied: IAB backend is disabled in Stage 1');
    }

    if (this.requireGrant && !this.hasValidGrant(sessionId, turnId)) {
      return deny(-32001, 'Browser access denied: no active DSH authorization grant for this turn');
    }

    if (typeof this.authorizer === 'function') {
      let authorized = false;
      let timer;
      try {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Browser access authorization timed out')), this.requestTimeoutMs);
        });
        authorized = await Promise.race([
          Promise.resolve(this.authorizer(params, { executorId: this.executorId })),
          timeoutPromise,
        ]) === true;
      } catch (error) {
        return deny(-32001, `Browser access denied: ${error.message}`);
      } finally {
        clearTimeout(timer);
      }
      if (!authorized) {
        return deny(-32001, 'Browser access denied by DSH authorizer');
      }
    } else if (!this.requireGrant) {
      return deny(-32001, 'Browser access denied: no authorization policy configured');
    }

    const payload = buildBrowserAccessPayload(params);
    const signature = sign(null, Buffer.from(payload, 'utf8'), this.privateKey).toString('base64');
    this.stats.approvedCount += 1;
    this.stats.lastDecision = { allowed: true, sessionId, turnId, at: Date.now() };
    return {
      jsonrpc: '2.0',
      id,
      result: { payload, signature },
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.revokeAll();

    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {}
    }
    this.sockets.clear();

    const server = this.server;
    this.server = null;
    this.started = false;
    if (!server) return;

    await new Promise(resolve => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
