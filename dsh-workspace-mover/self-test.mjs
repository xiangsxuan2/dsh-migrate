#!/usr/bin/env node
/**
 * 自测：在临时目录里造一份“缩小版 DSH 数据目录”，跑一遍迁移并逐项断言。
 *
 *   node self-test.mjs
 *
 * 覆盖：zstd 会话、明文 .jsonl 会话、无关工作区不受影响、末尾半截帧、
 * 工作区注册表、投影缓存、备份内容、体检、重复执行幂等。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, 'move-workspace.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mover-test-'));
const root = path.join(tmp, 'dsh');
const oldDir = path.join(tmp, '旧 工作区');
const newDir = path.join(tmp, '新 工作区');
const otherDir = path.join(tmp, '别的工作区');

let failures = 0;
const failuresList = [];
function check(ok, msg) {
  if (ok) return;
  failures++;
  failuresList.push(msg);
  console.log(`  FAIL ${msg}`);
}

// ------------------------------------------------------------ 造数据
function projectKey(cwd) {
  let out = '';
  let sep = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!sep) out += '-';
      sep = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch;
      sep = false;
    } else {
      out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      sep = false;
    }
  }
  return `--${out.replace(/^-+/, '') || 'root'}--`;
}

const CHECKSUM = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
const frame = (text) => zlib.zstdCompressSync(text, CHECKSUM);

function writeZstdLog(dir, header, events, { torn = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const head = frame(`${JSON.stringify(header)}\n`);
  const body = frame(events.join('\n'));
  const parts = [head, body];
  if (torn) parts.push(body.subarray(0, 8)); // 半截帧，模拟崩溃留下的尾巴
  fs.writeFileSync(file, Buffer.concat(parts));
  return file;
}

function writePlainLog(dir, header, events) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, `${[JSON.stringify(header), ...events].join('\n')}\n`);
  return file;
}

fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
fs.mkdirSync(path.join(root, 'storages', 'session_projcache', 'sessions'), { recursive: true });
fs.mkdirSync(oldDir, { recursive: true });
fs.writeFileSync(path.join(oldDir, 'hello.txt'), 'hi');
fs.mkdirSync(otherDir, { recursive: true });

const oldKey = projectKey(oldDir);
const otherKey = projectKey(otherDir);
const newKey = projectKey(newDir);

const eventsA = ['{"type":"user/message","text":"一"}', '{"type":"assistant/message","text":"二"}'];
const eventsB = ['{"type":"user/message","text":"b1"}'];
const eventsC = ['{"type":"user/message","text":"别动我"}'];
const eventsD = ['{"type":"user/message","text":"尾巴坏了"}'];

const fileA = writeZstdLog(
  path.join(root, 'sessions', oldKey, 'session-a'),
  { type: 'session', version: 4, id: 'session-a', cwd: oldDir, createdAt: 1 },
  eventsA,
);
const fileB = writePlainLog(
  path.join(root, 'sessions', oldKey, 'session-b'),
  { type: 'session', id: 'session-b', cwd: oldDir, createdAt: 2 },
  eventsB,
);
const fileC = writeZstdLog(
  path.join(root, 'sessions', otherKey, 'session-c'),
  { type: 'session', version: 4, id: 'session-c', cwd: otherDir, createdAt: 3 },
  eventsC,
);
const fileD = writeZstdLog(
  path.join(root, 'sessions', oldKey, 'session-d'),
  { type: 'session', version: 4, id: 'session-d', cwd: oldDir, createdAt: 4 },
  eventsD,
  { torn: true },
);
const bytesC = fs.readFileSync(fileC);
const tornTail = fs.readFileSync(fileD).subarray(fs.readFileSync(fileD).length - 8);

fs.writeFileSync(
  path.join(root, 'storages', 'workspace.json'),
  JSON.stringify(
    {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['w1', 'w2'] },
      tables: {
        workspaces: {
          w1: { path: oldDir, title: '旧标题', sessionIds: ['session-a', 'session-b'], createdAt: 'x', updatedAt: 'x' },
          w2: { path: otherDir, title: '别动我', sessionIds: ['session-c'], createdAt: 'x', updatedAt: 'x' },
        },
      },
    },
    null,
    2,
  ),
);

fs.writeFileSync(
  path.join(root, 'storages', 'session_projcache', 'sessions', 'session-a.json'),
  JSON.stringify({ version: 1, record: { identity: { formatVersion: 4, cwd: oldDir }, rows: { workingDirectory: { val: oldDir } } } }),
);
fs.writeFileSync(
  path.join(root, 'storages', 'session_projcache', 'sessions', 'session-c.json'),
  JSON.stringify({ version: 1, record: { identity: { formatVersion: 4, cwd: otherDir }, rows: { workingDirectory: { val: otherDir } } } }),
);

// ------------------------------------------------------------ 运行 CLI
function run(...args) {
  const out = execFileSync(process.execPath, [cli, '--root', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out;
}

/** 只解第一帧；末尾带半截帧的文件不能整文件解压。 */
function firstFrameEnd(buf) {
  const magic = 0xfd2fb528;
  if (buf.length < 6 || buf.readUInt32LE(0) !== magic) throw new Error('bad magic');
  let off = 5;
  const descriptor = buf.readUInt8(4);
  const contentSizeFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const checksum = (descriptor & 0x04) !== 0;
  const dictFlag = descriptor & 0x03;
  off += (singleSegment ? 0 : 1) + (dictFlag === 3 ? 4 : dictFlag);
  off += contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
  for (;;) {
    const h = buf.readUIntLE(off, 3);
    off += 3;
    const last = (h & 1) !== 0;
    const type = (h >>> 1) & 0x03;
    off += type === 0x01 ? 1 : h >>> 3;
    if (last) break;
  }
  if (checksum) off += 4;
  return off;
}

