## Why

`fix-concurrent-download-disconnects` 按“连接被断开、复用了已被 CDN 关闭的空闲连接”处理多个文件同时下载时的“网络连接中断”。2026-12-06 用真实账号和三个未完成的副本做的只读试验（见 design 的 Evidence）表明原因不同：

1. 下载地址租约每 30 秒换一次地址，每次取元数据得到的签名地址通常指向另一个下载节点。刚换过去的节点在几秒到四十多秒内对请求返回 **HTTP 503**（`x-xos-err-desc: 14`，零字节，约 250 ms 返回）。固定使用一个地址 2 分钟没有出现 503；每 30 秒换地址的 2 分钟里出现 85 次，全部紧跟在换地址之后。
2. 分段下载把 5xx 记成 `network_failure` 并计入“同一分块 3 次”的预算，503 持续约 1.5 秒文件就停下。顺序路径把 503 当作 Range 异常（`range_mismatch`）。
3. 同时下载的文件各自每 30 秒换一次地址，所以文件越多停得越频繁；每次停下后要等重试、读回已下载的前缀、再慢启动，速度因此又慢又不稳。

试验中没有出现连接被重置或断开，也没有固定的并发连接上限（单个文件 8 个连接可以同时传输）。`keepalive: false` 没有依据，而且新建连接的首字节时间为 1.5–4 秒（复用时约 0.3 秒）。

## What Changes

- 下载地址能用就一直用：租约到期（30 秒）时只重新核对版本，不换地址；只有 401/403，或下载节点持续不可用时才换成新地址。顺序路径改用同一份租约，不再每段换地址。
- 下载节点返回 5xx 时按“节点暂时不可用”处理：退避后重试（1 秒起，最长 8 秒），不计入文件内失败预算，不降低并发；其他连接仍在收数据时一直等待。完全没有数据满 30 秒时换一次地址，满 120 秒才上报新的原因 `server_unavailable`（“下载服务器暂时不可用”），进入文件级有限重试。
- 撤销 `keepalive: false`，下载请求照常复用连接。
- 保留 `fix-concurrent-download-disconnects` 的其余修改（有进展的断开不累计预算、指数退避、无字节失败降并发、有进展后文件级重试次数重新计算）。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `share-downloads`：“连接级限流与地址刷新”——地址保持不变，定期只核对版本；新增“下载节点暂时不可用”；“分段下载失败处理与回退”去掉不复用连接的要求。

## Impact

- `src/download/lease.ts`、`src/download/availability.ts`（新增）、`src/download/segmented.ts`、`src/download/transfer.ts`、`src/download/range-worker.ts`、`src/download/download-error.ts`
- `src/i18n/messages/{zh-CN,en,ja}.ts`（`server_unavailable`）
- 文档：`docs/downloads.md` 及英文、日文译本
- 测试：`tests/lease.test.ts`、`tests/availability.test.ts`（新增）、`tests/segment-failures.test.ts`、`tests/transfer.test.ts`、`tests/range-worker.test.ts`、`tests/concurrent-files.test.ts`
