# DSH 工作区改名 / 移动工具

把一个 DeepSeek Harness 工作区目录（就是会话区显示为“工作区”的那个文件夹）改名或搬到别处，
并把 DSH 内部所有按绝对路径记录的地方一起修正。改完会话照常能打开，历史消息不丢。

这份工具是从 2026-12-05 那次实战（`E:\鲁迅的朋友圈` → `E:\名流`，23 个会话）里整理出来的可复用版本：
去掉了写死的路径和日志位置，加了备份、体检和自测。

## 为什么不能只改文件夹名

DSH 在四个地方各记了一份绝对路径，只改磁盘目录会立刻出问题：

| 位置 | 内容 | 不改的后果 |
| --- | --- | --- |
| `sessions/<按 cwd 编码的目录名>/<会话ID>/session.v*.jsonl(.zstd)` | 目录名 = 该会话 `header.cwd` 的编码 | 读取时报 `corrupt session log ... header id and cwd identify ...` |
| 会话文件第一帧的 `header.cwd` | 创建会话时的工作目录 | 工作区里看不到这些会话，或按旧路径找不到 |
| `storages/workspace.json` 的 `tables.workspaces[*].path` | 工作区注册表 | 工作区列表指向不存在的目录 / 出现“幽灵”条目 |
| `storages/session_projcache/sessions/*.json` 的 `identity.cwd`、`rows.workingDirectory.val` | 会话投影缓存 | 侧栏显示旧路径，直到缓存重建 |

目录名编码规则（`format.ts` 的 `projectKey`）：`/`、`\`、`:` 合并成一个 `-`；
`[A-Za-z0-9._-]` 之外（含 `~` 和中文）按 UTF-16 码元写成 `~XXXX`；
首尾包 `--`，超过 251 字符截断。例：`E:\名流` → `--E-~540D~6D41--`。

会话文件是 zstd 分帧追加的，只有第一帧是 header；所以只重写第一帧，后面原样保留。
文件末尾如果有没写完的半截帧（崩溃残留），DSH 本来就会忽略，工具也原样留着。

## 前置条件

- Node.js **>= 22.15**（用到内置 zstd）。
- 迁移前 **完全退出 DSH**（托盘图标右键 → 退出）；开着写会损坏会话。工具会检测并拒绝，
  预演/体检是只读的，可以开着跑。
- 目标路径必须还不存在（改名/移动语义）；同一磁盘内的 `rename` 是瞬时的。

## 用法

先在数据目录上预演，看清楚它要做什么（不会写任何文件）：

```powershell
node move-workspace.mjs --old "E:\旧名字" --new "E:\新名字"
```

确认后执行：

```powershell
node move-workspace.mjs --old "E:\旧名字" --new "E:\新名字" --apply
```

执行完会自动体检；也可以随时单独体检：

```powershell
node move-workspace.mjs --old "E:\旧名字" --new "E:\新名字" --verify
```

双击 `dsh-move-workspace.cmd`，或跑 `run.ps1`，则是完整流程：
等 DSH 退出 → 备份 → 迁移 → 自动重开 DSH，并把过程写进 `logs\`。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File run.ps1 -Old "E:\旧名字" -New "E:\新名字"
```

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--apply` | 真正写入（默认只预演） |
| `--verify` | 只体检：目录名/header/注册表/缓存是否自洽，有没有残留旧路径 |
| `--root <目录>` | DSH 数据目录，默认 `%USERPROFILE%\.dsh` |
| `--backup-dir <目录>` | 备份位置，默认 `~/.dsh-backups/<时间戳>` |
| `--no-backup` | 不备份（不建议） |
| `--no-rename` | 磁盘目录已经手动搬好了，只改 DSH 内部记录 |
| `--force` | 检测到 DSH 在运行也继续（危险） |

## 备份与恢复

默认把**会被改动的文件**（`workspace.json`、全部投影缓存、每个要改 header 的会话文件）
按原目录结构拷到 `~/.dsh-backups/<时间戳>/`，并写一份 `manifest.json`。

恢复：先退出 DSH，把备份里的文件按相对路径拷回 `~/.dsh` 下，再把新目录改回旧名字。
脚本本身可重复执行：中断后重跑会接着把没搬完的会话搬完，包括
“header 已经改成新路径、但会话目录还留在旧项目目录下”这种半途状态（只搬不改）。

## 自测

```powershell
node self-test.mjs
```

在临时目录里造一份小号数据目录（zstd 会话、明文会话、无关工作区、末尾半截帧），
跑一遍迁移，断言：header 改写、目录名编码、事件逐条保留、注册表/缓存更新、无关数据不动、
备份可用、`--verify` 通过、重复执行幂等、半途中断后续跑只搬不改。全部通过会打印“全部通过”。

## 已知限制

- 只处理默认（或 `--root` 指定）的数据目录；多 profile 需要多次执行。
- 工作区路径必须是完整绝对路径；DSH 内部存的是 realpath 规范化后的写法，工具会尽量对齐。
- 迁移前后路径必须在同一磁盘上（跨盘会退化成复制，脚本直接用 `rename`，跨盘会失败）。
- 不处理 `sessions` 之外的附件、终端历史等与 cwd 无关的数据。
- 旧脚本遗留下来的 `storages/workspace.json.before-rename` 之类的副本不会被更新，
  体检时会跳过它们；确认无碍后可以自行删掉。
