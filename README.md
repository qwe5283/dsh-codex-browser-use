# dsh-codex-browser-use

DeepSeek Harness（DSH）阶段一插件：在 Windows 上复用本机已安装的 Codex 浏览器运行时（`@oai/browser-desktop`）与外部 Chromium 浏览器（如 Microsoft Edge、Google Chrome）中的 ChatGPT 扩展，实现 Browser Use 自动化能力。

## 架构特点

- **不依赖 CDP，也不将 `node_repl.exe` 作为 MCP 服务接入**：直接以独立 per-session Node Worker 嵌入本机 `@oai/browser-desktop` 的 `browser-client.mjs` 与 `browser-service.mjs`。
- **DSH 原生授权宿主**：由受信任的 DSH Host 进程持有临时 Ed25519 密钥对与 Browser Access 命名管道（`BrowserAccessBroker`），默认拒绝；在普通策略下经 DSH 人工审批后签发当前会话/轮次的临时访问令牌，在 `danger-full-access` 且 `approval=never` 时与 `dsh-codex-computer-use` 对齐，自动放行浏览器连接与 `access_browser_origin` 站点访问（仍保留 `confirm: true` 敏感操作确认与 `browser_auth`/OTP fail-closed）；`turn/end` 时立即执行清理钩子并撤销本轮令牌，在 `codex_browser_stop`、取消/超时、会话释放或停用插件时关闭命名管道与工作进程。
- **按 DSH 会话隔离**：每个 DSH 会话独占一个隔离的 worker、独立的 Browser Access broker、独立的受限 JS REPL 上下文及纯内存配置存储，绝不读写 `~/.codex` 配置。
- **不打包 OpenAI 专有文件**：运行时动态发现本机 Codex Desktop 安装包或 `%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node` 下的 `@oai/browser-desktop`；阶段一不包含 Codex IAB。

## 前置条件

1. Windows 宿主机与 DeepSeek Harness `0.2.2-rc.5`（Node.js `>= 24.9.0`）。
2. 本机已安装 Codex Desktop（提供 `@oai/browser-desktop` 与原生消息宿主 `com.openai.codexextension`）。
3. 目标外部浏览器（如 Microsoft Edge 或 Google Chrome）已安装并启用 ChatGPT 浏览器扩展。若某浏览器未安装扩展，插件会返回明确诊断，不会静默切换浏览器。

## 提供的工具与命令

| 名称 | 说明 |
|---|---|
| `codex_browser_status` | 只读检查本机 `@oai/browser-desktop`、Edge/Chrome 扩展、`com.openai.codexextension` 原生宿主与当前会话 worker 状态（不连接真实浏览器或读取标签页）。 |
| `codex_browser_setup` | 申请 DSH 浏览器访问授权，初始化会话隔离的 Browser Runtime（启用 `Tab.ax` 无障碍树模式），返回可用外部浏览器 backend 及其 `open_tabs` 摘要与快速上手示例，可按需通过 `doc_name` 或 `include_docs: true` 获取完整官方文档。 |
| `codex_browser_js` | 在支持顶层 `await` 与可重声明顶层 `const`/`let` 的持久 JS REPL 中调用高层 `cua`（`cua.getState` / `cua.getTab` / `cua.createBrowserTab`）、AX 交互方法（`tab.getAXState` / `tab.click` / `tab.paste` / `tab.ax.*`）及底层 `agent` API，支持单次 `timeout_ms` 覆盖、原始未转义文本输出与 DSH 原生图片附件；敏感操作通过 `confirm: true` 强制弹出人工确认。 |
| `codex_browser_stop` | 触发 `turn/end` 清理钩子，停止当前会话的 worker，撤销令牌并关闭命名管道。 |
| `/codex-browser-use` | 斜杠命令，支持 `status`、`stop` 或直接提交浏览器任务。 |

## 可选配置

```yaml
plugins:
  dsh-codex-browser-use:
    browserDesktopDir: ""    # 可选：手动指定 @oai/browser-desktop 目录（也可用环境变量 DSH_CODEX_BROWSER_DESKTOP_DIR）
    timeoutMs: 60000         # 单次工具 IPC 超时（1000–300000 ms）
    approvalTimeoutMs: 120000 # 人工确认卡片等待上限（1–600000 ms）
```

## 本地自检与测试

```bash
npm run check
npm test
npm run doctor
```

`npm run doctor` 只执行只读环境发现与 `BROWSER_USE_AVAILABLE_BACKENDS=""` 空 backend 直嵌自检，不会连接或读取任何真实浏览器标签页。

## 许可与边界

本插件源码采用 MIT 许可证；外部专有组件说明见 [docs/third-party-notices.md](docs/third-party-notices.md)。
阶段二（让 Agent Loop 控制 DSH 自有 `@deepseek-ai/dsh-client-ui-sidebar-browser`）将在独立阶段规划与实现，不与本插件的外部浏览器扩展链路混用。
