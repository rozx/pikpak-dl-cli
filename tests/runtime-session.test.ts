import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/state/store";
import { IntakeReceiver } from "../src/intake/receiver";
import { loadShareAccess } from "../src/auth/share-access";
import { Drive } from "../src/pikpak/drive";
import { Engine, type ReleasePreview, type RuntimeEvent } from "../src/runtime/engine";
import { RuntimeSession, type SessionEngine } from "../src/runtime/session";
import { systemFiles } from "../src/platform/file-system";
import type { LocalFileSystem } from "../src/platform/files";
import type { Clipboard } from "../src/intake/clipboard";
import { engineFixture } from "./fixtures/engine";
import { locale, setLocale } from "../src/i18n";

const nativeFiles = ["darwin", "win32", "linux"].includes(process.platform);
let files: LocalFileSystem | undefined;
const localFiles = () => files ??= systemFiles();
afterAll(async () => { await files?.close(); });

async function until(condition: () => boolean, timeout = 8000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) { if (Date.now() > deadline) throw Error("condition-timeout"); await Bun.sleep(10); }
}
function memorySecrets() {
  const values = new Map<string, string>();
  return { get: async (key: string) => values.get(key) ?? null, set: async (key: string, value: string) => { values.set(key, value); },
    delete: async (key: string) => { values.delete(key); } };
}
// 不提供 scan 时会话不启动扫描循环。
function fakeEngine(step: (signal: AbortSignal) => Promise<boolean>, scan?: (signal: AbortSignal) => Promise<boolean>) {
  const listeners = new Set<(event: RuntimeEvent) => void>();
  const engine: SessionEngine = { step, ...(scan ? { scan } : {}), resumeLocalPause: async () => {}, resumeTrafficPause: async () => {}, reconcile: async () => {}, blockPersistence: () => {},
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
  return { engine, emit: (event: RuntimeEvent) => { for (const listener of listeners) listener(event); } };
}
function fakeClipboard(text = "ordinary-unrelated-text") {
  const state = { reads: 0, closes: 0, sequence: "1", text };
  const clipboard: Clipboard = { read: async () => { state.reads++; return { sequence: state.sequence, text: state.text }; }, close: async () => { state.closes++; } };
  return { clipboard, state };
}
async function storeFixture() {
  const root = await mkdtemp(join(tmpdir(), "pikpak-session-test-")); const store = new Store(join(root, "db.sqlite")); const secrets = memorySecrets();
  store.ensureAccount("account");
  const share = store.accept("account", "synthetic-remote", root, "reference"); const scan = store.claimScan("account", share.id)!;
  const first = store.mergeFile(scan, { sourceId: "first", gcid: "a".repeat(40), size: 10n, relativePath: "first.bin" });
  const second = store.mergeFile(scan, { sourceId: "second", gcid: "b".repeat(40), size: 10n, relativePath: "second.bin" });
  store.fileError("account", first.id, "network_failure");
  return { root, store, secrets, share, first, second, receiver: new IntakeReceiver(store, secrets, "account", root),
    close: async () => { store.close(); await rm(root, { recursive: true, force: true }); } };
}

test("命令按提交顺序立即执行，不等当前步骤结束", async () => {
  const f = await storeFixture(); const log: string[] = []; let release!: () => void; let steps = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { engine } = fakeEngine(async () => {
    if (++steps === 1) { log.push("step-start"); await gate; log.push("step-end"); return true; }
    await Bun.sleep(5); return false;
  });
  const session = new RuntimeSession(f.store, "account", engine, f.receiver, fakeClipboard().clipboard);
  session.subscribe(event => { if (event.type === "command") log.push(`command:${event.reason}`); });
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    await until(() => log.includes("step-start"));
    const results = await Promise.all([session.command({ kind: "retry", id: f.first.id }), session.command({ kind: "cancel", id: f.second.id }),
      session.command({ kind: "resumeQueue" }), session.command({ kind: "setDownloadConnections", count: 6 })]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(log).toEqual(["step-start", "command:retry", "command:cancel", "command:resumeQueue", "command:setDownloadConnections"]);
    expect(f.store.config("download_connections")).toBe("6");
    release(); await until(() => log.includes("step-end"));
    expect(f.store.file("account", f.first.id).state).toBe("ready"); expect(f.store.file("account", f.second.id).cancelled).toBe(true);
  } finally { abort.abort(); await running; await f.close(); }
});

test("暂停队列和取消当前执行项会先中断当前步骤；取消其他文件立即生效且不中断", async () => {
  const f = await storeFixture(); const log: string[] = []; let steps = 0; let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fake = fakeEngine(async signal => {
    const index = ++steps;
    if (index > 2) { await Bun.sleep(5); return false; }
    fake.emit({ type: "downloading", id: f.first.id }); log.push(`step-${index}-start`);
    await Promise.race([gate, new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))]);
    log.push(signal.aborted ? `step-${index}-aborted` : `step-${index}-end`); return false;
  });
  const session = new RuntimeSession(f.store, "account", fake.engine, f.receiver, fakeClipboard().clipboard);
  session.subscribe(event => { if (event.type === "command") log.push(`command:${event.reason}:${event.id ?? ""}`); });
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    await until(() => log.includes("step-1-start"));
    expect((await session.command({ kind: "cancel", id: f.second.id })).ok).toBe(true);
    expect(log).toEqual(["step-1-start", `command:cancel:${f.second.id}`]);
    expect((await session.command({ kind: "cancel", id: f.first.id })).ok).toBe(true);
    expect(log.slice(0, 4)).toEqual(["step-1-start", `command:cancel:${f.second.id}`, "step-1-aborted", `command:cancel:${f.first.id}`]);
    await until(() => log.includes("step-2-start"));
    expect((await session.command({ kind: "pauseQueue" })).ok).toBe(true);
    expect(log.slice(-2)).toEqual(["step-2-aborted", "command:pauseQueue:"]);
    expect(f.store.config("queue_paused")).toBe("1");
  } finally { release(); abort.abort(); await running; await f.close(); }
});

