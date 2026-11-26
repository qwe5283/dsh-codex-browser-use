export const FAILURE_STAGES = Object.freeze({
  RUNTIME_DISCOVERY: 'runtime_discovery',
  NODE_REPL_ADAPTER: 'node_repl_adapter',
  BROWSER_ACCESS_AUTH: 'browser_access_auth',
  BACKEND_COMMAND: 'backend_command',
  USER_DENIED: 'user_denied',
  ABORTED_OR_TIMEOUT: 'aborted_or_timeout',
});

export class BrowserUseError extends Error {
  constructor(message, { stage = FAILURE_STAGES.BACKEND_COMMAND, code, cause, details } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'BrowserUseError';
    this.stage = stage;
    if (code) this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function describeBrowserError(error, fallbackStage = FAILURE_STAGES.BACKEND_COMMAND) {
  if (error instanceof BrowserUseError) return error;
  const message = error instanceof Error ? error.message : String(error ?? '未知错误');
  let stage = fallbackStage;
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    stage = FAILURE_STAGES.ABORTED_OR_TIMEOUT;
  } else if (/Browser access denied|Cannot verify browser access|browser access host is unavailable|Cannot authenticate the browser access response|Local browser access is unavailable/i.test(message)) {
    stage = FAILURE_STAGES.BROWSER_ACCESS_AUTH;
  }
  return new BrowserUseError(message, {
    stage,
    code: error?.code,
    cause: error instanceof Error ? error : undefined,
    details: error?.details,
  });
}
