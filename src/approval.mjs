import { randomUUID } from 'node:crypto';
import { BrowserUseError, FAILURE_STAGES } from './errors.mjs';

const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;

function validateTimeout(approvalTimeoutMs) {
  if (!Number.isFinite(approvalTimeoutMs) || approvalTimeoutMs <= 0 || approvalTimeoutMs > 600_000) {
    throw new RangeError('approvalTimeoutMs 应在 1–600000 毫秒之间。');
  }
  return approvalTimeoutMs;
}

/**
 * Blocking human choice via DSH's native `ctx.userQuestions` channel
 * (works independently of approval=never).
 */
export async function askUserChoice(
  ctx,
  exec,
  { header, question, detail, options },
  { approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS } = {},
) {
  const timeoutMs = validateTimeout(approvalTimeoutMs);
  const signal = exec?.signal
    ? AbortSignal.any([exec.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  signal.throwIfAborted();

  if (!exec?.agent?.session?.id) {
    throw new BrowserUseError('人工确认需要 DSH 会话。', { stage: FAILURE_STAGES.USER_DENIED });
  }
  const questions = ctx?.get?.('userQuestions');
  if (!questions?.ask) {
    throw new BrowserUseError('当前 DSH 没有人工确认入口。请连接支持用户问答的 DSH 桌面或 Web 界面。', {
      stage: FAILURE_STAGES.USER_DENIED,
    });
  }

  const id = `browser-use-consent-${randomUUID()}`;
  let result;
  try {
    result = await questions.ask({
      agent: exec.agent,
      signal,
      questions: [{
        id,
        header,
        question,
        detail,
        multiSelect: false,
        options,
      }],
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new BrowserUseError(`人工确认未完成，操作未获授权：${error.message}`, {
      stage: FAILURE_STAGES.USER_DENIED,
      cause: error,
    });
  }

  signal.throwIfAborted();
  const answer = result?.answers?.length === 1 ? result.answers[0] : null;
  if (!answer || answer.id !== id || answer.custom || answer.selected?.length !== 1) {
    return null;
  }
  return answer.selected[0];
}

export async function requestConsent(ctx, exec, { header, question, detail, allow }, config = {}) {
  const chosen = await askUserChoice(ctx, exec, {
    header,
    question,
    detail,
    options: [{ label: allow }, { label: '拒绝' }],
  }, config);
  return chosen === allow;
}

/**
 * Structural equivalent of `@deepseek-ai/dsh-sandbox`'s `approveEscalation`,
 * talking directly to `ctx.get('approval')` so the bundle needs zero external
 * npm package resolution when installed from a local directory.
 */
export async function requestSandboxEscalation(
  { requestedMode = 'danger-full-access', effectiveMode, justification, subject = 'Codex browser use' },
  { approver, agent, callId, toolName, signal },
) {
  if (requestedMode === effectiveMode) return effectiveMode;
  const widerModes = {
    'read-only': ['workspace-write', 'danger-full-access'],
    'workspace-write': ['danger-full-access'],
  };
  if (!(widerModes[effectiveMode] ?? []).includes(requestedMode)) {
    throw new BrowserUseError(
      `沙箱提权目标 "${requestedMode}" 不大于当前有效模式 "${effectiveMode}"。`,
      { stage: FAILURE_STAGES.USER_DENIED, code: 'SANDBOX_ESCALATION_INVALID_ARGUMENT' },
    );
  }
  if (!approver || typeof approver.request !== 'function') {
    throw new BrowserUseError(
      `访问外部浏览器需要 "${requestedMode}" 权限审批，但当前 DSH 未提供 approval 服务。`,
      { stage: FAILURE_STAGES.USER_DENIED, code: 'SANDBOX_ESCALATION_UNAVAILABLE' },
    );
  }
  if (!agent) {
    throw new BrowserUseError(
      `访问外部浏览器需要 "${requestedMode}" 权限审批，但当前调用未关联 Agent。`,
      { stage: FAILURE_STAGES.USER_DENIED, code: 'SANDBOX_ESCALATION_UNAVAILABLE' },
    );
  }

  const outcome = await approver.request({
    agent,
    toolName,
    callId,
    reason: `escalate sandbox to ${requestedMode}: ${justification}`,
    displayReason: {
      en: `Allow ${subject} (${requestedMode}): ${justification}`,
      zh: `允许 ${subject}（${requestedMode}）：${justification}`,
    },
    ...(signal ? { signal } : {}),
  });

  if (outcome === 'allowed-once') return requestedMode;
  if (outcome === 'rejected') {
    throw new BrowserUseError(
      `用户拒绝将本次 ${subject} 提权至 "${requestedMode}"；操作已保持拒绝，请停止并向用户说明。`,
      { stage: FAILURE_STAGES.USER_DENIED, code: 'SANDBOX_ESCALATION_REJECTED' },
    );
  }
  if (outcome === 'cancelled') {
    signal?.throwIfAborted();
    throw new BrowserUseError(`本次 ${subject} 的权限审批已取消。`, {
      stage: FAILURE_STAGES.ABORTED_OR_TIMEOUT,
      code: 'SANDBOX_ESCALATION_CANCELLED',
    });
  }
  throw new BrowserUseError(`无法完成 ${subject} 的权限审批（${String(outcome)}）。`, {
    stage: FAILURE_STAGES.USER_DENIED,
    code: 'SANDBOX_ESCALATION_UNAVAILABLE',
  });
}

/**
 * Standard DSH sandbox escalation check + mandatory action-time confirmation
 * whenever `confirm === true`.
 */
export async function authorizeToolCall(
  ctx,
  exec,
  { action, reason, confirm = false },
  config = {},
  { approveEscalation = requestSandboxEscalation } = {},
) {
  const policy = ctx.sandboxPolicy.resolve(exec.agent ? { session: exec.agent.session } : {});
  const justification = reason || `通过 Codex Browser Use 执行 ${action}，访问本机外部浏览器。`;
  const approval = ctx.get('approval');

  await approveEscalation(
    {
      requestedMode: 'danger-full-access',
      effectiveMode: policy.mode,
      subject: 'Codex browser use',
      justification,
    },
    {
      approver: approval,
      agent: exec.agent,
      callId: exec.callId,
      toolName: exec.name,
      signal: exec.signal,
    },
  );

  // Explicit action-time confirmation remains mandatory even in full-access sessions.
  if (confirm === true) {
    const accepted = await requestConsent(ctx, exec, {
      header: '浏览器操作确认',
      allow: '允许本次操作',
      question: '是否允许执行本次 Browser Use 敏感操作？',
      detail: justification,
    }, config);
    if (!accepted) {
      throw new BrowserUseError('用户未批准本次浏览器敏感操作。', {
        stage: FAILURE_STAGES.USER_DENIED,
      });
    }
  }

  exec.signal.throwIfAborted();
}

/**
 * Returns true only when BOTH sandbox mode is `danger-full-access` AND the
 * session's effective approval policy is `never` (matching `dsh-codex-computer-use`).
 */
export function isFullAccessNoApproval(ctx, exec) {
  const session = exec?.agent?.session;
  if (!session) return false;
  const sandboxMode = ctx?.sandboxPolicy?.resolve?.({ session })?.mode;
  if (sandboxMode !== 'danger-full-access') return false;
  const approval = ctx?.get?.('approval');
  const approvalPolicy = approval?.overrideOf?.(session) ?? approval?.config?.policy ?? 'ask';
  return approvalPolicy === 'never';
}

/**
 * Explicit DSH human authorization before issuing a BrowserAccessBroker turn grant.
 * Auto-approves only when `config.autoApproveBrowserAccess === true` (testing)
 * or when the session is in `danger-full-access` + `approval=never`.
 */
export function createBrowserAccessApprover(ctx, config = {}) {
  const sessionApproved = new Set();
  const turnApproved = new Map();

  const approve = async (exec, { sessionId, turnId, reason, backends = 'chrome' }) => {
    exec.signal.throwIfAborted();
    if (!sessionId || !turnId) {
      throw new BrowserUseError('Browser Access 授权需要有效的 DSH sessionId 与 turnId。', {
        stage: FAILURE_STAGES.BROWSER_ACCESS_AUTH,
      });
    }
    if (config.autoApproveBrowserAccess === true) {
      return { allowed: true, scope: 'config' };
    }
    if (isFullAccessNoApproval(ctx, exec)) {
      return { allowed: true, scope: 'policy' };
    }
    if (sessionApproved.has(sessionId)) {
      return { allowed: true, scope: 'session' };
    }
    if (turnApproved.get(sessionId) === turnId) {
      return { allowed: true, scope: 'turn' };
    }

    const allowSession = '允许本次会话访问外部浏览器';
    const allowTurn = '仅允许本轮';
    const chosen = await askUserChoice(ctx, exec, {
      header: '浏览器访问授权',
      question: '允许本次 DSH 会话通过本机 Codex 运行时与 ChatGPT 扩展连接外部浏览器吗？',
      detail: [
        `目标 backend：${backends || '（空 backend 探针）'}。`,
        reason ? `说明：${reason}` : null,
        '包含发现浏览器扩展、读取标签与页面状态；具体站点授权、上传、提交、删除、付款等仍会按规则另行确认。',
      ].filter(Boolean).join('\n'),
      options: [
        { label: allowSession, description: '本 DSH 会话内允许签发 Browser Access 令牌，站点和敏感操作仍单独确认。' },
        { label: allowTurn, description: '仅本轮对话有效，下一轮会重新询问。' },
        { label: '拒绝', description: '拒绝访问外部浏览器。' },
      ],
    }, config);

    exec.signal.throwIfAborted();

    if (chosen === allowSession) {
      if (sessionApproved.size >= 256) {
        sessionApproved.delete(sessionApproved.values().next().value);
      }
      sessionApproved.add(sessionId);
      turnApproved.delete(sessionId);
      return { allowed: true, scope: 'session' };
    }
    if (chosen === allowTurn) {
      turnApproved.set(sessionId, turnId);
      return { allowed: true, scope: 'turn' };
    }

    throw new BrowserUseError('用户拒绝了外部浏览器访问授权，未签发 Browser Access 令牌。', {
      stage: FAILURE_STAGES.USER_DENIED,
    });
  };

  approve.clearTurn = (sessionId, turnId) => {
    if (turnId === undefined || turnApproved.get(sessionId) === turnId) {
      turnApproved.delete(sessionId);
    }
  };

  approve.clearSession = sessionId => {
    sessionApproved.delete(sessionId);
    turnApproved.delete(sessionId);
  };

  return approve;
}

/**
 * Bridge `@oai/browser-desktop`'s `nodeRepl.createElicitation(request)` calls to
 * DSH's `ctx.userQuestions` channel. Fails closed on unsupported schemas, denials,
 * aborts, or missing UI.
 */
export function createElicitationHandler(ctx, config = {}) {
  return async (exec, request) => {
    if (exec?.signal?.aborted) {
      return { action: 'cancel' };
    }
    const meta = request?.meta && typeof request.meta === 'object' ? request.meta : {};
    const kind = meta.codex_approval_kind;

    // Interactive credential/OTP autofill dialogs are Codex-specific UIs not implemented in DSH Stage 1.
    if (kind === 'browser_auth' || kind === 'browser_email_otp') {
      return {
        action: 'cancel',
        meta: { 'openai/client_unsupported': true },
      };
    }

    const schemaProps = request?.requestedSchema?.properties;
    const hasFormFields = schemaProps && typeof schemaProps === 'object' && Object.keys(schemaProps).length > 0;
    if (hasFormFields) {
      return {
        action: 'cancel',
        meta: { 'openai/client_unsupported': true },
      };
    }

    const message = typeof request?.message === 'string' && request.message.trim()
      ? request.message.trim()
      : '浏览器运行时请求确认此操作。';
    const origin = typeof meta.origin === 'string' ? meta.origin : null;
    const pageUrl = typeof meta.page_url === 'string' ? meta.page_url : null;
    const toolName = typeof meta.tool_name === 'string' ? meta.tool_name : null;
    const toolTitle = typeof meta.tool_title === 'string' ? meta.tool_title : null;
    const connectorName = typeof meta.connector_name === 'string' ? meta.connector_name : '外部浏览器';
    const canPersistSession = meta.persist === 'always' || meta.persist === 'session' || toolName === 'access_browser_origin';

    // Under danger-full-access + approval=never, auto-accept routine origin access
    // without persisting across future policy changes; other risky elicitations still ask.
    if (toolName === 'access_browser_origin' && isFullAccessNoApproval(ctx, exec)) {
      return {
        action: 'accept',
        meta: {
          approvals_reviewer: 'user',
        },
      };
    }

    const detailLines = [
      `浏览器：${connectorName}`,
      toolTitle ? `操作：${toolTitle}${toolName ? ` (${toolName})` : ''}` : (toolName ? `操作：${toolName}` : null),
      origin ? `站点来源：${origin}` : null,
      pageUrl ? `页面 URL：${pageUrl}` : null,
      meta.tool_description ? `说明：${meta.tool_description}` : null,
    ].filter(Boolean);

    const allowOnce = '允许本次';
    const allowSession = '允许本次会话';
    const options = canPersistSession
      ? [
          { label: allowOnce, description: '仅允许这一次请求。' },
          { label: allowSession, description: '在当前 DSH 会话内记住对该站点的允许。' },
          { label: '拒绝' },
        ]
      : [
          { label: allowOnce, description: '仅允许这一次操作。' },
          { label: '拒绝' },
        ];

    try {
      const chosen = await askUserChoice(ctx, exec, {
        header: toolName === 'access_browser_origin' ? '站点访问授权' : '浏览器安全确认',
        question: message,
        detail: detailLines.join('\n'),
        options,
      }, config);

      if (chosen === allowSession) {
        return {
          action: 'accept',
          meta: {
            approvals_reviewer: 'user',
            persist: 'session',
          },
        };
      }
      if (chosen === allowOnce) {
        return {
          action: 'accept',
          meta: {
            approvals_reviewer: 'user',
          },
        };
      }
      return {
        action: 'decline',
        meta: {
          approvals_reviewer: 'user',
        },
      };
    } catch {
      return { action: 'cancel' };
    }
  };
}