test.if(nativeFiles)("取消下载中的文件后断点与云端副本保留，其他文件继续", async () => {
  const f = await engineFixture(localFiles(), 2, [3 * 1024 * 1024, 40]); f.state.limit = 10n ** 9n;
  const slow = async (url: string, init: RequestInit) => {
    const response = await f.fetch(url, init); const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 1024) return new Response(bytes, { status: response.status, headers: response.headers });
    const stream = new ReadableStream<Uint8Array>({ async start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 65536) { controller.enqueue(bytes.slice(offset, offset + 65536)); await Bun.sleep(25); }
      controller.close();
    } });
    return new Response(stream, { status: response.status, headers: response.headers });
  };
  const engine = new Engine(f.store, f.secrets, new Drive(f.api, "account"), localFiles(), () => {}, slow, async () => {});
  const session = new RuntimeSession(f.store, "account", engine, new IntakeReceiver(f.store, f.secrets, "account", f.root), fakeClipboard().clipboard);
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    const large = () => f.store.files("account").find(file => file.size === 3n * 1024n * 1024n);
    await until(() => { const file = large(); return !!file && (f.store.delivery("account", file.id)?.checkpoint ?? 0n) >= 1048576n; }, 20000);
    const target = large()!;
    expect((await session.command({ kind: "cancel", id: target.id })).ok).toBe(true);
    const cancelled = f.store.file("account", target.id); const delivery = f.store.delivery("account", target.id)!;
    expect(cancelled.cancelled).toBe(true); expect(cancelled.state).not.toBe("completed");
    expect(delivery.checkpoint >= 1048576n).toBe(true); expect(existsSync(delivery.tempPath)).toBe(true);
    expect(f.store.copyForFile("account", target.id)?.state).toBe("retained");
    await until(() => f.store.files("account").some(file => file.size === 40n && file.state === "completed"), 20000);
    expect(f.store.file("account", target.id).state).not.toBe("completed");
  } finally { abort.abort(); await running; await f.close(); }
}, 40000);

