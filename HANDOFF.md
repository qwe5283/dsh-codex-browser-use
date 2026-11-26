# DSH × Codex Browser Use — 跨 Agent / Session 交接文档

- 日期：2026-11-26（Asia/Shanghai）
- 工作区：`D:\Projects\GitHubClone\dsh-codex-browser-use`
- 状态：调研与最小运行时探针完成，**尚未开始正式插件实现**；本工作区此前为空，本文件是唯一交付物。
- 目标读者：继续实现本项目的 Agent、Reviewer 或新 Session。
- 已有参照项目：`D:\Projects\GitHubClone\dsh-codex-computer-use`

---

## 1. 用户最终确认的目标与边界

用户明确把目标拆成两个阶段：

### 阶段一：复用 ChatGPT 浏览器扩展控制外部 Chrome / Edge

让 DSH 复用用户浏览器里已经安装的 ChatGPT 扩展，在 DSH 内完成 Codex Desktop 外部浏览器自动化能力。重点不是普通网页抓取，而是 Codex Browser Use 的浏览器选择、标签页、AX 状态、截图、点击、输入、Playwright 风格 API、授权和生命周期。

**当前机器应先以 Edge 做实测对象**：Chrome 已安装但没有 ChatGPT 扩展；Edge 的 ChatGPT 扩展已安装并启用。

### 阶段二：让 Agent Loop 控制 DSH 自己的应用内 Browser

基于 `@deepseek-ai/dsh-client-ui-sidebar-browser` 增加 Agent Loop 对 DSH 右侧 Sidebar Browser 的控制，而不是移植 Codex IAB。该包当前只有用户界面和导航控制，尚未进入模型请求或 Agent Loop。

### 明确排除

- **不把 CDP 作为实现路线。**
- **不把通用 MCP / Chrome DevTools MCP 作为实现路线。**
- 不移植 Codex Desktop 的 IAB / Dot 后端。
- 不修改、打包或再发布 OpenAI 的专有插件文件。
- 不省略 `--require-browser-access`、不伪造 Codex 官方审批、不绕过浏览器或 DSH 授权。
- 不在未获用户当次授权的情况下读取真实浏览器标签、登录态、截图，或执行点击输入。

> 重要：本文件后面提到的 `node_repl.exe` 探针只用于理解 Codex 协议。**阶段一的目标架构采用已经验证可行的直接嵌入路线，不需要把 node_repl 当 MCP 服务接入 DSH。**

---

## 2. 当前结论

两个阶段都值得做，但性质不同：

1. **阶段一是“给 Codex Browser Runtime 提供一个 DSH 宿主”。** 已证明在普通 Node 进程中直接加载 `browser-client + browser-service` 并完成初始化是可行的，不需要 Codex Desktop UI，也不需要 MCP。
2. **阶段二是“给 DSH 自己的 Sidebar Browser 增加一条 Agent 控制面”。** 当前包只有 BrowserController、导航和 webview/iframe 生命周期，必须新增 Host ↔ Client ↔ Electron main 的控制协议、读取/截图/输入能力和审批模型。
3. “Codex 能做的所有事情”不能一次性承诺。外部 Chrome/Edge 的本地标签、导航、AX、截图、点击输入是最直接的目标；`browserAuth`、SIWC、邮件 OTP、云端凭据等高级能力还可能依赖 ChatGPT 账号、会话元数据或 OpenAI 后端，应单列验收，不默认随基础链路自动获得。

---

## 3. 与 `dsh-codex-computer-use` 的关键差异

现有 Computer Use 插件之所以较容易嫁接，是因为：

- `src/runtime.mjs` 直接导入公开的 `@oai/sky`。
- `src/worker.mjs` 在独立进程里调用窗口枚举、截图、点击等 API。
- `src/approval.mjs` 把 Codex 应用授权桥接到 DSH 的 `ctx.userQuestions`。
- `src/index.mjs` 注册两个 DSH 工具并处理截图附件、审批和 turn 清理。

