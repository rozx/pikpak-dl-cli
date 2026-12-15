import { AppError } from "../errors";
import type { SecretStore } from "../platform/types";
import type { LocalFileSystem } from "../platform/files";
import type { FileRecord, ReleaseTarget, Store } from "../state/store";
import { Drive, definitelyMissing } from "../pikpak/drive";
import { Restore } from "../pikpak/restore";
import { SpaceManager, type ReleaseOutcome } from "../pikpak/space";
import { scanShare, ShareScanError } from "../pikpak/shares";
import { ProviderError } from "../pikpak/protocol";
import { FileWorkspace } from "../download/workspace";
import { download, DownloadError, remainingBytes, type DownloadTransport } from "../download/transfer";
import { publishVerified, reconcilePublication } from "../download/publish";
import { originalLink, secureDownloadUrl } from "../download/original-link";
import { configuredConnections } from "../download/connections";
import { configuredActiveFiles } from "./active-files";
import { collectShareAccess } from "../auth/share-access";
import type { AccountTier } from "../pikpak/tier";
import { scanBlockingPauses } from "../state/model";

export type RuntimeEvent = { type: string; id?: string; reason?: string; count?: number; bytes?: bigint; size?: bigint };
export type ActiveTarget = { fileId: string; shareId: string };
export type EngineOptions = { tier?: Pick<AccountTier, "refresh" | "cap"> };
// 手动释放的预览：可释放的副本数、合计大小、其中未完成文件的副本数，以及释放后会删除的记录数（已完成或已取消的文件，没有文件的已取消分享各算一条）；
// 不能释放时给出原因。
export type ReleasePreview = { ok: true; copies: number; bytes: bigint; unfinished: number; removed: number } | { ok: false; reason: string };
type Delivery = (workspace: FileWorkspace, signal: AbortSignal) => Promise<void>;
const releaseFailure = (error: unknown): string => error instanceof AppError ? error.code : error instanceof ProviderError && error.status === 429 ? "rate_limited" : "remote_request_failed";
type PoolEntry = ActiveTarget & { controller: AbortController; done: Promise<void> };
type ReleaseScope = { targets: ReleaseTarget[]; orphans: string[]; shares: string[]; unfinished: boolean; forceShares: string[]; reason: string | null };
// 信号中断时完成的等待，用来让等待锁或等待预先转存的一方及时放弃。
const aborted = (signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true });
});
export class Engine {
  private readonly restore: Restore;
  private readonly space: SpaceManager;
  private blocked = false;
  // 进度节流按文件分别计算，多个文件同时下载时互不挤占。
  private readonly progressAt = new Map<string, number>();
  // 本次下载在失败前保存过新进度的文件：文件级重试预算从头计算（fix-concurrent-download-disconnects）。
  private readonly progressed = new Set<string>();
  // 下载池（add-concurrent-file-downloads 决策 2）：已转存、正在下载、校验或发布的文件，每个有自己的中断控制器。
  private readonly pool = new Map<string, PoolEntry>();
  // 分段下载因限流降低后的并发，按账号在本次运行内记住，下一个文件从这个值开始（不持久化）。
  private readonly concurrency = new Map<string, number>();
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();
  // 当前串行步骤正在处理的文件与所属分享；手动释放不处理它，取消或暂停在预检阶段也能及时中断步骤。
  private stepTarget: ActiveTarget | null = null;
  // 当前串行步骤的中断控制器：扫描与步骤并行，扫描引起的账号级暂停也要停下步骤中的转存或下载（scan-shares-on-intake）。
  private stepHalt: AbortController | null = null;
  // 正在进行的扫描：分享 ID 与中断控制器。
  private scanningShare: string | null = null;
  private scanHalt: AbortController | null = null;
  // 正在手动释放副本或删除记录的文件与分享：调度与扫描均避开它们。
  private readonly releasing = new Set<string>();
  private readonly releasingShares = new Set<string>();
  private readonly stoppingShares = new Set<string>();
  private readonly releases = new Set<Promise<void>>();
  // 云端操作锁（add-task-controls 决策 4）：自动回收与手动释放依次执行，不会同时为同一份副本发出删除。
  private cloudQueue: Promise<unknown> = Promise.resolve();
  // 转存锁（presave-on-intake 决策 2）：预先转存与串行步骤的转存依次进行，空间计划不会把同一份剩余容量分给两个文件。
  private saveQueue: Promise<void> = Promise.resolve();
  // 预先转存（presave-on-intake）：正在转存的文件、中断控制器与本次结果；空间不足时到 presaveWaitUntil 之前不再尝试。
  private presaveTarget: ActiveTarget | null = null;
  private presaveHalt: AbortController | null = null;
  private presaveDone: Promise<boolean> | null = null;
  private presaveWaitUntil = 0;
  constructor(private readonly store: Store, private readonly secrets: SecretStore, private readonly drive: Drive,
    private readonly filesystem: LocalFileSystem, private readonly report: (event: RuntimeEvent) => void = () => {},
    private readonly http?: DownloadTransport,
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>, private readonly options: EngineOptions = {}) {
    this.restore = new Restore(store, secrets, drive, wait); this.space = new SpaceManager(store, drive, wait);
  }
  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }
  private event(event: RuntimeEvent): void {
    // 文件交付完成或副本释放后可能腾出空间，预先转存立即重新评估。
    if (event.type === "completed" || event.type === "copy_released") this.presaveWaitUntil = 0;
    this.report(event);
    for (const listener of this.listeners) listener(event);
  }
  private pause(reason: "authentication" | "permission" | "local_space" | "target_unavailable" | "database" | "traffic_quota", fileId?: string): void {
    // 已取消的文件不再写入路径暂停，避免取消与本地预检竞态把暂停挂在已取消文件上。
    if (fileId && ["local_space", "target_unavailable"].includes(reason)) {
      try {
        const file = this.store.file(this.drive.accountId, fileId);
        if (file.cancelled || this.store.share(this.drive.accountId, file.shareId).cancelled) return;
      } catch { return; }
    }
    if (reason === "database") this.blocked = true;
    try { this.store.pause(this.drive.accountId, reason, fileId ?? null); } catch { this.blocked = true; }
    this.event({ type: "paused", reason, ...(fileId ? { id: fileId } : {}) });
    // 账号级暂停对所有在途文件都生效：其余文件在安全点停止并保存检查点。
    this.haltPool(fileId);
    // 扫描只因使它无法进行的暂停而停下；下载相关的暂停不影响扫描。
    if (scanBlockingPauses.includes(reason)) this.scanHalt?.abort();
  }
  private haltPool(except?: string): void {
    for (const entry of this.pool.values()) if (entry.fileId !== except) entry.controller.abort();
    if (this.stepTarget?.fileId !== except) this.stepHalt?.abort();
    if (this.presaveTarget?.fileId !== except) this.presaveHalt?.abort();
  }
  // 实际生效的同时下载数：配置值与账号等级上限中的较小值；未提供等级时按未知处理（1）。
  capacity(): number { return Math.min(configuredActiveFiles(this.store), this.options.tier?.cap ?? 1); }
  activeFiles(): ActiveTarget[] { return [...this.pool.values()].map(({ fileId, shareId }) => ({ fileId, shareId })); }
  isPooled(fileId: string): boolean { return this.pool.has(fileId); }
  isStepping(id: string): boolean { return this.stepTarget?.fileId === id || this.stepTarget?.shareId === id; }
  // 中断匹配的在途文件与预先转存，等它们在安全点返回（检查点已保存）。
  async stopActive(match: (target: ActiveTarget) => boolean = () => true): Promise<void> {
    const entries = [...this.pool.values()].filter(match);
    const presave = this.presaveTarget && match(this.presaveTarget) ? this.presaveDone : null;
    for (const entry of entries) entry.controller.abort();
    if (presave) this.presaveHalt?.abort();
    await Promise.allSettled([...entries.map(entry => entry.done), ...presave ? [presave] : []]);
  }
  blockPersistence(): void { this.pause("database"); }
  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.cloudQueue.then(action);
    this.cloudQueue = result.then(() => {}, () => {});
    return result;
  }
  // 转存锁：按请求顺序依次执行；等待中被中断时立即放弃，不等前一个转存结束，也不打乱后面的顺序。
  private async saving<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    const previous = this.saveQueue;
    let release!: () => void;
    const mine = new Promise<void>(resolve => { release = resolve; });
    this.saveQueue = previous.then(() => mine);
    try {
      await Promise.race([previous, aborted(signal)]);
      if (signal.aborted) throw signal.reason ?? Error("interrupted");
      return await action();
    } finally { release(); }
  }
  private excludedShares(): string[] { return [...new Set([...this.releasingShares, ...this.stoppingShares])]; }
  // id 为 null 表示全部释放：只处理已完成或已取消任务的副本与记录，进行中的任务不动（避免释放后立即重新转存）。
  // allowScanning：预览或准备停止扫描的纯未转存分享时放行当前扫描中的分享；确认后会话会先停止扫描再调用 release。
  private releaseTargets(id: string | null, allowScanning = false): ReleaseScope {
    const found = this.store.releaseTargets(this.drive.accountId, id);
    const shareScope = id?.startsWith("s_") ?? false, unfinished = !!found.unfinished;
    const free = (fileId: string) => !this.pool.has(fileId) && fileId !== this.stepTarget?.fileId && fileId !== this.presaveTarget?.fileId && !this.releasing.has(fileId);
    const shareFree = (shareId: string) => !this.releasingShares.has(shareId) && (allowScanning || shareId !== this.scanningShare);
    const candidates = id === null ? found.targets.filter(target => target.finished) : found.targets;
    if (unfinished && shareScope && id) {
      // 整份未完成、未转存的分享：任一文件执行中或分享已在删除中时整体视作忙碌，不做部分删除。
      if (!shareFree(id) || !found.orphans.every(free)) return { targets: [], orphans: [], shares: [], unfinished: false, forceShares: [], reason: "copy_in_use" };
      return { targets: [], orphans: found.orphans, shares: found.shares, unfinished: true, forceShares: [id], reason: null };
    }
    const targets = candidates.filter(target => target.fileIds.every(free)), orphans = found.orphans.filter(free), shares = found.shares.filter(shareFree);
    const busy = candidates.length + found.orphans.length + found.shares.length > targets.length + orphans.length + shares.length;
    return { targets, orphans, shares, unfinished, forceShares: [],
      reason: targets.length || orphans.length || shares.length ? null : busy ? "copy_in_use" : id === null ? "copy_absent" : found.reason ?? "copy_absent" };
  }
  private preview({ targets, orphans, shares, unfinished, reason }: ReleaseScope): ReleasePreview {
    if (reason) return { ok: false, reason };
    const removed = targets.filter(target => target.finished).reduce((sum, target) => sum + target.fileIds.length, 0) + orphans.length + shares.length;
    return { ok: true, copies: targets.length, bytes: targets.reduce((sum, target) => sum + target.copy.size, 0n),
      unfinished: targets.length ? targets.filter(target => !target.finished).length : unfinished ? removed : 0, removed };
  }
  // 手动释放（add-task-controls 决策 4）：只读预览，供界面决定是否打开确认框。
  releasable(id: string | null): ReleasePreview { return this.preview(this.releaseTargets(id, true)); }
  // 准备删除正在扫描的分享：仅当它是可直接删除的无副本分享时登记停止标记，阻止扫描与调度再次选中它。
  beginShareRemoval(shareId: string): boolean {
    try {
      const scope = this.releaseTargets(shareId, true);
      if (scope.reason || scope.targets.length || (!scope.forceShares.includes(shareId) && !scope.shares.includes(shareId))) return false;
      this.stoppingShares.add(shareId);
      return true;
    } catch { return false; }
  }
  endShareRemoval(shareId: string): void { this.stoppingShares.delete(shareId); }
  // 开始释放并立即返回预览；删除与核对在云端操作锁内于后台进行，结果以事件报告。
  release(id: string | null, signal: AbortSignal): ReleasePreview {
    const found = this.releaseTargets(id), preview = this.preview(found); if (!preview.ok) return preview;
    const { targets, orphans, unfinished } = found, fileIds = [...targets.flatMap(target => target.fileIds), ...orphans];
    const shareIds = [...new Set([...fileIds.map(fileId => this.store.file(this.drive.accountId, fileId).shareId), ...found.shares, ...found.forceShares])];
    const forceShares = new Set(found.forceShares), trackedShares = [...new Set([...found.shares, ...found.forceShares])];
    for (const fileId of fileIds) this.releasing.add(fileId);
    for (const shareId of trackedShares) this.releasingShares.add(shareId);
    const done = this.exclusive(async () => {
      // 整批交给 SpaceManager：并发核对、合并删除请求（add-task-controls 决策 11），结果逐个报告。
      if (targets.length) {
        let outcomes = new Map<string, ReleaseOutcome>();
        try { outcomes = await this.space.releaseMany(targets.map(target => ({ copyId: target.copy.id, fileId: target.fileIds[0]! })), signal); }
        catch (error) {
          if (signal.aborted) return;
          for (const target of targets) this.event({ type: "copy_release_failed", id: target.fileIds[0]!, reason: releaseFailure(error) });
        }
        for (const target of targets) { const outcome = outcomes.get(target.copy.id); if (outcome) await this.reportRelease(target, outcome); }
      }
      if (signal.aborted) return;
      for (const fileId of orphans) {
        const eligible = () => unfinished ? this.store.removable(this.drive.accountId, fileId) : this.store.forgettable(this.drive.accountId, fileId);
        // 先报告再删除：事件区按 ID 查名称，删除后就查不到了。检查与删除之间没有 await。
        if (!eligible() || !await this.discardTemporaries([fileId])) continue;
        if (!eligible()) continue;
        this.event({ type: "task_removed", id: fileId }); this.store.forgetFile(this.drive.accountId, fileId, { unfinished });
      }
      await this.forgetShares(shareIds, forceShares);
    }).catch(() => {}).finally(() => {
      for (const fileId of fileIds) this.releasing.delete(fileId);
      for (const shareId of trackedShares) this.releasingShares.delete(shareId);
      this.releases.delete(done); this.event({ type: "release_finished" });
    });
    this.releases.add(done);
    return preview;
  }
  private async reportRelease(target: ReleaseTarget, result: ReleaseOutcome): Promise<void> {
    const id = target.fileIds[0]!, forgettable = () => target.fileIds.every(fileId => this.store.forgettable(this.drive.accountId, fileId));
    if (result.outcome === "released" || result.outcome === "missing") {
      // 已完成或已取消文件的副本释放后删除任务记录（add-task-controls 决策 7）；已取消文件先删除临时文件。先报告再删除。
      const remove = target.finished && forgettable() && await this.discardTemporaries(target.fileIds) && forgettable();
      this.event(result.outcome === "released" ? { type: "copy_released", id, bytes: target.copy.size, ...(remove ? { reason: "removed" } : {}) }
        : { type: "copy_missing", id, ...(remove ? { reason: "removed" } : {}) });
      if (remove) for (const fileId of target.fileIds) this.store.forgetFile(this.drive.accountId, fileId);
    } else if (result.outcome === "changed") this.event({ type: "copy_release_skipped", id, reason: "copy_changed" });
    else if (result.outcome === "skipped") this.event({ type: "copy_release_skipped", id, reason: "copy_in_use" });
    else if (result.outcome === "denied") this.event({ type: "copy_release_denied", id, reason: result.reason });
    else if (result.outcome === "failed") this.event({ type: "copy_release_failed", id, reason: releaseFailure(result.error) });
    else this.event({ type: "attention", id, reason: "operation_needs_reconciliation" });
  }
  // 删除未完成或已取消文件的记录前先删除它的未完成临时文件（improve-intake-feedback-and-cleanup 决策 3）；
  // 失败时报告原因并返回 false，记录保留。已完成文件的临时文件已改名发布，不处理。
  private async discardTemporaries(fileIds: string[]): Promise<boolean> {
    const account = this.drive.accountId;
    for (const fileId of fileIds) {
      const file = this.store.file(account, fileId);
      if (file.state === "completed" || !this.store.delivery(account, fileId)) continue;
      let workspace: FileWorkspace | null = null;
      try { workspace = await FileWorkspace.open(this.store, account, file.shareId, this.filesystem, false); await workspace.discardTemporary(file); }
      catch (error) { this.event({ type: "task_remove_failed", id: fileId, reason: error instanceof AppError ? error.code : "target_unavailable" }); return false; }
      finally { await workspace?.close(); }
    }
    return true;
  }
  // 文件记录都已删除的分享随之删除，不再被引用的访问资料一并回收。
  private async forgetShares(shareIds: string[], forceShares: ReadonlySet<string> = new Set()): Promise<void> {
    for (const shareId of shareIds) {
      const force = forceShares.has(shareId);
      try { if (!this.store.shareForgettable(this.drive.accountId, shareId, { force })) continue; }
      catch { continue; }
      this.event({ type: "share_removed", id: shareId });
      const reference = this.store.forgetShare(this.drive.accountId, shareId, { force });
      if (reference) await collectShareAccess(this.store, this.secrets, reference).catch(() => false);
    }
  }
  // 正在手动释放副本的文件（界面显示“释放中”）。
  releasingFiles(): string[] { return [...this.releasing]; }
  releasingShareIds(): string[] { return this.excludedShares(); }
  // 等待后台释放在安全点结束（会话停止时信号已中断）。
  async settleReleases(): Promise<void> { await Promise.allSettled([...this.releases]); }
  private async local(file: FileRecord): Promise<FileWorkspace> {
    try { return await FileWorkspace.open(this.store, this.drive.accountId, file.shareId, this.filesystem); }
    catch (error) { this.pause("target_unavailable", file.id); throw error; }
  }
  async resumeLocalPause(signal?: AbortSignal): Promise<void> {
    this.store.recheckCancelledPause(this.drive.accountId);
    const pause = this.store.paused(this.drive.accountId);
    if (!pause?.fileId || !["local_space", "target_unavailable"].includes(pause.reason)) return;
    const file = this.store.file(this.drive.accountId, pause.fileId); let workspace: FileWorkspace | undefined;
    try {
      workspace = await FileWorkspace.open(this.store, this.drive.accountId, file.shareId, this.filesystem);
      const remaining = this.store.delivery(this.drive.accountId, file.id)?.sha256 ? 0n : await remainingBytes(this.store, this.drive.accountId, file, workspace, signal);
      if (await workspace.freeBytes() < remaining + 1048576n) return;
      this.store.resume(this.drive.accountId, { authenticated: true, permitted: true, writable: true, hasSpace: true, targetAvailable: true, trafficAvailable: true });
    } catch { /* 条件尚未满足，不清除原暂停。 */ }
    finally { await workspace?.close(); }
  }
  async resumeTrafficPause(signal: AbortSignal): Promise<void> {
    const pause = this.store.paused(this.drive.accountId);
    if (pause?.reason !== "traffic_quota" || !pause.fileId) return;
    const file = this.store.file(this.drive.accountId, pause.fileId), copy = this.store.copyForFile(this.drive.accountId, file.id);
    if (!copy || !file.size) return;
    try {
      const remote = await this.drive.file(copy.remoteId, signal);
      if (remote.gcid !== file.gcid || remote.size !== file.size) return;
      const link = originalLink(remote.raw), endpoint = link && secureDownloadUrl(link.url); if (!endpoint) return;
      const response = await (this.http ?? fetch)(endpoint.url.href, { headers: { Range: "bytes=0-0", "Accept-Encoding": "identity" },
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) });
      try {
        if (response.status !== 206 || response.headers.get("content-range") !== `bytes 0-0/${file.size}` || !response.body) return;
        const reader = response.body.getReader(); let received = 0, ended = false;
        try { while (received <= 1) { const part = await reader.read(); if (part.done) { ended = true; break; } received += part.value.byteLength; } }
        finally { await reader.cancel(); }
        if (ended && received === 1 && this.store.paused(this.drive.accountId)?.reason === "traffic_quota") {
          this.store.resume(this.drive.accountId, { authenticated: true, permitted: true, writable: true, hasSpace: true, targetAvailable: true, trafficAvailable: true });
        }
      } finally { if (!response.body?.locked) await response.body?.cancel().catch(() => {}); }
    } catch { /* 只读验证尚未通过，保留暂停，不转存或清理。 */ }
  }
  async reconcile(signal: AbortSignal): Promise<void> {
    for (const item of this.store.unresolved(this.drive.accountId)) {
      if (signal.aborted || this.blocked) return;
      const operation = this.store.operation(this.drive.accountId, item.id), file = this.store.file(this.drive.accountId, item.fileId);
      if (operation.kind !== "publish" && this.store.rateLimited(this.drive.accountId)) continue;
      let workspace: FileWorkspace | undefined;
      try {
        if (operation.kind === "restore") {
          if (!operation.payload.sent) this.store.updateOperation(this.drive.accountId, operation.id, { status: "confirmed", payload: { outcome: "not_submitted" } });
          else await this.restore.ensure(file, signal);
        } else if (operation.kind === "delete") await this.exclusive(() => this.space.reconcile(operation, 0n, signal));
        else {
          workspace = await FileWorkspace.open(this.store, this.drive.accountId, file.shareId, this.filesystem);
          if (!await reconcilePublication(this.store, this.drive.accountId, file, workspace, signal) && !file.cancelled && !this.store.share(this.drive.accountId, file.shareId).cancelled) {
            const delivery = this.store.delivery(this.drive.accountId, file.id)!;
            await publishVerified(this.store, this.drive.accountId, file, workspace, { gcid: file.gcid, sha256: delivery.sha256! }, signal);
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof AppError && ["authorization_failed", "credentials_unavailable", "login_required"].includes(error.code)) { this.pause("authentication"); return; }
        if (operation.kind !== "delete" && file.state !== "completed") this.store.fileError(this.drive.accountId, file.id, "operation_needs_reconciliation", true);
        this.event({ type: "attention", id: file.id, reason: "operation_needs_reconciliation" });
      } finally { await workspace?.close(); }
    }
  }
  // 扫描一个分享（scan-shares-on-intake 决策 1、2）：由会话的扫描循环调用，与转存、下载分开调度。
  // 扫描只读，不受用户暂停队列与下载相关的系统暂停影响；认证、权限、任务库暂停与账号限流期间不扫描。返回是否扫描了一个分享。
  async scan(signal: AbortSignal): Promise<boolean> {
    const halt = new AbortController(); this.scanHalt = halt;
    try { return await this.scanOnce(AbortSignal.any([signal, halt.signal])); } finally { this.scanHalt = null; }
  }
  private async scanOnce(signal: AbortSignal): Promise<boolean> {
    const account = this.drive.accountId, pause = this.store.paused(account);
    if (signal.aborted || this.blocked || (pause && scanBlockingPauses.includes(pause.reason)) || this.store.rateLimited(account)) return false;
    const scan = this.store.nextScan(account, Date.now(), this.excludedShares());
    if (!scan) return false;
    this.scanningShare = scan.shareId;
    this.event({ type: "scanning", id: scan.shareId });
    try {
      const result = await scanShare(this.store, this.secrets, this.drive.api, scan, signal);
      this.event({ type: result.complete ? "scanned" : "scan_incomplete", id: scan.shareId, count: result.files });
    } catch (error) {
      if (signal.aborted) {
        try { if (this.store.share(account, scan.shareId).cancelled) this.store.finishActiveScan(account, scan.shareId); } catch { /* 分享可能已被删除。 */ }
        return false;
      }
      if (error instanceof ShareScanError || (error instanceof AppError && error.code === "share_access_required")) {
        this.event({ type: "scan_waiting", id: scan.shareId, reason: error instanceof ShareScanError ? error.reason : "access_required" });
      } else if (error instanceof AppError && ["authorization_failed", "login_required", "credentials_unavailable", "account_mismatch"].includes(error.code)) this.pause("authentication");
      else if (error instanceof ProviderError) {
        if (error.status === 429) this.store.rateLimit(account, error.retryAfterMs ?? 60000);
        this.store.scanRetry(scan);
      }
      else this.pause("database");
    } finally { this.scanningShare = null; }
    return true;
  }
  // 预先转存一个文件（presave-on-intake 决策 1）：由会话的预先转存循环调用，与扫描、串行步骤和下载池并行。
  // 按队列顺序把尚无副本的文件转存到云盘，空间不足时先按现有规则回收已交付的副本；仍放不下时停在这个文件、
  // 记为等待云端空间，等有文件交付或副本释放后再试，最长 60 秒。用户暂停队列与任何系统暂停、限流期间不进行。
  async presave(signal: AbortSignal): Promise<boolean> {
    const halt = new AbortController(); this.presaveHalt = halt;
    const done = this.presaveOnce(AbortSignal.any([signal, halt.signal])); this.presaveDone = done;
    try { return await done; } finally { this.presaveTarget = null; this.presaveHalt = null; this.presaveDone = null; }
  }
  private async presaveOnce(signal: AbortSignal): Promise<boolean> {
    const account = this.drive.accountId;
    if (signal.aborted || this.blocked || this.store.paused(account) || this.store.config("queue_paused") === "1" || this.store.rateLimited(account)) return false;
    if (Date.now() < this.presaveWaitUntil) return false;
    // 选择与登记之间没有 await：串行步骤与手动释放据此避开这个文件。
    const file = this.store.nextPresave(account, Date.now(), [...this.pool.keys(), ...this.releasing], this.excludedShares());
    if (!file) return false;
    // 队列中第一个待转存的文件正由串行步骤处理：由步骤转存它，不越过它转存后面的文件，
    // 否则后面的文件可能先占用空间、先下载（fix-presave-review-findings 决策 2）。
    if (file.id === this.stepTarget?.fileId) return false;
    this.presaveTarget = { fileId: file.id, shareId: file.shareId };
    const accessReference = this.store.operationFor(account, file.id, "restore")?.secretRef ?? this.store.share(account, file.shareId).secretRef;
    try {
      return await this.saving(signal, async () => {
        // 等锁期间文件可能已被取消、已有副本或状态已变：不再处理，循环随即选择下一个。
        const before = this.store.file(account, file.id);
        if (before.cancelled || this.store.share(account, before.shareId).cancelled || this.store.copyForFile(account, file.id) || !["discovered", "ready", "retry_wait", "waiting_space"].includes(before.state)) return true;
        // 与串行步骤相同，先改为 ready 并清除到期时间：之后的临时失败按同一分类记为稍后重试，转存后可以立即下载。
        this.store.prepareSave(account, file.id);
        const current = this.store.file(account, file.id);
        // 先核对来源再计划空间：来源已不可用时不为它回收副本。
        await this.restore.checkSource(current, signal);
        const space = await this.exclusive(() => this.space.ensure(current.size, signal));
        if (space === "too_large") { this.store.fileError(account, file.id, "file_exceeds_cloud_capacity"); return true; }
        if (space !== "ready") {
          // 仍放不下：与串行步骤相同记为等待云端空间；同一文件再次放不下时不重复写入事件区。
          this.store.waitForSpace(account, file.id); this.presaveWaitUntil = Date.now() + 60000;
          if (before.state !== "waiting_space") this.event({ type: "waiting_space", id: file.id, reason: space });
          return false;
        }
        const fresh = this.store.file(account, file.id);
        if (fresh.cancelled || this.store.share(account, fresh.shareId).cancelled) return true;
        this.event({ type: "presaving", id: file.id });
        await this.restore.ensure(fresh, signal);
        // 不写入事件区（转存开始时已有一条），界面据此刷新云盘容量。
        this.event({ type: "presaved", id: file.id });
        return true;
      });
    } catch (error) { return this.failed(error, file, accessReference, signal); }
  }

  async step(signal: AbortSignal): Promise<boolean> {
    const halt = new AbortController(); this.stepHalt = halt;
    try { return await this.stepOnce(AbortSignal.any([signal, halt.signal])); } finally { this.stepTarget = null; this.stepHalt = null; }
  }
  private async stepOnce(signal: AbortSignal): Promise<boolean> {
    const account = this.drive.accountId;
    // 用户暂停与系统暂停分开记录，任一存在都不调度新的转存、下载或回收；对已发出操作的核对不受影响。扫描见 scan。
    if (signal.aborted || this.blocked || this.store.paused(account) || this.store.config("queue_paused") === "1" || this.store.rateLimited(account)) return false;
    await this.options.tier?.refresh(signal);
    const capacity = this.capacity();
    if (this.pool.size >= capacity) return false;
    let file = this.store.nextFile(account, Date.now(), [...this.pool.keys(), ...this.releasing], this.excludedShares());
    if (!file) return false;
    // 下一个文件正在预先转存：等它结束后重新选择，下载顺序与队列一致（presave-on-intake 决策 3）。
    if (this.presaveTarget?.fileId === file.id) { await Promise.race([this.presaveDone?.catch(() => {}), aborted(signal)]); return !signal.aborted; }
    this.stepTarget = { fileId: file.id, shareId: file.shareId };
    const accessReference = this.store.operationFor(account, file.id, "restore")?.secretRef ?? this.store.share(account, file.shareId).secretRef;
    // 串行部分：占用名额、检查已有副本、本地空间预检、空间计划与转存。下载、校验与发布交给 delivery。
    let delivery: Delivery | null = null;
    let workspace: FileWorkspace | undefined;
    try {
      if (["discovered", "retry_wait", "waiting_space"].includes(file.state)) { this.store.transition(account, file.id, "ready"); file = this.store.file(account, file.id); }
      if (file.state === "publishing" || (file.state === "reconciling" && this.store.delivery(account, file.id)?.sha256)) {
        const target = file;
        delivery = async (local, taskSignal) => {
          if (!await reconcilePublication(this.store, account, target, local, taskSignal)) {
            const saved = this.store.delivery(account, target.id)!;
            await publishVerified(this.store, account, target, local, { gcid: target.gcid, sha256: saved.sha256! }, taskSignal);
          }
          this.event({ type: "completed", id: target.id });
        };
      } else {
        let copy = this.store.copyForFile(account, file.id);
        if (copy) {
          try {
            const current = await this.drive.file(copy.remoteId, signal);
            if (current.size !== file.size || current.gcid !== file.gcid) {
              this.store.copyState(account, copy.id, "protected"); this.store.fileError(account, file.id, "copy_version_changed"); return true;
            }
          } catch (error) {
            if (definitelyMissing(error)) {
              this.store.copyState(account, copy.id, "deleted");
              if (!this.store.resaveMissing(account, file.id)) return true;
              copy = null; file = this.store.file(account, file.id);
            } else throw error;
          }
        }
        if (!copy && file.size > (await this.drive.quota(signal)).limit) { this.store.fileError(account, file.id, "file_exceeds_cloud_capacity"); return true; }
        workspace = await this.local(file);
        const remaining = await remainingBytes(this.store, account, file, workspace, signal);
        if (await workspace.freeBytes() < remaining + 1048576n) { this.pause("local_space", file.id); return false; }
        if (!copy) {
          this.event({ type: "saving", id: file.id });
          const target = file;
          const saved = await this.saving(signal, async () => {
            const previous = this.store.operationFor(account, target.id, "restore");
            if (!previous?.payload.sent) {
              await this.restore.checkSource(target, signal);
              const space = await this.exclusive(() => this.space.ensure(target.size, signal));
              if (space !== "ready") return space;
            }
            const fresh = this.store.file(account, target.id);
            if (fresh.cancelled || this.store.share(account, fresh.shareId).cancelled) return null;
            return this.restore.ensure(fresh, signal);
          });
          if (saved === null) return true;
          if (saved === "too_large") { this.store.fileError(account, file.id, "file_exceeds_cloud_capacity"); return true; }
          if (typeof saved === "string") {
            // 空间状态是共享的：预先转存同样暂缓，直到有文件交付、副本释放或 60 秒后。
            this.store.waitForSpace(account, file.id); this.presaveWaitUntil = Date.now() + 60000;
            this.event({ type: "waiting_space", id: file.id, reason: saved }); return true;
          }
          copy = saved;
        }
        file = this.store.file(account, file.id);
        if (file.cancelled || this.store.share(account, file.shareId).cancelled) return true;
        if (file.state === "saving") this.store.transition(account, file.id, "reconciling");
        const target = file, remote = copy;
        delivery = async (local, taskSignal) => {
          this.event({ type: "downloading", id: target.id });
          const remembered = this.concurrency.get(account), before = this.savedBytes(account, target.id);
          try { await download(this.store, account, target, remote, local, () => this.drive.file(remote.remoteId, taskSignal), taskSignal, bytes => {
            const now = Date.now();
            if (now - (this.progressAt.get(target.id) ?? 0) >= 250) { this.progressAt.set(target.id, now); this.event({ type: "progress", id: target.id, bytes, size: target.size }); }
          }, this.http, { connections: configuredConnections(this.store), ...(remembered === undefined ? {} : { startConnections: remembered }),
            onConcurrency: current => { this.concurrency.set(account, current); } }); }
          catch (error) { if (this.savedBytes(account, target.id) > before) this.progressed.add(target.id); throw error; }
          this.progressAt.delete(target.id);
          this.event({ type: "completed", id: target.id });
        };
      }
    } catch (error) { return this.failed(error, file, accessReference, signal); }
    finally { await workspace?.close(); }
    // 同时下载数为 1 时在本步内完成，顺序与单执行器相同；否则交给下载池并立即返回。
    if (capacity === 1) return this.deliver(file, accessReference, signal, delivery);
    this.launch(file, accessReference, delivery);
    return true;
  }

  private async deliver(file: FileRecord, accessReference: string, signal: AbortSignal, delivery: Delivery): Promise<boolean> {
    let workspace: FileWorkspace | undefined;
    try { workspace = await this.local(file); await delivery(workspace, signal); return true; }
    catch (error) { return this.failed(error, file, accessReference, signal); }
    finally { await workspace?.close(); }
  }
  private launch(file: FileRecord, accessReference: string, delivery: Delivery): void {
    const entry: PoolEntry = { fileId: file.id, shareId: file.shareId, controller: new AbortController(), done: Promise.resolve() };
    this.pool.set(file.id, entry);
    entry.done = this.deliver(file, accessReference, entry.controller.signal, delivery).then(() => {}, () => {}).finally(() => {
      this.pool.delete(file.id); this.progressAt.delete(file.id);
      this.event({ type: "released", id: file.id });
    });
  }

  // 已写入检查点的字节数：连续前缀加分段区间。
  private savedBytes(account: string, fileId: string): bigint {
    const delivery = this.store.delivery(account, fileId);
    return delivery ? delivery.checkpoint + (delivery.ranges?.ranges ?? []).reduce((total, range) => total + range.bytes, 0n) : 0n;
  }

  // 下载、转存与发布错误的分类；串行步骤与下载池共用。返回值与 step 相同。
  private async failed(error: unknown, file: FileRecord, accessReference: string, signal: AbortSignal): Promise<boolean> {
    const account = this.drive.accountId;
    const progressed = this.progressed.delete(file.id);
    if (signal.aborted) return false;
    const current = this.store.file(account, file.id);
    const code = (error as { code?: string }).code;
    if (this.store.paused(account)) return false;
    if (code === "ENOSPC") this.pause("local_space", file.id);
    else if (["EACCES", "EROFS", "ENODEV", "native-session-closed"].includes(code ?? (error instanceof Error ? error.message : ""))) this.pause("target_unavailable", file.id);
    else if (error instanceof AppError && ["authorization_failed", "login_required", "credentials_unavailable", "account_mismatch"].includes(error.code)) this.pause("authentication");
    else if ((error instanceof ShareScanError && error.code === "access_required") || (error instanceof AppError && error.code === "share_access_required")) {
      if (this.store.share(account, file.shareId).secretRef === accessReference) this.store.fileError(account, file.id, "access_required");
    } else if (error instanceof ShareScanError) this.store.fileError(account, file.id, error.code);
    else if ((error instanceof DownloadError && error.code === "version_changed") || (error instanceof Error && error.message === "source-version-changed")) {
      this.store.fileError(account, file.id, "version_changed"); this.store.requestRescan(account, file.shareId);
    } else if (current.state === "publishing" || error instanceof AppError || (error instanceof ProviderError && error.status === 404)) this.store.fileError(account, file.id, "needs_reconciliation", true);
    else if (error instanceof DownloadError || error instanceof ProviderError) {
      if ((error instanceof DownloadError && error.code === "traffic_quota") || (error instanceof ProviderError && (error.status === 402 || ["download_quota_exceeded", "download_traffic_not_enough", "download_flow_not_enough", "traffic_limit_exceeded"].includes(error.reason)))) this.pause("traffic_quota", file.id);
      else if ((error instanceof DownloadError && error.code === "rate_limited") || (error instanceof ProviderError && error.status === 429)) {
        // 账号限流同样对所有在途文件生效。
        this.store.rateLimit(account, error.retryAfterMs ?? 60000); this.store.transientFailure(account, file.id, "rate_limited"); this.haltPool(file.id);
      }
      else this.store.transientFailure(account, file.id, error instanceof DownloadError ? error.code : "remote_request_failed", Date.now(), progressed);
    } else if (code?.startsWith("SQLITE_")) this.pause("database");
    else this.store.fileError(account, file.id, "local_operation_failed", true);
    this.event({ type: "file_waiting", id: file.id, reason: this.store.file(account, file.id).lastError ?? "paused" }); return true;
  }
}
