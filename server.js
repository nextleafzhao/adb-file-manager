'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const STAT_FIELDS_FORMAT = '%F\t%s\t%Y\t%a';
const STAT_BATCH_SIZE = 50;
const STAT_RECORD_SCRIPT = "fmt=$1; shift; for f do if stat -c \"$fmt\" \"$f\"; then printf '\\0'; else printf 'ERR\\0'; fi; done";
const SEARCH_MAX_RESULTS = 500;
const SEARCH_FETCH_RESULTS = SEARCH_MAX_RESULTS + 1;
const SEARCH_MAX_BYTES = 4_000_000;
const MAX_JSON_BODY = 1024 * 1024;

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function formatByteLimit(bytes) {
  if (bytes >= 1024 * 1024) return `${Math.floor(bytes / 1024 / 1024)} MB`;
  if (bytes >= 1024) return `${Math.floor(bytes / 1024)} KB`;
  return `${bytes} B`;
}

const MAX_UPLOAD_BYTES = positiveNumber(process.env.MAX_UPLOAD_BYTES, 2 * 1024 * 1024 * 1024);
const MAX_UPLOAD_TEMP_BYTES = positiveNumber(process.env.MAX_UPLOAD_TEMP_BYTES, 4 * 1024 * 1024 * 1024);
const MAX_UPLOAD_CONCURRENCY = Math.max(1, Math.floor(positiveNumber(process.env.MAX_UPLOAD_CONCURRENCY, 2)));
const MAX_DOWNLOAD_CONCURRENCY = Math.max(1, Math.floor(positiveNumber(process.env.MAX_DOWNLOAD_CONCURRENCY, 2)));
let activeUploads = 0;
let uploadTempBytes = 0;
let activeDownloads = 0;
let completedDownloads = 0;
const DOWNLOAD_TASK_TTL_MS = 10 * 60 * 1000;
const DOWNLOAD_TASK_LIMIT = 200;
const downloadTasks = new Map();

function pruneDownloadTasks(now = Date.now()) {
  for (const [id, task] of downloadTasks) {
    if (task.state !== 'running' && now - task.updatedAt > DOWNLOAD_TASK_TTL_MS) {
      downloadTasks.delete(id);
    }
  }
  if (downloadTasks.size >= DOWNLOAD_TASK_LIMIT) {
    for (const [id, task] of downloadTasks) {
      if (task.state === 'running') continue;
      downloadTasks.delete(id);
      if (downloadTasks.size < DOWNLOAD_TASK_LIMIT) break;
    }
  }
}

function parseDownloadTaskId(value) {
  if (value === null || value === undefined || value === '') return null;
  const id = String(value);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
    throw new HttpError(400, '下载任务标识无效');
  }
  return id;
}

function setDownloadTaskState(task, state, patch = {}) {
  task.state = state;
  task.updatedAt = Date.now();
  Object.assign(task, patch);
}

function publicDownloadTask(task) {
  return {
    id: task.id,
    state: task.state,
    error: task.error || null,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    finishedAt: task.finishedAt || null,
  };
}

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.log',
  '.xml', '.yaml', '.yml', '.ini', '.cfg', '.conf', '.properties',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.html', '.htm',
  '.py', '.sh', '.bat', '.ps1', '.java', '.kt', '.kts', '.c', '.cc', '.cpp',
  '.h', '.hpp', '.rs', '.go', '.sql', '.gradle', '.tex', '.toml',
  '.lrc', '.srt', '.ass', '.ssa', '.vtt', '.m3u', '.m3u8', '.cue', '.nfo',
  '.diff', '.patch',
]);

class HttpError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

let ADB_PATH = process.env.ADB_PATH || '';
let SERIAL = process.env.ANDROID_SERIAL || '';
let deviceReady = null;

const QUICK_ROOTS = [
  { label: '内部存储', path: '/sdcard' },
  { label: '下载', path: '/sdcard/Download' },
  { label: '文档', path: '/sdcard/Documents' },
  { label: '图片', path: '/sdcard/Pictures' },
  { label: '相机', path: '/sdcard/DCIM' },
  { label: '视频', path: '/sdcard/Movies' },
  { label: '音乐', path: '/sdcard/Music' },
  { label: 'ADB 临时目录', path: '/data/local/tmp' },
];