test.if(nativeFiles)("暂停后重建会话仍暂停：照常扫描但不转存、不下载，继续后恢复调度", async () => {
  const f = await engineFixture(localFiles(), 1); let downloads = 0;
  const countingEngine = () => new Engine(f.store, f.secrets, new Drive(f.api, "account"),
    localFiles(), () => {}, async (url, init) => { downloads++; return f.fetch(url, init); }, async () => {});
  const receiver = () => new IntakeReceiver(f.store, f.secrets, "account", f.root);
  try {
    const first = new RuntimeSession(f.store, "account", fakeEngine(async () => { await Bun.sleep(5); return false; }).engine, receiver(), fakeClipboard().clipboard);
    const stopFirst = new AbortController(); const runningFirst = first.run(stopFirst.signal);
    expect((await first.command({ kind: "pauseQueue" })).ok).toBe(true);
    stopFirst.abort(); await runningFirst;
    const second = new RuntimeSession(f.store, "account", countingEngine(), receiver(), fakeClipboard().clipboard);
    const stopSecond = new AbortController(); const runningSecond = second.run(stopSecond.signal);
    try {
      // 扫描不受用户暂停影响（scan-shares-on-intake 决策 2）。
      await until(() => f.store.share("account", f.share.id).scanStatus === "complete");
      await Bun.sleep(300);
      expect(f.store.files("account")).toHaveLength(1); expect(f.state.saves).toBe(0); expect(downloads).toBe(0);
      expect((await second.command({ kind: "resumeQueue" })).ok).toBe(true);
      await until(() => f.store.files("account")[0]?.state === "completed");
      expect(f.state.saves).toBe(1);
    } finally { stopSecond.abort(); await runningSecond; }
  } finally { await f.close(); }
});

test.if(nativeFiles)("下载进行中接收的分享立即扫描并预先转存：不等当前文件下载结束，下载不受影响", async () => {
  const f = await engineFixture(localFiles(), 1, [3 * 1024 * 1024]); f.state.limit = 10n ** 9n;
  // 第一份数据之后挂起，直到中断：文件一直停在下载中。
  const fetch = async (url: string, init: RequestInit) => {
    const response = await f.fetch(url, init), bytes = new Uint8Array(await response.arrayBuffer());
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(bytes.slice(0, 65536));
      init.signal?.addEventListener("abort", () => controller.error(Error("aborted")), { once: true });
    } }), { status: response.status, headers: response.headers });
  };
  const engine = new Engine(f.store, f.secrets, new Drive(f.api, "account"), localFiles(), () => {}, fetch, async () => {});
  const session = new RuntimeSession(f.store, "account", engine, new IntakeReceiver(f.store, f.secrets, "account", f.root), fakeClipboard().clipboard);
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    const first = () => f.store.files("account", f.share.id)[0];
    await until(() => first()?.state === "downloading");
    const result = await session.command({ kind: "submitText", text: "https://mypikpak.com/s/synthetic-next" });
    const next = result.ok ? result.ids[0]! : "";
    await until(() => !!next && f.store.share("account", next).scanStatus === "complete");
    expect(f.store.files("account", next)).toHaveLength(1);
    // 新分享的文件在当前文件下载期间就转存到云盘，等轮到它时直接下载。
    const queued = f.store.files("account", next)[0]!;
    await until(() => f.store.copyForFile("account", queued.id) !== null);
    expect(f.store.file("account", queued.id).state).toBe("awaiting_remote");
    expect(first()!.state).toBe("downloading"); expect(f.state.saves).toBe(2);
  } finally { abort.abort(); await running; await f.close(); }
}, 20000);

test("取消或暂停正在扫描的分享只停止扫描，不中断执行器的当前步骤；随后立即扫描下一个分享", async () => {
  const f = await storeFixture(); const log: string[] = []; let scans = 0; let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const others = [f.store.accept("account", "synthetic-other", f.root, "reference-other"), f.store.accept("account", "synthetic-third", f.root, "reference-third")];
  const fake = fakeEngine(async signal => {
    if (log.includes("step-start")) { await Bun.sleep(5); return false; }
    fake.emit({ type: "downloading", id: f.second.id }); log.push("step-start");
    await Promise.race([gate, new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))]);
    log.push(signal.aborted ? "step-aborted" : "step-end"); return true;
  }, async signal => {
    const index = ++scans;
    if (index > 2) { await Bun.sleep(5); return false; }
    fake.emit({ type: "scanning", id: others[index - 1]!.id }); log.push(`scan-${index}-start`);
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    log.push(`scan-${index}-aborted`); return false;
  });
  const session = new RuntimeSession(f.store, "account", fake.engine, f.receiver, fakeClipboard().clipboard);
  session.subscribe(event => { if (event.type === "command") log.push(`command:${event.reason}`); });
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    await until(() => log.includes("step-start") && log.includes("scan-1-start"));
    expect((await session.command({ kind: "cancel", id: others[0]!.id })).ok).toBe(true);
    expect(log).toContain("scan-1-aborted"); expect(log.indexOf("scan-1-aborted")).toBeLessThan(log.indexOf("command:cancel"));
    expect(f.store.share("account", others[0]!.id).cancelled).toBe(true);
    await until(() => log.includes("scan-2-start"), 400);
    expect((await session.command({ kind: "pauseTask", id: others[1]!.id })).ok).toBe(true);
    expect(log).toContain("scan-2-aborted"); expect(log.indexOf("scan-2-aborted")).toBeLessThan(log.indexOf("command:pauseTask"));
    expect(f.store.shareViews("account").find(view => view.id === others[1]!.id)?.paused).toBe(true);
    expect(log).not.toContain("step-aborted");
    release(); await until(() => log.includes("step-end"));
  } finally { release(); abort.abort(); await running; await f.close(); }
});

