## 1. 修正

- [x] 1.1 `segmented.ts`：收到过新字节的请求失败时清零分块与全文件的连续失败计数；重试间隔指数退避，最长 8 秒。
- [x] 1.2 `segmented.ts`：连续 3 次无字节失败时本文件并发减 1，冷却期内同一波失败不重复降低。
- [x] 1.3 `store.ts`、`engine.ts`：下载失败前检查点有增加时，`transientFailure` 从头计算重试次数。
- [x] 1.4 `range-worker.ts`、`transfer.ts`：下载请求设置 `keepalive: false`（已由 `keep-download-address` 撤销）。
- [x] 1.5 `transfer.ts`：`remainingBytes` 在还没有连续前缀、只有分段区间时保留区间，避免每次重试丢掉第一个分块之前的数据并被误判为新进展（PR #12 审查意见）。

## 2. 测试

- [x] 2.1 每个请求只给出 1 MiB 就断开：分段下载仍能完成，不上报失败。
- [x] 2.2 不同分块连续 3 次无字节失败：并发从 4 降到 3，下载完成。
- [x] 2.3 全文件连续 6 次失败的用例改用 8 个连接，仍在分块完成前上报。
- [x] 2.4 每次断开前都有进展的顺序下载：最终完成，重试次数不超过 1。
- [x] 2.5 任务库：有进展的失败从第 1 次重新计算。
- [x] 2.6 分块请求不复用连接。
- [x] 2.7 本地空间预估：没有连续前缀时保留分段区间。

## 3. 收尾

- [x] 3.1 运行 `bun run check` 与 `openspec validate fix-concurrent-download-disconnects --strict`。
- [x] 3.2 升级版本号并归档变更。
