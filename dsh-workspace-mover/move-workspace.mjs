#!/usr/bin/env node
/**
 * dsh-workspace-mover —— 移动 / 重命名一个 DeepSeek Harness 工作区目录。
 *
 * 为什么不能只改文件夹名：DSH 在四个地方按绝对路径记录了工作区，四处必须一起改，
 * 否则会出现读不出会话、工作区列表里出现“幽灵”条目、甚至
 * `corrupt session log ... header id and cwd identify ...` 报错：
 *
 *   1. 磁盘目录本身                         <旧路径>  ->  <新路径>
 *   2. sessions/<按 cwd 编码的目录名>/...    目录名必须等于按 header.cwd 编码出来的名字
 *   3. 每个会话文件第一帧里的 header.cwd     必须是新路径的规范化（realpath）写法
 *   4. storages/workspace.json 里的 record.path
 *   5. storages/session_projcache/sessions/*.json 里的 identity.cwd / rows.workingDirectory.val
 *
 * 用法（默认只“预演”，不改任何文件）：
 *
 *   node move-workspace.mjs --old "E:\旧名字" --new "E:\新名字"          # 预演
 *   node move-workspace.mjs --old "E:\旧名字" --new "E:\新名字" --apply  # 真正执行
 *   node move-workspace.mjs --old "E:\旧名字" --new "E:\新名字" --verify # 只体检
 *
 * 其它参数：
 *   --root <目录>      DSH 数据目录，默认 %USERPROFILE%\.dsh
 *   --backup-dir <目录> 备份位置，默认 %USERPROFILE%\.dsh-backups\<时间戳>
 *   --no-backup        不备份（不建议）
 *   --no-rename        只改 DSH 内部记录，不动磁盘目录（目录已经手动搬过时用）
 *   --force            即使检测到 DSH 正在运行也继续（危险，不推荐）
 *   --dry              等价于不加 --apply（兼容旧脚本写法）
 *
 * 要求：Node >= 22.15（用到内置 zstd）；执行前 DSH 必须完全退出；
 * 脚本可重复执行，中断后重跑会接着把没搬完的会话搬完。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const isWin = process.platform === 'win32';
const log = (...m) => console.log(...m);
const warn = (...m) => console.error(...m);

// ------------------------------------------------------------------ arguments
function defaultRoot() {
  const home = os.homedir();
  return path.join(home, '.dsh');
}

function usage() {
  console.log(`dsh-workspace-mover —— 移动 / 重命名 DSH 工作区目录

  node move-workspace.mjs --old <旧路径> --new <新路径> [选项]

  --apply             真正写入（默认只预演）
  --verify            只体检，不修改
  --root <目录>       DSH 数据目录，默认 ${defaultRoot()}
  --backup-dir <目录> 备份位置，默认 ~/.dsh-backups/<时间戳>
  --no-backup         跳过备份
  --no-rename         不移动磁盘目录，只改 DSH 内部记录
  --force             检测到 DSH 正在运行时也继续
  --dry               兼容旧脚本：只预演
  -h, --help          显示本帮助`);
}

function parseArgs(argv) {
  const o = {
    root: defaultRoot(),
    apply: false,
    verify: false,
    force: false,
    backup: true,
    backupDir: null,
    rename: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} 需要一个值`);
      return v;
    };
    switch (a) {
      case '--old': o.old = val(); break;
      case '--new': o.new = val(); break;
      case '--root': o.root = val(); break;
      case '--backup-dir': o.backupDir = val(); break;
      case '--apply': o.apply = true; break;
      case '--dry': o.apply = false; break;
      case '--verify': o.verify = true; break;
      case '--force': o.force = true; break;
      case '--no-backup': o.backup = false; break;
      case '--no-rename': o.rename = false; break;
      case '-h': case '--help': o.help = true; break;
      default: throw new Error(`未知参数：${a}（用 --help 查看用法）`);
    }
  }
  return o;
}

// ------------------------------------------------------- path normalization
/** DSH 存的是 realpath 规范化后的路径；这里尽量对齐，避免大小写/短名/斜杠差异。 */
function canonical(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    try {
      return path.join(fs.realpathSync(parent), path.basename(abs));
    } catch {
      return abs;
    }
  }
}

