#!/usr/bin/env node
import { BrowserSessionManager } from '../src/client.mjs';
import { inspectEnvironment } from '../src/runtime.mjs';

const args = process.argv.slice(2);
const command = args[0] || 'doctor';

if (command !== 'doctor') {
  console.error('用法：dsh-codex-browser-use doctor [--no-probe] [--dir <@oai/browser-desktop 路径>]');
  process.exitCode = 2;
} else {
  const skipProbe = args.includes('--no-probe');
  const dirFlagIndex = args.indexOf('--dir');
  const browserDesktopDir = dirFlagIndex >= 0 ? args[dirFlagIndex + 1] : undefined;

  const envReport = await inspectEnvironment({ browserDesktopDir });
  let directEmbedProbe = null;

  if (!skipProbe && envReport.runtimeFound) {
    // P1A empty-backend self-check: verifies direct embedding + Ed25519 Browser Access
    // broker + NodeReplAdapter without touching any live Edge/Chrome tabs.
    const manager = new BrowserSessionManager({
      browserDesktopDir,
      availableBackends: '',
      persistState: false,
      timeoutMs: 25_000,
    });
    try {
      const setup = await manager.call('doctor-probe', 'setup', { include_docs: false }, {
        turnId: 'doctor-turn-1',
        grantAccess: true,
      });
      const statusBeforeStop = manager.getSessionStatus('doctor-probe');
      await manager.endTurn('doctor-probe', 'doctor-turn-1');
      await manager.stopSession('doctor-probe', 'doctor probe complete');
      directEmbedProbe = {
        ok: Boolean(setup.initialized),
        availableBackends: setup.available_backends,
        browsers: setup.browsers,
        brokerStats: statusBeforeStop.brokerStats,
        note: '已完成空 backend 直接嵌入探针与 Ed25519 Browser Access 签名验证；未连接或读取任何真实浏览器标签页。',
      };
    } catch (error) {
      directEmbedProbe = {
        ok: false,
        stage: error.stage || null,
        error: error.message,
      };
      process.exitCode = 1;
    } finally {
      await manager.dispose();
    }
  } else if (!envReport.runtimeFound) {
    process.exitCode = 1;
  }

  console.log(JSON.stringify({
    ...envReport,
    directEmbedProbe,
  }, null, 2));
}