test("手动提交与剪贴板同一规则，不与先前输入拼接，也不重复接收剪贴板旧内容", async () => {
  const f = await storeFixture(); const received: string[] = [];
  const link = "https://mypikpak.com/s/synthetic-manual";
  const clip = fakeClipboard(link);
  const session = new RuntimeSession(f.store, "account", fakeEngine(async () => { await Bun.sleep(5); return false; }).engine, f.receiver, clip.clipboard);
  session.subscribe(event => { if (event.type === "received") received.push(event.id!); });
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    // 启动时已有的内容只作基线；新的复制事件才接收。
    await until(() => clip.state.reads > 0); clip.state.sequence = "2";
    await until(() => received.length === 1);
    const share = f.store.findShare("account", "synthetic-manual")!;
    expect((await loadShareAccess(f.secrets, share.secretRef, "account", share.remoteId)).passCode).toBe("");
    const codeOnly = await session.command({ kind: "submitText", text: "提取码：abcd" });
    expect(codeOnly).toEqual({ ok: true, ids: [], issues: [] });
    expect((await loadShareAccess(f.secrets, f.store.share("account", share.id).secretRef, "account", share.remoteId)).passCode).toBe("");
    const full = await session.command({ kind: "submitText", text: `${link}\n\n提取码：abcd` });
    expect(full).toEqual({ ok: true, ids: [share.id], issues: [] });
    const updated = f.store.share("account", share.id);
    expect(updated.requestedRevision).toBe(share.requestedRevision + 1n);
    expect((await loadShareAccess(f.secrets, updated.secretRef, "account", share.remoteId)).passCode).toBe("abcd");
    const reads = clip.state.reads; await until(() => clip.state.reads >= reads + 2);
    expect(received).toEqual([share.id, share.id]);
  } finally { abort.abort(); await running; await f.close(); }
});

test("为选中的分享补填提取码：更新访问资料并重新扫描，事件不含提取码；格式不对时拒绝", async () => {
  const f = await storeFixture(); const events: RuntimeEvent[] = [];
  const session = new RuntimeSession(f.store, "account", fakeEngine(async () => { await Bun.sleep(5); return false; }).engine, f.receiver, fakeClipboard().clipboard);
  session.subscribe(event => events.push(event));
  try {
    const before = f.store.share("account", f.share.id);
    expect(await session.command({ kind: "setPassCode", id: f.share.id, passCode: " ｗ２ｋ９ " })).toEqual({ ok: true, ids: [f.share.id], issues: [] });
    const after = f.store.share("account", f.share.id);
    expect(after.requestedRevision).toBe(before.requestedRevision + 1n);
    expect(after.outputRoot).toBe(before.outputRoot);
    expect((await loadShareAccess(f.secrets, after.secretRef, "account", "synthetic-remote")).passCode).toBe("w2k9");
    expect(events).toEqual([{ type: "command", reason: "setPassCode", id: f.share.id }]);
    expect(JSON.stringify(events)).not.toContain("w2k9");
    expect(await session.command({ kind: "setPassCode", id: f.share.id, passCode: "多少" })).toEqual({ ok: false, reason: "invalid_input" });
    expect(f.store.share("account", f.share.id).secretRef).toBe(after.secretRef);
  } finally { await f.close(); }
});

