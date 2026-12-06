// 下载节点暂时不可用（keep-download-address 决策 2）：节点对请求返回 5xx（实测为不带响应体的 503），
// 持续几秒到几十秒后恢复，换地址也不会更快。这不是连接失败：不计入“同一分块 3 次、全文件 6 次”的失败预算，
// 只退避等待。期间只要还有请求被接受或有连接在收数据，就一直等；完全没有动静满 30 秒时换一次地址，
// 满 120 秒才上报，由 engine 计入文件级有限重试。分段路径与顺序路径共用这一策略。
const PAUSE_MS = 1_000, PAUSE_MAX_MS = 8_000, RETRY_AFTER_MAX_MS = 60_000;
export const UNAVAILABLE_REPLACE_MS = 30_000, UNAVAILABLE_LIMIT_MS = 120_000;

export class NodeAvailability {
  // alive：最近一次有请求被接受或收到字节的时间；refusals：此后连续被 5xx 拒绝的次数；replaced：这一轮是否已换过地址。
  private alive: number;
  private refusals = 0;
  private replaced = false;
  constructor(private readonly now: () => number = Date.now) { this.alive = now(); }

  // 响应头通过核对、开始接收响应体。
  accepted(): void { this.alive = this.now(); this.refusals = 0; this.replaced = false; }
  received(): void { this.alive = this.now(); }
  // 收到 5xx：返回 null 表示已超过上限、应当上报；否则给出重试前的等待时间（1 秒起指数退避，最长 8 秒，
  // 服务端给出 Retry-After 时取较长者，上限 60 秒），以及这次是否应当换一个地址。
  refused(retryAfterMs?: number): { pauseMs: number; replace: boolean } | null {
    const quiet = this.now() - this.alive;
    if (quiet >= UNAVAILABLE_LIMIT_MS) return null;
    const pauseMs = Math.max(Math.min(PAUSE_MAX_MS, PAUSE_MS * 2 ** Math.min(this.refusals++, 10)), Math.min(RETRY_AFTER_MAX_MS, retryAfterMs ?? 0));
    const replace = quiet >= UNAVAILABLE_REPLACE_MS && !this.replaced;
    if (replace) this.replaced = true;
    return { pauseMs, replace };
  }
}