function headerOf(file) {
  const raw = fs.readFileSync(file);
  if (!file.endsWith('.zstd')) return JSON.parse(raw.toString('utf8').split('\n')[0]);
  const text = zlib.zstdDecompressSync(raw.subarray(0, firstFrameEnd(raw))).toString('utf8');
  return JSON.parse(text.split('\n')[0]);
}

console.log(`临时数据目录：${root}`);

// 1. 预演不应改任何东西
console.log('\n== 1. 预演 ==');
const beforeSnapshot = [
  fs.readFileSync(fileA), fs.readFileSync(fileB), fs.readFileSync(fileC), fs.readFileSync(fileD),
  fs.readFileSync(path.join(root, 'storages', 'workspace.json')),
];
try {
  run('--old', oldDir, '--new', newDir);
  check(true, '预演退出码 0');
} catch (e) {
  check(false, `预演失败：${e.stderr || e.message}`);
}
check(fs.existsSync(oldDir) && !fs.existsSync(newDir), '预演没有移动目录');
check(fs.readFileSync(fileA).equals(beforeSnapshot[0]), '预演没有改写会话文件');

// 2. 真正执行
console.log('\n== 2. 执行 ==');
const backupDir = path.join(tmp, 'backup');
let applyOut = '';
try {
  applyOut = run('--old', oldDir, '--new', newDir, '--apply', '--force', '--backup-dir', backupDir);
  check(true, '执行退出码 0');
} catch (e) {
  check(false, `执行失败：${e.stderr || e.message}`);
  console.log(applyOut);
}
const newCwd = fs.realpathSync(newDir);
const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

check(!fs.existsSync(oldDir), '旧目录已不存在');
check(fs.existsSync(newDir), '新目录存在');
check(fs.existsSync(path.join(newDir, 'hello.txt')), '目录内容一起搬走了');

