## Context

- `Engine.presaveOnce` 与 `Engine.stepOnce` 在进入云端空间计划（`SpaceManager.ensure`）前调用 `Restore.checkSource`，空间满足后才调用 `Restore.ensure`。`checkSource` 调用 `Store.beginOperation(..., "restore", { sent: false })` 创建 `intent`，只在抛错时确认关闭；空间不足或中途退出时这条 `intent` 永远留在 `operations` 中。
- `Store.forgettable` 拒绝任何存在 `operations.status<>'confirmed'` 或 `pauses.file_id=f.id` 的文件；`Store.shareForgettable` 与 `Store.releaseTargets` 拒绝任何存在 `scans.status='active'` 的分享。
- 扫描被 `cancel` 中断、或遇到网络/限流调用 `scanRetry` 后，活动扫描行保持 `status='active'`，而 `nextScan` 不再选择已取消分享。
- 界面中 `x` 目前只对已完成/已取消的无副本任务提供删除记录，对未取消、未转存的任务返回 `copy_absent`。

## Goals / Non-Goals

**Goals:**
- 消除导致未转存任务取消后无法删除的三个根因，且兼容旧任务库里已经残留的未发送 `restore` 意图与已取消分享的活动扫描行。
- 允许用户对尚未转存（无云端副本、无未确认外部操作）的单个文件或整份未转存分享直接按 `x` 经确认后删除，不必先按 `c` 取消。
- 保持混合分享按 `x` 与 `X` 全部释放的安全边界：绝不误删仍在排队的未取消任务，也不删除已发出但结果未知的外部操作记录。

**Non-Goals:**
- 不改变已有云端副本的未完成文件按 `x` 的语义（仍为释放云端副本并保留断点）。
- 不允许 `X` 全部释放删除未取消的排队或等待中任务。
- 不改变任务库结构版本（无需 schema migration）。

## Decisions

### 1. `Restore.checkSource` 不创建 `operations` 意图，任务库排除明确未发出的 `restore` 意图
- `checkSource` 只读校验来源（`/drive/v1/share` 与 `/drive/v1/share/file_info`）。若发现库中已有同文件未发出的 `restore` 意图（例如旧版本或崩溃残留），直接标为 `confirmed`（`superseded_before_submit` 或 `not_submitted`），不再新建 `intent`。
- `Restore.ensure` 负责在准备提交转存前取代旧访问资料的未发送意图并创建 `intent`；提交前发生任何异常或中断都在 `catch` 中标为 `confirmed (not_submitted)`。
- 在 `Store` 中定义 `pendingOperation`：`o.status<>'confirmed' AND NOT (o.kind='restore' AND o.status='intent' AND json_extract(o.payload_json,'$.sent')=0)`。
  - 只排除显式 `{ sent: false }`（SQLite `json_extract` 为 `0`）；不含 `sent` 字段的 `restore` 意图（如既有测试中 `beginOperation(..., "restore")`）以及所有 `publish`、`delete`、已发送的 `restore`（`sent: true`）仍视为未确认操作。
  - `forgettable`、`removable`、`retry`、`secretReferenced` 统一使用 `pendingOperation`，使旧库遗留记录升级后即可直接删除或正常重试。

### 2. 活动扫描的清理与分享删除保护
- 新增 `Store.finishActiveScan(accountId, shareId)`：把指定分享的 `scans.status='active'` 标为 `failed`，并将 `shares.scan_status='active'` 同步更新为 `failed`（保留既有 `last_error`）。
- 调用点：`RuntimeSession.apply` 处理 `cancel` 且 `stopScan` 返回之后、`cli.ts` 处理 `cancel` 之后、`Engine.scanOnce` 因中断退出且分享已取消时。
- `Store.shareForgettable` 对已取消且无文件的分享不再因遗留 `scans.status='active'` 拒绝删除（兼容旧库与直接调用）；仍要求分享不在内存中扫描。`Engine` 跟踪 `scanningShare` 与 `releasingShares`/`stoppingShares`，`Store.nextScan` 排除正在停止/删除的分享，避免并发竞态。
- `shareScanning` 增加 `!share.cancelled && !share.paused`，空分享在取消或暂停后不再显示「扫描中…」和动态图标。

### 3. 串行步骤预检阶段的取消竞态与路径暂停处理
- `Engine` 以 `stepTarget: ActiveTarget | null` 跟踪串行步骤当前处理的文件与分享，暴露 `isStepping(id)` 给 `RuntimeSession.interrupts`：即使尚未发出 `saving`/`downloading` 事件，取消或暂停当前步骤目标也会先中断步骤再执行。
- `Engine.pause` 在为 `local_space` / `target_unavailable` 写入文件级暂停前检查该文件及所属分享是否已取消，已取消则跳过；`presaveOnce` 与 `stepOnce` 在调用 `restore.ensure` 前同样复查取消状态。
- `forgettable` 与 `removable` 不再被指向该文件的 `local_space` / `target_unavailable` 暂停阻塞；`Store.forgetFile` 在同一事务中删除指向该文件的路径暂停（`traffic_quota` 仍保持保护）。

### 4. 单项 `x` 直接删除未转存的未完成任务
- 区分 `forgettable`（已完成或已取消，适用于 `X` 全部释放、副本释放后自动删记录及混合分享清理）与 `removable`（无云端副本、无共享副本归属冲突、无 `pendingOperation`、无非路径暂停，额外覆盖未完成未取消的无副本文件）。
- `Store.releaseTargets(accountId, id)` 规则：
  - `id === null`（`X` 全部释放）：保持不变，只选已完成与已取消任务。
  - 单个文件 `id`：若无保留中副本、也非 `forgettable` 且未被 `busy`/`notOwned` 拦截，则检查该文件是否满足 `removableUnfinished`；满足时纳入待删未完成列表；若存在未确认外部操作，返回 `reason: "needs_reconciliation"`。
  - 单个分享 `id`：先按原规则收集保留中副本、`forgettable` 文件与已取消空分享。只有当三者皆空且无 `busy`/`notOwned` 时，才判断该分享是否为纯未转存分享（分享内没有任何非 `deleted` 副本、没有任何未确认外部操作与非路径暂停）：
    - 无文件时，将该分享纳入待删分享并标记为未完成分享；
    - 有文件且全部满足 `removableUnfinished` 时，纳入全部文件并标记该分享一并删除；
    - 若存在未确认外部操作，返回 `reason: "needs_reconciliation"`。
- `Engine.releaseTargets` 与 `Engine.release`：
  - 若整份未完成分享中有任一文件在执行中（`pool` / `stepTarget` / `presaveTarget` / `releasing`），整份返回 `copy_in_use`，不做部分删除。
  - 分享正在扫描且是可删除的纯未转存分享时，预览放行；用户确认后，`RuntimeSession.apply` 通过 `beginShareRemoval` 锁定分享不再被重新扫描、`stopScan` 停下扫描，再交由 `Engine.release` 删除文件记录、临时文件、分享记录与访问资料。
- `ReleasePreview` 沿用现有结构：`copies === 0` 时 `unfinished` 表示待删除记录中属于未完成且未取消的数量。`TuiApp` 据此选择「未完成任务记录」的标题与说明文案（中英日三语），清晰告知不再下载且删除未完成临时文件。