test("修改下载目录：新分享与尚未开始的分享改用新目录，已开始的分享保留原目录，不可用目录被拒绝", async () => {
  const f = await storeFixture(); const next = join(f.root, "新目录"); await mkdir(next);
  // f.share 已在本地开始（根目录已打开）；waiting 只接收过、本地还没有任何内容。
  f.store.bindRoot("account", f.share.id, { volume: "volume", file: "root" });
  const waiting = f.store.accept("account", "synthetic-waiting", f.root, "reference-waiting");
  const events: RuntimeEvent[] = [];
  const session = new RuntimeSession(f.store, "account", fakeEngine(async () => { await Bun.sleep(5); return false; }).engine, f.receiver, fakeClipboard().clipboard);
  session.subscribe(event => events.push(event));
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    expect(await session.command({ kind: "setOutputRoot", path: join(f.root, "missing") })).toEqual({ ok: false, reason: "output_unavailable" });
    expect(await session.command({ kind: "setOutputRoot", path: next })).toEqual({ ok: true, ids: [waiting.id], issues: [] });
    expect(f.store.config("output_root")).toBe(await realpath(next));
    expect(events.find(event => event.type === "command" && event.reason === "setOutputRoot")?.count).toBe(1);
    const result = await session.command({ kind: "submitText", text: "https://mypikpak.com/s/synthetic-next" });
    expect(result.ok && f.store.share("account", result.ids[0]!).outputRoot).toBe(await realpath(next));
    expect(f.store.share("account", waiting.id).outputRoot).toBe(await realpath(next));
    expect(f.store.share("account", f.share.id).outputRoot).toBe(f.root);
  } finally { abort.abort(); await running; await f.close(); }
});

test("队列暂停期间仍接收并保存新分享；重新复制已取消的分享显示已取消且不自动恢复", async () => {
  const f = await storeFixture(); f.store.setConfig("queue_paused", "1"); const events: RuntimeEvent[] = [];
  const clip = fakeClipboard("https://mypikpak.com/s/synthetic-paused");
  const session = new RuntimeSession(f.store, "account", fakeEngine(async () => { await Bun.sleep(5); return false; }).engine, f.receiver, clip.clipboard);
  session.subscribe(event => events.push(event));
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    await until(() => clip.state.reads > 0); clip.state.sequence = "2";
    await until(() => events.some(event => event.type === "received"));
    const share = f.store.findShare("account", "synthetic-paused")!;
    expect(share.cancelled).toBe(false);
    expect((await session.command({ kind: "cancel", id: share.id })).ok).toBe(true);
    clip.state.sequence = "3"; await until(() => events.some(event => event.type === "received_cancelled"));
    expect(events.filter(event => event.type.startsWith("received"))).toEqual([{ type: "received", id: share.id, reason: "clipboard" }, { type: "received_cancelled", id: share.id, reason: "clipboard" }]);
    expect(f.store.share("account", share.id).cancelled).toBe(true);
    expect(f.store.config("queue_paused")).toBe("1");
  } finally { abort.abort(); await running; await f.close(); }
});

test("开始监听时剪贴板已有的分享不接收：启动与重新开启监听都只记基线，之后的复制照常接收", async () => {
  const f = await storeFixture(); const events: RuntimeEvent[] = [];
  const clip = fakeClipboard("https://mypikpak.com/s/synthetic-leftover");
  const session = new RuntimeSession(f.store, "account", fakeEngine(async () => { await Bun.sleep(5); return false; }).engine, f.receiver, clip.clipboard);
  session.subscribe(event => events.push(event));
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    await until(() => clip.state.reads >= 3);
    expect(f.store.findShare("account", "synthetic-leftover")).toBe(null); expect(events.some(event => event.type === "received")).toBe(false);
    // 同样的文本再次复制（序号变化）就是新的复制事件。
    clip.state.sequence = "2"; await until(() => events.some(event => event.type === "received"));
    const share = f.store.findShare("account", "synthetic-leftover")!;
    // 监听关闭期间复制的文本，重新开启后不接收。
    expect((await session.command({ kind: "setClipboardWatch", enabled: false })).ok).toBe(true);
    clip.state.sequence = "3"; clip.state.text = "https://mypikpak.com/s/synthetic-while-off";
    const reads = clip.state.reads;
    expect((await session.command({ kind: "setClipboardWatch", enabled: true })).ok).toBe(true);
    await until(() => clip.state.reads >= reads + 3);
    expect(f.store.findShare("account", "synthetic-while-off")).toBe(null);
    clip.state.sequence = "4"; await until(() => !!f.store.findShare("account", "synthetic-while-off"));
    expect(f.store.share("account", share.id).requestedRevision).toBe(share.requestedRevision);
  } finally { abort.abort(); await running; await f.close(); }
});

