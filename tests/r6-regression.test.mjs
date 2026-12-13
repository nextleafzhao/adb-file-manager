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

function textExtensions(source) {
  const match = source.match(/const TEXT_EXTENSIONS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(match, '找不到 TEXT_EXTENSIONS');
  return match[1];
}

test('.lrc 等纯文本格式在前后端保持一致', () => {
  const serverList = textExtensions(serverSource);
  const htmlList = textExtensions(html);
  for (const ext of ['.lrc', '.srt', '.ass', '.ssa', '.vtt', '.m3u', '.cue', '.nfo']) {
    assert.match(serverList, new RegExp(`'\\${ext}'`), `服务端缺少 ${ext}`);
    assert.match(htmlList, new RegExp(`'\\${ext}'`), `前端缺少 ${ext}`);
  }
  assert.match(serverSource, /'\.lrc': 'text\/plain; charset=utf-8'/);
  assert.match(serverSource, /'\.flac': 'audio\/flac'/);
});

test('临时目录删除遇到 Windows 文件锁会重试', async () => {
  let calls = 0;
  const functions = loadFunctions(serverSource, ['removeTempDir'], {
    fsp: {
      rm: async () => {
        calls += 1;
        if (calls < 3) throw new Error('EBUSY');
      },
    },
    setTimeout,
    console,
  });
  assert.equal(await functions.removeTempDir('C:\\temp\\r6', '下载临时目录'), true);
  assert.equal(calls, 3);
});
