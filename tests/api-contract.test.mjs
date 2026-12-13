import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(check, timeout = 15000) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw lastError || new Error('等待超时');
}

function rawRequest(port, requestPath, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method: 'GET',
      headers: { Host: hostHeader },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('服务在无设备时可启动，并返回明确的输入/连接错误', async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      ANDROID_SERIAL: '',
      ADB_PATH: process.execPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    child.kill();
  });

  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    const response = await fetch(`${base}/`);
    return response.status === 200;
  });

  await t.test('无设备时首页可打开，健康检查返回 503', async () => {
    const health = await fetch(`${base}/api/health`, {
      headers: { 'X-Requested-With': 'adbfm' },
    });
    assert.equal(health.status, 503);
  });

  await t.test('非法 JSON 和非法顶层类型返回 400', async () => {
    const invalidJson = await fetch(`${base}/api/mkdir`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'adbfm',
      },
      body: '{bad json',
    });
    assert.equal(invalidJson.status, 400);
    assert.equal((await invalidJson.json()).error, '请求内容不是合法 JSON');

    for (const body of ['null', '[]', '"x"', '123', 'true']) {
      const response = await fetch(`${base}/api/mkdir`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'adbfm',
        },
        body,
      });
      assert.equal(response.status, 400, `顶层类型 ${body} 应返回 400`);
      assert.equal((await response.json()).error, '请求内容必须是 JSON 对象');
    }
  });

  await t.test('下载状态接口无需设备即可查询', async () => {
    const response = await fetch(`${base}/api/download/status`, {
      headers: { 'X-Requested-With': 'adbfm' },
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.active, 0);
    assert.ok(body.max >= 1);
    assert.equal(body.completed, 0);
    assert.equal(body.task, null);

    const invalidTask = await fetch(`${base}/api/download/status?task=bad!`, {
      headers: { 'X-Requested-With': 'adbfm' },
    });
    assert.equal(invalidTask.status, 400);
  });

  await t.test('下载前置检查失败时仍登记任务终态', async () => {
    const taskId = `r5-preflight-${Date.now()}`;
    const download = await fetch(`${base}/api/download?task=${encodeURIComponent(taskId)}&path=${encodeURIComponent('/sdcard/missing-r5.txt')}`, {
      headers: { 'X-Requested-With': 'adbfm' },
    });
    assert.equal(download.status, 503);

    const status = await fetch(`${base}/api/download/status?task=${encodeURIComponent(taskId)}`, {
      headers: { 'X-Requested-With': 'adbfm' },
    });
    assert.equal(status.status, 200);
    const body = await status.json();
    assert.equal(body.task?.state, 'failed');
    assert.match(body.task?.error, /设备/);
  });

  await t.test('非本机 Host 返回 403', async () => {
    const untrustedHost = await rawRequest(port, '/api/health', 'evil.example');
    assert.equal(untrustedHost.status, 403);
  });

  await t.test('设备操作接口在无设备时返回 503', async () => {
    const list = await fetch(`${base}/api/list?path=${encodeURIComponent('/sdcard')}`, {
      headers: { 'X-Requested-With': 'adbfm' },
    });
    assert.equal(list.status, 503);
  });
});