test("正在释放或删除的任务不能重试：文件本身或所在分享中的文件在释放中时拒绝，取消标记保持", async () => {
  const f = await storeFixture(); const events: RuntimeEvent[] = [];
  const fake = fakeEngine(async () => { await Bun.sleep(5); return false; }); let releasing: string[] = [f.second.id];
  const session = new RuntimeSession(f.store, "account", { ...fake.engine, releasingFiles: () => releasing }, f.receiver, fakeClipboard().clipboard);
  session.subscribe(event => events.push(event));
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    f.store.cancel("account", f.share.id);
    for (const id of [f.second.id, f.share.id]) expect(await session.command({ kind: "retry", id })).toEqual({ ok: false, reason: "task_releasing" });
    expect(f.store.share("account", f.share.id).cancelled).toBe(true); expect(f.store.file("account", f.second.id).cancelled).toBe(true);
    expect(events.filter(event => event.type === "command_failed").map(event => event.reason)).toEqual(["task_releasing", "task_releasing"]);
    // 释放结束后可以重试。
    releasing = [];
    expect((await session.command({ kind: "retry", id: f.share.id })).ok).toBe(true); expect(f.store.share("account", f.share.id).cancelled).toBe(false);
  } finally { abort.abort(); await running; await f.close(); }
});

test("关闭剪贴板监听后不再读取，重新开启后恢复", async () => {
  const f = await storeFixture(); const clip = fakeClipboard(); const events: RuntimeEvent[] = [];
  f.store.setConfig("clipboard_watch", "0");
  const session = new RuntimeSession(f.store, "account", fakeEngine(async () => { await Bun.sleep(5); return false; }).engine, f.receiver, clip.clipboard);
  session.subscribe(event => events.push(event));
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    await Bun.sleep(700);
    expect(clip.state.reads).toBe(0); expect(events[0]).toEqual({ type: "started", reason: "clipboard_off" });
    expect((await session.command({ kind: "setClipboardWatch", enabled: true })).ok).toBe(true);
    await until(() => clip.state.reads > 0); expect(f.store.config("clipboard_watch")).toBe("1");
    expect((await session.command({ kind: "setClipboardWatch", enabled: false })).ok).toBe(true);
    const reads = clip.state.reads; await Bun.sleep(1200);
    expect(clip.state.reads).toBe(reads); expect(clip.state.closes).toBeGreaterThan(0); expect(f.store.config("clipboard_watch")).toBe("0");
  } finally { abort.abort(); await running; await f.close(); }
});

test("设置下载连接数：合法值写入任务库，越界值被拒绝并保留原值", async () => {
  const f = await storeFixture();
  const session = new RuntimeSession(f.store, "account", fakeEngine(async () => { await Bun.sleep(5); return false; }).engine, f.receiver, fakeClipboard().clipboard);
  const events: RuntimeEvent[] = []; session.subscribe(event => events.push(event));
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    expect((await session.command({ kind: "setDownloadConnections", count: 6 })).ok).toBe(true);
    expect(f.store.config("download_connections")).toBe("6");
    expect(events.some(event => event.type === "command" && event.reason === "setDownloadConnections")).toBe(true);
    for (const count of [0, 9, 2.5]) expect(await session.command({ kind: "setDownloadConnections", count })).toEqual({ ok: false, reason: "invalid_input" });
    expect(f.store.config("download_connections")).toBe("6");
  } finally { abort.abort(); await running; await f.close(); }
});

