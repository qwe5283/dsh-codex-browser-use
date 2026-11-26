import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { BrowserUseError, FAILURE_STAGES } from './errors.mjs';

const execFileAsync = promisify(execFile);

const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';
const POWERSHELL = join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const REG_EXE = join(SYSTEM_ROOT, 'System32', 'reg.exe');

const CODEX_PACKAGE_QUERY =
  "Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.InstallLocation -and $_.Status -eq 'Ok' } | Sort-Object { [version] $_.Version } -Descending | Select-Object -First 1 | ConvertTo-Json -Compress";

export const NATIVE_HOST_NAME = 'com.openai.codexextension';

export const KNOWN_EXTENSIONS = Object.freeze([
  { id: 'hehggadaopoacecdllhhajmbjkdcmajg', label: 'ChatGPT (Chrome Web Store / stable)', channel: 'stable' },
  { id: 'odlomjlbamekndcpllcnffbgeohgkmjh', label: 'ChatGPT (Microsoft Edge Add-ons)', channel: 'stable-edge' },
  { id: 'lfkehkpjohcoelkpembgemeipeppanef', label: 'Codex (beta)', channel: 'beta' },
]);

const KNOWN_EXTENSION_MAP = new Map(KNOWN_EXTENSIONS.map(entry => [entry.id, entry]));

async function sha256File(filePath) {
  try {
    const content = await readFile(filePath);
    return createHash('sha256').update(content).digest('hex').toUpperCase();
  } catch {
    return null;
  }
}

async function isFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * Windows MSIX App Execution Aliases (under `%LOCALAPPDATA%\Microsoft\WindowsApps`)
 * are reparse points where `stat()` fails with EACCES while `lstat()` succeeds.
 */
async function inspectExecutableEntry(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { exists: false, isAppExecutionAlias: false };
  }
  try {
    const info = await stat(filePath);
    return { exists: info.isFile(), isAppExecutionAlias: false };
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EINVAL' || error.code === 'EPERM') {
      try {
        await lstat(filePath);
        return { exists: true, isAppExecutionAlias: true };
      } catch {}
    }
    return { exists: false, isAppExecutionAlias: false };
  }
}

async function isDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function defaultGetCodexPackage() {
  try {
    const { stdout } = await execFileAsync(
      POWERSHELL,
      ['-NoProfile', '-NonInteractive', '-Command', CODEX_PACKAGE_QUERY],
      { windowsHide: true, timeout: 10000, maxBuffer: 64 * 1024 },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed);
    if (!parsed?.InstallLocation) return null;
    return {
      installLocation: String(parsed.InstallLocation),
      version: parsed.Version ? String(parsed.Version) : null,
      packageFullName: parsed.PackageFullName ? String(parsed.PackageFullName) : null,
    };
  } catch {
    return null;
  }
}

async function inspectBrowserDesktopPackage(directory, extra = {}) {
  const root = resolve(directory);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  } catch (error) {
    throw new BrowserUseError(`无法读取 @oai/browser-desktop 的 package.json：${root}`, {
      stage: FAILURE_STAGES.RUNTIME_DISCOVERY,
      cause: error,
    });
  }
  if (manifest.name !== '@oai/browser-desktop') {
    throw new BrowserUseError(`browserDesktopDir 必须指向 @oai/browser-desktop 包目录，实际为：${manifest.name}`, {
      stage: FAILURE_STAGES.RUNTIME_DISCOVERY,
    });
  }

  const clientEntry = resolve(root, manifest.exports?.['.'] || './scripts/browser-client.mjs');
  const serviceEntry = resolve(root, manifest.exports?.['./service'] || './scripts/browser-service.mjs');
  const serviceCoreEntry = resolve(root, './scripts/browser-service-core.mjs');
  const wasmPath = resolve(root, './scripts/browser-accessibility.wasm.br');

  if (!await isFile(clientEntry) || !await isFile(serviceEntry)) {
    throw new BrowserUseError(`@oai/browser-desktop 缺少入口文件（client=${clientEntry}, service=${serviceEntry}）。`, {
      stage: FAILURE_STAGES.RUNTIME_DISCOVERY,
    });
  }

  const [clientSha256, serviceSha256, coreSha256, hasWasm] = await Promise.all([
    sha256File(clientEntry),
    sha256File(serviceEntry),
    isFile(serviceCoreEntry).then(ok => (ok ? sha256File(serviceCoreEntry) : null)),
    isFile(wasmPath),
  ]);

  return {
    root,
    version: manifest.version || 'unknown',
    clientEntry,
    serviceEntry,
    serviceCoreEntry: coreSha256 ? serviceCoreEntry : null,
    accessibilityWasmPath: hasWasm ? wasmPath : null,
    hashes: {
      browserClientSha256: clientSha256,
      browserServiceSha256: serviceSha256,
      browserServiceCoreSha256: coreSha256,
    },
    ...extra,
  };
}