function findAdb() {
  const candidates = [
    process.env.ADB_PATH,
    'adb',
    'adb.exe',
    'D:\\Android\\android-sdk\\platform-tools\\adb.exe',
    'C:\\Android\\android-sdk\\platform-tools\\adb.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    '/usr/bin/adb',
    '/usr/local/bin/adb',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate === 'adb' || candidate === 'adb.exe') continue;
    try {
      fs.accessSync(candidate, fs.constants.F_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  return 'adb';
}

ADB_PATH = findAdb();

function adbArgs(args) {
  return [...(SERIAL ? ['-s', SERIAL] : []), ...args];
}

function normalizeHostname(value) {
  return String(value || '').replace(/^\[|\]$/g, '').toLowerCase();
}

function isTrustedHost(req) {
  const hostHeader = req.headers.host;
  if (!hostHeader) return false;
  let hostname;
  try {
    hostname = normalizeHostname(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return false;
  }
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') return true;
  const configured = normalizeHostname(HOST);
  if (configured && configured !== '0.0.0.0' && configured !== '::') {
    return hostname === configured;
  }
  return false;
}

function requireTrustedRequest(req) {
  if (!isTrustedHost(req)) throw new HttpError(403, '请求来源不受信任');
  if (req.method === 'GET' || req.method === 'HEAD') return;
  if (req.headers['x-requested-with'] !== 'adbfm') {
    throw new HttpError(403, '请求来源不受信任');
  }
  if (req.method === 'POST') {
    const type = String(req.headers['content-type'] || '').toLowerCase();
    if (!type.startsWith('application/json')) {
      throw new HttpError(415, '请求格式必须是 JSON');
    }
  }
}

function runAdb(args, options = {}) {
  const timeout = options.timeout || 120000;
  const maxBuffer = options.maxBuffer || 32 * 1024 * 1024;

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('ADB 命令已取消'));
      return;
    }
    const hasInput = options.input !== undefined;
    const child = spawn(ADB_PATH, adbArgs(args), {
      windowsHide: true,
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    if (hasInput) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    }

    const stdout = [];
    const stderr = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`ADB 命令超时（${Math.round(timeout / 1000)} 秒）`));
    }, timeout);

    if (options.signal) {
      options.signal.addEventListener('abort', () => {
        if (settled) return;
        settled = true;
        child.kill();
        clearTimeout(timer);
        reject(new Error('ADB 命令已取消'));
      }, { once: true });
    }

    child.stdout.on('data', (chunk) => {
      stdoutSize += chunk.length;
      if (stdoutSize > maxBuffer) {
        if (!settled) {
          settled = true;
          child.kill();
          clearTimeout(timer);
          reject(new Error('ADB 输出超过安全上限'));
        }
        return;
      }
      stdout.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderrSize += chunk.length;
      if (stderrSize > maxBuffer) {
        if (!settled) {
          settled = true;
          child.kill();
          clearTimeout(timer);
          reject(new Error('ADB 错误输出超过安全上限'));
        }
        return;
      }
      stderr.push(chunk);
    });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法启动 ADB：${error.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdoutBuffer = Buffer.concat(stdout);
      resolve({
        code,
        stdout: stdoutBuffer.toString('utf8'),
        stdoutBuffer,
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

async function runShell(command, options) {
  return runAdb(['shell', command], options);
}

async function runExecOut(command, options) {
  return runAdb(['exec-out', command], options);
}

function splitStatusBuffer(buffer, markerText) {
  if (!buffer) return null;
  const marker = Buffer.from(markerText, 'utf8');
  const index = buffer.lastIndexOf(marker);
  if (index === -1) return null;
  const payload = buffer.subarray(0, index);
  const codeEnd = buffer.indexOf(0, index + marker.length);
  if (codeEnd === -1) return { code: null, payload };
  const codeText = buffer.subarray(index + marker.length, codeEnd).toString('utf8');
  return {
    code: /^\d+$/.test(codeText) ? Number(codeText) : null,
    payload,
  };
}

async function runExecOutWithStatus(command) {
  const marker = '\0ADBFM_STATUS=';
  const result = await runExecOut(`${command}; printf '\\0ADBFM_STATUS=%s\\0' "$?"`);
  const stdoutBuffer = result.stdoutBuffer || Buffer.from(result.stdout, 'utf8');
  const status = splitStatusBuffer(stdoutBuffer, marker);
  if (!status) {
    return {
      code: result.code,
      stdout: stdoutBuffer.toString('utf8'),
      stdoutBuffer,
      stderr: result.stderr,
    };
  }
  return {
    code: status.code ?? result.code,
    stdout: status.payload.toString('utf8'),
    stdoutBuffer: status.payload,
    stderr: result.stderr,
  };
}

async function ensureDevice() {
  if (SERIAL) return SERIAL;
  if (!deviceReady) {
    deviceReady = (async () => {
      const result = await runAdb(['devices', '-l']);
      const devices = result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^\S+\s+device\b/.test(line))
        .map((line) => line.split(/\s+/)[0]);

      if (devices.length === 0) {
        throw new HttpError(503, '没有检测到已连接的 Android 设备，请检查 ADB 连接。');
      }
      if (devices.length > 1 && !process.env.ANDROID_SERIAL) {
        throw new HttpError(503, `检测到多个设备，请用 ANDROID_SERIAL 指定：${devices.join(', ')}`);
      }
      SERIAL = devices[0];
      return SERIAL;
    })().catch((error) => {
      deviceReady = null;
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, error.message);
    });
  }
  return deviceReady;
}

function shq(value) {
  const text = String(value);
  if (text.includes('\0')) throw new Error('路径中包含非法空字符');
  return `'${text.replace(/'/g, `'"'"'`)}'`;
}

function shPath(value) {
  return shq(String(value));
}

function normalizePath(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new HttpError(400, '路径不能为空');
  }
  let value = input;
  if (value.includes('\0')) throw new HttpError(400, '路径中包含非法空字符');
  if (!value.startsWith('/')) value = `/${value}`;
  value = path.posix.normalize(value);
  if (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1);
  return value;
}

function validateName(name) {
  if (typeof name !== 'string' || name.length === 0) throw new HttpError(400, '名称不能为空');
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new HttpError(400, '名称不能包含路径分隔符');
  }
  if (/[\x00-\x1F\x7F]/.test(name)) throw new HttpError(400, '名称不能包含控制字符');
  return name;
}

function assertNewLeafName(target) {
  validateName(path.posix.basename(target));
}