Browser Use 不是一个可以像 `@oai/sky` 一样直接使用的独立 SDK：

- `browser-client.mjs` 只导出 `setupBrowserRuntime()`。
- 它要求 `globalThis.nodeRepl.rpc("browser", ...)` 连接受信任的 Browser Service。
- Browser Service 还要求 `nodeRepl.config`、`createElicitation`、`addTurnEndedHandler`、`nativePipe`、turn metadata 和 Browser Access 授权宿主。
- 因此不能只复制 CUA 的 `loadSky()`；需要实现一个 **DSH NodeRepl Host Adapter**。

参照文件：

- `D:\Projects\GitHubClone\dsh-codex-computer-use\src\runtime.mjs`
- `D:\Projects\GitHubClone\dsh-codex-computer-use\src\worker.mjs`
- `D:\Projects\GitHubClone\dsh-codex-computer-use\src\approval.mjs`
- `D:\Projects\GitHubClone\dsh-codex-computer-use\src\index.mjs`

---

## 4. 本次已完成的实测证据

### 4.1 Codex 官方运行链路

当前 `unified-computer-use` 的官方 `.mcp.json` 显示：

- 启动 `node_repl.exe --require-browser-access`。
- `NODE_REPL_TRUSTED_SERVICES` 指向 `@oai/browser-desktop/service` 和 `@oai/sky/service`。
- `BROWSER_USE_AVAILABLE_BACKENDS=chrome,iab,mcpapps`。
- 需要透传 `BROWSER_USE_ACCESS_EXECUTOR_ID`、`BROWSER_USE_ACCESS_PIPE_PATH`、`BROWSER_USE_ACCESS_VERIFYING_IDENTITY`。

文件：

`C:\Users\Wu\.codex\plugins\cache\openai-bundled\unified-computer-use\26.1120.50957\.mcp.json`

### 4.2 `node_repl` 协议探针（仅用于理解，不是目标架构）

在普通外部进程中启动 `node_repl.exe --require-browser-access` 后：

1. MCP `tools/list` 返回 `js`、`js_reset`、`turn_ended`。
2. 调用 `setupBrowserRuntime()`，缺少 turn metadata 时失败：
   `Cannot verify browser access without the current turn`
3. 在 `tools/call` 的 `_meta` 中注入：

   ```json
   {
     "x-codex-turn-metadata": "{\"session_id\":\"dsh-session-probe\",\"turn_id\":\"dsh-turn-probe\"}"
   }
   ```

   错误变为：`The browser access host is unavailable`。
4. 实现本地命名管道授权宿主后，`setupBrowserRuntime()` 成功，禁用 backend 时 `agent.browsers.list()` 返回 `[]`。

这证明 DSH 可以成为 Browser Access 的**授权宿主**，而不是借用 Codex 当前聊天。

### 4.3 直接嵌入探针（最符合最终路线）

随后又在**普通 Node 进程、无 MCP** 的条件下完成：

- 动态导入本机 Codex 的 `browser-service.mjs`。
- 动态导入本机 Codex 的 `browser-client.mjs`。
- 自己提供 `globalThis.nodeRepl`：
  - `rpc()` 直接转发到 `browserService.handleRpc()`。
  - `nativePipe.createConnection()` 直接返回 Node `net.connect()` 的 socket。
  - 提供内存版 `config`、turn metadata、授权环境变量和生命周期钩子。
- 自建 Browser Access 命名管道并签名授权响应。

第一次初始化失败：

`Browser Use requires Node REPL turn-ended hooks`

加入 `addTurnEndedHandler()` 后成功：

```json
{
  "ok": true,
  "browsers": [],
  "accessCount": 1
}
```

**这证明：阶段一可以不经过 Codex Desktop UI，也可以不经过 MCP，直接在 DSH worker 中嵌入 Codex Browser Runtime。**

