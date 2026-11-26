import { readdir, readFile, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

for (const directory of ['src', 'bin', 'scripts', 'test']) {
  const root = new URL(`../${directory}/`, import.meta.url);
  let entries = [];
  try {
    entries = await readdir(root);
  } catch (error) {
    if (error.code === 'ENOENT') continue;
    throw error;
  }
  for (const name of entries) {
    if (name.endsWith('.mjs')) {
      execFileSync(process.execPath, ['--check', fileURLToPath(new URL(name, root))], {
        windowsHide: true,
        stdio: 'inherit',
      });
    }
  }
}

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
if (!manifest.dsh?.bundle?.patch) {
  throw new Error('package.json 缺少 dsh.bundle.patch 声明。');
}
if (!manifest.exports?.['./locale/*.json'] || !manifest.exports?.['./icon']) {
  throw new Error('package.json exports 必须导出 ./locale/*.json 和 ./icon。');
}
for (const localeFile of ['locale/en.json', 'locale/zh.json']) {
  const locale = JSON.parse(await readFile(new URL(`../${localeFile}`, import.meta.url), 'utf8'));
  if (!locale?.meta?.title || !locale?.meta?.description) {
    throw new Error(`${localeFile} 缺少 meta.title 或 meta.description。`);
  }
}
const iconPath = new URL('../icon.svg', import.meta.url);
const iconStats = await stat(iconPath);
if (iconStats.size === 0 || iconStats.size > 256 * 1024) {
  throw new Error(`icon.svg 大小超出限制：${iconStats.size} bytes。`);
}
const iconText = await readFile(iconPath, 'utf8');
if (!iconText.includes('<svg') || /<(script|style|foreignObject|image|text)\b/i.test(iconText)) {
  throw new Error('icon.svg 包含不允许的标签或不是有效的自包含 SVG。');
}

console.log('JavaScript 语法与插件元数据检查通过。');
