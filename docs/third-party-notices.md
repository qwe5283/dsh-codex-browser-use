# 第三方组件说明 / Third-Party Notices

本插件源码采用 MIT 许可证。DeepSeek Harness 的宿主包（`@deepseek-ai/*`）由运行中的 DeepSeek Harness 提供，遵循其各自许可证。

本插件在运行期**动态发现并调用**用户本机已安装的以下外部组件，**不包含、不修改、不打包、不再分发**任何 OpenAI 专有代码、二进制程序、扩展程序或用户凭据：

- Codex Desktop 安装包或运行时目录中的 `@oai/browser-desktop`（`browser-client.mjs`、`browser-service.mjs`、`browser-service-core.mjs` 等），版权归 OpenAI 所有。
- Codex 捆绑插件及原生消息宿主 `com.openai.codexextension`（`extension-host.exe` 等），版权归 OpenAI 所有。
- 外部浏览器（Microsoft Edge / Google Chrome 等）中用户自行安装的 ChatGPT 浏览器扩展，版权归 OpenAI 所有。

本插件的 MIT 许可证仅适用于本仓库源码，不适用于上述外部专有组件。本插件不是 OpenAI 或 DeepSeek 的官方插件。

阶段一实现依据本机运行时接口调研（详见 `HANDOFF.md`）与 DeepSeek Harness `0.2.2-rc.5` 的插件、工具、附件和审批接口，不依赖 CDP，也不将 `node_repl.exe` 作为 MCP 服务器接入。