边界：该探针明确设置 `BROWSER_USE_AVAILABLE_BACKENDS=''`，所以只证明运行时、授权和初始化链路，**没有连接真实 Edge/Chrome，也没有读取或操作任何标签页**。

清理注意：探针成功后在仍有管道连接时尝试 `fs.rmSync(pipePath)` 出现 `EBUSY`。正式实现应先关闭 client sockets 和 server，不应把删除 Windows named-pipe 路径当作清理手段。

---

## 5. Browser Access 授权协议（已验证）

### 5.1 环境变量

直接嵌入时，向 `nodeRepl.env` 提供：

```text
BROWSER_USE_ACCESS_EXECUTOR_ID=<本插件生成的执行器 ID>
BROWSER_USE_ACCESS_PIPE_PATH=\\.\pipe\<随机会话管道>
BROWSER_USE_ACCESS_VERIFYING_IDENTITY=<SPKI DER 的 base64 公钥>
```

另需：

```text
NODE_REPL_TRUSTED_SERVICES={"browser":"@oai/browser-desktop/service"}
BROWSER_USE_AVAILABLE_BACKENDS=chrome        # 真实外部浏览器阶段
BROWSER_USE_DISABLE_AMBIENT_NETWORK=1        # 最小探针使用；生产是否保留需评审
BROWSER_USE_CODEX_APP_BUILD_FLAVOR=prod
BROWSER_USE_CODEX_APP_VERSION=26.1120.50957  # 应从发现的运行时读取
CUA_REPL_ENABLED_SURFACES=browser
```

### 5.2 turn metadata

Browser Service 从 `nodeRepl.requestMeta["x-codex-turn-metadata"]` 读取 JSON 字符串或对象，至少需要：

```json
{
  "session_id": "<DSH Session ID>",
  "turn_id": "<DSH Turn ID>"
}
```

不要复用 Codex 的 session/turn；应使用 DSH 自己的稳定身份。

### 5.3 命名管道帧

Windows 下已验证：

- 每帧 = `UInt32LE` 正文长度 + UTF-8 JSON 正文。
- JSON-RPC 2.0。
- 请求方法：`browser/access`。
- 参数包含：

```json
{
  "executorId": "...",
  "sessionId": "...",
  "turnId": "...",
  "nonce": "<32 字节随机值的 hex>"
}
```

IAB 会额外出现 `prepareIab: true`，本项目阶段一不需要实现 IAB。

### 5.4 签名响应

对原始 `params` 构造：

```js
const payload = JSON.stringify({
  domain: 'codex.browserAccess.v1',
  request: params,
  allowed: true,
});
```

本次探针使用 Ed25519，正确的密钥生成和签名形式是：

```js
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicDer = publicKey.export({ type: 'spki', format: 'der' });
const signature = crypto.sign(null, Buffer.from(payload), privateKey).toString('base64');
```

返回：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "payload": "<上面的 payload>",
    "signature": "<base64 签名>"
  }
}
```

Browser Service 会：

- 用 `BROWSER_USE_ACCESS_VERIFYING_IDENTITY` 创建 SPKI DER 公钥。
- 校验签名。
- 再严格比较 `payload === JSON.stringify({domain, request, allowed:true})`。

**不要把探针中的自动 `allowed:true` 直接搬进正式插件。** 正式实现必须先把请求映射到 DSH Session/Turn 和目标浏览器，经 DSH 授权后再签名；拒绝或超时应返回失败，不能签允许。

---

## 6. 阶段一建议架构

```text
DSH Agent Tool
  → 每个 DSH Session 一个隔离 worker
  → DSH NodeRepl Host Adapter
      ├─ rpc → browser-service.handleRpc
      ├─ nativePipe → Node net socket
      ├─ requestMeta → DSH session/turn
      ├─ config → DSH 自有配置/权限存储
      ├─ elicitation → DSH userQuestions / approval
      └─ lifecycle → DSH turn/end、dispose、abort
  → browser-client.setupBrowserRuntime()
  → browser-service
  → ChatGPT 扩展 ↔ native messaging ↔ Chrome / Edge
