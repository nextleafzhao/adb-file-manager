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

test('runExecOutWithStatus 保留原始 stdoutBuffer，按字节而非解码后长度计算', async () => {
  const raw = Buffer.concat([Buffer.from([0xff]), Buffer.from('\0ADBFM_STATUS=0\0')]);
  const functions = loadFunctions(serverSource, ['splitStatusBuffer', 'runExecOutWithStatus'], {
    Buffer,
    console,
    runExecOut: async () => ({
      code: 0,
      stdout: raw.toString('utf8'),
      stdoutBuffer: raw,
      stderr: '',
    }),
  });
  const result = await functions.runExecOutWithStatus('ignored');
  assert.equal(result.code, 0);
  assert.ok(Buffer.isBuffer(result.stdoutBuffer));
  assert.equal(result.stdoutBuffer.length, 1);
  assert.equal(result.stdoutBuffer[0], 0xff);
});

test('parseSearchOutput 区分截断与 find 遍历失败', () => {
  const functions = loadFunctions(serverSource, ['splitStatusBuffer', 'parseSearchOutput'], {
    Buffer,
    SEARCH_FETCH_RESULTS: 501,
    SEARCH_MAX_RESULTS: 500,
    SEARCH_MAX_BYTES: 4_000_000,
  });

  const normalError = functions.parseSearchOutput(Buffer.concat([
    Buffer.from('a.txt\0'),
    Buffer.from('\0ADBFM_FIND_STATUS=1\0'),
    Buffer.from('\0ADBFM_FIND_ERROR=1\0'),
  ]));
  assert.deepEqual(Array.from(normalError.names), ['a.txt']);
  assert.equal(normalError.truncated, false);
  assert.equal(normalError.incomplete, true);

  const truncatedWithError = functions.parseSearchOutput(Buffer.concat([
    Buffer.alloc(4_000_000, 97),
    Buffer.from('\0ADBFM_FIND_STATUS=0\0'),
    Buffer.from('\0ADBFM_FIND_ERROR=1\0'),
  ]));
  assert.equal(truncatedWithError.truncated, true);
  assert.equal(truncatedWithError.incomplete, true);

  const truncatedOnly = functions.parseSearchOutput(Buffer.concat([
    Buffer.alloc(4_000_000, 97),
    Buffer.from('\0ADBFM_FIND_STATUS=141\0'),
  ]));
  assert.equal(truncatedOnly.truncated, true);
  assert.equal(truncatedOnly.incomplete, false);
});

test('前端下载完成判断绑定任务状态，不被全局 completed 干扰', async () => {
  let calls = 0;
  const functions = loadFunctions(html, ['waitForDownloadCompletion'], {
    DOWNLOAD_WAIT_TIMEOUT: 1000,
    DOWNLOAD_START_TIMEOUT: 20,
    DOWNLOAD_STATUS_TIMEOUT: 5000,
    wait: async () => {},
    api: async () => {
      calls += 1;
      return calls === 1
        ? { active: 1, completed: 8, task: { id: 't', state: 'running' } }
        : { active: 0, completed: 9, task: { id: 't', state: 'completed' } };
    },
  });
  const result = await functions.waitForDownloadCompletion('t');
  assert.equal(result.ok, true);
  assert.equal(result.state, 'completed');
  assert.equal(calls, 2);

  const failedFunctions = loadFunctions(html, ['waitForDownloadCompletion'], {
    DOWNLOAD_WAIT_TIMEOUT: 1000,
    DOWNLOAD_START_TIMEOUT: 20,
    DOWNLOAD_STATUS_TIMEOUT: 5000,
    wait: async () => {},
    api: async () => ({ active: 0, completed: 8, task: { id: 't', state: 'failed', error: 'HTTP 416' } }),
  });
  const failed = await failedFunctions.waitForDownloadCompletion('t');
  assert.equal(failed.ok, false);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error, 'HTTP 416');
});

test('批量下载把等待名额超时计入未执行，并阻止重复批次', async () => {
  const files = [
    { kind: 'file', path: '/a', name: 'a' },
    { kind: 'file', path: '/b', name: 'b' },
    { kind: 'file', path: '/c', name: 'c' },
  ];
  const toasts = [];
  const slotTimeout = loadFunctions(html, ['downloadSelected'], {
    downloadBatchRunning: false,
    selectedEntries: () => files,
    waitForDownloadSlot: async () => null,
    createDownloadTaskId: () => 'task',
    downloadEntry: () => {},
    waitForDownloadCompletion: async () => ({ ok: true }),
    toast: (...args) => toasts.push(args),
  });
  await slotTimeout.downloadSelected();
  assert.match(toasts.at(-1)[0], /未执行 3 个/);

  let releaseSlot;
  let downloads = 0;
  const concurrent = loadFunctions(html, ['downloadSelected'], {
    downloadBatchRunning: false,
    selectedEntries: () => [files[0]],
    waitForDownloadSlot: () => new Promise((resolve) => { releaseSlot = resolve; }),
    createDownloadTaskId: () => 'task',
    downloadEntry: () => { downloads += 1; },
    waitForDownloadCompletion: async () => ({ ok: true }),
    toast: (...args) => toasts.push(args),
  });
  const first = concurrent.downloadSelected();
  await Promise.resolve();
  await concurrent.downloadSelected();
  assert.equal(downloads, 0);
  releaseSlot({ completed: 0 });
  await first;
  assert.equal(downloads, 1);
  assert.match(toasts.at(-1)[0], /已完成传输 1 个文件/);
});