function joinPath(dir, name) {
  return path.posix.join(normalizePath(dir), validateName(name));
}

function parseStatFields(line, entryPath) {
  const parts = line.split('\t');
  if (parts.length < 4) return null;
  const [typeText, sizeText, mtimeText, mode] = parts;
  const type = typeText.toLowerCase();
  let kind = 'other';
  if (type.includes('directory')) kind = 'dir';
  else if (type.includes('symbolic')) kind = 'link';
  else if (type.includes('regular')) kind = 'file';

  return {
    name: path.posix.basename(entryPath),
    path: entryPath,
    kind,
    type: typeText,
    size: Number(sizeText) || 0,
    mtime: Number(mtimeText) || 0,
    mode: String(mode || ''),
  };
}

async function statManyDetailed(paths) {
  if (!paths.length) return { entries: [], missing: [] };
  const input = `${paths.join('\0')}\0`;
  const command = `xargs -0 -n ${STAT_BATCH_SIZE} stat -c ${shq(STAT_FIELDS_FORMAT)}`;
  const result = await runShell(command, { input, timeout: 120000 });
  const lines = result.stdout.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  if (result.code === 0 && lines.length === paths.length) {
    const entries = [];
    const missing = [];
    lines.forEach((line, index) => {
      const item = parseStatFields(line, paths[index]);
      if (item) entries.push(item);
      else missing.push(paths[index]);
    });
    return { entries, missing };
  }

  const fallback = `xargs -0 -n ${STAT_BATCH_SIZE} sh -c ${shq(STAT_RECORD_SCRIPT)} sh ${shq(STAT_FIELDS_FORMAT)}`;
  const fallbackResult = await runShell(fallback, { input, timeout: 120000 });
  const records = fallbackResult.stdout.split('\0');
  records.pop();
  const entries = [];
  const missing = [];
  for (let index = 0; index < paths.length; index += 1) {
    const record = String(records[index] || '').replace(/\r?\n$/, '');
    const item = (!record || record === 'ERR') ? null : parseStatFields(record, paths[index]);
    if (item) entries.push(item);
    else missing.push(paths[index]);
  }
  return { entries, missing };
}

async function statMany(paths) {
  return (await statManyDetailed(paths)).entries;
}

async function listDir(inputPath) {
  await ensureDevice();
  const dir = normalizePath(inputPath);
  const target = dir === '/' ? '/' : `${dir}/`;
  const targetArg = shPath(target);
  const command = [
    `if [ ! -d ${targetArg} ]; then printf '\\0ADBFM_ERROR=ENOENT\\0'; exit 0; fi`,
    `if [ ! -r ${targetArg} ] || [ ! -x ${targetArg} ]; then printf '\\0ADBFM_ERROR=EACCES\\0'; exit 0; fi`,
    `find ${targetArg} -mindepth 1 -maxdepth 1 -print0 2>/dev/null`,
  ].join('; ');
  const result = await runExecOutWithStatus(command);
  if (result.stdout.includes('\0ADBFM_ERROR=ENOENT\0')) throw new HttpError(404, `路径不存在：${dir}`);
  if (result.stdout.includes('\0ADBFM_ERROR=EACCES\0')) throw new HttpError(403, `没有权限读取目录：${dir}`);
  const names = result.stdout.split('\0').filter(Boolean);
  if (result.code !== 0) {
    throw new Error(`无法完整读取目录：${dir}`);
  }

  const statResult = await statManyDetailed(names);
  const entries = statResult.entries.sort((a, b) => {
    if (a.kind === 'dir' && b.kind !== 'dir') return -1;
    if (a.kind !== 'dir' && b.kind === 'dir') return 1;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
  });

  return {
    path: dir,
    parent: dir === '/' ? null : path.posix.dirname(dir),
    entries,
    missing: statResult.missing,
  };
}

async function statPath(inputPath) {
  await ensureDevice();
  const target = normalizePath(inputPath);
  const [item] = await statMany([target]);
  if (!item) throw new HttpError(404, `路径不存在：${target}`);
  return item;
}

function parseSearchOutput(buffer) {
  const findStatusMarker = '\0ADBFM_FIND_STATUS=';
  const findErrorMarker = Buffer.from('\0ADBFM_FIND_ERROR=1\0');
  const status = splitStatusBuffer(buffer, findStatusMarker);
  const hasFindError = buffer.indexOf(findErrorMarker) !== -1;
  let payload = status ? status.payload : buffer;
  const errorIndex = payload.indexOf(findErrorMarker);
  if (errorIndex !== -1) payload = payload.subarray(0, errorIndex);
  const parts = payload.toString('utf8').split('\0');
  parts.pop();
  const names = parts.slice(0, SEARCH_FETCH_RESULTS);
  const truncated = names.length > SEARCH_MAX_RESULTS || payload.length >= SEARCH_MAX_BYTES;
  const findCode = status ? status.code : null;
  const interrupted = findCode !== null && findCode !== 0;
  return {
    names,
    truncated,
    incomplete: hasFindError || !status || findCode === null
      || (interrupted && !(truncated && findCode === 141)),
    findCode,
  };
}