/**
 * Discover local `@oai/browser-desktop` runtime from Codex Desktop installation
 * or extracted `%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node` fallback.
 * Read-only: never copies, vendors, or modifies Codex files.
 */
export async function discoverBrowserRuntime({
  browserDesktopDir,
  localAppData = process.env.LOCALAPPDATA,
  platform = process.platform,
  env = process.env,
  getCodexPackage = defaultGetCodexPackage,
} = {}) {
  if (platform !== 'win32') {
    throw new BrowserUseError('阶段一插件需要 Windows 宿主环境；请在 Windows 侧的 DeepSeek Harness 中运行。', {
      stage: FAILURE_STAGES.RUNTIME_DISCOVERY,
    });
  }

  const explicit = browserDesktopDir || env.DSH_CODEX_BROWSER_DESKTOP_DIR;
  if (explicit) {
    return inspectBrowserDesktopPackage(explicit, {
      source: 'explicit',
      codexAppVersion: null,
    });
  }

  const pkg = await getCodexPackage();
  if (pkg?.installLocation) {
    const candidate = join(pkg.installLocation, 'app', 'resources', 'cua_node', 'bin', 'node_modules', '@oai', 'browser-desktop');
    try {
      return await inspectBrowserDesktopPackage(candidate, {
        source: 'package',
        codexAppVersion: pkg.version,
        codexInstallLocation: pkg.installLocation,
      });
    } catch {}
  }

  const baseLocal = localAppData || join(homedir(), 'AppData', 'Local');
  const runtimeRoot = join(baseLocal, 'OpenAI', 'Codex', 'runtimes', 'cua_node');
  let entries;
  try {
    entries = await readdir(runtimeRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new BrowserUseError(
        '未找到 Codex 浏览器运行时（@oai/browser-desktop）。请安装 Codex Desktop，或配置 browserDesktopDir / DSH_CODEX_BROWSER_DESKTOP_DIR。',
        { stage: FAILURE_STAGES.RUNTIME_DISCOVERY, cause: error },
      );
    }
    throw error;
  }

  const candidates = await Promise.all(
    entries
      .filter(entry => entry.isDirectory())
      .map(async entry => {
        const versionDir = join(runtimeRoot, entry.name);
        const pkgDir = join(versionDir, 'bin', 'node_modules', '@oai', 'browser-desktop');
        try {
          const inspected = await inspectBrowserDesktopPackage(pkgDir, {
            source: 'extracted',
            codexAppVersion: entry.name,
          });
          const modified = (await stat(versionDir)).mtimeMs;
          return { ...inspected, modified };
        } catch {
          return null;
        }
      }),
  );

  const found = candidates
    .filter(Boolean)
    .sort((a, b) => b.modified - a.modified || a.root.localeCompare(b.root));

  if (!found.length) {
    throw new BrowserUseError(
      'Codex 运行时目录中没有可加载的 @oai/browser-desktop。请升级或重新初始化 Codex Desktop 后重试。',
      { stage: FAILURE_STAGES.RUNTIME_DISCOVERY },
    );
  }
  const { modified: _modified, ...best } = found[0];
  return best;
}

