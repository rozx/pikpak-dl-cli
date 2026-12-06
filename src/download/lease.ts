import type { RemoteFile } from "../pikpak/drive";
import { originalLink, secureDownloadUrl } from "./original-link";
import { DownloadError } from "./download-error";

// 共享地址租约（add-parallel-segment-download 决策 6）：所有连接共用同一份已核对版本的地址。
// 签名地址只保存在内存里，不写入任务库、事件或日志。
// forced：这一代是因 401/403 强制刷新得到的；它的请求仍被拒绝时，协调器视为服务端在限制并发连接数。
export type Lease = { readonly generation: number; readonly url: string; readonly forced: boolean };

// 地址能用就一直用（keep-download-address）：每次取元数据得到的签名地址通常指向另一个下载节点，
// 刚换过去的节点会在几秒到几十秒内对请求返回 503。签名地址约 12 小时有效，所以定期只核对版本、不换地址；
// 只有 401/403（invalidate）或节点持续不可用（replace）时才换成新地址。
export class UrlLease {
  private current: (Lease & { checkedAt: number }) | null = null;
  private refreshing: Promise<Lease> | null = null;
  private forced = 0;
  // check() 取元数据并核对副本 ID、大小与 GCID，版本变化时抛出；checkAgeMs 是两次版本核对的最长间隔；
  // maxForced 是自上次成功响应以来因 401/403 刷新的上限。
  constructor(private readonly check: () => Promise<RemoteFile>, private readonly now: () => number = Date.now,
    readonly checkAgeMs = 30_000, readonly maxForced = 2) {}

  // 新请求开始前取租约；距上次核对超过间隔时单飞核对版本，其他连接等待同一个结果。核对通过后地址与代数不变。
  async get(): Promise<Lease> {
    if (this.refreshing) return this.refreshing;
    if (this.current && this.now() - this.current.checkedAt < this.checkAgeMs) return this.current;
    return this.refresh(this.current ? "verify" : "replace");
  }
  // 请求收到 401/403：若仍是这一代就刷新到下一代，已被其他连接刷新过就直接用新租约。
  async invalidate(generation: number): Promise<Lease> {
    if (this.refreshing) return this.refreshing;
    if (this.current && this.current.generation !== generation) return this.current;
    if (++this.forced > this.maxForced) throw new DownloadError("url_refresh_exhausted");
    return this.refresh("forced");
  }
  // 这一代地址所在的节点持续不可用（5xx）：换一个地址，不计入 401/403 的刷新预算。已被其他连接换过就直接用新租约。
  async replace(generation: number): Promise<Lease> {
    // 正在进行的可能只是版本核对（地址不变），等它结束后再判断。
    while (this.refreshing) await this.refreshing.catch(() => {});
    if (this.current && this.current.generation !== generation) return this.current;
    return this.refresh("replace");
  }
  // 任意请求得到正确的部分内容后，刷新预算清零。
  succeeded(): void { this.forced = 0; }

  private refresh(mode: "verify" | "replace" | "forced"): Promise<Lease> {
    const previous = this.current;
    this.refreshing = (async () => {
      const remote = await this.check();
      if (mode === "verify" && previous) return this.current = { ...previous, checkedAt: this.now() };
      const link = originalLink(remote.raw), endpoint = link && secureDownloadUrl(link.url);
      if (!endpoint) throw new DownloadError("unsupported_download_url");
      return this.current = { generation: (previous?.generation ?? 0) + 1, url: endpoint.url.href, forced: mode === "forced", checkedAt: this.now() };
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
}
