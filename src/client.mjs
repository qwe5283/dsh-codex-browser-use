import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BrowserAccessBroker } from './access-broker.mjs';
import { sanitizeCodexId } from './config-store.mjs';
import { BrowserUseError, FAILURE_STAGES } from './errors.mjs';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_SESSIONS = 8;

/**
 * Owns one isolated worker child process + one Host-side BrowserAccessBroker
 * for a single DSH session. All calls within a session are serialized.
 */
class SessionWorker {
  constructor(sessionId, config, { workerUrl }) {
    this.sessionId = sessionId;
    this.safeSessionId = sanitizeCodexId(sessionId, 'dshs');
    this.config = config;
    this.workerUrl = workerUrl;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 1000 || this.timeoutMs > 300_000) {
      throw new RangeError('timeoutMs 应在 1000–300000 毫秒之间。');
    }

    this.broker = null;
    this.child = null;
    this.pending = new Map();
    this.turnEndedPending = new Map();
    this.queue = Promise.resolve();
    this.stopping = Promise.resolve();
    this.closed = false;
    this.initialized = false;
    this.lastActivityAt = Date.now();
  }

  async #ensureBroker() {
    if (this.broker && !this.broker.closed) return this.broker;
    const broker = new BrowserAccessBroker({ allowIab: false });
    await broker.start();
    this.broker = broker;
    return broker;
  }

  #ensureChild() {
    if (this.child) return this.child;
    const child = fork(fileURLToPath(this.workerUrl), [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
      execArgv: [],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    this.child = child;
    let stderr = '';
    child.stderr?.on('data', chunk => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2048);
    });

    child.on('message', async message => {
      if (!message || typeof message !== 'object') return;

      if (message.type === 'turn-ended-result') {
        const resolve = this.turnEndedPending.get(message.id);
        if (resolve) {
          this.turnEndedPending.delete(message.id);
          resolve(message.result);
        }
        return;
      }

      const pending = this.pending.get(message.id);
      if (!pending) return;

      if (message.type === 'elicitation') {
        pending.pause();
        let response = { action: 'cancel' };
        try {
          if (typeof pending.onElicitation === 'function') {
            response = await pending.onElicitation(message.request, pending.elicitationSignal);
          }
        } catch {
          response = { action: 'cancel' };
        }
        if (this.child !== child || !this.pending.has(message.id)) return;
        pending.resume();
        child.send(
          { type: 'elicitation-result', elicitationId: message.elicitationId, response },
          err => {
            if (err && this.child === child) {
              void this.stop(new BrowserUseError(`向工作进程回传授权结果失败：${err.message}`, {
                stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
                cause: err,
              }));
            }
          },
        );
        return;
      }

      if (message.type === 'error') {
        const error = new BrowserUseError(message.error || 'Browser worker error', {
          stage: message.stage || FAILURE_STAGES.BACKEND_COMMAND,
          code: message.code,
          details: message.details,
        });
        pending.reject(error);
        return;
      }

      if (message.type === 'result') {
        this.initialized = true;
        pending.resolve(message.value);
      }
    });

    child.on('error', error => {
      if (this.child === child) {
        void this.stop(new BrowserUseError(`浏览器工作进程出错：${error.message}`, {
          stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
          cause: error,
        }));
      }
    });

    child.on('exit', () => {
      if (this.child === child) {
        const detail = stderr.trim() ? `\n${stderr.trim()}` : '';
        void this.stop(new BrowserUseError(`浏览器工作进程已意外退出；请重新调用 codex_browser_setup。${detail}`, {
          stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
        }));
      }
    });

    return child;
  }

  call(action, args = {}, { turnId, callId, signal, onElicitation, grantAccess = true, timeoutMs } = {}) {
    const effectiveTimeoutMs = timeoutMs === undefined ? this.timeoutMs : timeoutMs;
    if (!Number.isFinite(effectiveTimeoutMs) || effectiveTimeoutMs < 1000 || effectiveTimeoutMs > 300_000) {
      return Promise.reject(new RangeError('timeoutMs 应在 1000–300000 毫秒之间。'));
    }

    const run = async () => {
      await this.stopping;
      if (this.closed) {
        throw new BrowserUseError('浏览器会话管理器已关闭。', {
          stage: FAILURE_STAGES.ABORTED_OR_TIMEOUT,
        });
      }
      signal?.throwIfAborted();
      this.lastActivityAt = Date.now();

      const safeTurnId = sanitizeCodexId(turnId || `turn-${randomUUID()}`, 'dsht');
      const broker = await this.#ensureBroker();
      if (grantAccess) {
        broker.grantTurn({
          sessionId: this.safeSessionId,
          turnId: safeTurnId,
          ttlMs: Math.max(effectiveTimeoutMs * 4, 30 * 60 * 1000),
        });
      }

      return new Promise((resolve, reject) => {
        const id = randomUUID();
        const callAbort = new AbortController();
        const elicitationSignal = signal
          ? AbortSignal.any([signal, callAbort.signal])
          : callAbort.signal;
        let timer;

        const finish = (fn, value) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          this.pending.delete(id);
          callAbort.abort(new Error('Browser Use 调用已结束。'));
          fn(value);
        };

        const onAbort = () => {
          broker.revokeTurn(this.safeSessionId, safeTurnId);
          void this.stop(new BrowserUseError('操作已取消，浏览器工作进程已停止；请重新初始化并观察后再继续。', {
            stage: FAILURE_STAGES.ABORTED_OR_TIMEOUT,
          }));
        };

        const resume = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            broker.revokeTurn(this.safeSessionId, safeTurnId);
            void this.stop(new BrowserUseError(`Browser Use 调用超过 ${effectiveTimeoutMs}ms 超时，工作进程已停止；请重新初始化并检查页面状态。`, {
              stage: FAILURE_STAGES.ABORTED_OR_TIMEOUT,
            }));
          }, effectiveTimeoutMs);
        };

        this.pending.set(id, {
          resolve: value => finish(resolve, value),
          reject: error => finish(reject, error),
          pause: () => clearTimeout(timer),
          resume,
          onElicitation,
          elicitationSignal,
        });
        resume();
        signal?.addEventListener('abort', onAbort, { once: true });

        try {
          const child = this.#ensureChild();
          child.send(
            {
              type: 'call',
              id,
              action,
              args,
              sessionId: this.safeSessionId,
              turnId: safeTurnId,
              callId: callId || id,
              config: this.config,
              accessEnv: broker.getEnv(),
            },
            err => {
              if (err) {
                void this.stop(new BrowserUseError(`发送消息到浏览器工作进程失败：${err.message}`, {
                  stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
                  cause: err,
                }));
              }
            },
          );
        } catch (error) {
          void this.stop(error);
        }
      }).catch(async error => {
        await this.stopping;
        throw error;
      });
    };

    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }

  endTurn(turnId) {
    const run = async () => {
      await this.stopping;
      const safeTurnId = turnId ? sanitizeCodexId(turnId, 'dsht') : null;
      const child = this.child;
      let hookResult = { ran: 0, errors: [] };

      if (child && child.connected && safeTurnId) {
        const id = randomUUID();
        hookResult = await new Promise(resolve => {
          const timer = setTimeout(() => {
            this.turnEndedPending.delete(id);
            resolve({ ran: 0, errors: ['turn-ended timed out'] });
          }, 5000);
          this.turnEndedPending.set(id, result => {
            clearTimeout(timer);
            resolve(result);
          });
          try {
            child.send({
              type: 'turn-ended',
              id,
              sessionId: this.safeSessionId,
              turnId: safeTurnId,
            }, err => {
              if (err) {
                clearTimeout(timer);
                this.turnEndedPending.delete(id);
                resolve({ ran: 0, errors: [err.message] });
              }
            });
          } catch (error) {
            clearTimeout(timer);
            this.turnEndedPending.delete(id);
            resolve({ ran: 0, errors: [error.message] });
          }
        });
      }

      this.broker?.revokeAll();
      return hookResult;
    };

    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }

  stop(error = new BrowserUseError('本会话的 Browser Use 已停止。', { stage: FAILURE_STAGES.ABORTED_OR_TIMEOUT })) {
    const child = this.child;
    const broker = this.broker;
    this.child = null;
    this.broker = null;
    this.initialized = false;

    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();

    for (const resolve of this.turnEndedPending.values()) {
      resolve({ ran: 0, errors: ['worker stopped'] });
    }
    this.turnEndedPending.clear();

    const stopChild = child && child.exitCode === null && child.signalCode === null
      ? new Promise(resolve => {
          const timer = setTimeout(() => {
            try {
              child.kill();
            } catch {}
          }, 5000);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          child.once('exit', done);
          child.once('error', done);
          try {
            if (child.connected) {
              child.send({ type: 'shutdown' }, err => {
                if (err) child.kill();
              });
            } else {
              child.kill();
            }
          } catch {
            try {
              child.kill();
            } catch {}
          }
        })
      : Promise.resolve();

    this.stopping = stopChild
      .catch(() => {})
      .then(async () => {
        if (broker) {
          await broker.close().catch(() => {});
        }
      });
    return this.stopping;
  }

  getStatus() {
    return {
      sessionId: this.sessionId,
      running: Boolean(this.child && this.child.exitCode === null),
      initialized: this.initialized,
      brokerActive: Boolean(this.broker && this.broker.started && !this.broker.closed),
      brokerStats: this.broker ? { ...this.broker.stats } : null,
      lastActivityAt: this.lastActivityAt,
    };
  }
}