export async function loadBrowserModules(runtime) {
  try {
    const [browserService, browserClient] = await Promise.all([
      import(pathToFileURL(runtime.serviceEntry).href),
      import(pathToFileURL(runtime.clientEntry).href),
    ]);
    if (typeof browserService?.handleRpc !== 'function') {
      throw new BrowserUseError('browser-service.mjs 未导出 handleRpc 函数，版本可能不兼容。', {
        stage: FAILURE_STAGES.RUNTIME_DISCOVERY,
      });
    }
    if (typeof browserClient?.setupBrowserRuntime !== 'function') {
      throw new BrowserUseError('browser-client.mjs 未导出 setupBrowserRuntime 函数，版本可能不兼容。', {
        stage: FAILURE_STAGES.RUNTIME_DISCOVERY,
      });
    }
    return { browserService, browserClient };
  } catch (error) {
    if (error instanceof BrowserUseError) throw error;
    throw new BrowserUseError(`加载 @oai/browser-desktop 模块失败：${error.message}`, {
      stage: FAILURE_STAGES.RUNTIME_DISCOVERY,
      cause: error,
    });
  }
}

export async function discoverCodexPluginCache({ userProfile = process.env.USERPROFILE || homedir() } = {}) {
  const bundledRoot = join(userProfile, '.codex', 'plugins', 'cache', 'openai-bundled');
  const plugins = {};
  let latestVersion = null;

  for (const pluginName of ['chrome', 'browser', 'unified-computer-use']) {
    const dir = join(bundledRoot, pluginName);
    let versions = [];
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      versions = entries.filter(e => e.isDirectory()).map(e => e.name).sort().reverse();
    } catch {
      continue;
    }
    if (versions.length > 0) {
      const version = versions[0];
      if (!latestVersion || version.localeCompare(latestVersion) > 0) {
        latestVersion = version;
      }
      plugins[pluginName] = {
        version,
        path: join(dir, version),
      };
    }
  }

  return {
    root: bundledRoot,
    latestVersion,
    plugins,
  };
}

