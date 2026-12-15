## Why

用户把新分享添加到软件后，若任务还未转存到云盘，会出现「可以按 `c` 取消，却无法按 `x`/`X` 删除」的故障，同时未转存的任务也不能直接按 `x` 确认消除：

1. **来源核对泄漏未发出的转存意图**：`Restore.checkSource` 在核对分享来源前向 `operations` 写入一条 `kind='restore'、status='intent'、sent:false` 的记录，但只在失败时关闭，核对成功返回后留给 `Restore.ensure`。当随后的 `SpaceManager.ensure` 返回云盘空间不足（`waiting_space` / `waiting_sync`）、单文件超过总容量（`too_large`）或中途出错/被中断时，`Restore.ensure` 不会执行，这条从未提交到服务端的意图一直留在库里，导致 `Store.forgettable` 返回 `false`，文件及所属分享取消后也永远删不掉。
2. **扫描中或重试中的分享取消后残留活动扫描**：取消正在扫描、等待扫描重试或因暂停中断的分享时，`scans` 表中的 `status='active'` 记录不会被结束，`Store.releaseTargets` 与 `Store.shareForgettable` 因此拒绝删除该分享；同时 `shareScanning` 未排除已取消或暂停的分享，导致 0 文件的已取消分享仍显示「扫描中…」。
3. **串行步骤发出 `saving` 事件前取消的竞态**：`RuntimeSession.track` 在收到 `saving` 或 `downloading` 事件前未跟踪步骤目标，导致在本地空间预检阶段取消文件时步骤不被中断，随后可能把已取消文件写入 `pauses` 表并阻塞删除。
4. **未转存任务需先取消才能删除**：选中尚无云端副本、也没有未确认外部操作的未完成文件或整份未转存分享直接按 `x` 时，目前只提示「没有可释放的云端副本」，用户无法直接确认删除；存在真正未确认的外部操作时也误报「没有可释放的云端副本」。

## What Changes

- `Restore.checkSource` 改为纯只读来源核对，不再创建或遗留未发出的 `restore` 意图；`Restore.ensure` 负责取代旧访问资料的未发送意图。任务库判断未确认外部操作时排除明确标记 `sent:false` 的未发送转存意图，使旧库中已卡住的任务升级后即可直接删除。
- 取消分享停止扫描后（以及 CLI `cancel` 时）结束其活动扫描；已取消分享不再因历史 `scans.status='active'` 记录被禁止删除；主面板 `shareScanning` 排除已取消与暂停的分享。
- 会话通过引擎跟踪串行步骤当前目标，在发出 `saving`/`downloading` 之前也能及时中断；引擎在写入路径暂停或进入转存前复查取消状态，避免为已取消文件挂上暂停；删除文件记录时同步清理指向该文件的路径暂停。
- 放宽单项 `x` 操作：对云盘中没有副本、也没有未确认外部操作的单个未完成文件，或整个尚未产生云端副本与已完成记录的分享，用户可以直接按 `x` 经确认后删除任务记录（及未完成临时文件），无需先按 `c` 取消；若分享正在扫描，确认后先安全停止扫描再删除。混合分享的 `x` 与 `X` 全部释放保持原有边界，不误删未取消的排队任务。
- 因存在未确认外部操作而无法删除时，返回 `needs_reconciliation` 明确说明原因，不再误报 `copy_absent`。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `cloud-space-reclamation`：“用户手动释放云端副本”——支持直接按 `x` 确认删除尚无云端副本且无未确认外部操作的单个未完成文件或整份未转存分享；未发出的来源核对与已停止的扫描不再阻碍删除；存在未确认外部操作时明确提示需要核对。
- `transfer-queue`：“显式取消与保留记录”与“接收后立即扫描分享”——取消分享后结束其活动扫描，取消串行步骤预检中的文件时先安全中断步骤且不为其挂上路径暂停。
- `terminal-ui`：“单项与全部操作按键”与“任务面板与进度展示”——未转存任务直接按 `x` 显示明确的未完成任务删除确认框（三语同步）；已取消或暂停的空分享不再显示「扫描中…」与动态图标。

## Impact

- `src/pikpak/restore.ts`（`checkSource`、`ensure`）
- `src/state/store.ts`（`pendingOperation`、`forgettable`、`removable`、`releaseTargets`、`forgetFile`、`shareForgettable`、`forgetShare`、`finishActiveScan`、`nextScan`、`retry`、`secretReferenced`）
- `src/runtime/engine.ts`（`stepTarget`、`isStepping`、`scanningShare`、`releasingShares`/`stoppingShares`、`beginShareRemoval`/`endShareRemoval`、`releaseTargets`、`release`、`forgetShares`、`pause`）
- `src/runtime/session.ts`（`interrupts`、`cancel`、`releaseCopy`、`releasingTarget`）
- `src/cli.ts`（`cancel` 结束活动扫描）
- `src/tui/app.tsx`、`src/tui/view-model.ts`、`src/tui/main-panel.tsx`、`src/i18n/messages/{zh-CN,en,ja}.ts`
- 文档：`README*.md`、`docs/{,en/,ja/}cloud-space.md`
- 测试：`tests/space.test.ts`、`tests/release.test.ts`、`tests/runtime-session.test.ts`、`tests/tui-screens.test.tsx`、`tests/tui-view-model.test.ts`
