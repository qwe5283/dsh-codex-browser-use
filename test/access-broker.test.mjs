import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  BrowserAccessBroker,
  BROWSER_ACCESS_METHOD,
  verifyBrowserAccessResponse,
} from '../src/access-broker.mjs';
import { FrameDecoder, encodeFrame } from '../src/frame-codec.mjs';

async function sendRpc(pipePath, message, { splitBytes = null } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipePath);
    const decoder = new FrameDecoder();
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('RPC test client timed out'));
    }, 5000);

    socket.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });

    socket.once('connect', () => {
      const frame = encodeFrame(message);
      if (splitBytes && splitBytes > 0) {
        for (let offset = 0; offset < frame.length; offset += splitBytes) {
          socket.write(frame.subarray(offset, offset + splitBytes));
        }
      } else {
        socket.write(frame);
      }
    });

    socket.on('data', chunk => {
      try {
        const responses = decoder.push(chunk);
        if (responses.length > 0) {
          clearTimeout(timer);
          socket.end();
          resolve(responses[0]);
        }
      } catch (error) {
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      }
    });
  });
}

test('BrowserAccessBroker is default-deny without an explicit turn grant', async t => {
  const broker = new BrowserAccessBroker();
  await broker.start();
  t.after(() => broker.close());

  const params = {
    executorId: broker.executorId,
    sessionId: 'sess-default-deny',
    turnId: 'turn-1',
    nonce: randomBytes(32).toString('hex'),
  };

  const res = await sendRpc(broker.pipePath, {
    jsonrpc: '2.0',
    id: 1,
    method: BROWSER_ACCESS_METHOD,
    params,
  });

  assert.equal(res.result, undefined);
  assert.equal(res.error?.code, -32001);
  assert.match(res.error?.message, /no active DSH authorization grant/i);
  assert.equal(broker.stats.approvedCount, 0);
  assert.equal(broker.stats.deniedCount, 1);
});

test('BrowserAccessBroker signs exact request + nonce and verifies with matching Ed25519 key only', async t => {
  const broker = new BrowserAccessBroker();
  await broker.start();
  t.after(() => broker.close());

  broker.grantTurn({ sessionId: 'sess-1', turnId: 'turn-1' });
  const params = {
    executorId: broker.executorId,
    sessionId: 'sess-1',
    turnId: 'turn-1',
    nonce: randomBytes(32).toString('hex'),
  };

  // Also test chunked writes over the live named pipe.
  const res = await sendRpc(broker.pipePath, {
    jsonrpc: '2.0',
    id: 7,
    method: BROWSER_ACCESS_METHOD,
    params,
  }, { splitBytes: 5 });

  assert.equal(res.id, 7);
  assert.equal(res.error, undefined);
  assert.equal(verifyBrowserAccessResponse(broker.verifyingIdentity, params, res.result).ok, true);

  // Tampered nonce must fail verification.
  const tampered = { ...params, nonce: randomBytes(32).toString('hex') };
  assert.equal(verifyBrowserAccessResponse(broker.verifyingIdentity, tampered, res.result).ok, false);

  // Wrong public key must fail verification.
  const wrongPub = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  assert.equal(verifyBrowserAccessResponse(wrongPub, params, res.result).ok, false);
});

test('BrowserAccessBroker enforces session/turn isolation, executorId, revocation, and rejects IAB', async t => {
  const broker = new BrowserAccessBroker();
  await broker.start();
  t.after(() => broker.close());

  const revoke = broker.grantTurn({ sessionId: 'sess-A', turnId: 'turn-1' });

  // Different session must be denied.
  const otherSession = await sendRpc(broker.pipePath, {
    jsonrpc: '2.0',
    id: 1,
    method: BROWSER_ACCESS_METHOD,
    params: {
      executorId: broker.executorId,
      sessionId: 'sess-B',
      turnId: 'turn-1',
      nonce: randomBytes(32).toString('hex'),
    },
  });
  assert.equal(otherSession.error?.code, -32001);

  // Wrong executorId must be denied.
  const wrongExec = await sendRpc(broker.pipePath, {
    jsonrpc: '2.0',
    id: 2,
    method: BROWSER_ACCESS_METHOD,
    params: {
      executorId: 'wrong-executor',
      sessionId: 'sess-A',
      turnId: 'turn-1',
      nonce: randomBytes(32).toString('hex'),
    },
  });
  assert.equal(wrongExec.error?.code, -32001);

  // Stage 1 must reject prepareIab: true even with an active grant.
  const iabRes = await sendRpc(broker.pipePath, {
    jsonrpc: '2.0',
    id: 3,
    method: BROWSER_ACCESS_METHOD,
    params: {
      executorId: broker.executorId,
      sessionId: 'sess-A',
      turnId: 'turn-1',
      nonce: randomBytes(32).toString('hex'),
      prepareIab: true,
    },
  });
  assert.equal(iabRes.error?.code, -32001);
  assert.match(iabRes.error?.message, /IAB/i);

  // After revoking turn grant, requests must be denied.
  revoke();
  const afterRevoke = await sendRpc(broker.pipePath, {
    jsonrpc: '2.0',
    id: 4,
    method: BROWSER_ACCESS_METHOD,
    params: {
      executorId: broker.executorId,
      sessionId: 'sess-A',
      turnId: 'turn-1',
      nonce: randomBytes(32).toString('hex'),
    },
  });
  assert.equal(afterRevoke.error?.code, -32001);
});

test('BrowserAccessBroker authorizer denial and timeout fail closed', async t => {
  let decision = 'deny';
  const broker = new BrowserAccessBroker({
    requireGrant: true,
    requestTimeoutMs: 60,
    authorizer: async () => {
      if (decision === 'timeout') {
        await new Promise(resolve => setTimeout(resolve, 250));
        return true;
      }
      if (decision === 'throw') throw new Error('authorizer exploded');
      return decision === 'allow';
    },
  });
  await broker.start();
  t.after(() => broker.close());

  broker.grantTurn({ sessionId: 'sess-1', turnId: 'turn-1' });
  const makeReq = id => ({
    jsonrpc: '2.0',
    id,
    method: BROWSER_ACCESS_METHOD,
    params: {
      executorId: broker.executorId,
      sessionId: 'sess-1',
      turnId: 'turn-1',
      nonce: randomBytes(32).toString('hex'),
    },
  });

  const denied = await sendRpc(broker.pipePath, makeReq(1));
  assert.equal(denied.error?.code, -32001);

  decision = 'timeout';
  const timedOut = await sendRpc(broker.pipePath, makeReq(2));
  assert.equal(timedOut.error?.code, -32001);
  assert.match(timedOut.error?.message, /timed out/i);

  decision = 'throw';
  const threw = await sendRpc(broker.pipePath, makeReq(3));
  assert.equal(threw.error?.code, -32001);

  decision = 'allow';
  const req4 = makeReq(4);
  const allowed = await sendRpc(broker.pipePath, req4);
  assert.equal(verifyBrowserAccessResponse(broker.verifyingIdentity, req4.params, allowed.result).ok, true);
});

test('BrowserAccessBroker.close destroys active client sockets cleanly without EBUSY', async () => {
  const broker = new BrowserAccessBroker();
  await broker.start();

  const activeClient = await new Promise((resolve, reject) => {
    const s = net.createConnection(broker.pipePath);
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
  activeClient.on('error', () => {});

  const closedPromise = new Promise(resolve => activeClient.once('close', resolve));
  await broker.close();
  await closedPromise;
  assert.equal(broker.sockets.size, 0);
  assert.equal(broker.closed, true);
});