async function queryRegistryDefaultValue(regKey) {
  try {
    const { stdout } = await execFileAsync(REG_EXE, ['query', regKey, '/ve'], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 16 * 1024,
    });
    const match = /REG_(?:SZ|EXPAND_SZ)\s+(.+)$/m.exec(stdout);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

async function inspectNativeHostForBrowser(browserKey, regSubPaths, queryReg = queryRegistryDefaultValue) {
  const paths = Array.isArray(regSubPaths) ? regSubPaths : [regSubPaths];
  const hives = ['HKCU', 'HKLM'];
  for (let pathIndex = 0; pathIndex < paths.length; pathIndex += 1) {
    const regSubPath = paths[pathIndex];
    for (const hive of hives) {
      const fullKey = `${hive}\\${regSubPath}\\${NATIVE_HOST_NAME}`;
      const manifestPath = await queryReg(fullKey);
      if (!manifestPath) continue;

      let manifest = null;
      let parseError = null;
      try {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      } catch (error) {
        parseError = error.message;
      }

      const executablePath = manifest?.path ? resolve(manifestPath, '..', manifest.path) : null;
      const execInfo = await inspectExecutableEntry(executablePath);
      const executableSha256 = execInfo.exists && !execInfo.isAppExecutionAlias
        ? await sha256File(executablePath)
        : null;
      const allowedOrigins = Array.isArray(manifest?.allowed_origins) ? manifest.allowed_origins : [];
      const nameOk = manifest?.name === NATIVE_HOST_NAME;
      const typeOk = manifest?.type === 'stdio';
      const valid = Boolean(manifest && nameOk && typeOk && execInfo.exists);

      return {
        browser: browserKey,
        registered: true,
        registryKey: fullKey,
        viaChromeFallback: browserKey === 'edge' && pathIndex > 0,
        manifestPath,
        valid,
        executablePath,
        executableExists: execInfo.exists,
        isAppExecutionAlias: execInfo.isAppExecutionAlias,
        executableSha256,
        allowedOrigins,
        error: parseError || (!valid ? 'Native Messaging Host manifest 不完整或可执行文件不存在。' : null),
      };
    }
  }

  return {
    browser: browserKey,
    registered: false,
    registryKey: null,
    viaChromeFallback: false,
    manifestPath: null,
    valid: false,
    executablePath: null,
    executableExists: false,
    isAppExecutionAlias: false,
    executableSha256: null,
    allowedOrigins: [],
    error: `未在注册表找到 ${NATIVE_HOST_NAME}（${browserKey}）。`,
  };
}

async function readProfileExtensions(userDataDir) {
  const profileDirs = new Set();
  const profileNames = new Map();

  try {
    const localState = JSON.parse(await readFile(join(userDataDir, 'Local State'), 'utf8'));
    const infoCache = localState?.profile?.info_cache;
    if (infoCache && typeof infoCache === 'object') {
      for (const [id, info] of Object.entries(infoCache)) {
        profileDirs.add(id);
        profileNames.set(id, info?.name || id);
      }
    }
  } catch {}

  if (profileDirs.size === 0) {
    try {
      const entries = await readdir(userDataDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/.test(entry.name))) {
          profileDirs.add(entry.name);
        }
      }
    } catch {}
  }

  const found = [];
  for (const profileId of profileDirs) {
    const profilePath = join(userDataDir, profileId);
    const settingsById = new Map();

    for (const prefFile of ['Secure Preferences', 'Preferences']) {
      try {
        const parsed = JSON.parse(await readFile(join(profilePath, prefFile), 'utf8'));
        const settings = parsed?.extensions?.settings;
        if (settings && typeof settings === 'object') {
          for (const [extId, extMeta] of Object.entries(settings)) {
            if (KNOWN_EXTENSION_MAP.has(extId) && !settingsById.has(extId)) {
              settingsById.set(extId, extMeta);
            }
          }
        }
      } catch {}
    }

    for (const ext of KNOWN_EXTENSIONS) {
      const extDir = join(profilePath, 'Extensions', ext.id);
      const dirExists = await isDirectory(extDir);
      const meta = settingsById.get(ext.id);
      if (!dirExists && !meta) continue;

      let diskVersion = null;
      if (dirExists) {
        try {
          const versions = (await readdir(extDir, { withFileTypes: true }))
            .filter(e => e.isDirectory())
            .map(e => e.name)
            .sort()
            .reverse();
          diskVersion = versions[0] || null;
        } catch {}
      }

      let enabled = null;
      if (meta && typeof meta === 'object') {
        const hasDisableReasons = (Array.isArray(meta.disable_reasons) && meta.disable_reasons.length > 0)
          || (typeof meta.disable_reasons === 'number' && meta.disable_reasons > 0);
        if (meta.state === 0 || hasDisableReasons) {
          enabled = false;
        } else if (meta.state === 1 || meta.state === undefined) {
          enabled = true;
        }
      }
      found.push({
        id: ext.id,
        label: ext.label,
        channel: ext.channel,
        profileId,
        profileName: profileNames.get(profileId) || profileId,
        version: meta?.manifest?.version || diskVersion || 'unknown',
        enabled,
        hasExtensionFiles: dirExists,
      });
    }
  }

  return found;
}