/** 比较用的键：Windows 不区分大小写。 */
function pathKey(p) {
  const c = canonical(p);
  return isWin ? c.toLowerCase() : c;
}

function samePath(a, b) {
  return pathKey(a) === pathKey(b);
}

function isInside(child, parent) {
  const rel = path.relative(canonical(parent), canonical(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function fullyQualified(p) {
  if (!isWin) return path.isAbsolute(p);
  const parsed = path.win32.parse(p);
  return path.win32.isAbsolute(p) && parsed.root !== '\\' && parsed.root !== '/';
}

// ------------------------------------ DSH 目录名编码（与 format.ts 完全一致）
function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

// ------------------------------------------- zstd 帧扫描（与 zstd.ts 的布局一致）
const ZSTD_MAGIC = 0xfd2fb528;
const CHECKSUM_OPTIONS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
const LOG_NAME = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/;

function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`不是合法的 zstd 日志：偏移 ${offset} 处 magic 不对`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) throw new Error('zstd 日志里有保留块类型');
      offset += blockType === 0x01 ? 1 : blockSize;
      if (lastBlock) break;
    }
    if (checksum) offset += 4;
    frames.push({ start, end: offset });
  }
  return { frames };
}

/** 读出会话文件的第一条记录（header）以及需要原样保留的其余字节。 */
function inspectLog(file) {
  const raw = fs.readFileSync(file);
  const compressed = file.endsWith('.zstd');
  let headText;
  let headEnd = 0;
  let torn = false;

  if (compressed) {
    if (typeof zlib.zstdDecompressSync !== 'function') {
      throw new Error('当前 Node 不支持 zstd，需要 Node >= 22.15');
    }
    const scan = scanZstdFrames(raw);
    if (scan.frames.length === 0) throw new Error('没有完整的 zstd 帧（文件是空的？）');
    headEnd = scan.frames[0].end;
    headText = zlib.zstdDecompressSync(raw.subarray(scan.frames[0].start, headEnd)).toString('utf8');
    torn = scan.tornStart !== undefined;
  } else {
    headText = raw.toString('utf8');
  }

  const nl = headText.indexOf('\n');
  const headLine = nl === -1 ? headText : headText.slice(0, nl);
  const restText = nl === -1 ? '' : headText.slice(nl);
  let header;
  try {
    header = JSON.parse(headLine);
  } catch {
    throw new Error('第一行不是 JSON');
  }
  return { file, raw, compressed, header, headLine, restText, tail: raw.subarray(headEnd), torn };
}

/** 把 header.cwd 改成 newCwd；返回新的文件内容（不落盘）。 */
function buildRewritten(logInfo, header) {
  const nextLine = JSON.stringify(header);
  if (logInfo.compressed) {
    const frame = zlib.zstdCompressSync(nextLine + logInfo.restText, CHECKSUM_OPTIONS);
    return Buffer.concat([frame, logInfo.tail]);
  }
  return Buffer.from(nextLine + logInfo.restText, 'utf8');
}

