import { access, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { AppError } from "../errors";
import type { Store } from "../state/store";
import type { ClipboardSnapshot } from "../platform/types";
import type { IntakeReceiver, IntakeResult } from "../intake/receiver";
import { pollClipboard, type Clipboard } from "../intake/clipboard";
import type { Engine, ReleasePreview, RuntimeEvent } from "./engine";
import { saveConnections } from "../download/connections";
import { saveActiveFiles } from "./active-files";
import { saveLanguage } from "../i18n/language";

export type SessionCommand =
  | { kind: "retry"; id: string } | { kind: "cancel"; id: string }
  | { kind: "pauseQueue" } | { kind: "resumeQueue" }
  | { kind: "submitText"; text: string } | { kind: "setPassCode"; id: string; passCode: string } | { kind: "setOutputRoot"; path: string }
  | { kind: "setClipboardWatch"; enabled: boolean } | { kind: "setDownloadConnections"; count: number } | { kind: "setActiveFiles"; count: number }
  | { kind: "setLanguage"; language: string }
  | { kind: "pauseTask"; id: string } | { kind: "resumeTask"; id: string } | { kind: "startAll" } | { kind: "releaseCopy"; id: string } | { kind: "releaseAll" };
export type CommandResult = { ok: true; ids: string[]; issues: string[] } | { ok: false; reason: string };
// stopActive / isPooled 对应下载池（add-concurrent-file-downloads）；只有串行执行器的测试替身可以不提供。
// scan 对应独立的扫描循环（scan-shares-on-intake）；不提供时会话不扫描。presave 对应预先转存循环（presave-on-intake）；不提供时只在下载前转存。
export type SessionEngine = Pick<Engine, "step" | "resumeLocalPause" | "resumeTrafficPause" | "reconcile" | "blockPersistence" | "subscribe">
  & Partial<Pick<Engine, "scan" | "presave" | "stopActive" | "isPooled" | "isStepping" | "releasable" | "release" | "settleReleases" | "releasingFiles" | "releasingShareIds" | "beginShareRemoval" | "endShareRemoval">>;
type Pending = { command: SessionCommand; resolve: (result: CommandResult) => void };
// 扫描循环当前的扫描：shareId 由 scanning 事件填入。
type CurrentScan = { shareId: string | null; controller: AbortController; done: Promise<boolean> };

// 与 config --output 相同的目录校验：存在、是目录、可写可进入。
export async function writableDirectory(path: string): Promise<string> {
  try {
    const root = await realpath(resolve(path));
    if (!(await stat(root)).isDirectory()) throw new AppError("output_unavailable");
    await access(root, constants.W_OK | constants.X_OK);
    return root;
  } catch { throw new AppError("output_unavailable"); }
}

// 前台会话：剪贴板接收、执行器循环、扫描循环与界面命令共用一个调度点（add-task-controls 决策 1）。
// 大多数命令按提交顺序立即执行；只有暂停队列、以及目标正是当前串行步骤所处理项的暂停或取消，
// 才先中断当前步骤，等它在安全点返回后、开始下一个步骤之前执行。
// 扫描循环与执行器循环并行（scan-shares-on-intake 决策 1）：分享接收后立即扫描，不等当前文件的转存或下载。
export class RuntimeSession {
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();
  private readonly pending: Pending[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  private active: { shareId?: string; fileId?: string } = {};
  private stepAbort: AbortController | null = null;
  private scanning: CurrentScan | null = null;
  private halt: AbortController | null = null;
  private running: AbortSignal | null = null;
  private intake: { stop: AbortController; done: Promise<void> } | null = null;
  // 每次开始监听后的第一份稳定快照只作为基线，不接收（improve-intake-feedback-and-cleanup 决策 4）。
  private baseline = false;
  // 空闲等待中的循环（决策 4）：执行器循环与扫描循环各自注册，wake 一次唤醒全部。
  private readonly wakers = new Set<() => void>();
  private stopped = false;
  constructor(private readonly store: Store, private readonly accountId: string, private readonly engine: SessionEngine,
    private readonly receiver: IntakeReceiver, private readonly clipboard: Clipboard) {}

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }
  private emit(event: RuntimeEvent): void { for (const listener of this.listeners) listener(event); }

  // 结果在命令真正写入任务库后返回。
  command(command: SessionCommand): Promise<CommandResult> {
    if (this.stopped) return Promise.resolve({ ok: false, reason: "stopped" });
    if (this.interrupts(command)) {
      return new Promise(resolve => { this.pending.push({ command, resolve }); this.stepAbort?.abort(); this.wake(); });
    }
    const result = this.chain.then(() => this.apply(command));
    this.chain = result.then(() => {}, () => {});
    void result.then(() => this.wake());
    return result;
  }
  // 需要先停下当前串行步骤的命令；下载池中的目标由 apply 中的 stopActive 停下，正在扫描的分享由 stopScan 停下，不必中断步骤。
  private interrupts(command: SessionCommand): boolean {
    if (command.kind === "pauseQueue") return true;
    return (command.kind === "cancel" || command.kind === "pauseTask") && (command.id === this.active.fileId || command.id === this.active.shareId || !!this.engine.isStepping?.(command.id));
  }

  async run(signal: AbortSignal): Promise<void> {
    const halt = new AbortController(); this.halt = halt;
    const combined = AbortSignal.any([signal, halt.signal]); this.running = combined;
    // 下载池空出名额时唤醒空闲等待，下一个文件尽快开始。
    // 手动释放结束后，被排除的文件可以重新调度。
    const unsubscribe = this.engine.subscribe(event => {
      this.track(event); this.emit(event); if (event.type === "released" || event.type === "release_finished") this.wake();
    });
    const watching = this.watching();
    if (watching) this.startIntake();
    this.emit({ type: "started", ...(watching ? {} : { reason: "clipboard_off" }) });
    const scanning = this.scanLoop(combined);
    let presaving: Promise<void> = Promise.resolve();
    try {
      await this.engine.resumeLocalPause(combined);
      await this.engine.resumeTrafficPause(combined);
      if (!this.store.paused(this.accountId)) await this.engine.reconcile(combined);
      // 启动核对之后才开始预先转存：结果未知的转存先由核对处理。
      presaving = this.presaveLoop(combined);
      while (!combined.aborted) {
        await this.drain();
        if (combined.aborted) break;
        const step = new AbortController(); this.stepAbort = step; this.active = {};
        let progressed = false;
        try { progressed = await this.engine.step(AbortSignal.any([combined, step.signal])); }
        catch { this.engine.blockPersistence(); }
        finally { this.stepAbort = null; this.active = {}; }
        if (!progressed && !this.pending.length) await this.idle(combined);
      }
    } finally {
      // 中断时下载池中的文件各自在安全点停止并保存检查点。
      halt.abort(); this.wake(); await this.engine.stopActive?.().catch(() => {}); await scanning; await presaving; await this.engine.settleReleases?.().catch(() => {});
      await this.stopIntake(); unsubscribe();
      this.stopped = true; this.running = null;
      for (const item of this.pending.splice(0)) item.resolve({ ok: false, reason: "stopped" });
      this.emit({ type: "stopped" });
    }
  }

  releasing(): string[] { return this.engine.releasingFiles?.() ?? []; }
  // 手动释放的预览（只读）：界面据此决定打开确认框还是说明原因。
  releasable(id: string | null): ReleasePreview {
    try { return this.engine.releasable?.(id) ?? { ok: false, reason: "copy_absent" }; }
    catch (error) { return { ok: false, reason: error instanceof AppError ? error.code : "operation_failed" }; }
  }

  // 扫描循环：有分享可扫描就继续，没有就空闲等待；扫描被取消或暂停命令中断时立即检查下一个分享。
  private async scanLoop(signal: AbortSignal): Promise<void> {
    if (!this.engine.scan) return;
    while (!signal.aborted) {
      const controller = new AbortController(), current: CurrentScan = { shareId: null, controller, done: Promise.resolve(false) };
      this.scanning = current;
      current.done = this.engine.scan(AbortSignal.any([signal, controller.signal])).catch(() => { this.engine.blockPersistence(); return false; });
      const progressed = await current.done;
      this.scanning = null;
      if (!progressed && !controller.signal.aborted) await this.idle(signal);
    }
  }
  // 预先转存循环（presave-on-intake 决策 1）：有文件可转存就继续，否则空闲等待；取消、暂停与停止由 stopActive 中断当前转存。
  private async presaveLoop(signal: AbortSignal): Promise<void> {
    if (!this.engine.presave) return;
    while (!signal.aborted) {
      let progressed = false;
      try { progressed = await this.engine.presave(signal); } catch { this.engine.blockPersistence(); }
      if (!progressed) await this.idle(signal);
    }
  }
  // 取消或暂停正在扫描的分享（决策 5）：标记已经写入，中断扫描并等它在安全点返回。
  private async stopScan(id: string): Promise<void> {
    const current = this.scanning;
    if (current?.shareId !== id) return;
    current.controller.abort(); await current.done;
  }

  private track(event: RuntimeEvent): void {
    if (event.type === "scanning") { if (this.scanning && event.id) this.scanning.shareId = event.id; return; }
    // 下载池中文件的事件不代表串行步骤的当前项。
    if (!event.id || this.engine.isPooled?.(event.id)) return;
    if (event.type === "saving" || event.type === "downloading") {
      let shareId: string | undefined;
      try { shareId = this.store.file(this.accountId, event.id).shareId; } catch { /* 只读不到时仍按文件匹配。 */ }
      this.active = { fileId: event.id, ...(shareId ? { shareId } : {}) };
    }
  }
  private idle(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); this.wakers.delete(done); resolve(); };
      const timer = setTimeout(done, 500); this.wakers.add(done); signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }
  private wake(): void { for (const wake of [...this.wakers]) wake(); }
  private async drain(): Promise<void> {
    while (this.pending.length) { const item = this.pending.shift()!; item.resolve(await this.apply(item.command)); }
  }
  private async apply(command: SessionCommand): Promise<CommandResult> {
    const account = this.accountId;
    const id = "id" in command ? { id: command.id } : {};
    try {
      let result: CommandResult = { ok: true, ids: [], issues: [] }, count: number | undefined, records: number | undefined;
      if (command.kind === "retry") {
        // 正在释放或删除的任务不能重试：后台清理可能已删除已取消文件的临时文件，此时撤销取消会留下记录却丢了断点。
        if (this.releasingTarget(command.id)) { this.emit({ type: "command_failed", reason: "task_releasing", ...id }); return { ok: false, reason: "task_releasing" }; }
        this.store.retry(account, command.id);
      }
      else if (command.kind === "cancel") {
        // 先写取消标记，调度不再选这些文件；再停下下载池中的目标（或该分享的文件）与正在扫描的该分享，最后结束其活动扫描，其他在途文件继续。
        this.store.cancel(account, command.id); this.store.recheckCancelledPause(account);
        await this.engine.stopActive?.(target => target.fileId === command.id || target.shareId === command.id); await this.stopScan(command.id);
        if (command.id.startsWith("s_")) this.store.finishActiveScan(account, command.id);
      } else if (command.kind === "pauseQueue") { this.store.setConfig("queue_paused", "1"); await this.engine.stopActive?.(); }
      else if (command.kind === "pauseTask") {
        // 与取消相同：先写暂停标记，再停下下载池中的目标与正在扫描的分享。
        this.store.pauseTask(account, command.id);
        await this.engine.stopActive?.(target => target.fileId === command.id || target.shareId === command.id); await this.stopScan(command.id);
      } else if (command.kind === "resumeTask") this.store.resumeTask(account, command.id);
      else if (command.kind === "startAll") { this.store.setConfig("queue_paused", "0"); this.store.resumeAllTasks(account); }
      else if (command.kind === "resumeQueue") this.store.setConfig("queue_paused", "0");
      else if (command.kind === "setOutputRoot") {
        const root = await writableDirectory(command.path);
        this.store.setConfig("output_root", root); this.receiver.setOutputRoot(root);
        result = { ok: true, ids: this.store.moveUnstartedShares(account, root), issues: [] }; count = result.ids.length;
      } else if (command.kind === "releaseCopy" || command.kind === "releaseAll") {
        // 若直接删除正在扫描的无副本分享，先锁住该分享并安全停下扫描，再交给引擎删除记录。
        let stopping: string | null = null;
        if (command.kind === "releaseCopy" && command.id.startsWith("s_") && this.scanning?.shareId === command.id && this.engine.beginShareRemoval?.(command.id)) {
          stopping = command.id;
          try { await this.stopScan(stopping); }
          catch (error) { this.engine.endShareRemoval?.(stopping); throw error; }
        }
        let started: ReleasePreview;
        try {
          // 立即返回：删除与核对在后台进行，结果由引擎事件报告；会话停止时随运行信号中断。全部释放只处理已完成与已取消的任务。
          started = this.engine.release?.(command.kind === "releaseAll" ? null : command.id, this.running ?? new AbortController().signal) ?? { ok: false, reason: "copy_absent" };
        } finally {
          if (stopping) this.engine.endShareRemoval?.(stopping);
        }
        if (!started.ok) { this.emit({ type: "command_failed", reason: started.reason, ...id }); return started; }
        count = started.copies; if (!started.copies) records = started.removed;
      } else if (command.kind === "setDownloadConnections") saveConnections(this.store, command.count);
      else if (command.kind === "setActiveFiles") saveActiveFiles(this.store, command.count);
      // 先保存并切换语言，再发出命令事件，事件区的确认文字已经是新语言（add-multilingual-ui 决策 3）。
      else if (command.kind === "setLanguage") saveLanguage(this.store, command.language);
      else if (command.kind === "setClipboardWatch") {
        this.store.setConfig("clipboard_watch", command.enabled ? "1" : "0");
        if (!command.enabled) await this.stopIntake(); else if (this.running) this.startIntake();
      } else if (command.kind === "setPassCode") {
        // 只报告失败；成功由下面的命令事件确认，不再发出“已接收”。提取码不进入事件。
        const intake = await this.receiver.receivePassCode(command.id, command.passCode);
        if (intake.failure) { this.report(intake); return { ok: false, reason: intake.failure }; }
        result = { ok: true, ids: intake.ids, issues: [] };
      } else {
        const intake = await this.receiver.receiveText(command.text);
        this.report(intake);
        result = intake.failure ? { ok: false, reason: intake.failure } : { ok: true, ids: intake.ids, issues: intake.issues };
      }
      // 只删除记录（云盘中已没有副本）时，事件用 size 携带要删除的记录数。
      this.emit({ type: "command", reason: command.kind, ...id, ...(count === undefined ? {} : { count }), ...(records === undefined ? {} : { size: BigInt(records) }) });
      return result;
    } catch (error) {
      const reason = error instanceof AppError ? error.code : "operation_failed";
      this.emit({ type: "command_failed", reason, ...id });
      return { ok: false, reason };
    }
  }

  // 目标文件，或目标分享（或其任一文件），正在手动释放或删除。
  private releasingTarget(id: string): boolean {
    const releasingShares = new Set(this.engine.releasingShareIds?.() ?? []);
    if (id.startsWith("s_") && releasingShares.has(id)) return true;
    const releasing = new Set(this.engine.releasingFiles?.() ?? []);
    if (!releasing.size && !releasingShares.size) return false;
    if (id.startsWith("s_")) return this.store.fileViews(this.accountId, id).some(file => releasing.has(file.id));
    if (releasing.has(id)) return true;
    try { return releasingShares.has(this.store.file(this.accountId, id).shareId); } catch { return false; }
  }
  private watching(): boolean { return this.store.config("clipboard_watch") !== "0"; }
  private startIntake(): void {
    if (this.intake || !this.running) return;
    const stop = new AbortController(); this.baseline = true;
    const done = pollClipboard(this.clipboard, AbortSignal.any([this.running, stop.signal]), snapshot => this.receiveClipboard(snapshot),
      failed => this.emit({ type: failed ? "clipboard_unavailable" : "clipboard_recovered" }))
      // 监听异常由会话接收，避免未处理拒绝输出底层数据。
      .catch(() => { this.engine.blockPersistence(); this.halt?.abort(); });
    this.intake = { stop, done };
  }
  private async stopIntake(): Promise<void> {
    const intake = this.intake; this.intake = null;
    if (!intake) return;
    intake.stop.abort(); await intake.done;
  }
  private async receiveClipboard(snapshot: ClipboardSnapshot): Promise<void> {
    if (this.baseline) { this.baseline = false; this.receiver.baseline(snapshot); return; }
    this.report(await this.receiver.receive(snapshot), "clipboard");
    this.wake();
  }
  // 剪贴板接收的事件带来源，界面据此写明来源并把窗口带到前台（决策 5、6）。
  private report(result: IntakeResult, source?: "clipboard"): void {
    const from = source ? { reason: source } : {};
    for (const id of result.ids) this.emit({ type: this.store.share(this.accountId, id).cancelled ? "received_cancelled" : "received", id, ...from });
    if (result.issues.length) this.emit({ type: "intake_issues", ...from });
    if (result.failure) { this.engine.blockPersistence(); this.emit({ type: "intake_failed", reason: result.failure }); }
  }
}