async function searchPath(inputPath, query) {
  await ensureDevice();
  const dir = normalizePath(inputPath);
  const q = String(query || '').trim();
  if (!q) return { path: dir, query: '', entries: [] };
  const target = dir === '/' ? '/' : `${dir}/`;
  const escapedQuery = q.replace(/([\\*?\[\]])/g, '\\$1');
  const pattern = `*${escapedQuery}*`;
  const targetArg = shPath(target);
  const command = [
    `if [ ! -d ${targetArg} ]; then printf '\\0ADBFM_ERROR=ENOENT\\0'; exit 0; fi`,
    `if [ ! -r ${targetArg} ] || [ ! -x ${targetArg} ]; then printf '\\0ADBFM_ERROR=EACCES\\0'; exit 0; fi`,
    `tmp=/data/local/tmp/adbfm-find-status.$$; err=/data/local/tmp/adbfm-find-error.$$; trap 'rm -f "$tmp" "$err"' EXIT`,
    `{ find ${targetArg} -mindepth 1 -maxdepth 8 -iname ${shPath(pattern)} -print0 2>"$err"; printf '%s' "$?" > "$tmp"; } | head -c ${SEARCH_MAX_BYTES}`,
    `printf '\\0ADBFM_FIND_STATUS='; cat "$tmp" 2>/dev/null; printf '\\0'`,
    `if [ -s "$err" ]; then printf '\\0ADBFM_FIND_ERROR=1\\0'; fi`,
  ].join('; ');
  const result = await runExecOutWithStatus(command);
  if (result.stdout.includes('\0ADBFM_ERROR=ENOENT\0')) throw new HttpError(404, `路径不存在：${dir}`);
  if (result.stdout.includes('\0ADBFM_ERROR=EACCES\0')) throw new HttpError(403, `没有权限搜索目录：${dir}`);
  const parsed = parseSearchOutput(result.stdoutBuffer);
  const names = parsed.names;
  if (names.length === 0 && result.code !== 0) {
    throw new Error('搜索失败');
  }
  const statResult = await statManyDetailed(names.slice(0, SEARCH_MAX_RESULTS));
  return {
    path: dir,
    query: q,
    entries: statResult.entries,
    truncated: parsed.truncated,
    incomplete: parsed.incomplete || (parsed.findCode === null && result.code !== 0),
    unreadable: statResult.missing.length,
    limit: SEARCH_MAX_RESULTS,
  };
}

async function mkdir(inputPath) {
  await ensureDevice();
  const target = normalizePath(inputPath);
  assertNewLeafName(target);
  await assertNoConflicts([target]);
  const parent = path.posix.dirname(target);
  const result = await runShell(`mkdir -p ${shPath(parent)}; mkdir -- ${shPath(target)}`);
  if (result.code !== 0) throw new Error(result.stderr.trim() || '创建文件夹失败');
  return statPath(target);
}

async function touch(inputPath) {
  await ensureDevice();
  const target = normalizePath(inputPath);
  assertNewLeafName(target);
  await assertNoConflicts([target]);
  const result = await runShell(`set -C; : > ${shPath(target)}`);
  if (result.code !== 0) throw new Error(result.stderr.trim() || '创建文件失败');
  return statPath(target);
}

async function findConflicts(targets) {
  const conflicts = [];
  for (const target of targets) {
    const targetArg = shPath(target);
    const result = await runShell(`test -e ${targetArg} || test -L ${targetArg}`);
    if (result.code === 0) conflicts.push(target);
  }
  return conflicts;
}

async function assertNoConflicts(targets) {
  const conflicts = await findConflicts(targets);
  if (conflicts.length) {
    throw new HttpError(409, '目标已存在', { conflicts });
  }
}

async function removePaths(inputPaths) {
  await ensureDevice();
  const paths = inputPaths.map(normalizePath);
  if (!paths.length) throw new HttpError(400, '没有要删除的项目');
  const protectedPaths = new Set([
    '/', '/sdcard', '/storage', '/storage/emulated', '/storage/emulated/0',
    '/data', '/system', '/vendor',
  ]);
  const results = [];
  for (const target of paths) {
    if (protectedPaths.has(target)) {
      results.push({ path: target, ok: false, error: '不能删除系统根目录或存储根目录' });
      continue;
    }
    try {
      const result = await runShell(`rm -rf -- ${shPath(target)}`, { timeout: 120000 });
      results.push(result.code === 0
        ? { path: target, ok: true }
        : { path: target, ok: false, error: result.stderr.trim() || '删除失败' });
    } catch (error) {
      results.push({ path: target, ok: false, error: error.message });
    }
  }
  const failed = results.filter((item) => !item.ok);
  return {
    deleted: results.filter((item) => item.ok).map((item) => item.path),
    results,
    succeeded: results.length - failed.length,
    failed: failed.length,
    partial: failed.length > 0 && failed.length < results.length,
  };
}

async function renamePath(inputPath, newName, overwrite = false) {
  await ensureDevice();
  const oldPath = normalizePath(inputPath);
  const parent = path.posix.dirname(oldPath);
  const nextPath = joinPath(parent, newName);
  const oldStat = await statPath(oldPath);
  if (nextPath === oldPath) return oldStat;
  const conflicts = await findConflicts([nextPath]);
  if (conflicts.length) {
    if (!overwrite) {
      throw new HttpError(409, '目标已存在', { conflicts });
    }
    const targetStat = await statPath(nextPath);
    if (targetStat.kind === 'dir') {
      throw new HttpError(409, '目标目录已存在，不能直接覆盖；请先删除或改名', { conflicts });
    }
    if (oldStat.kind !== 'file' || targetStat.kind !== 'file') {
      throw new HttpError(409, '只能覆盖普通文件', { conflicts });
    }
  }
  const result = await runShell(`mv -f ${shPath(oldPath)} ${shPath(nextPath)}`);
  if (result.code !== 0) throw new Error(result.stderr.trim() || '重命名失败');
  const nextStat = await statPath(nextPath);
  const sourceStillExists = await findConflicts([oldPath]);
  if (sourceStillExists.length) throw new Error('重命名结果不一致：源路径仍然存在');
  return nextStat;
}

