import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(projectRoot, 'public', 'index.html'), 'utf8');
const serverSource = fs.readFileSync(path.join(projectRoot, 'server.js'), 'utf8');

function extractFunction(source, name) {
  const asyncNeedle = `async function ${name}(`;
  const needle = `function ${name}(`;
  const start = source.includes(asyncNeedle) ? source.indexOf(asyncNeedle) : source.indexOf(needle);
  if (start < 0) throw new Error(`找不到函数 ${name}`);
  const closeParen = source.indexOf(')', start);
  const open = source.indexOf('{', closeParen);
  let depth = 0;
  let mode = 'code';
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (mode === 'code') {
      if (ch === "'") mode = 'single';
      else if (ch === '"') mode = 'double';
      else if (ch === '`') mode = 'template';
      else if (ch === '/' && next === '/') { mode = 'line'; i += 1; }
      else if (ch === '/' && next === '*') { mode = 'block'; i += 1; }
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    } else if (mode === 'single' || mode === 'double' || mode === 'template') {
      if (ch === '\\') i += 1;
      else if ((mode === 'single' && ch === "'") || (mode === 'double' && ch === '"') || (mode === 'template' && ch === '`')) mode = 'code';
    } else if (mode === 'line') {
      if (ch === '\n') mode = 'code';
    } else if (mode === 'block') {
      if (ch === '*' && next === '/') { mode = 'code'; i += 1; }
    }
  }
  throw new Error(`函数 ${name} 未闭合`);
}

function loadFunctions(source, names, context) {
  vm.createContext(context);
  const code = names.map((name) => extractFunction(source, name)).join('\n');
  vm.runInContext(`${code}\nglobalThis.__functions = { ${names.join(', ')} };`, context);
  return context.__functions;
}

class TestHttpError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function uploadContext({ runAdb, statPath }) {
  return {
    console,
    path,
    fsp: {
      mkdtemp: async () => 'C:\\temp\\r5-upload',
      rm: async () => {},
    },
    os: { tmpdir: () => 'C:\\temp' },
    MAX_UPLOAD_BYTES: 1024 * 1024,
    MAX_UPLOAD_CONCURRENCY: 2,
    activeUploads: 0,
    uploadTempBytes: 0,
    Transform: class {},
    pipeline: async () => {},
    fs: { createWriteStream: () => ({}) },
    HttpError: TestHttpError,
    ensureDevice: async () => 'FAKE',
    normalizePath: (value) => value,
    validateName: (value) => value,
    findConflicts: async () => [],
    runAdb,
    statPath,
    removeTempDir: async () => true,
    formatByteLimit: () => '1 MB',
  };
}

test('上传 push 被拒绝或返回非零时标记结果未确认', async () => {
  const rejected = loadFunctions(serverSource, ['uploadRequest'], uploadContext({
    runAdb: async () => { throw new Error('ADB 命令超时（600 秒）'); },
    statPath: async () => ({ kind: 'file' }),
  }));
  await assert.rejects(
    rejected.uploadRequest({ headers: { 'content-length': '1' } }, '/sdcard', 'x.txt', false),
    (error) => error.status === 502 && error.details?.uncertain === true,
  );

  const failed = loadFunctions(serverSource, ['uploadRequest'], uploadContext({
    runAdb: async () => ({ code: 1, stderr: 'push failed' }),
    statPath: async () => ({ kind: 'file' }),
  }));
  await assert.rejects(
    failed.uploadRequest({ headers: { 'content-length': '1' } }, '/sdcard', 'x.txt', false),
    (error) => error.status === 502 && error.details?.uncertain === true,
  );
});