for (const [name, events, file] of [['session-a', eventsA, 'session.v4.jsonl.zstd'], ['session-b', eventsB, 'session.jsonl']]) {
  const dir = path.join(root, 'sessions', newKey, name);
  check(fs.existsSync(dir), `${name} 在新项目目录下`);
  const target = path.join(dir, file);
  check(fs.existsSync(target), `${name} 会话文件还在`);
  const header = headerOf(target);
  check(key(header.cwd) === key(newCwd), `${name} header.cwd 已改成新路径（${header.cwd}）`);
  const text = target.endsWith('.zstd')
    ? zlib.zstdDecompressSync(fs.readFileSync(target)).toString('utf8')
    : fs.readFileSync(target, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  check(lines.length === events.length + 1, `${name} 记录条数不变（${lines.length}）`);
  check(events.every((e) => lines.includes(e)), `${name} 事件内容逐条保留`);
}

check(fs.readFileSync(fileC).equals(bytesC), '无关工作区的会话字节未变');
check(!fs.existsSync(path.join(root, 'sessions', oldKey)), '旧项目目录已清理');

const fileDNew = path.join(root, 'sessions', newKey, 'session-d', 'session.v4.jsonl.zstd');
check(fs.existsSync(fileDNew), '末尾半截帧的会话也搬过来了');
check(fs.readFileSync(fileDNew).subarray(-8).equals(tornTail), '半截帧按原样保留');

const ws = JSON.parse(fs.readFileSync(path.join(root, 'storages', 'workspace.json'), 'utf8'));
check(key(ws.tables.workspaces.w1.path) === key(newCwd), '注册表 w1 指向新路径');
check(ws.tables.workspaces.w1.title === '旧标题', '注册表标题没被改');
check(ws.tables.workspaces.w2.path === otherDir, '注册表 w2 未受影响');

const cacheA = JSON.parse(fs.readFileSync(path.join(root, 'storages', 'session_projcache', 'sessions', 'session-a.json'), 'utf8'));
check(key(cacheA.record.identity.cwd) === key(newCwd), '投影缓存 identity.cwd 已更新');
check(key(cacheA.record.rows.workingDirectory.val) === key(newCwd), '投影缓存 workingDirectory 已更新');
const cacheC = JSON.parse(fs.readFileSync(path.join(root, 'storages', 'session_projcache', 'sessions', 'session-c.json'), 'utf8'));
check(cacheC.record.identity.cwd === otherDir, '无关投影缓存未变');

check(fs.existsSync(path.join(backupDir, 'workspace.json')), '备份里有 workspace.json');
check(fs.existsSync(path.join(backupDir, 'sessions', oldKey, 'session-a', 'session.v4.jsonl.zstd')), '备份里有会话文件');
const backupHeader = headerOf(path.join(backupDir, 'sessions', oldKey, 'session-a', 'session.v4.jsonl.zstd'));
check(key(backupHeader.cwd) === key(oldDir), '备份里的 header.cwd 是旧路径');

// 3. 体检
console.log('\n== 3. 体检 ==');
try {
  run('--old', oldDir, '--new', newDir, '--verify');
  check(true, '体检通过');
} catch (e) {
  check(false, `体检失败：${(e.stdout || '') + (e.stderr || '')}`);
}

// 4. 幂等
console.log('\n== 4. 重复执行 ==');
const afterFirst = fs.readFileSync(fileDNew);
try {
  run('--old', oldDir, '--new', newDir, '--apply', '--force', '--no-backup');
  check(true, '重复执行退出码 0');
} catch (e) {
  check(false, `重复执行失败：${e.stderr || e.message}`);
}
check(fs.readFileSync(fileDNew).equals(afterFirst), '重复执行没有再改文件');
check(headerOf(fileDNew).cwd === newCwd || key(headerOf(fileDNew).cwd) === key(newCwd), 'header.cwd 保持新路径');

// 5. 上次跑到一半：header 已改、目录还在旧项目目录下，应当只搬不改
console.log('\n== 5. 半途中断后的续跑 ==');
const root2 = path.join(tmp, 'dsh2');
const old2 = path.join(tmp, '中断前');
const new2 = path.join(tmp, '中断后');
fs.mkdirSync(path.join(root2, 'sessions'), { recursive: true });
fs.mkdirSync(new2, { recursive: true });
const oldKey2 = projectKey(old2);
const newKey2 = projectKey(new2);
const halfDone = writeZstdLog(
  path.join(root2, 'sessions', oldKey2, 'session-x'),
  { type: 'session', version: 4, id: 'session-x', cwd: new2, createdAt: 9 },
  ['{"type":"user/message","text":"半途"}'],
);
const halfBytes = fs.readFileSync(halfDone);
try {
  run('--root', root2, '--old', old2, '--new', new2, '--apply', '--force', '--no-backup');
  const landed = path.join(root2, 'sessions', newKey2, 'session-x', 'session.v4.jsonl.zstd');
  check(fs.existsSync(landed), '半途会话被搬到新项目目录');
  check(fs.readFileSync(landed).equals(halfBytes), '半途会话的文件内容原样未动');
  check(!fs.existsSync(path.join(root2, 'sessions', oldKey2, 'session-x')), '旧位置已清空');
} catch (e) {
  check(false, `续跑失败：${e.stderr || e.message}`);
}

// 6. 新路径不存在应报错
console.log('\n== 6. 反向检查 ==');
try {
  run('--old', path.join(tmp, '不存在'), '--new', path.join(tmp, '也不存在'), '--apply', '--force', '--no-backup');
  check(false, '旧路径不存在时应当报错');
} catch {
  check(true, '旧路径不存在时报错');
}

// ------------------------------------------------------------ 收尾
console.log('');
if (failures === 0) {
  console.log('全部通过');
  fs.rmSync(tmp, { recursive: true, force: true });
} else {
  console.log(`${failures} 项失败，临时目录保留：${tmp}`);
  for (const f of failuresList) console.log(` - ${f}`);
}
process.exitCode = failures === 0 ? 0 : 1;