async function copyOrMove(inputSources, inputDest, move, overwrite = false) {
  await ensureDevice();
  const sources = inputSources.map(normalizePath);
  if (!sources.length) throw new HttpError(400, '没有要操作的项目');
  const dest = normalizePath(inputDest);
  const targets = sources.map((source) => path.posix.join(dest, path.posix.basename(source)));

  const duplicateTargets = [...new Set(targets.filter((target, index) => targets.indexOf(target) !== index))];
  if (duplicateTargets.length) {
    throw new HttpError(400, '批量操作中存在同名目标', { duplicates: duplicateTargets });
  }
  if (targets.some((target, index) => target === sources[index])) {
    throw new HttpError(400, '源和目标相同');
  }
  for (const source of sources) {
    if (sources.some((other) => other !== source && source.startsWith(`${other}/`))) {
      throw new HttpError(400, `批量操作包含嵌套源目录：${source}`);
    }
    if (dest === source || dest.startsWith(`${source}/`)) {
      throw new HttpError(400, '目标文件夹不能位于源目录内');
    }
  }
  const destExists = await findConflicts([dest]);
  if (!destExists.length) throw new HttpError(400, '目标文件夹不存在');
  const destStat = await statPath(dest);
  if (destStat.kind !== 'dir') throw new HttpError(400, '目标必须是文件夹');

  const conflicts = await findConflicts(targets);
  if (!overwrite && conflicts.length) {
    throw new HttpError(409, '目标已存在', { conflicts });
  }
  if (overwrite) {
    for (const target of conflicts) {
      const source = sources[targets.indexOf(target)];
      const [sourceStat, targetStat] = await Promise.all([statPath(source), statPath(target)]);
      if (sourceStat.kind !== 'file' || targetStat.kind !== 'file') {
        throw new HttpError(409, '只能覆盖普通文件；目录冲突请先处理目标', { conflicts: [target] });
      }
    }
  }

  const results = [];
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index];
    const target = targets[index];
    const command = move
      ? `mv -f ${shPath(source)} ${shPath(dest)}`
      : `cp -rf ${shPath(source)} ${shPath(dest)}`;
    let result;
    try {
      result = await runShell(command, { timeout: 300000 });
    } catch (error) {
      results.push({ source, target, ok: false, error: error.message });
      continue;
    }
    results.push(result.code === 0
      ? { source, target, ok: true }
      : { source, target, ok: false, error: result.stderr.trim() || (move ? '移动失败' : '复制失败') });
  }

  const failed = results.filter((item) => !item.ok);
  return {
    paths: sources,
    dest,
    mode: move ? 'move' : 'copy',
    results,
    succeeded: results.length - failed.length,
    failed: failed.length,
    partial: failed.length > 0 && failed.length < results.length,
  };
}

async function chmodPath(inputPath, mode) {
  await ensureDevice();
  const target = normalizePath(inputPath);
  if (!/^[0-7]{3,4}$/.test(String(mode))) throw new Error('权限格式不正确，例如 644 或 0755');
  const result = await runShell(`chmod ${shq(mode)} ${shPath(target)}`);
  if (result.code !== 0) throw new Error(result.stderr.trim() || '修改权限失败');
  return statPath(target);
}

function shellText(result, label, required = false) {
  if (result.code !== 0) {
    if (required) throw new HttpError(503, result.stderr.trim() || `${label}读取失败`);
    return '';
  }
  return result.stdout.trim();
}

async function getDeviceInfo() {
  try {
    await ensureDevice();
    const [model, release, sdk, manufacturer, device, df, id] = await Promise.all([
      runShell('getprop ro.product.model'),
      runShell('getprop ro.build.version.release'),
      runShell('getprop ro.build.version.sdk'),
      runShell('getprop ro.product.manufacturer'),
      runShell('getprop ro.product.device'),
      runShell('df -h /sdcard'),
      runShell('id'),
    ]);

    const modelText = shellText(model, '设备型号', true);
    const releaseText = shellText(release, 'Android 版本', true);
    const sdkText = shellText(sdk, 'API 版本', true);
    if (!modelText || !releaseText || !sdkText) {
      throw new HttpError(503, '设备信息不完整，ADB 连接可能已失效');
    }

    return {
      serial: SERIAL || null,
      model: modelText,
      manufacturer: shellText(manufacturer, '设备厂商'),
      device: shellText(device, '设备代号'),
      android: releaseText,
      sdk: sdkText,
      shellUser: shellText(id, 'shell 用户'),
      storage: shellText(df, '存储空间'),
      roots: QUICK_ROOTS,
      adbPath: ADB_PATH,
    };
  } catch (error) {
    if (error.status) throw error;
    throw new HttpError(503, error.message || 'ADB 设备未连接');
  }
}

