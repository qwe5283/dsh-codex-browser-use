import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const VALID_CODEX_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Browser Service validates session IDs against /^[A-Za-z0-9_-]{1,128}$/.
 * Keep valid IDs readable and deterministically hash any non-conforming DSH ID.
 */
export function sanitizeCodexId(raw, prefix = 'dsh') {
  const value = String(raw ?? '').trim();
  if (VALID_CODEX_ID.test(value)) return value;
  const digest = createHash('sha256').update(value || 'empty').digest('hex').slice(0, 32);
  return `${prefix}-${digest}`;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  return value === undefined ? {} : JSON.parse(JSON.stringify(value));
}

function normalizeConfigKey(key) {
  if (typeof key !== 'string' || !key.trim()) {
    throw new TypeError('Config key must be a non-empty string');
  }
  const cleaned = key.replace(/\\/g, '/').trim();
  if (cleaned.startsWith('/') || cleaned.includes('..') || /^[A-Za-z]:/.test(cleaned) || cleaned.includes('\0')) {
    throw new Error(`Invalid browser config key: ${key}`);
  }
  return cleaned;
}

/**
 * DSH-owned configuration and per-session permission store for `nodeRepl.config`.
 * Never reads or writes `~/.codex`; isolates state inside a DSH-owned state directory
 * (or pure in-memory storage when `persist: false`).
 */
export class BrowserConfigStore {
  constructor({
    stateDir = null,
    persist = Boolean(stateDir),
    allowHistoryAccess,
    allowWebMcp,
    disableAutoReview = true,
    fullCdpAccessEnabled = false,
  } = {}) {
    this.stateDir = stateDir ? resolve(stateDir) : null;
    this.persist = Boolean(persist && this.stateDir);
    this.allowHistoryAccess = allowHistoryAccess;
    this.allowWebMcp = allowWebMcp;
    this.disableAutoReview = disableAutoReview;
    this.fullCdpAccessEnabled = Boolean(fullCdpAccessEnabled);

    this.memory = new Map();
    this.writeQueues = new Map();
  }

  #filePathForKey(normalizedKey) {
    if (!this.stateDir) return null;
    const relative = `${normalizedKey}.json`;
    const full = resolve(this.stateDir, relative);
    const prefix = this.stateDir.endsWith('\\') || this.stateDir.endsWith('/')
      ? this.stateDir
      : `${this.stateDir}${process.platform === 'win32' ? '\\' : '/'}`;
    if (!full.startsWith(prefix)) {
      throw new Error(`Config key escapes state directory: ${normalizedKey}`);
    }
    return full;
  }

  async read() {
    const browserUse = {};
    if (typeof this.allowHistoryAccess === 'boolean') {
      browserUse.allow_history_access = this.allowHistoryAccess;
    }
    return {
      config: {
        browser_use: browserUse,
      },
    };
  }

  async readRequirements() {
    const browserUse = {
      disableAutoReview: this.disableAutoReview === true,
    };
    if (typeof this.allowHistoryAccess === 'boolean') {
      browserUse.allowHistoryAccess = this.allowHistoryAccess;
    }
    if (typeof this.allowWebMcp === 'boolean') {
      browserUse.allowWebmcp = this.allowWebMcp;
    }
    return {
      requirements: {
        browserUse,
        featureRequirements: {
          browser_use_full_cdp_access: this.fullCdpAccessEnabled,
        },
      },
    };
  }

  async readToml(key) {
    const normalized = normalizeConfigKey(key);
    if (this.memory.has(normalized)) {
      return cloneJson(this.memory.get(normalized));
    }
    if (!this.persist) return {};

    const filePath = this.#filePathForKey(normalized);
    try {
      const text = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(text);
      const value = isPlainObject(parsed) ? parsed : {};
      this.memory.set(normalized, value);
      return cloneJson(value);
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
  }

  async writeToml(key, value) {
    const normalized = normalizeConfigKey(key);
    const snapshot = isPlainObject(value) ? cloneJson(value) : {};

    const previous = this.writeQueues.get(normalized) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      this.memory.set(normalized, snapshot);
      if (!this.persist) return;
      const filePath = this.#filePathForKey(normalized);
      await mkdir(dirname(filePath), { recursive: true });
      const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      await rename(tempPath, filePath);
    });
    this.writeQueues.set(normalized, next);
    try {
      await next;
    } finally {
      if (this.writeQueues.get(normalized) === next) {
        this.writeQueues.delete(normalized);
      }
    }
  }

  async clearSession(sessionId) {
    const safeId = sanitizeCodexId(sessionId);
    const normalized = `browser/sessions/${safeId}.toml`;
    this.memory.delete(normalized);
    if (!this.persist) return;
    const filePath = this.#filePathForKey(normalized);
    try {
      await rm(filePath, { force: true });
    } catch {}
  }

  toNodeReplConfig() {
    return {
      read: opts => this.read(opts),
      readRequirements: () => this.readRequirements(),
      readToml: key => this.readToml(key),
      writeToml: (key, value) => this.writeToml(key, value),
    };
  }
}

export function defaultStateDir(localAppData = process.env.LOCALAPPDATA) {
  if (localAppData) return join(localAppData, 'dsh-codex-browser-use', 'state');
  return null;
}