async function inspectBrowserCandidate({
  key,
  displayName,
  userDataDir,
  regSubPath,
  queryReg,
}) {
  const installed = await isDirectory(userDataDir);
  const [nativeHost, extensions] = await Promise.all([
    inspectNativeHostForBrowser(key, regSubPath, queryReg),
    installed ? readProfileExtensions(userDataDir) : Promise.resolve([]),
  ]);

  const enabledExtensions = extensions.filter(ext => ext.enabled !== false);
  const ready = installed && nativeHost.valid && enabledExtensions.length > 0;

  let diagnostic;
  if (!installed) {
    diagnostic = `未检测到 ${displayName} 用户数据目录（${userDataDir}）。`;
  } else if (!nativeHost.valid) {
    diagnostic = `${displayName} 的原生消息宿主 ${NATIVE_HOST_NAME} 未就绪：${nativeHost.error}`;
  } else if (extensions.length === 0) {
    diagnostic = `${displayName} 已安装，但缺少 ChatGPT 浏览器扩展（未找到稳定版/Edge 商店/Beta 扩展）。请在该浏览器安装并启用 ChatGPT 扩展，插件不会自动静默切换到其他浏览器。`;
  } else if (enabledExtensions.length === 0) {
    diagnostic = `${displayName} 已安装 ChatGPT 扩展，但当前处于禁用状态，请在浏览器扩展页启用后再重试。`;
  } else {
    diagnostic = `${displayName} 前置条件就绪（已启用 ${enabledExtensions[0].label} ${enabledExtensions[0].version}，原生消息宿主有效）。注意：需连接后才能确认实时扩展通信。`;
  }

  return {
    key,
    displayName,
    installed,
    userDataDir,
    nativeHost,
    extensions,
    ready,
    diagnostic,
  };
}

export async function listActiveBrowserPipes({ platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  try {
    const entries = await readdir('\\\\.\\pipe\\');
    return entries
      .filter(name => name.startsWith('codex-browser-use'))
      .map(name => `\\\\.\\pipe\\${name}`)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Full read-only environment inspection for `codex_browser_status` and `doctor`.
 * Never connects to real browsers or reads any open tabs.
 */
export async function inspectEnvironment(options = {}) {
  const localAppData = options.localAppData || process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const userProfile = options.userProfile || process.env.USERPROFILE || homedir();
  const queryReg = options.queryReg || queryRegistryDefaultValue;

  let runtime = null;
  let runtimeError = null;
  try {
    runtime = await discoverBrowserRuntime(options);
  } catch (error) {
    runtimeError = error.message;
  }

  const [pluginCache, edge, chrome, activePipes] = await Promise.all([
    discoverCodexPluginCache({ userProfile }),
    inspectBrowserCandidate({
      key: 'edge',
      displayName: 'Microsoft Edge',
      userDataDir: join(localAppData, 'Microsoft', 'Edge', 'User Data'),
      // Edge on Windows falls back to Google Chrome's NativeMessagingHosts registry key.
      regSubPath: [
        'Software\\Microsoft\\Edge\\NativeMessagingHosts',
        'Software\\Google\\Chrome\\NativeMessagingHosts',
      ],
      queryReg,
    }),
    inspectBrowserCandidate({
      key: 'chrome',
      displayName: 'Google Chrome',
      userDataDir: join(localAppData, 'Google', 'Chrome', 'User Data'),
      regSubPath: 'Software\\Google\\Chrome\\NativeMessagingHosts',
      queryReg,
    }),
    listActiveBrowserPipes(options),
  ]);

  const codexAppVersion = pluginCache.latestVersion || runtime?.codexAppVersion || '26.1120.50957';
  const readyBrowsers = [edge, chrome].filter(b => b.ready).map(b => b.key);

  return {
    platform: options.platform || process.platform,
    runtimeFound: Boolean(runtime),
    runtimeError,
    runtime,
    codexAppVersion,
    pluginCache,
    browsers: { edge, chrome },
    readyBrowsers,
    activeExtensionPipes: activePipes,
    liveBrowserVerified: false,
    note: readyBrowsers.length > 0
      ? `本地运行时与 ${readyBrowsers.join(', ')} 扩展前置条件已检查，但尚未连接实时浏览器或读取任何标签页；请调用 codex_browser_setup 并经用户授权后验证实时 backend。`
      : '尚未检测到已安装并启用 ChatGPT 扩展的外部浏览器，或运行时未就绪；请先核对 browsers.edge / browsers.chrome 诊断信息。',
  };
}
