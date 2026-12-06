## 1. 地址租约

- [x] 1.1 `lease.ts`：距上次核对满 30 秒时只核对版本，地址与代数不变；新增 `replace`，节点持续不可用时换地址，不计入 401/403 的预算。
- [x] 1.2 `transfer.ts`：顺序路径改用同一份租约，401/403 经 `invalidate` 刷新。

## 2. 下载节点暂时不可用

- [x] 2.1 新增 `availability.ts`：退避时间、满 30 秒换一次地址、满 120 秒上报。
- [x] 2.2 `segmented.ts`：5xx 走 `NodeAvailability`，不计入失败预算，不降低并发。
- [x] 2.3 `transfer.ts`：顺序路径的 5xx 退避后重试，不再当作 Range 异常。
- [x] 2.4 新增原因代码 `server_unavailable`，三种语言的文案。
- [x] 2.5 `range-worker.ts`、`transfer.ts`：撤销 `keepalive: false`。

## 3. 测试

- [x] 3.1 租约：到期后只核对版本、地址不变；`replace` 单飞且不消耗刷新预算。
- [x] 3.2 `NodeAvailability`：退避序列、`Retry-After`、30 秒换地址、120 秒上报、收到数据后重新计时。
- [x] 3.3 分段下载：503 超过失败预算仍完成且并发不变；其他连接在收数据时一直等待；持续 503 满 120 秒上报 `server_unavailable` 且换过一次地址。
- [x] 3.4 失败预算的用例改用“连接一建立就断开”，不再用 503。
- [x] 3.5 顺序路径：503 后继续、各段沿用同一个地址；持续 503 上报 `server_unavailable`。
- [x] 3.6 分块请求恢复为不带 `keepalive`。

## 4. 收尾

- [x] 4.1 更新 `docs/downloads.md` 及英文、日文译本。
- [x] 4.2 运行 `bun run check` 与 `openspec validate keep-download-address --strict`。
- [x] 4.3 用未完成的真实任务运行改动后的代码，把结果记入 design 的 Evidence。
- [x] 4.4 归档变更。
