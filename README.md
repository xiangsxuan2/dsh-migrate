# dsh-migrate

DSH（DeepSeek Harness）工作区目录迁移的整理结果。

2026-12-05 实战：把工作区 `E:\鲁迅的朋友圈` 改名为 `E:\名流`，23 个会话全部保留、
迁移后体检通过。这里留下的是从那一次里提炼出来的、可以重复使用的部分。

## 有用的部分

- **[`dsh-workspace-mover/`](dsh-workspace-mover/README.md)** —— 通用工具，见其 README：
  - `move-workspace.mjs`：预演 / 执行 / 体检，参数化（`--old` `--new` `--root` `--dry` `--apply`）
  - `run.ps1` + `dsh-move-workspace.cmd`：等 DSH 退出 → 备份 → 迁移 → 自动重开
  - `self-test.mjs`：在临时目录里造数据，跑完整流程并逐项断言
- **技能 `dsh-move-workspace`**（装在 `~/.dsh/skills/dsh-move-workspace/SKILL.md`）：
  下次直接说“把某工作区改名/搬家”，会话里就能发现它；里面也记了实现要点，工具丢了也能重建。

快速用法：

```powershell
# 预演（DSH 开着也能跑）
node dsh-workspace-mover\move-workspace.mjs --old "E:\旧名字" --new "E:\新名字"
# 真正执行（先完全退出 DSH）
node dsh-workspace-mover\move-workspace.mjs --old "E:\旧名字" --new "E:\新名字" --apply
```

## 留在磁盘上、但没有入库的东西

- `migrate.mjs`、`finish.ps1`、`一键迁移并重开DSH.cmd`：那次实战的一次性脚本（路径写死），
  已被 `dsh-workspace-mover/` 取代，留作对照。
- `recon.mjs`、`asar*.mjs`、`ls*.mjs`、`scan.mjs`、`search.mjs`、`verify*.mjs`：逆向排查用的临时脚本。
- `*.ts.txt`：从 `app.asar` 里扒出来的 DSH 源码片段（`format.ts`、`persist-index.ts` 等），
  是 `projectKey` 编码和会话文件格式的依据。
- `backup-*/`：那次迁移前的备份（`workspace.json`、投影缓存、会话文件）。
- `migrate-run.log`：那次的执行日志。