test("设置界面语言：先保存并切换语言，再发出命令事件；非法值被拒绝并保留原值", async () => {
  const f = await storeFixture();
  const session = new RuntimeSession(f.store, "account", fakeEngine(async () => { await Bun.sleep(5); return false; }).engine, f.receiver, fakeClipboard().clipboard);
  const seen: string[] = []; session.subscribe(event => { if (event.type === "command" && event.reason === "setLanguage") seen.push(locale()); });
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    expect((await session.command({ kind: "setLanguage", language: "ja" })).ok).toBe(true);
    expect(f.store.config("language")).toBe("ja");
    expect(seen).toEqual(["ja"]);
    expect(await session.command({ kind: "setLanguage", language: "fr" })).toEqual({ ok: false, reason: "invalid_input" });
    expect(f.store.config("language")).toBe("ja");
  } finally { setLocale("zh-CN"); abort.abort(); await running; await f.close(); }
});

test("单项暂停：暂停当前执行项先中断步骤；暂停与继续其他项立即生效；全部开始清除队列与单项暂停", async () => {
  const f = await storeFixture(); const log: string[] = []; let steps = 0;
  const fake = fakeEngine(async signal => {
    const index = ++steps;
    if (index > 1) { await Bun.sleep(5); return false; }
    fake.emit({ type: "downloading", id: f.first.id }); log.push("step-start");
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    log.push("step-aborted"); return false;
  });
  const session = new RuntimeSession(f.store, "account", fake.engine, f.receiver, fakeClipboard().clipboard);
  session.subscribe(event => { if (event.type === "command") log.push(`command:${event.reason}`); });
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    await until(() => log.includes("step-start"));
    expect((await session.command({ kind: "pauseTask", id: f.second.id })).ok).toBe(true);
    expect(log).toEqual(["step-start", "command:pauseTask"]);
    expect((await session.command({ kind: "pauseTask", id: f.first.id })).ok).toBe(true);
    expect(log).toEqual(["step-start", "command:pauseTask", "step-aborted", "command:pauseTask"]);
    expect(f.store.fileViews("account", f.share.id).map(view => view.paused)).toEqual([true, true]);
    expect((await session.command({ kind: "resumeTask", id: f.second.id })).ok).toBe(true);
    expect(f.store.fileViews("account", f.share.id).map(view => view.paused)).toEqual([true, false]);
    f.store.setConfig("queue_paused", "1");
    expect((await session.command({ kind: "startAll" })).ok).toBe(true);
    expect(f.store.config("queue_paused")).toBe("0");
    expect(f.store.fileViews("account", f.share.id).map(view => view.paused)).toEqual([false, false]);
  } finally { abort.abort(); await running; await f.close(); }
});

test("释放云端副本：命令立即返回并在事件中报告副本数；没有合格副本时报告原因；预览只读", async () => {
  const f = await storeFixture();
  try {
    const fake = fakeEngine(async () => false); const signals: AbortSignal[] = [];
    fake.engine.release = (id, signal) => { signals.push(signal); return id === f.first.id ? { ok: true, copies: 2, bytes: 20n, unfinished: 1, removed: 1 } : { ok: false, reason: "copy_absent" }; };
    fake.engine.releasable = () => ({ ok: false, reason: "copy_in_use" });
    const session = new RuntimeSession(f.store, "account", fake.engine, f.receiver, fakeClipboard().clipboard);
    const events: RuntimeEvent[] = []; session.subscribe(event => events.push(event));
    expect(await session.command({ kind: "releaseCopy", id: f.first.id })).toEqual({ ok: true, ids: [], issues: [] });
    expect(await session.command({ kind: "releaseCopy", id: f.second.id })).toEqual({ ok: false, reason: "copy_absent" });
    expect(events).toEqual([{ type: "command", reason: "releaseCopy", id: f.first.id, count: 2 }, { type: "command_failed", reason: "copy_absent", id: f.second.id }]);
    expect(signals.every(signal => !signal.aborted)).toBe(true);
    expect(session.releasable(f.first.id)).toEqual({ ok: false, reason: "copy_in_use" });
  } finally { await f.close(); }
});

