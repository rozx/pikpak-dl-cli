## Why

用户反馈：多个文件同时下载时，任务经常因“网络连接中断”（`network_failure`）停下，几秒钟一次。代码中有三处让偶发断线升级成文件停止：

1. 分段下载的文件内失败预算（同一分块 3 次、全文件 6 次）只在分块完成时清零。CDN 单连接只有约 31–65 KiB/s（`add-parallel-segment-download` P1），一个 8 MiB 分块要 2–4 分钟；这期间连接断开时即使已经收到大量字节，也照样累计，很快超出预算，整个文件停下并进入文件级重试。
2. 文件级重试次数（3 次）在下载有进展后也不清零。长时间下载的大文件只要一共断过 4 次，就被标记为失败，需要手动按 r。
3. 同时下载的文件越多，合计连接数越多（最多 5 × 8 = 40；`add-concurrent-file-downloads` 的 P3b 一直没有验证）。Bun 的 `fetch` 默认复用连接池中的空闲连接，被 CDN 关闭的空闲连接再次使用时请求一发出就失败；没有收到任何字节的连续失败也不会降低并发。

## What Changes

- 分段下载：请求在断开前收到过新字节时，同一分块与全文件的连续失败计数先清零再计这一次，预算只针对“没有进展的连续失败”。重试间隔从固定 0.5 秒改为按连续失败次数指数退避（0.5 秒起，最长 8 秒）。
- 分段下载：连续 3 次请求没有收到任何字节就失败时，本文件的并发减 1（同一波失败只减一次），沿用持续成功后逐步恢复的规则。
- 文件级重试：失败前本次下载保存过新进度（检查点前缀或区间增加）时，已用的重试次数从头计算；连续没有进展的失败仍在 3 次重试后标记为失败。
- 下载请求（分段与顺序）不复用连接（`keepalive: false`）。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `share-downloads`：“分段下载失败处理与回退”——失败预算只计没有进展的连续失败；无字节的连续失败降低并发。
- `transfer-queue`：“文件级失败隔离”——有进展的失败重新开始重试计数。

## Impact

- `src/download/segmented.ts`、`src/download/range-worker.ts`、`src/download/transfer.ts`
- `src/runtime/engine.ts`、`src/state/store.ts`（`transientFailure` 增加 `progressed`）
- 测试：`tests/segment-failures.test.ts`、`tests/engine.test.ts`、`tests/state.test.ts`、`tests/range-worker.test.ts`