```

### 6.1 Runtime Discovery

沿用 CUA 项目的思路：

1. `Get-AppxPackage OpenAI.Codex`，优先当前安装包：
   `app\resources\cua_node\bin\node_modules\@oai\browser-desktop`
2. 回退 `%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node\<version>`。
3. 同时定位 `chrome` / `browser` 插件缓存、extension host 和 native-host 配置。
4. 记录版本和 SHA-256，拒绝把“能 import”当作“真实浏览器可用”。
5. 不 vendor OpenAI 文件，不修改 Codex 安装目录。

### 6.2 DSH NodeRepl Host Adapter

已确认至少涉及以下接口：

| 接口 | 用途 |
|---|---|
| `nodeRepl.rpc(service, request)` | 把 `browser` 请求转发到 `browserService.handleRpc()` |
| `nodeRepl.config` | Browser Use 配置和 session 权限存储 |
| `nodeRepl.env` | Backend、版本、Browser Access、WASM 等环境值 |
| `nodeRepl.requestMeta` | DSH session/turn 和调用元数据 |
| `nodeRepl.nativePipe.createConnection()` | 与扩展宿主、Browser Access broker 通信 |
| `nodeRepl.createElicitation()` | 把站点/登录/敏感确认转成 DSH 用户问题 |
| `nodeRepl.addTurnEndedHandler()` | turn 结束时的标签与连接清理；缺少会直接初始化失败 |
| `nodeRepl.addAfterSubmittedCodeHook()` | 命令后的通知/清理钩子 |
| `nodeRepl.setResponseMeta()` | 回传调用元数据 |
| `nodeRepl.emitContentItem()` / `emitImage()` | Browser 通知和截图回传 |
| `nodeRepl.cwd` / `fetch` | 文件和受控网络能力 |
| telemetry / error hooks | 可先提供安全 no-op，再按真实调用补齐 |

探针中的内存 `config` 仅用于初始化：

```js
{
  async read() { return {}; },
  async readRequirements() { return {}; },
  async readToml(key) { return store.get(key) ?? {}; },
  async writeToml(key, value) { store.set(key, value); },
}
```

生产实现不能直接复用这个 no-op：Browser Use 会用配置记录授权和会话状态，应放到 DSH 自有存储，并按 DSH Session 隔离，不能盲目写 Codex 的配置文件。

### 6.3 Worker 粒度

`browser-service-core.mjs` 内有模块级 Browser Runtime 状态（`Ro` 及其 commands），不要在一个 worker 里并发初始化多个互相独立的 Browser Runtime。

建议：

- 一个 DSH Session 一个 worker。
- 工具调用串行化。
- 新 turn 更新 requestMeta。
- turn/end、agent disposal、插件卸载时依次停止命令、关闭扩展连接、关闭授权 server、退出 worker。

### 6.4 最小工具面

第一版不要手写整套 Codex API 翻译层，可先提供：

- `codex_browser_status`：运行时、扩展、native host、backend 和 worker 状态。
- `codex_browser_setup`：初始化并返回 backend 列表和官方 `browser.documentation()`。
- `codex_browser_js`：在受控宿主中执行 Browser Use JS，调用方负责使用官方 API。
- `codex_browser_stop`：结束当前会话的 Browser Runtime。

后续再根据实际模型体验，把高频操作包装成结构化 read/action 工具，避免每一页操作都写 JS。

### 6.5 外部浏览器前置条件

本次机器检查：

- Chrome：已安装；ChatGPT 稳定扩展 **未安装**。
- Edge：已安装；ChatGPT 扩展 `hehggadaopoacecdllhhajmbjkdcmajg` **已安装并启用**，版本 `1.26.1102.11740_0`。
- Native Messaging Host `com.openai.codexextension`：manifest 和注册检查 `correct: true`。
- `codex plugin list`：`browser`、`chrome`、`unified-computer-use`、`computer-use` 均为 installed + enabled。

相关扩展 ID：

```text
ChatGPT stable: hehggadaopoacecdllhhajmbjkdcmajg
Edge Add-ons:   odlomjlbamekndcpllcnffbgeohgkmjh
Codex beta:     lfkehkpjohcoelkpembgemeipeppanef
Native host:    com.openai.codexextension
```

第一个真实测试应选择 **Edge**，并先请求用户明确允许读取扩展 backend 和新建测试标签。Chrome 应返回“缺少 ChatGPT 扩展”的清晰诊断，不能悄悄换浏览器。

---

## 7. 阶段一实施顺序与验收

### P1A：把直接嵌入探针变成可测试模块

- 实现 runtime discovery、NodeRepl adapter、frame codec、BrowserAccessBroker。
- 自动测试覆盖：帧拆分/粘包、nonce 原样签名、拒绝/超时、错误密钥、session 隔离、turn 清理。
- 用 `BROWSER_USE_AVAILABLE_BACKENDS=''` 验证 `setupBrowserRuntime()` 和空 backend 列表。

### P1B：真实 Edge 只读验收（需用户当次授权）

依次验证：

1. `agent.browsers.list()` 出现 `type: "extension"` 的 Edge backend。
2. 选择该 backend 并读取官方 documentation。
3. `browser.user.openTabs()` 或最小 tabs API 能返回结果。
4. 只新建测试标签，不接管用户既有标签。

### P1C：受控页面交互验收

使用公开、无登录、无敏感数据的测试页：

- 新建标签并导航。
- 读取最终 URL、title、AX/DOM 状态。
- 截图并保存为 DSH 原生附件。
- 点击、输入、滚动后重新观察。
- 验证最终页面状态，不以“调用未报错”当作成功。

### P1D：权限、清理和高级能力矩阵

- 首次浏览器授权、站点授权、敏感操作当次确认。
- turn/end、取消、插件卸载后无残留 worker/连接。
- 单独记录 history、tab management、文件上传、browserAuth、SIWC、WebMCP 等是否可用及其外部依赖，不能把基础链路成功宣称为全部等价。

---

## 8. 阶段二：DSH Sidebar Browser 接入 Agent Loop

### 8.1 当前实现的准确边界

包：`@deepseek-ai/dsh-client-ui-sidebar-browser@0.2.2-rc.5`

README 明确写明：

- Model Experience：**None**。
- 不注册 tool、prompt section 或 Session event。
- Web 使用 iframe；Desktop 使用 Electron `<webview>`。
- 不向访问页面注入 Electron 或 Node 能力。

现有源码：

- `src/client/index.ts`：注册 Sidebar tab、快捷键和 controllers。
- `src/client/browser/BrowserController.ts`：只有 `loadUrl`、`goBack`、`goForward`、`reload`、`restore`、`setSandbox` 等导航控制。
- `src/client/browser/BrowserFrame.ts`：只有导航和 dispose，没有 DOM、AX、截图或输入接口。
- `src/types.ts` 的 `DesktopBrowserBridge`：只有 `acquire`、`release`、`onOpenRequested`。
- Desktop main 的 `DesktopBrowserGuests`：管理 lease、partition、webview attach、导航限制、权限和下载策略。

关键文件：

```text
D:\Program Files\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-ui-sidebar-browser\README.md
D:\Program Files\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-ui-sidebar-browser\src\client\index.ts
D:\Program Files\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-ui-sidebar-browser\src\client\browser\BrowserController.ts
D:\Program Files\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-ui-sidebar-browser\src\client\browser\BrowserFrame.ts
D:\Program Files\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-ui-sidebar-browser\src\client\electron\ElectronWebViewImpl.ts
D:\Program Files\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-ui-sidebar-browser\src\types.ts
D:\Program Files\DeepSeek Harness\resources\app.asar\lib\preload-app.cjs  (createDesktopBrowserBridge，约 1967 行)
D:\Program Files\DeepSeek Harness\resources\app.asar\lib\main.js         (DesktopBrowserGuests，约 18091 行)
```

### 8.2 推荐方向：DSH 原生控制面，不走 CDP/MCP

需要新增一条清晰的控制链：

```text
Agent Tool (Host)
  → DSH Browser Control Service
  → 受认证的 Host ↔ Client 控制通道
  → Sidebar BrowserController / tab registry
  → preload 中窄化的 Browser Control Bridge
  → Electron main 中按 lease 执行的 guest 操作
  → 截图 / 页面状态 / 动作结果返回 Host
  → DSH attachments 与 tool result