/**
 * Per-DSH-session Browser Use worker manager.
 * Guarantees strict isolation: one worker + one BrowserAccessBroker per DSH session.
 */
export class BrowserSessionManager {
  constructor(config = {}, { workerUrl = new URL('./worker.mjs', import.meta.url) } = {}) {
    this.config = config;
    this.workerUrl = workerUrl;
    this.sessions = new Map();
    this.closed = false;
  }

  #getOrCreate(sessionId) {
    if (this.closed) {
      throw new BrowserUseError('插件已卸载，BrowserSessionManager 已关闭。', {
        stage: FAILURE_STAGES.ABORTED_OR_TIMEOUT,
      });
    }
    if (!sessionId || typeof sessionId !== 'string') {
      throw new BrowserUseError('Browser Use 必须关联有效的 DSH 会话 ID。', {
        stage: FAILURE_STAGES.NODE_REPL_ADAPTER,
      });
    }
    let worker = this.sessions.get(sessionId);
    if (!worker) {
      if (this.sessions.size >= MAX_SESSIONS) {
        throw new BrowserUseError(
          `并发 Browser Use 会话数已达上限（${MAX_SESSIONS}）。请先在其他会话调用 codex_browser_stop 释放工作进程。`,
          { stage: FAILURE_STAGES.NODE_REPL_ADAPTER },
        );
      }
      worker = new SessionWorker(sessionId, this.config, { workerUrl: this.workerUrl });
      this.sessions.set(sessionId, worker);
    }
    return worker;
  }

  call(sessionId, action, args = {}, options = {}) {
    const worker = this.#getOrCreate(sessionId);
    return worker.call(action, args, options);
  }

  async endTurn(sessionId, turnId) {
    const worker = this.sessions.get(sessionId);
    if (!worker) return { ran: 0, errors: [] };
    return worker.endTurn(turnId);
  }

  async stopSession(sessionId, reason) {
    const worker = this.sessions.get(sessionId);
    if (!worker) return false;
    this.sessions.delete(sessionId);
    worker.closed = true;
    await worker.stop(new BrowserUseError(reason || '本会话的 Browser Use 已停止。', {
      stage: FAILURE_STAGES.ABORTED_OR_TIMEOUT,
    }));
    return true;
  }

  getSessionStatus(sessionId) {
    const worker = sessionId ? this.sessions.get(sessionId) : null;
    if (!worker) {
      return {
        running: false,
        initialized: false,
        brokerActive: false,
        activeSessions: this.sessions.size,
      };
    }
    return {
      ...worker.getStatus(),
      activeSessions: this.sessions.size,
    };
  }

  async dispose() {
    this.closed = true;
    const all = [...this.sessions.entries()];
    this.sessions.clear();
    await Promise.allSettled(
      all.map(([, worker]) => {
        worker.closed = true;
        return worker.stop(new BrowserUseError('插件已卸载，Browser Use 已停止。', {
          stage: FAILURE_STAGES.ABORTED_OR_TIMEOUT,
        }));
      }),
    );
  }
}