test('上传网络异常按结果未确认处理，并根据真实刷新结果提示', async () => {
  function makeContext({ refreshResult, network = false }) {
    const context = {
      console,
      URLSearchParams,
      state: { path: '/sdcard' },
      navigationSeq: 1,
      beginLoadingTask: () => 'upload-task',
      endLoadingTask: () => {},
      $: (id) => {
        if (id === 'loading') return { lastElementChild: { textContent: '' } };
        if (id === 'fileInput') return { value: '' };
        return { value: '', textContent: '' };
      },
      window: { confirm: () => false },
      refreshList: async () => refreshResult,
      toast: (...args) => context.toasts.push(args),
      toasts: [],
      api: async () => {
        if (network) {
          const error = new Error('Failed to fetch');
          error.network = true;
          throw error;
        }
        const error = new Error('上传已发送，但无法确认结果');
        error.status = 502;
        error.data = { uncertain: true };
        throw error;
      },
    };
    return context;
  }

  const failedContext = makeContext({
    refreshResult: { ok: false, stale: false },
  });
  await loadFunctions(html, ['uploadFiles'], failedContext).uploadFiles([{ name: 'first.txt' }]);
  assert.match(failedContext.toasts.at(-1)[0], /请刷新当前目录/);
  assert.doesNotMatch(failedContext.toasts.at(-1)[0], /已刷新当前目录/);

  const staleContext = makeContext({
    refreshResult: { ok: false, stale: true },
  });
  await loadFunctions(html, ['uploadFiles'], staleContext).uploadFiles([{ name: 'first.txt' }]);
  assert.match(staleContext.toasts.at(-1)[0], /请刷新当前目录/);

  const successfulContext = makeContext({
    refreshResult: { ok: true, stale: false },
  });
  await loadFunctions(html, ['uploadFiles'], successfulContext).uploadFiles([{ name: 'first.txt' }]);
  assert.match(successfulContext.toasts.at(-1)[0], /已刷新当前目录/);

  const networkContext = makeContext({
    refreshResult: { ok: false, stale: false },
    network: true,
  });
  await loadFunctions(html, ['uploadFiles'], networkContext).uploadFiles([{ name: 'first.txt' }]);
  assert.match(networkContext.toasts.at(-1)[0], /结果未确认 1 个/);
  assert.match(networkContext.toasts.at(-1)[0], /请刷新当前目录/);
});

test('搜索状态缺失、空或非法时保守标记不完整', () => {
  const functions = loadFunctions(serverSource, ['splitStatusBuffer', 'parseSearchOutput'], {
    Buffer,
    SEARCH_FETCH_RESULTS: 501,
    SEARCH_MAX_RESULTS: 500,
    SEARCH_MAX_BYTES: 4_000_000,
  });
  const cases = [
    ['missing', Buffer.from('a.txt\0'), null, true],
    ['empty', Buffer.from('a.txt\0\0ADBFM_FIND_STATUS=\0'), null, true],
    ['invalid', Buffer.from('a.txt\0\0ADBFM_FIND_STATUS=x\0'), null, true],
    ['unterminated', Buffer.from('a.txt\0\0ADBFM_FIND_STATUS=0'), null, true],
    ['normal', Buffer.from('a.txt\0\0ADBFM_FIND_STATUS=0\0'), 0, false],
    ['failed', Buffer.from('a.txt\0\0ADBFM_FIND_STATUS=1\0'), 1, true],
  ];
  for (const [label, buffer, findCode, incomplete] of cases) {
    const parsed = functions.parseSearchOutput(buffer);
    assert.equal(parsed.findCode, findCode, label);
    assert.equal(parsed.incomplete, incomplete, label);
    assert.deepEqual(Array.from(parsed.names), ['a.txt'], label);
  }
});

test('状态请求具备有界等待，网络失败标记为未确认来源', async () => {
  const neverRespond = loadFunctions(html, ['api'], {
    Headers,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: (url, options) => new Promise((resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });
  await assert.rejects(
    neverRespond.api('/api/download/status', { timeout: 20 }),
    (error) => error.timeout === true && error.network === true,
  );

  const network = loadFunctions(html, ['api'], {
    Headers,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async () => { throw new TypeError('Failed to fetch'); },
  });
  await assert.rejects(
    network.api('/api/download/status'),
    (error) => error.network === true,
  );
});

test('下载等待超时提示结果未确认', async () => {
  const functions = loadFunctions(html, ['waitForDownloadCompletion'], {
    DOWNLOAD_WAIT_TIMEOUT: 0,
    DOWNLOAD_START_TIMEOUT: 20000,
    DOWNLOAD_STATUS_TIMEOUT: 5000,
    wait: async () => {},
    api: async () => ({ task: { state: 'running' } }),
  });
  const result = await functions.waitForDownloadCompletion('task');
  assert.equal(result.state, 'timeout');
  assert.match(result.error, /结果未确认/);
});
