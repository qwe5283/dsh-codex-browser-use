import { createHash } from 'node:crypto';

const VALID_CODEX_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Browser Service validates session/turn IDs against /^[A-Za-z0-9_-]{1,128}$/. */
export function sanitizeCodexId(raw, prefix = 'dsh') {
  const value = String(raw ?? '').trim();
  if (VALID_CODEX_ID.test(value)) return value;
  const digest = createHash('sha256').update(value || 'empty').digest('hex').slice(0, 32);
  return `${prefix}-${digest}`;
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
 * Pure in-memory DSH configuration and per-session permission store for `nodeRepl.config`.
 * Never reads or writes `~/.codex` or leaks state files to disk; stopping the session worker
 * automatically clears all session-scoped origin approvals.
 */
export class BrowserConfigStore {
  constructor() {
    this.memory = new Map();
  }

  async read() {
    return { config: { browser_use: {} } };
  }

  async readRequirements() {
    return {
      requirements: {
        browserUse: { disableAutoReview: true },
        featureRequirements: { browser_use_full_cdp_access: false },
      },
    };
  }

  async readToml(key) {
    const normalized = normalizeConfigKey(key);
    const stored = this.memory.get(normalized);
    return stored ? structuredClone(stored) : {};
  }

  async writeToml(key, value) {
    const normalized = normalizeConfigKey(key);
    const snapshot = value !== null && typeof value === 'object' && !Array.isArray(value)
      ? structuredClone(value)
      : {};
    this.memory.set(normalized, snapshot);
  }

  toNodeReplConfig() {
    return {
      read: () => this.read(),
      readRequirements: () => this.readRequirements(),
      readToml: key => this.readToml(key),
      writeToml: (key, value) => this.writeToml(key, value),
    };
  }
}
