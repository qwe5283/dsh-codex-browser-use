export const FAILURE_STAGES = Object.freeze({
  RUNTIME_DISCOVERY: 'runtime_discovery',
  NODE_REPL_ADAPTER: 'node_repl_adapter',
  BROWSER_ACCESS_AUTH: 'browser_access_auth',
  NATIVE_HOST_OR_EXTENSION: 'native_host_or_extension',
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

export function classifyFailureStage(error, fallback = FAILURE_STAGES.BACKEND_COMMAND) {
  if (error?.stage && Object.values(FAILURE_STAGES).includes(error.stage)) {
    return error.stage;
  }
  const message = String(error?.message ?? error ?? '');
  const code = String(error?.code ?? '');

  if (
    error?.name === 'AbortError'
    || code === 'ABORT_ERR'
    || /操作已取消|已超时|调用超时|timed out|timeout|aborted/i.test(message)
  ) {
    return FAILURE_STAGES.ABORTED_OR_TIMEOUT;
  }
  if (/用户未批准|用户拒绝|已拒绝|declined|denied by user/i.test(message)) {
    return FAILURE_STAGES.USER_DENIED;
  }
  if (
    /Cannot verify browser access|browser access host is unavailable|Cannot authenticate the browser access response|Local browser access is unavailable|Browser access denied|prepareIab/i.test(message)
  ) {
    return FAILURE_STAGES.BROWSER_ACCESS_AUTH;
  }
  if (
    /requires Node REPL turn-ended hooks|requires privileged Node REPL|requires a trusted Node REPL|Browser-use session id is invalid|Accessibility core WebAssembly path|Invalid browser service environment|nodeRepl/i.test(message)
  ) {
    return FAILURE_STAGES.NODE_REPL_ADAPTER;
  }
  if (
    /未找到 Codex|@oai\/browser-desktop|browser-client\.mjs|browser-service\.mjs|需要 Windows 宿主/i.test(message)
  ) {
    return FAILURE_STAGES.RUNTIME_DISCOVERY;
  }
  if (
    /browser_connect_failed|native pipe|codexextension|extension|no browser|backend.*unavailable|ENOENT.*pipe/i.test(message)
  ) {
    return FAILURE_STAGES.NATIVE_HOST_OR_EXTENSION;
  }
  return fallback;
}

export function describeBrowserError(error, fallbackStage = FAILURE_STAGES.BACKEND_COMMAND) {
  if (error instanceof BrowserUseError) return error;
  const stage = classifyFailureStage(error, fallbackStage);
  const rawMessage = error instanceof Error ? error.message : String(error ?? '未知错误');
  const prefixByStage = {
    [FAILURE_STAGES.RUNTIME_DISCOVERY]: '[运行时发现失败]',
    [FAILURE_STAGES.NODE_REPL_ADAPTER]: '[NodeRepl 适配层错误]',
    [FAILURE_STAGES.BROWSER_ACCESS_AUTH]: '[Browser Access 授权失败]',
    [FAILURE_STAGES.NATIVE_HOST_OR_EXTENSION]: '[原生宿主/浏览器扩展连接失败]',
    [FAILURE_STAGES.BACKEND_COMMAND]: '[浏览器命令执行失败]',
    [FAILURE_STAGES.USER_DENIED]: '[用户未授权]',
    [FAILURE_STAGES.ABORTED_OR_TIMEOUT]: '[调用已取消或超时]',
  };
  const prefix = prefixByStage[stage] || '[浏览器错误]';
  const message = rawMessage.startsWith(prefix) ? rawMessage : `${prefix} ${rawMessage}`;
  return new BrowserUseError(message, {
    stage,
    code: error?.code,
    cause: error instanceof Error ? error : undefined,
    details: error?.details,
  });
}
