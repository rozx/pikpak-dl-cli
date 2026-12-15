## 1. 修复未发出的转存意图、活动扫描与取消竞态

- [x] 1.1 `src/pikpak/restore.ts`：`checkSource` 改为纯只读来源核对，关闭已有未发送的 `restore` 意图而不新建 `intent`；`ensure` 在新建或复用未发送意图前取代过期的访问资料引用。
- [x] 1.2 `src/state/store.ts`：定义 `pendingOperation` 排除明确标记 `sent:false` 的未发送转存意图，并应用到 `forgettable`、`removable`、`retry` 与 `secretReferenced`；`finishActiveScan` 结束分享的活动扫描；`nextScan` 支持排除列表；`shareForgettable` 对已取消分享放行遗留活动扫描并支持显式删除未完成空分享；`forgetFile` 同步清理指向该文件的路径暂停。
- [x] 1.3 `src/runtime/engine.ts` 与 `src/runtime/session.ts`、`src/cli.ts`：跟踪串行步骤目标（`isStepping`）并在预检阶段响应取消/暂停中断；写入路径暂停或进入转存前复查取消状态；取消分享停止扫描后（以及 CLI `cancel`）结束活动扫描。

## 2. 支持未转存任务直接按 `x` 删除与界面更新

- [x] 2.1 `src/state/store.ts`：`releaseTargets` 支持单项选中未转存的未完成文件或纯未转存分享时返回可删未完成目标；混合分享与 `X` 全部释放保持原有范围；存在未确认外部操作时返回 `needs_reconciliation`。
- [x] 2.2 `src/runtime/engine.ts` 与 `src/runtime/session.ts`：支持预览与删除未完成未转存文件/分享（含停止正在扫描的未转存分享、保护 `releasingShares`/`stoppingShares` 防止并发竞态，以及整份未完成分享任一文件忙碌时拒绝部分删除）。
- [x] 2.3 `src/tui/view-model.ts`、`src/tui/app.tsx` 与 `src/i18n/messages/{zh-CN,en,ja}.ts`：`shareScanning` 排除已取消与暂停的分享；为直接删除未完成任务记录补充三语确认框文案并按 `preview.unfinished` 展示。
- [x] 2.4 `README.md`、`README.en.md`、`README.ja.md` 与 `docs/{,en/,ja/}cloud-space.md`：更新 `x` 删除未转存任务的说明。

## 3. 测试与收尾

- [x] 3.1 `tests/space.test.ts`、`tests/release.test.ts`、`tests/runtime-session.test.ts`、`tests/tui-view-model.test.ts`、`tests/tui-screens.test.tsx`：覆盖未发送 `restore` 意图不阻断删除、扫描中/重试中取消分享后可删除、预检阶段取消竞态、直接按 `x` 删除未转存文件与分享（含正在扫描）、混合分享与 `X` 不误删排队任务、存在已发送未确认操作提示 `needs_reconciliation`、空取消分享不再显示「扫描中…」以及确认框三语文案。
- [x] 3.2 运行 `bun run check` 与 `openspec validate fix-unsaved-task-removal --strict`，确认全部通过。
- [x] 3.3 勾选全部任务并执行 `openspec archive fix-unsaved-task-removal --yes`，升级版本号并提交。