async function readTextPreview(inputPath) {
  await ensureDevice();
  const target = normalizePath(inputPath);
  const ext = path.extname(target).toLowerCase();
  if (!TEXT_EXTENSIONS.has(ext)) throw new HttpError(400, '该文件类型不支持网页预览，请下载后打开');
  const info = await statPath(target);
  if (info.kind !== 'file') throw new HttpError(400, '只能预览普通文件');
  const limit = 2 * 1024 * 1024;
  if (info.size > limit) throw new HttpError(413, '文件超过 2 MB，请下载后查看');
  const result = await runExecOut(`head -c ${limit + 1} ${shPath(target)}`, { timeout: 60000, maxBuffer: limit + 65536 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || '读取文件失败');
  const bytes = result.stdoutBuffer?.length ?? Buffer.byteLength(result.stdout, 'utf8');
  if (bytes > limit) throw new HttpError(413, '文件在读取过程中超过 2 MB，请下载后查看');
  if (result.stdout.includes('\0')) throw new HttpError(400, '检测到二进制内容，无法作为文本预览');
  return { path: target, name: info.name, size: bytes, text: result.stdout };
}

async function removeTempDir(tempDir, label = '临时目录') {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fsp.rm(tempDir, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (attempt === 9) {
        console.warn(`清理${label}失败：${error.message}`);
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
  return false;
}

async function pullToTemp(inputPath, signal) {
  await ensureDevice();
  const remotePath = normalizePath(inputPath);
  let tempDir = null;
  try {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'adb-file-manager-'));
    const safeName = path.posix.basename(remotePath)
      .replace(/[\\/:*?"<>|\x00-\x1F]/g, '_')
      .replace(/[. ]+$/, '_') || 'download.bin';
    const localPath = path.join(tempDir, safeName);
    const result = await runAdb(['pull', remotePath, localPath], { timeout: 300000, signal });
    if (result.code !== 0) throw new Error(result.stderr.trim() || '下载失败');
    return { tempDir, localPath, remotePath };
  } catch (error) {
    if (tempDir) await removeTempDir(tempDir, '下载临时目录');
    throw error;
  }
}

async function uploadRequest(req, inputDir, fileName, overwrite = false) {
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
    throw new HttpError(413, `单个文件不能超过 ${formatByteLimit(MAX_UPLOAD_BYTES)}`);
  }
  if (activeUploads >= MAX_UPLOAD_CONCURRENCY) {
    throw new HttpError(429, '上传任务过多，请稍后重试');
  }

  activeUploads += 1;
  let tempDir = null;
  let written = 0;
  try {
    await ensureDevice();
    const dir = normalizePath(inputDir);
    const name = validateName(fileName);
    const remotePath = path.posix.join(dir, name);
    if (overwrite) {
      const conflicts = await findConflicts([remotePath]);
      if (conflicts.length) {
        const targetStat = await statPath(remotePath);
        if (targetStat.kind !== 'file') {
          throw new HttpError(409, '目标不是普通文件，不能覆盖', { targetKind: targetStat.kind });
        }
      }
    } else {
      const conflicts = await findConflicts([remotePath]);
      if (conflicts.length) {
        const targetStat = await statPath(remotePath);
        const message = targetStat.kind === 'file' ? '目标已存在' : '目标不是普通文件，不能覆盖';
        throw new HttpError(409, message, { conflicts, targetKind: targetStat.kind });
      }
    }
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'adb-file-manager-upload-'));
    const localPath = path.join(tempDir, 'upload.bin');
    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        if (written + chunk.length > MAX_UPLOAD_BYTES) {
          callback(new HttpError(413, `单个文件不能超过 ${formatByteLimit(MAX_UPLOAD_BYTES)}`));
          return;
        }
        if (uploadTempBytes + chunk.length > MAX_UPLOAD_TEMP_BYTES) {
          callback(new HttpError(413, '上传临时空间已满，请稍后重试'));
          return;
        }
        written += chunk.length;
        uploadTempBytes += chunk.length;
        callback(null, chunk);
      },
    });

    await pipeline(req, limiter, fs.createWriteStream(localPath));
    let result;
    try {
      result = await runAdb(['push', localPath, remotePath], { timeout: 600000 });
    } catch (error) {
      throw new HttpError(502, `上传已发送，但无法确认结果：${error.message || 'ADB 上传命令异常'}`, {
        uncertain: true,
        path: remotePath,
        name,
      });
    }
    if (result.code !== 0) {
      throw new HttpError(502, result.stderr.trim() || '上传失败，结果未确认', {
        uncertain: true,
        path: remotePath,
        name,
      });
    }
    let uploadedStat;
    try {
      uploadedStat = await statPath(remotePath);
    } catch (error) {
      throw new HttpError(502, `上传已发送，但无法确认结果：${error.message}`, {
        uncertain: true,
        path: remotePath,
        name,
      });
    }
    if (uploadedStat.kind !== 'file') {
      throw new HttpError(502, '上传已发送，但结果不是普通文件', {
        uncertain: true,
        path: remotePath,
        name,
      });
    }
    return uploadedStat;
  } finally {
    let cleaned = true;
    if (tempDir) {
      cleaned = await removeTempDir(tempDir, '上传临时目录');
    }
    if (cleaned) uploadTempBytes = Math.max(0, uploadTempBytes - written);
    activeUploads = Math.max(0, activeUploads - 1);
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BODY) throw new HttpError(413, '请求内容过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, '请求内容不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求内容必须是 JSON 对象');
  }
  return parsed;
}

function requireArray(value, label) {
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, `${label}不能为空`);
  return value;
}

function mimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.lrc': 'text/plain; charset=utf-8',
    '.srt': 'text/plain; charset=utf-8',
    '.ass': 'text/plain; charset=utf-8',
    '.ssa': 'text/plain; charset=utf-8',
    '.vtt': 'text/vtt; charset=utf-8',
    '.m3u': 'audio/x-mpegurl',
    '.m3u8': 'application/vnd.apple.mpegurl',
    '.cue': 'text/plain; charset=utf-8',
    '.nfo': 'text/plain; charset=utf-8',
    '.diff': 'text/plain; charset=utf-8',
    '.patch': 'text/plain; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.jfif': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.apng': 'image/apng',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.m4b': 'audio/mp4',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.weba': 'audio/webm',
    '.zip': 'application/zip',
    '.apk': 'application/vnd.android.package-archive',
  };
  return map[ext] || 'application/octet-stream';
}

function contentDisposition(name, inline) {
  const fallback = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name);
  return `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;

  if (pathname === '/api/health' && req.method === 'GET') {
    try {
      await ensureDevice();
      const state = await runAdb(['get-state'], { timeout: 5000 });
      if (state.code !== 0 || state.stdout.trim() !== 'device') {
        throw new HttpError(503, state.stderr.trim() || 'ADB 设备未连接');
      }
      return sendJson(res, 200, { ok: true, serial: SERIAL || null });
    } catch (error) {
      if (error.status) throw error;
      throw new HttpError(503, error.message || 'ADB 设备未连接');
    }
  }

  if (pathname === '/api/info' && req.method === 'GET') {
    return sendJson(res, 200, await getDeviceInfo());
  }

  if (pathname === '/api/list' && req.method === 'GET') {
    return sendJson(res, 200, await listDir(url.searchParams.get('path') || '/sdcard'));
  }

  if (pathname === '/api/stat' && req.method === 'GET') {
    return sendJson(res, 200, await statPath(url.searchParams.get('path') || ''));
  }

  if (pathname === '/api/search' && req.method === 'GET') {
    return sendJson(res, 200, await searchPath(
      url.searchParams.get('path') || '/sdcard',
      url.searchParams.get('q') || '',
    ));
  }

  if (pathname === '/api/preview' && req.method === 'GET') {
    return sendJson(res, 200, await readTextPreview(url.searchParams.get('path') || ''));
  }

  if (pathname === '/api/download/status' && req.method === 'GET') {
    const taskId = parseDownloadTaskId(url.searchParams.get('task'));
    pruneDownloadTasks();
    const task = taskId ? downloadTasks.get(taskId) : null;
    return sendJson(res, 200, {
      active: activeDownloads,
      max: MAX_DOWNLOAD_CONCURRENCY,
      completed: completedDownloads,
      task: task ? publicDownloadTask(task) : null,
    });
  }

  if (pathname === '/api/download' && req.method === 'GET') {
    const taskId = parseDownloadTaskId(url.searchParams.get('task'));
    pruneDownloadTasks();
    let task = null;
    if (taskId) {
      if (downloadTasks.has(taskId)) throw new HttpError(409, '下载任务标识已使用');
      task = {
        id: taskId,
        state: 'running',
        error: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        finishedAt: null,
      };
      downloadTasks.set(taskId, task);
      res.once('close', () => {
        if (task.state === 'running') {
          setDownloadTaskState(task, 'cancelled', { error: '客户端已取消下载', finishedAt: Date.now() });
        }
      });
    }
    const failPreflight = (error) => {
      if (!task || task.state !== 'running') return;
      setDownloadTaskState(task, 'failed', {
        error: error?.message || String(error),
        finishedAt: Date.now(),
      });
    };
    const inline = url.searchParams.get('inline') === '1';
    let remotePath;
    let info;
    try {
      remotePath = normalizePath(url.searchParams.get('path') || '');
      info = await statPath(remotePath);
      if (info.kind !== 'file') throw new HttpError(400, '只能下载普通文件');
    } catch (error) {
      failPreflight(error);
      throw error;
    }
    if (activeDownloads >= MAX_DOWNLOAD_CONCURRENCY) {
      if (task) setDownloadTaskState(task, 'failed', { error: '同时下载任务过多，请稍后再试', finishedAt: Date.now() });
      throw new HttpError(429, '同时下载任务过多，请稍后再试', task ? { taskId, task: publicDownloadTask(task) } : {});
    }
    activeDownloads += 1;
    let released = false;
    const releaseDownload = () => {
      if (released) return;
      released = true;
      activeDownloads = Math.max(0, activeDownloads - 1);
    };
    const setTaskState = (state, error = null) => {
      if (!task || task.state !== 'running') return;
      setDownloadTaskState(task, state, { error, finishedAt: Date.now() });
    };
    let responseFinished = false;
    const controller = new AbortController();
    let pulled = null;
    let stream = null;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned || !pulled) return;
      cleaned = true;
      void removeTempDir(pulled.tempDir, '下载临时目录');
    };
    res.on('close', () => {
      if (!responseFinished) setTaskState('cancelled', '客户端已取消下载');
      releaseDownload();
      controller.abort();
      if (stream) stream.destroy();
      else cleanup();
    });
    res.on('finish', () => {
      responseFinished = true;
      if (res.statusCode >= 200 && res.statusCode < 300) {
        setTaskState('completed');
        completedDownloads += 1;
      } else {
        setTaskState('failed', `HTTP ${res.statusCode}`);
      }
    });
    if (res.destroyed || res.closed) {
      setTaskState('cancelled', '客户端已取消下载');
      releaseDownload();
      controller.abort();
      return;
    }
    try {
      pulled = await pullToTemp(remotePath, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) {
        setTaskState('cancelled', '客户端已取消下载');
        return;
      }
      setTaskState('failed', error.message);
      cleanup();
      throw error;
    }
    if (res.destroyed || res.closed) {
      setTaskState('cancelled', '客户端已取消下载');
      cleanup();
      return;
    }
    try {
      const contentType = mimeType(remotePath);
      const size = fs.statSync(pulled.localPath).size;
      let start = 0;
      let end = size - 1;
      let status = 200;
      const rangeHeader = String(req.headers.range || '').trim();
      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        if (!match) {
          setTaskState('failed', 'HTTP 416');
          cleanup();
          res.writeHead(416, { 'Content-Range': `bytes */${size}` });
          res.end();
          return;
        }
        const hasStart = match[1] !== '';
        const hasEnd = match[2] !== '';
        if (!hasStart && !hasEnd) {
          setTaskState('failed', 'HTTP 416');
          cleanup();
          res.writeHead(416, { 'Content-Range': `bytes */${size}` });
          res.end();
          return;
        }
        if (hasStart) start = Number(match[1]);
        if (hasEnd) end = Number(match[2]);
        else end = size - 1;
        if (!hasStart) {
          const suffixLength = Number(match[2]);
          start = Math.max(0, size - suffixLength);
          end = size - 1;
        }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
          || start < 0 || start >= size || end < start) {
          setTaskState('failed', 'HTTP 416');
          cleanup();
          res.writeHead(416, { 'Content-Range': `bytes */${size}` });
          res.end();
          return;
        }
        end = Math.min(end, size - 1);
        status = 206;
      }
      const headers = {
        'Content-Type': contentType,
        'Content-Length': Math.max(0, end - start + 1),
        'Content-Disposition': contentDisposition(info.name, inline),
        'Cache-Control': 'no-store',
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
      };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      if (inline && (contentType === 'text/html; charset=utf-8' || contentType === 'image/svg+xml')) {
        headers['Content-Security-Policy'] = 'sandbox allow-scripts';
      }
      res.writeHead(status, headers);
      if (size === 0) {
        cleanup();
        res.end();
        return;
      }
      stream = fs.createReadStream(pulled.localPath, { start, end });
      stream.on('close', cleanup);
      stream.on('error', () => {
        setTaskState('failed', '读取下载临时文件失败');
        res.destroy();
        cleanup();
      });
      stream.pipe(res);
    } catch (error) {
      setTaskState('failed', error.message);
      cleanup();
      throw error;
    }
    return;
  }

  if (pathname === '/api/upload' && req.method === 'PUT') {
    const result = await uploadRequest(
      req,
      url.searchParams.get('path') || '/sdcard',
      url.searchParams.get('name') || '',
      url.searchParams.get('overwrite') === '1',
    );
    return sendJson(res, 200, result);
  }

  if (req.method === 'POST') {
    const body = await readJson(req);

    if (pathname === '/api/mkdir') {
      return sendJson(res, 200, await mkdir(body.path));
    }
    if (pathname === '/api/touch') {
      return sendJson(res, 200, await touch(body.path));
    }
    if (pathname === '/api/delete') {
      return sendJson(res, 200, await removePaths(requireArray(body.paths, 'paths')));
    }
    if (pathname === '/api/rename') {
      return sendJson(res, 200, await renamePath(body.path, body.newName, body.overwrite === true));
    }
    if (pathname === '/api/copy') {
      return sendJson(res, 200, await copyOrMove(requireArray(body.sources, 'sources'), body.dest, false, body.overwrite === true));
    }
    if (pathname === '/api/move') {
      return sendJson(res, 200, await copyOrMove(requireArray(body.sources, 'sources'), body.dest, true, body.overwrite === true));
    }
    if (pathname === '/api/chmod') {
      return sendJson(res, 200, await chmodPath(body.path, body.mode));
    }
  }

  sendJson(res, 404, { error: '接口不存在' });
}

async function serveIndex(req, res) {
  const filePath = path.join(PUBLIC_DIR, 'index.html');
  const data = await fsp.readFile(filePath);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      requireTrustedRequest(req);
      await handleApi(req, res, url);
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      await serveIndex(req, res);
      return;
    }
    sendJson(res, 404, { error: '页面不存在' });
  } catch (error) {
    if (!res.headersSent) {
      const status = Number(error.status) || 500;
      sendJson(res, status, { error: error.message || String(error), ...(error.details || {}) });
    } else {
      res.destroy();
    }
  }
});

function start() {
  server.on('error', (error) => {
    console.error(`启动失败：${error.message}`);
    process.exitCode = 1;
  });
  server.listen(PORT, HOST, () => {
    console.log(`ADB File Manager 已启动：http://${HOST}:${PORT}`);
    ensureDevice()
      .then(() => console.log(`设备：${SERIAL}`))
      .catch((error) => console.warn(`设备暂未连接：${error.message}；连接后刷新页面即可`));
    console.log('按 Ctrl+C 停止服务。');
  });
}

try {
  start();
} catch (error) {
  console.error(`启动失败：${error.message}`);
  process.exitCode = 1;
}