test('搜索失败保留最后一次成功的关键词、输入框和列表', async () => {
  const input = { value: 'old' };
  let fail = false;
  const toasts = [];
  const searchContext = {
    requestSeq: 0,
    state: {
      path: '/sdcard',
      query: '',
      entries: [],
      selected: new Set(),
    },
    $: () => input,
    beginLoadingTask: () => 'search-task',
    endLoadingTask: () => {},
    toast: (...args) => toasts.push(args),
    syncActivePath: () => {},
    render: () => {},
    loadDir: async () => ({ ok: true, stale: false }),
    api: async () => {
      if (fail) {
        const error = new Error('搜索接口失败');
        error.status = 500;
        throw error;
      }
      return { entries: [{ path: '/old/q' }] };
    },
  };
  const functions = loadFunctions(html, ['runSearch'], searchContext);
  await functions.runSearch();
  assert.equal(searchContext.state.query, 'old');
  fail = true;
  input.value = 'new';
  await functions.runSearch();
  assert.equal(searchContext.state.query, 'old');
  assert.deepEqual(Array.from(searchContext.state.entries, (entry) => entry.path), ['/old/q']);
  assert.equal(input.value, 'old');
});

test('清空搜索的目录请求失败时恢复旧关键词', async () => {
  const input = { value: '' };
  const context = {
    state: { path: '/sdcard', query: 'old', history: ['/sdcard'], historyIndex: 0, selected: new Set() },
    fetchDir: async () => ({ ok: false, stale: false, error: new Error('读取失败') }),
    $: () => input,
    toast: () => {},
    syncActivePath: () => {},
    render: () => {},
  };
  const functions = loadFunctions(html, ['loadDir'], context);
  await functions.loadDir({ clearQuery: true, restoreInput: 'old' });
  assert.equal(input.value, 'old');
  assert.equal(context.state.query, 'old');
});

test('上传已 push 但属性查询失败时返回结果未确认', async () => {
  class TestHttpError extends Error {
    constructor(status, message, details = {}) {
      super(message);
      this.status = status;
      this.details = details;
    }
  }
  const context = {
    console,
    path,
    fsp: {
      mkdtemp: async () => 'C:\\temp\\upload-test',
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
    runAdb: async () => ({ code: 0, stderr: '' }),
    statPath: async () => { throw new Error('属性查询失败'); },
    removeTempDir: async () => true,
    formatByteLimit: () => '1 MB',
  };
  const functions = loadFunctions(serverSource, ['uploadRequest'], context);
  let error = null;
  try {
    await functions.uploadRequest({ headers: { 'content-length': '1' } }, '/sdcard', 'x.txt', false);
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.status, 502);
  assert.equal(error?.details?.uncertain, true);
  assert.equal(error?.details?.path, '/sdcard/x.txt');
});

test('上传结果未确认时刷新当前目录；导航已变化时只提示手动刷新', async () => {
  function makeContext() {
    const context = {
      console,
      URLSearchParams,
      state: { path: '/sdcard' },
      navigationSeq: 1,
      refreshCalls: 0,
      toasts: [],
      beginLoadingTask: () => 'upload-task',
      endLoadingTask: () => {},
      $: (id) => {
        if (id === 'loading') return { lastElementChild: { textContent: '' } };
        if (id === 'fileInput') return { value: '' };
        return { value: '', textContent: '' };
      },
      window: { confirm: () => false },
      refreshList: async () => { context.refreshCalls += 1; return { ok: true, stale: false }; },
      toast: (...args) => context.toasts.push(args),
      api: async () => {
        const error = new Error('上传已发送，但无法确认结果');
        error.status = 502;
        error.data = { uncertain: true };
        throw error;
      },
    };
    return context;
  }

  const refreshed = makeContext();
  await loadFunctions(html, ['uploadFiles'], refreshed).uploadFiles([{ name: 'first.txt' }]);
  assert.equal(refreshed.refreshCalls, 1);
  assert.match(refreshed.toasts.at(-1)[0], /结果未确认 1 个/);
  assert.match(refreshed.toasts.at(-1)[0], /已刷新当前目录/);

  const navigated = makeContext();
  navigated.api = async () => {
    navigated.navigationSeq = 2;
    const error = new Error('上传已发送，但无法确认结果');
    error.status = 502;
    error.data = { uncertain: true };
    throw error;
  };
  await loadFunctions(html, ['uploadFiles'], navigated).uploadFiles([{ name: 'first.txt' }]);
  assert.equal(navigated.refreshCalls, 0);
  assert.match(navigated.toasts.at(-1)[0], /请刷新当前目录/);
});