```

**未验证点：** 需要先确认当前 DSH 支持的 Host→Client 控制通道。`ctx.remote.commands.execute()` 是 Client 调 Host 的已知方向，不能凭空假定它可以反向调用。应检查 Remote/Connection/Session Controller 的实际 API，再决定新增命名 RPC、command 或事件流。

### 8.3 需要新增的模块

1. **Session/Tab Registry**
   - 把 DSH Session ID、Sidebar tab ID、guest lease 关联。
   - 记录 URL、title、loading、存活状态。
   - 不能让模型凭任意 lease 操作其他窗口或其他 Session 的页面。

2. **Browser Control Bridge**
   - 保留现有 `acquire/release/onOpenRequested`。
   - 新增窄化操作，例如 `getState`、`navigate`、`capture`、`readSnapshot`、`performAction`。
   - 不向 renderer 暴露原始 `webContents`、Electron IPC 或 Node。

3. **Electron main 执行器**
   - 在 `DesktopBrowserGuests` 按 lease 执行已验证操作。
   - 保留 HTTP(S)、application-origin、partition、权限和下载限制。
   - 动作失败或超时后必须重新观察，不能自动重放输入。

4. **Agent Tools**
   - 第一版建议：`sidebar_browser_list`、`sidebar_browser_open`、`sidebar_browser_read`、`sidebar_browser_action`、`sidebar_browser_screenshot`、`sidebar_browser_close`。
   - 返回当前 tab ID、URL、title、页面状态和必要的 observation ID。

5. **截图与附件**
   - 使用 DSH `ctx.attachments.saveImages()`，不要把大段 base64 直接塞给模型。

6. **审批与生命周期**
   - 按 Session/tab/site 控制读取和操作授权。
   - 提交表单、发送、上传、删除、支付等仍需当次确认。
   - tab 关闭、Session 切换、turn/end、插件卸载时释放控制权和 observation。

### 8.4 AX / Codex 等价能力的现实差距

现有 BrowserFrame 没有 AX 或 DOM API，Electron 公开接口也不会自动给出 Codex 的 AX 状态。因此阶段二需要额外的**受限 DOM/AX 适配层**，不是调用一个现成方法就能补齐。

建议顺序：

1. URL/title/loading、导航和标签控制。
2. 截图、有限 DOM snapshot、selector 点击/输入。
3. 自有 AX-like snapshot、元素索引、动作后重新观察。
4. 再评估 Playwright 风格 locator、文件上传、clipboard、dialog 等高级能力。

不要为了“等价”直接给模型开放任意 `webContents.executeJavaScript()`。首版动作应使用结构化 selector/action 参数，并保留页面安全和用户审批边界。

---

## 9. 阶段二验收建议

### P2A：最小垂直切片

- Agent 列出当前 Session 的 Sidebar Browser tabs。
- Agent 新建一个公开测试页标签。
- 读取 URL/title，reload，截图返回 DSH 附件。

### P2B：结构化交互

- 对测试表单执行 click/type/scroll。
- 每次动作返回新 observation；旧 observation 失效。
- 对提交、上传、删除类动作验证 DSH 当次确认。

### P2C：AX-like 状态与兼容性

- 返回元素索引、可见文本、角色和输入焦点。
- 验证跨 Session/窗口不能互相操作。
- 验证 iframe（Web profile）和 webview（Desktop）各自的能力差异，不用 Desktop 的成功宣称 Web 也成功。

---

## 10. 当前环境快照

| 项目 | 值 |
|---|---|
| Codex Desktop | `26.1120.6357.1` |
| Codex bundled plugins | `26.1120.50957` |
| `@oai/browser-desktop` | `0.1.1` |
| `@oai/cua` | `0.2.8` |
| `@oai/sky` | `0.7.26` |
| DSH | `0.2.2-rc.5` |
| DSH Sidebar Browser | `0.2.2-rc.5` |
| ChatGPT Edge 扩展 | `1.26.1102.11740_0`，enabled |

运行时哈希：

| 文件 | SHA-256 |
|---|---|
| `node_repl.exe` | `9CCECBA571310D10FDD318D384B1E38E511EDF655F5CBB26178695B82958F98B` |
| `browser-client.mjs` | `675DFBE3B45B61A5211A28A51DDC31F573A717AE07D593B05387A734278BAEEB` |
| `browser-service-core.mjs` | `CA8D561F8F590550BE9AF55AED38B8F5FF0B74A3EAD9BCAA95D3AC244D68E3C4` |
| `extension-host.exe` | `12A5DE809622EDD0BA0D39661036F7208F23842EC887BDA7AD2F5BCC1337BB06` |

这些哈希只用于确认本次分析对象，不能假设未来 Codex 更新后仍相同。

---

## 11. 风险与未验证事项

1. **真实 Edge backend 尚未连接。** 尚未证明 `type: "extension"` 的 backend 能在直接嵌入模式下完成发现和标签操作。
2. **NodeRepl adapter 只覆盖初始化所需接口。** 真实浏览器发现、AX、截图、登录、下载和 elicitation 可能要求更多方法。
3. **授权探针是自动允许的测试实现。** 正式插件必须改成 DSH 审批驱动，且默认拒绝。
4. **高级 OpenAI 能力未验证。** browserAuth、SIWC、云端凭据、邮件 OTP、部分 history/telemetry 可能依赖 ChatGPT 登录和 Codex 元数据。
5. **Codex 私有接口会变化。** 每次升级都应重新核对 runtime、exports、环境变量、native-host 和签名协议。
6. **阶段二的 Host→Client 控制通道尚未选型。** 需要源码核对，不可假设现有 Client→Host RPC 能反向使用。
7. **阶段二的 AX 能力需要新实现。** 当前 Sidebar Browser 不具备 Codex AX 等价物。
8. **许可边界。** Codex browser/chrome 插件标记为 Proprietary；正式项目应发现并使用用户本机文件，而不是复制到仓库或 Release。

---

## 12. 下一位 Agent 的推荐起步动作

1. 先读本文件，不要从 `node_repl` MCP 路线重新开始，也不要改走 CDP。
2. 在阶段一建立最小包结构，优先把“直接嵌入 + 空 backend + 授权宿主”写成可重复自动测试。
3. 在连接真实 Edge 前，向用户说明将读取扩展 backend 并只创建测试标签，取得当次授权。
4. 真实 Edge 测试失败时，先区分：
   - NodeRepl adapter 缺接口；
   - Browser Access 授权失败；
   - native host / 扩展发现失败；
   - backend 已发现但标签操作失败。
   不要笼统归因于 Codex 不可用。
5. 阶段二先做源码级控制通道设计，再实现“列 tab + 打开公开页 + URL/title + 截图”的最小闭环，不要一开始就写完整 AX/Playwright 大框架。
6. 全程保留测试边界：未经用户授权，不读取真实登录态标签、不提交表单、不点击购买/删除/发送。

---

## 13. 本次未做的事

- 没有安装、启用或修改任何 DSH 插件/profile。
- 没有修改 Codex Desktop、浏览器扩展、native host 或 Codex 配置。
- 没有读取或操作真实浏览器标签。
- 没有编写正式插件源码、发布包或安装脚本。
- 没有把 `node_repl` MCP 或 CDP 作为最终架构。