function writeAtomic(file, buf) {
  const tmp = `${file}.mover-tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
}

// --------------------------------------------------------------------- helpers
function listDir(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
}

function readJson(file) {
  // 兼容带 BOM 的文件（Windows PowerShell 的 Set-Content/Add-Content 会写 BOM）
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.mover-tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function findLogFile(sessionDir) {
  const entry = listDir(sessionDir).find((e) => e.isFile() && LOG_NAME.test(e.name));
  return entry ? path.join(sessionDir, entry.name) : null;
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function fmtMB(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function dshRunning() {
  if (!isWin) return null;
  try {
    const out = execFileSync(
      'tasklist',
      ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return /DeepSeek Harness\.exe/i.test(out);
  } catch {
    return null; // 查不到就当查不到，由调用方提示
  }
}

// ---------------------------------------------------------------------- backup
class Backup {
  constructor(dir) {
    this.dir = dir;
    this.entries = [];
    this.bytes = 0;
  }

  add(src, rel) {
    const dest = path.join(this.dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    const size = fs.statSync(src).size;
    this.bytes += size;
    this.entries.push({ rel, bytes: size });
  }

  finish(manifest) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(
      path.join(this.dir, 'manifest.json'),
      `${JSON.stringify({ ...manifest, entries: this.entries, bytes: this.bytes }, null, 2)}\n`,
      'utf8',
    );
  }
}

// ------------------------------------------------------------------ migration
function migrate(o) {
  const oldCwd = canonical(o.old);
  const newCwd = canonical(o.new);
  const root = canonical(o.root);
  const sessionsRoot = path.join(root, 'sessions');
  const workspaceFile = path.join(root, 'storages', 'workspace.json');
  const projCacheRoot = path.join(root, 'storages', 'session_projcache', 'sessions');
  const oldKey = projectKey(oldCwd);
  const newKey = projectKey(newCwd);
  const oldProjectDir = path.join(sessionsRoot, oldKey);
  const newProjectDir = path.join(sessionsRoot, newKey);

  // ---- 参数与状态检查
  if (!fs.existsSync(root)) throw new Error(`DSH 数据目录不存在：${root}`);
  if (samePath(oldCwd, newCwd)) throw new Error('旧路径和新路径相同');
  if (isInside(newCwd, oldCwd) || isInside(oldCwd, newCwd)) throw new Error('新旧路径不能互相包含');
  if (isInside(oldCwd, root) || isInside(newCwd, root)) throw new Error('工作区不能位于 DSH 数据目录内部');
  if (!o.rename) {
    // 只改记录：目录应当已经被移动到新路径
    if (!fs.existsSync(newCwd)) throw new Error(`--no-rename 要求新路径已经存在：${newCwd}`);
  }

  const running = dshRunning();
  // 预演和体检是只读的，DSH 开着也没关系；真正写盘前必须让它退出。
  if (running === true && o.apply && !o.force) {
    throw new Error('检测到 DeepSeek Harness 正在运行。请先从托盘完全退出（右键 → 退出），或加 --force');
  }
  if (running === null) warn('提示：无法确认 DSH 是否在运行，请自行确认它已完全退出。');

  log('DSH 数据目录 :', root);
  log('旧路径       :', oldCwd, `(${oldKey})`);
  log('新路径       :', newCwd, `(${newKey})`);
  log('模式         :', o.apply ? '执行' : '预演（不会修改任何文件）');
  log('');

  // ---- 收集要处理的会话
  const plan = { sessions: [], skipped: [] };
  for (const projectEnt of listDir(sessionsRoot)) {
    if (!projectEnt.isDirectory()) continue;
    const projectDir = path.join(sessionsRoot, projectEnt.name);
    for (const sessionEnt of listDir(projectDir)) {
      if (!sessionEnt.isDirectory()) continue;
      const sessionDir = path.join(projectDir, sessionEnt.name);
      const logFile = findLogFile(sessionDir);
      if (!logFile) continue;
      let info;
      try {
        info = inspectLog(logFile);
      } catch (e) {
        plan.skipped.push({ id: sessionEnt.name, why: `读不了：${e.message}` });
        continue;
      }
      const cwd = info.header?.cwd;
      if (typeof cwd !== 'string') continue;
      const cwdKey = pathKey(cwd);
      const isOld = cwdKey === pathKey(oldCwd);
      // header 已经是新路径、但会话目录还留在旧项目目录下（上次跑到一半被打断）→ 只搬不改
      const misplaced = pathKey(path.dirname(sessionDir)) !== pathKey(newProjectDir);
      if (!isOld && !(cwdKey === pathKey(newCwd) && misplaced)) continue;
      plan.sessions.push({
        id: sessionEnt.name,
        dir: sessionDir,
        file: logFile,
        info,
        target: path.join(newProjectDir, sessionEnt.name),
        rewrite: isOld,
        move: misplaced,
      });
    }
  }

  // ---- 备份
  let backup = null;
  if (o.apply && o.backup) {
    const dir = o.backupDir ? path.resolve(o.backupDir) : path.join(os.homedir(), '.dsh-backups', stamp());
    backup = new Backup(dir);
    if (fs.existsSync(workspaceFile)) backup.add(workspaceFile, 'workspace.json');
    for (const ent of listDir(projCacheRoot)) {
      if (ent.isFile() && ent.name.endsWith('.json')) {
        backup.add(path.join(projCacheRoot, ent.name), path.join('session_projcache', ent.name));
      }
    }
    for (const s of plan.sessions) {
      if (s.rewrite) backup.add(s.file, path.join('sessions', oldKey, s.id, path.basename(s.file)));
    }
    backup.finish({ old: oldCwd, new: newCwd, root, at: new Date().toISOString() });
    log(`[0/5] 已备份到 ${dir}（${backup.entries.length} 个文件，${fmtMB(backup.bytes)}）`);
    log('');
  } else if (o.apply) {
    warn('警告：--no-backup，出问题将无法从脚本恢复。');
  }

  // ---- 1. 磁盘目录改名
  const oldExists = fs.existsSync(oldCwd);
  const newExists = fs.existsSync(newCwd);
  if (o.rename) {
    if (oldExists && newExists) throw new Error(`旧路径和新路径同时存在，请先确认：\n  ${oldCwd}\n  ${newCwd}`);
    if (oldExists && !newExists) {
      log(`[1/5] 重命名目录：${oldCwd} -> ${newCwd}`);
      if (o.apply) fs.renameSync(oldCwd, newCwd);
    } else if (!oldExists && newExists) {
      log(`[1/5] 目录已经是新名字，跳过改名：${newCwd}`);
    } else {
      throw new Error('旧路径和新路径都不存在，无法继续');
    }
  } else {
    log('[1/5] --no-rename：跳过磁盘改名');
  }

  // ---- 2. 会话文件：改 header.cwd，并把会话目录搬到新项目目录
  log('');
  log(`[2/5] 会话文件：命中 ${plan.sessions.length} 个`);
  let rewritten = 0;
  let moved = 0;
  for (const s of plan.sessions) {
    if (o.apply) {
      if (s.rewrite) {
        writeAtomic(s.file, buildRewritten(s.info, { ...s.info.header, cwd: newCwd }));
        rewritten++;
      }
      if (s.move) {
        if (fs.existsSync(s.target)) throw new Error(`目标会话目录已存在，拒绝覆盖：${s.target}`);
        fs.mkdirSync(newProjectDir, { recursive: true });
        fs.renameSync(s.dir, s.target);
        moved++;
      }
    } else {
      if (s.rewrite) rewritten++;
      if (s.move) moved++;
      const what = [s.rewrite ? `改写 cwd 为 ${newCwd}` : 'header 已是新路径', s.move ? '搬到新项目目录' : '']
        .filter(Boolean)
        .join('，');
      log(`  - ${s.id}: ${what}`);
    }
    if (s.info.torn) warn(`  ! ${s.id}: 文件末尾有未写完的帧，已原样保留（DSH 会自行忽略）`);
  }
  log(`  改写头部 ${rewritten} 个，搬移 ${moved} 个`);

  for (const s of plan.skipped) log(`  ! 跳过 ${s.id}: ${s.why}`);

  if (o.apply) {
    // 清掉搬空了的旧项目目录
    if (fs.existsSync(oldProjectDir) && pathKey(oldProjectDir) !== pathKey(newProjectDir)) {
      if (listDir(oldProjectDir).length === 0) {
        fs.rmdirSync(oldProjectDir);
        log(`  删除空的旧项目目录 ${oldKey}`);
      }
    }
  }

  // ---- 3. 工作区注册表
  log('');
  log('[3/5] 工作区注册表');
  if (!fs.existsSync(workspaceFile)) {
    log('  没有 workspace.json，跳过');
  } else {
    const workspace = readJson(workspaceFile);
    let touched = 0;
    for (const [id, record] of Object.entries(workspace.tables?.workspaces ?? {})) {
      if (typeof record.path !== 'string') continue;
      if (pathKey(record.path) === pathKey(newCwd)) continue;
      if (pathKey(record.path) !== pathKey(oldCwd)) continue;
      log(`  ${id}: ${record.path} -> ${newCwd}（标题保持 ${JSON.stringify(record.title)}）`);
      record.path = newCwd;
      record.updatedAt = new Date().toISOString();
      touched++;
    }
    const clash = Object.values(workspace.tables?.workspaces ?? {}).filter(
      (r) => typeof r.path === 'string' && pathKey(r.path) === pathKey(newCwd),
    ).length;
    if (clash > 1) throw new Error(`有 ${clash} 个工作区指向 ${newCwd}，请人工检查`);
    if (touched === 0) log('  没有需要改的记录');
    if (o.apply && touched > 0) writeJsonAtomic(workspaceFile, workspace);
  }

  // ---- 4. 会话投影缓存
  log('');
  log('[4/5] 会话投影缓存');
  let cacheTouched = 0;
  for (const ent of listDir(projCacheRoot)) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const file = path.join(projCacheRoot, ent.name);
    let doc;
    try {
      doc = readJson(file);
    } catch {
      warn(`  ! 跳过无法解析的 ${ent.name}`);
      continue;
    }
    let changed = false;
    const identity = doc?.record?.identity;
    if (identity && typeof identity.cwd === 'string' && pathKey(identity.cwd) === pathKey(oldCwd)) {
      identity.cwd = newCwd;
      changed = true;
    }
    const wd = doc?.record?.rows?.workingDirectory;
    if (wd && typeof wd.val === 'string' && pathKey(wd.val) === pathKey(oldCwd)) {
      wd.val = newCwd;
      changed = true;
    }
    if (changed) {
      cacheTouched++;
      if (o.apply) writeJsonAtomic(file, doc);
    }
  }
  log(`  需要更新 ${cacheTouched} 个投影缓存`);

  // ---- 5. 体检
  log('');
  log('[5/5] 体检');
  const problems = [];
  if (o.apply) {
    problems.push(...verify({ root, oldCwd, newCwd, rename: o.rename }));
  } else {
    log('  预演模式，跳过');
  }

  log('');
  if (!o.apply) {
    log('=== 预演结束：没有写入任何文件。加 --apply 真正执行。===');
    return 0;
  }
  if (problems.length > 0) {
    warn(`=== 迁移已执行，但体检发现 ${problems.length} 个问题 ===`);
    for (const p of problems) warn(`  - ${p}`);
    return 2;
  }
  log('=== 迁移完成，体检通过 ===');
  return 0;
}

// -------------------------------------------------------------------- verify
/** 体检：目录名与 header.cwd 是否自洽、是否还有残留的旧路径。 */
function verify({ root, oldCwd, newCwd, rename }) {
  const problems = [];
  const sessionsRoot = path.join(root, 'sessions');
  const oldKey = pathKey(oldCwd);

  for (const projectEnt of listDir(sessionsRoot)) {
    if (!projectEnt.isDirectory()) continue;
    const projectDir = path.join(sessionsRoot, projectEnt.name);
    for (const sessionEnt of listDir(projectDir)) {
      if (!sessionEnt.isDirectory()) continue;
      const logFile = findLogFile(path.join(projectDir, sessionEnt.name));
      if (!logFile) continue;
      let info;
      try {
        info = inspectLog(logFile);
      } catch (e) {
        problems.push(`${projectEnt.name}/${sessionEnt.name}: 读不了会话文件（${e.message}）`);
        continue;
      }
      const cwd = info.header?.cwd;
      if (typeof cwd !== 'string') continue; // 无 cwd 的会话在 _no-cwd 下，不参与本工具
      const expected = projectKey(cwd);
      if (expected !== projectEnt.name) {
        problems.push(`${projectEnt.name}/${sessionEnt.name}: 目录名与 header.cwd 不符（应为 ${expected}）`);
      }
      if (pathKey(cwd) === oldKey) {
        problems.push(`${projectEnt.name}/${sessionEnt.name}: header.cwd 仍是旧路径`);
      }
    }
  }

  // 扫描 storages 下的 JSON 值，看是否还残留旧路径
  const storages = path.join(root, 'storages');
  const walk = (dir) => {
    for (const ent of listDir(dir)) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(p);
        continue;
      }
      if (!ent.name.endsWith('.json') || ent.name.includes('.before-rename') || ent.name.endsWith('.mover-tmp')) continue;
      let doc;
      try {
        doc = readJson(p);
      } catch {
        continue;
      }
      const hit = findPathValue(doc, oldCwd);
      if (hit) problems.push(`${path.relative(root, p)}: 仍记录着旧路径（${hit}）`);
    }
  };
  walk(storages);

  if (rename) {
    if (fs.existsSync(oldCwd)) problems.push(`旧目录仍然存在：${oldCwd}`);
    if (!fs.existsSync(newCwd)) problems.push(`新目录不存在：${newCwd}`);
  }

  const newProjectDir = path.join(sessionsRoot, projectKey(newCwd));
  let ready = 0;
  for (const ent of listDir(newProjectDir)) {
    if (ent.isDirectory() && findLogFile(path.join(newProjectDir, ent.name))) ready++;
  }
  log(`  新项目目录下就绪会话：${ready} 个`);
  if (problems.length === 0) log('  目录名、header.cwd、注册表、投影缓存均自洽');
  return problems;
}

function findPathValue(node, target) {
  const wanted = pathKey(target);
  const seen = new Set();
  const walk = (v, trail) => {
    if (typeof v === 'string') {
      if (v.length > 2 && /[\\/:]/.test(v)) {
        try {
          if (pathKey(v) === wanted) return trail;
        } catch {
          return null;
        }
      }
      return null;
    }
    if (v === null || typeof v !== 'object' || seen.has(v)) return null;
    seen.add(v);
    for (const [k, child] of Object.entries(v)) {
      const hit = walk(child, trail ? `${trail}.${k}` : k);
      if (hit) return hit;
    }
    return null;
  };
  return walk(node, '');
}

// ---------------------------------------------------------------------- entry
function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    warn(e.message);
    usage();
    return 1;
  }
  if (o.help) {
    usage();
    return 0;
  }
  if (!o.old || !o.new) {
    warn('必须同时给出 --old 和 --new');
    usage();
    return 1;
  }
  if (!fullyQualified(o.old) || !fullyQualified(o.new)) {
    warn('路径必须是完整绝对路径（带盘符），例如 E:\\我的项目');
    return 1;
  }
  if (typeof zlib.zstdDecompressSync !== 'function') {
    warn('当前 Node 不支持 zstd，请升级到 Node >= 22.15');
    return 1;
  }

  try {
    if (o.verify) {
      const oldCwd = canonical(o.old);
      const newCwd = canonical(o.new);
      log(`体检：${oldCwd} -> ${newCwd}`);
      const problems = verify({ root: canonical(o.root), oldCwd, newCwd, rename: o.rename });
      if (problems.length > 0) {
        for (const p of problems) warn(`  - ${p}`);
        return 2;
      }
      log('体检通过');
      return 0;
    }
    return migrate(o);
  } catch (e) {
    warn(`失败：${e.message}`);
    return 1;
  }
}

process.exitCode = main();