test("全部释放：命令以 null 范围交给引擎，事件报告副本数；只有记录可删时报告记录数；releasing 返回释放中的文件", async () => {
  const f = await storeFixture();
  try {
    const fake = fakeEngine(async () => false); const scopes: Array<string | null> = []; let preview: ReleasePreview = { ok: true, copies: 3, bytes: 30n, unfinished: 0, removed: 3 };
    fake.engine.release = id => { scopes.push(id); return preview; };
    fake.engine.releasingFiles = () => [f.first.id];
    const session = new RuntimeSession(f.store, "account", fake.engine, f.receiver, fakeClipboard().clipboard);
    const events: RuntimeEvent[] = []; session.subscribe(event => events.push(event));
    expect((await session.command({ kind: "releaseAll" })).ok).toBe(true);
    preview = { ok: true, copies: 0, bytes: 0n, unfinished: 0, removed: 2 };
    expect((await session.command({ kind: "releaseAll" })).ok).toBe(true);
    expect(scopes).toEqual([null, null]);
    expect(events).toEqual([{ type: "command", reason: "releaseAll", count: 3 }, { type: "command", reason: "releaseAll", count: 0, size: 2n }]);
    expect(session.releasing()).toEqual([f.first.id]);
  } finally { await f.close(); }
});

test.if(nativeFiles)("扫描中被取消或直接删除的分享：活动扫描正常结束，分享与访问资料都能彻底删除", async () => {
  const f = await engineFixture(localFiles(), 1);
  let hold = true, entered = false;
  const api = { request: async (account: string, path: string, init: RequestInit = {}, before?: () => void) => {
    if (hold && path.includes("/share/detail")) {
      entered = true;
      await new Promise<void>((_, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }); });
    }
    return f.api.request(account, path, init, before);
  } };
  const engine = new Engine(f.store, f.secrets, new Drive(api, "account"), localFiles(), () => {}, f.fetch, async () => {});
  const session = new RuntimeSession(f.store, "account", engine, new IntakeReceiver(f.store, f.secrets, "account", f.root), fakeClipboard().clipboard);
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    // 情况 1：扫描中途先取消再删除。
    await until(() => entered);
    const ref1 = f.store.share("account", f.share.id).secretRef;
    expect((await session.command({ kind: "cancel", id: f.share.id })).ok).toBe(true);
    expect(f.store.share("account", f.share.id).scanStatus).toBe("failed");
    expect(session.releasable(f.share.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 0, removed: 1 });
    expect((await session.command({ kind: "releaseCopy", id: f.share.id })).ok).toBe(true);
    await until(() => f.store.shareViews("account").length === 0);
    expect(await f.secrets.get(ref1)).toBeNull();

    // 情况 2：扫描中途不取消，直接按 x 删除。
    entered = false;
    const added = await session.command({ kind: "submitText", text: "https://mypikpak.com/s/synthetic-direct" });
    const shareId = added.ok ? added.ids[0]! : "";
    await until(() => entered);
    const ref2 = f.store.share("account", shareId).secretRef;
    expect(session.releasable(shareId)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 1, removed: 1 });
    expect((await session.command({ kind: "releaseCopy", id: shareId })).ok).toBe(true);
    await until(() => f.store.shareViews("account").length === 0);
    expect(await f.secrets.get(ref2)).toBeNull();
  } finally { hold = false; abort.abort(); await running; await f.close(); }
}, 20000);

test.if(nativeFiles)("串行步骤在发出 saving 前被取消：立即中断步骤且不为已取消文件写入路径暂停，随后可直接删除", async () => {
  const f = await engineFixture(localFiles(), 1);
  let waiting = false;
  const api = { request: async (account: string, path: string, init: RequestInit = {}, before?: () => void) => {
    if (path.endsWith("/about")) {
      waiting = true;
      await new Promise<void>((_, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }); });
    }
    return f.api.request(account, path, init, before);
  } };
  const engine = new Engine(f.store, f.secrets, new Drive(api, "account"), localFiles(), () => {}, f.fetch, async () => {});
  const session = new RuntimeSession(f.store, "account", engine, new IntakeReceiver(f.store, f.secrets, "account", f.root), fakeClipboard().clipboard);
  const abort = new AbortController(); const running = session.run(abort.signal);
  try {
    await until(() => f.store.share("account", f.share.id).scanStatus === "complete" && waiting);
    const file = f.store.files("account")[0]!;
    expect((await session.command({ kind: "cancel", id: file.id })).ok).toBe(true);
    expect(f.store.paused("account")).toBeNull();
    expect(session.releasable(file.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 0, removed: 1 });
    expect((await session.command({ kind: "releaseCopy", id: file.id })).ok).toBe(true);
    await until(() => f.store.shareViews("account").length === 0);
  } finally { abort.abort(); await running; await f.close(); }
}, 20000);
