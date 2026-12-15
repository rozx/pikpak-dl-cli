import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { systemFiles } from "../src/platform/file-system";
import { Drive } from "../src/pikpak/drive";
import type { PikpakClient } from "../src/pikpak/client";
import { Engine, type RuntimeEvent } from "../src/runtime/engine";
import type { LocalFileSystem } from "../src/platform/files";
import { advance, engineFixture } from "./fixtures/engine";

// 手动释放云端副本（add-task-controls 任务 3.1）：引擎层的调度排除、断点续传与云端操作锁。
const nativeFiles = ["darwin", "win32", "linux"].includes(process.platform);
let files: LocalFileSystem | undefined;
const localFiles = () => files ??= systemFiles();
afterAll(async () => { await files?.close(); });

type Fixture = Awaited<ReturnType<typeof engineFixture>>;
// 与夹具共用假服务，但可以拦截请求并收集事件；可选同时下载上限。
function engineFor(f: Fixture, options: { gate?: (path: string) => Promise<void>; fetch?: Fixture["fetch"]; cap?: number } = {}) {
  const events: RuntimeEvent[] = [];
  const api: Pick<PikpakClient, "request"> = { request: async (account, path, init, before) => { await options.gate?.(path); return f.api.request(account, path, init, before); } };
  const engine = new Engine(f.store, f.secrets, new Drive(api, "account"), localFiles(), event => events.push(event), options.fetch ?? f.fetch, async () => {},
    options.cap ? { tier: { refresh: async () => "paid" as const, cap: options.cap } } : {});
  return { engine, events };
}
const MiB = 1048576;

test.if(nativeFiles)("暂停中的文件释放副本后改回就绪、保留断点；继续时重新转存并从断点完成", async () => {
  const f = await engineFixture(localFiles(), 1, [3 * MiB]); f.state.limit = 1000n * BigInt(MiB);
  const ranges: string[] = []; let hold = true;
  // 第一次下载只给 1.5 MiB 后挂起，直到被中断；此时检查点停在 1.5 MiB。
  const fetch = async (url: string, init: RequestInit) => {
    ranges.push(new Headers(init.headers).get("range")!);
    if (!hold) return f.fetch(url, init);
    const full = await (await f.fetch(url, init)).arrayBuffer();
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(full.slice(0, 1.5 * MiB)));
      init.signal?.addEventListener("abort", () => controller.error(Error("aborted")), { once: true });
    } });
    return new Response(body, { status: 206, headers: { "content-range": `bytes 0-${3 * MiB - 1}/${3 * MiB}` } });
  };
  const { engine, events } = engineFor(f, { fetch });
  try {
    const step = new AbortController();
    await engine.scan(step.signal); // 扫描
    const file = f.store.files("account")[0]!;
    const running = engine.step(step.signal);
    while (f.store.persistedBytes("account", file.id) < 1.5 * MiB) await Bun.sleep(5);
    // 串行步骤正在处理的文件不能释放。
    expect(engine.releasable(file.id)).toEqual({ ok: false, reason: "copy_in_use" });
    step.abort(); expect(await running).toBe(false);
    f.store.pauseTask("account", file.id);
    expect(f.store.file("account", file.id).state).toBe("downloading");
    // 全部释放只处理已完成的任务：暂停中的未完成文件不在其中。
    expect(engine.releasable(null)).toEqual({ ok: false, reason: "copy_absent" });
    expect(engine.releasable(file.id)).toEqual({ ok: true, copies: 1, bytes: BigInt(3 * MiB), unfinished: 1, removed: 0 });
    expect(engine.release(file.id, new AbortController().signal)).toMatchObject({ ok: true, copies: 1 });
    // 释放进行中：同一文件不能再次释放。
    expect(engine.releasable(file.id)).toEqual({ ok: false, reason: "copy_in_use" });
    await engine.settleReleases();
    expect(f.state.deleted).toEqual(["copy-1"]); expect(events.filter(event => event.type === "copy_released")).toEqual([{ type: "copy_released", id: file.id, bytes: BigInt(3 * MiB) }]);
    expect(f.store.file("account", file.id).state).toBe("ready"); expect(f.store.persistedBytes("account", file.id)).toBe(BigInt(1.5 * MiB));
    // 云端已没有副本：再按单项 x 可确认直接删除该未完成任务，全部释放仍不涉及它。
    expect(engine.releasable(file.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 1, removed: 1 });
    expect(engine.releasable(null)).toEqual({ ok: false, reason: "copy_absent" });

    hold = false; ranges.length = 0; f.store.resumeTask("account", file.id);
    const signal = new AbortController().signal;
    for (let i = 0; i < 5 && f.store.file("account", file.id).state !== "completed"; i++) await engine.step(signal);
    expect(f.store.file("account", file.id).state).toBe("completed"); expect(f.state.saves).toBe(2);
    expect(ranges[0]).toStartWith(`bytes=${1.5 * MiB}-`);
    expect(await readFile(f.store.delivery("account", file.id)!.targetPath)).toEqual(f.sources[0]!.bytes);
  } finally { await f.close(); }
});

test.if(nativeFiles)("下载池中的文件不能释放；已完成文件释放后自动回收不再选它；非本工具创建的副本不释放", async () => {
  const f = await engineFixture(localFiles(), 2); f.state.limit = 1000n;
  let hold = true;
  const fetch = async (url: string, init: RequestInit) => {
    if (!hold || !url.endsWith("copy-2")) return f.fetch(url, init);
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { init.signal?.addEventListener("abort", () => controller.error(Error("aborted")), { once: true }); } }),
      { status: 206, headers: { "content-range": "bytes 0-39/40" } });
  };
  f.store.setConfig("max_active_files", "2");
  const { engine, events } = engineFor(f, { fetch, cap: 5 });
  try {
    const signal = new AbortController().signal;
    for (let i = 0; i < 10 && engine.activeFiles().length < 2 && f.state.saves < 2; i++) await advance(engine, signal);
    const [first, second] = f.store.fileViews("account", f.share.id);
    // 第一个文件完成并离开下载池；第二个文件的下载被挂起，留在池中。
    while (f.store.file("account", first!.id).state !== "completed" || engine.activeFiles().length !== 1) await Bun.sleep(5);
    expect(engine.activeFiles().map(target => target.fileId)).toEqual([second!.id]);
    expect(engine.releasable(second!.id)).toEqual({ ok: false, reason: "copy_in_use" });
    // 分享范围只包含可以释放的那份。
    expect(engine.releasable(f.share.id)).toEqual({ ok: true, copies: 1, bytes: 40n, unfinished: 0, removed: 1 });
    engine.release(f.share.id, signal); await engine.settleReleases();
    expect(f.state.deleted).toEqual(["copy-1"]); expect(f.store.candidates("account")).toEqual([]);
    expect(events.some(event => event.type === "copy_released" && event.id === first!.id && event.reason === "removed")).toBe(true);
    // 已完成文件的记录随释放删除；分享还有文件，保留。
    expect(f.store.fileViews("account", f.share.id).map(file => file.id)).toEqual([second!.id]);
    await engine.stopActive();
    const db = new Database(f.store.path); db.run("UPDATE copies SET ownership='unverified', evidence_json=NULL"); db.close();
    expect(engine.releasable(second!.id)).toEqual({ ok: false, reason: "copy_not_owned" });
  } finally { hold = false; await engine.stopActive(); await f.close(); }
});

test.if(nativeFiles)("云端操作锁：手动释放进行时，自动回收等待，不会同时为同一副本发出删除", async () => {
  const f = await engineFixture(localFiles(), 2);
  // 只拦住手动释放读取 copy-1 元数据的那一次（下载第一个文件时的读取不拦）。
  let open: () => void = () => {}; let armed = false, gated = false;
  const gate = (path: string) => {
    if (!armed || gated || path !== "/drive/v1/files/copy-1") return Promise.resolve();
    gated = true; return new Promise<void>(resolve => { open = resolve; });
  };
  const { engine, events } = engineFor(f, { gate });
  try {
    const signal = new AbortController().signal;
    await engine.scan(signal); // 扫描
    const first = f.store.fileViews("account", f.share.id)[0]!;
    while (f.store.file("account", first.id).state !== "completed") await engine.step(signal);
    expect(f.state.usage).toBe(50n);
    armed = true; expect(engine.release(first.id, signal)).toMatchObject({ ok: true });
    // 第二个文件需要空间：没有锁时自动回收会立即删除 copy-1；有锁时等待手动释放结束。
    const stepping = engine.step(signal);
    await Bun.sleep(100);
    expect(f.state.deleted).toEqual([]); expect(f.state.saves).toBe(1);
    open(); await engine.settleReleases(); await stepping;
    for (let i = 0; i < 5 && f.store.summary("account", f.share.id).status !== "completed"; i++) await advance(engine, signal);
    // 第一个文件随释放删除了记录，分享里只剩第二个文件。
    expect(f.store.summary("account", f.share.id)).toMatchObject({ status: "completed", total: 1, completed: 1 });
    expect(f.state.deleted).toEqual(["copy-1"]); expect(events.filter(event => event.type === "copy_released")).toHaveLength(1);
    expect(f.store.unresolved("account")).toEqual([]);
  } finally { await f.close(); }
});

test.if(nativeFiles)("释放后删除记录：已完成文件随副本删除；被自动回收过的已完成文件直接删除记录；分享的文件都删除后分享与访问资料一并删除", async () => {
  const f = await engineFixture(localFiles(), 2);
  const { engine, events } = engineFor(f);
  try {
    const signal = new AbortController().signal;
    // 容量只够一个文件：第二个文件转存前自动回收第一个文件的副本。
    for (let i = 0; i < 10 && f.store.summary("account", f.share.id).status !== "completed"; i++) await advance(engine, signal);
    const [first, second] = f.store.fileViews("account", f.share.id);
    expect(f.state.deleted).toEqual(["copy-1"]); expect(first!.copyState).toBe("deleted"); expect(second!.copyState).toBe("retained");
    const reference = f.store.share("account", f.share.id).secretRef;
    expect(await f.secrets.get(reference)).not.toBe(null);
    // 第一个文件云盘里已没有副本：只删记录。
    expect(engine.releasable(first!.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 0, removed: 1 });
    engine.release(first!.id, signal); await engine.settleReleases();
    expect(events.filter(event => event.type === "task_removed")).toEqual([{ type: "task_removed", id: first!.id }]);
    expect(f.store.fileViews("account", f.share.id).map(file => file.id)).toEqual([second!.id]);
    // 本地文件不动。
    expect(await readFile(f.store.delivery("account", second!.id)!.targetPath)).toEqual(f.sources[1]!.bytes);
    // 释放整个分享：最后一个文件的副本删除、记录删除，分享与访问资料随之删除。
    expect(engine.releasable(f.share.id)).toEqual({ ok: true, copies: 1, bytes: 40n, unfinished: 0, removed: 1 });
    engine.release(f.share.id, signal); await engine.settleReleases();
    expect(f.state.deleted).toEqual(["copy-1", "copy-2"]);
    expect(events.map(event => event.type).filter(type => ["copy_released", "share_removed"].includes(type))).toEqual(["copy_released", "share_removed"]);
    expect(f.store.shareViews("account")).toEqual([]); expect(await f.secrets.get(reference)).toBe(null);
    expect(() => engine.releasable(f.share.id)).toThrow();
  } finally { await f.close(); }
});

test.if(nativeFiles)("全部释放：释放全部已完成任务的副本并删除记录，释放期间文件列为释放中；本地文件保留", async () => {
  const f = await engineFixture(localFiles(), 2); f.state.limit = 1000n;
  const { engine, events } = engineFor(f);
  try {
    const signal = new AbortController().signal;
    for (let i = 0; i < 10 && f.store.summary("account", f.share.id).status !== "completed"; i++) await advance(engine, signal);
    const files = f.store.fileViews("account", f.share.id), targets = files.map(file => f.store.delivery("account", file.id)!.targetPath);
    expect(engine.releasable(null)).toEqual({ ok: true, copies: 2, bytes: 80n, unfinished: 0, removed: 2 });
    expect(engine.release(null, signal)).toMatchObject({ ok: true, copies: 2 });
    expect(engine.releasingFiles().sort()).toEqual(files.map(file => file.id).sort());
    await engine.settleReleases();
    expect(engine.releasingFiles()).toEqual([]);
    expect(f.state.deleted.sort()).toEqual(["copy-1", "copy-2"]); expect(events.filter(event => event.type === "copy_released")).toHaveLength(2);
    expect(f.state.deleteRequests).toEqual([2]); // 合并为一次删除请求
    expect(f.store.shareViews("account")).toEqual([]);
    for (const [index, target] of targets.entries()) expect(await readFile(target)).toEqual(f.sources[index]!.bytes);
  } finally { await f.close(); }
});

// 下载只给 1.5 MiB 后挂起，直到被中断，留下未完成的临时文件。
function halfFetch(f: Fixture): Fixture["fetch"] {
  return async (url, init) => {
    const full = await (await f.fetch(url, init)).arrayBuffer();
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new Uint8Array(full.slice(0, 1.5 * MiB)));
      init.signal?.addEventListener("abort", () => controller.error(Error("aborted")), { once: true });
    } });
    return new Response(body, { status: 206, headers: { "content-range": `bytes 0-${3 * MiB - 1}/${3 * MiB}` } });
  };
}
// 扫描后让第一个文件下载到 1.5 MiB 再中断，返回分享中的文件。
async function downloadHalf(engine: Engine, f: Fixture) {
  await engine.scan(new AbortController().signal);
  const step = new AbortController(), running = engine.step(step.signal), files = f.store.fileViews("account", f.share.id);
  while (f.store.persistedBytes("account", files[0]!.id) < 1.5 * MiB) await Bun.sleep(5);
  step.abort(); await running;
  return files;
}

test.if(nativeFiles)("已取消的任务：全部释放时一并处理，副本删除后删除未完成的临时文件与记录；临时文件身份不符时保留记录", async () => {
  const f = await engineFixture(localFiles(), 2, [3 * MiB, 3 * MiB]); f.state.limit = 1000n * BigInt(MiB);
  const { engine, events } = engineFor(f, { fetch: halfFetch(f) });
  try {
    const signal = new AbortController().signal;
    const [first, second] = await downloadHalf(engine, f);
    const temp = f.store.delivery("account", first!.id)!.tempPath;
    expect((await readFile(temp)).byteLength).toBe(1.5 * MiB);
    // 未取消时全部释放不处理；取消分享后两个文件都按已结束处理（第二个文件没有副本，直接删除记录）。
    expect(engine.releasable(null)).toEqual({ ok: false, reason: "copy_absent" });
    f.store.cancel("account", f.share.id);
    expect(engine.releasable(null)).toEqual({ ok: true, copies: 1, bytes: BigInt(3 * MiB), unfinished: 0, removed: 2 });
    // 临时文件被换成另一个文件：身份不符，副本照常删除，记录保留。
    await rm(temp); await writeFile(temp, "other file");
    engine.release(null, signal); await engine.settleReleases();
    expect(f.state.deleted).toEqual(["copy-1"]); expect(await readFile(temp, "utf8")).toBe("other file");
    expect(events.filter(event => event.type === "task_remove_failed")).toEqual([{ type: "task_remove_failed", id: first!.id, reason: "needs_reconciliation" }]);
    expect(events.filter(event => event.type === "task_removed")).toEqual([{ type: "task_removed", id: second!.id }]);
    expect(f.store.fileViews("account", f.share.id).map(file => file.id)).toEqual([first!.id]);
    // 临时文件已不存在时视为已删除：记录与分享随之删除。
    await rm(temp);
    expect(engine.releasable(null)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 0, removed: 1 });
    engine.release(null, signal); await engine.settleReleases();
    expect(f.store.shareViews("account")).toEqual([]);
  } finally { await engine.stopActive(); await f.close(); }
});

test.if(nativeFiles)("已取消的文件：释放副本后删除它的临时文件与记录，事件说明记录已删除", async () => {
  const f = await engineFixture(localFiles(), 1, [3 * MiB]); f.state.limit = 1000n * BigInt(MiB);
  const { engine, events } = engineFor(f, { fetch: halfFetch(f) });
  try {
    const [file] = await downloadHalf(engine, f);
    const temp = f.store.delivery("account", file!.id)!.tempPath;
    f.store.cancel("account", file!.id);
    expect(engine.releasable(file!.id)).toEqual({ ok: true, copies: 1, bytes: BigInt(3 * MiB), unfinished: 0, removed: 1 });
    engine.release(file!.id, new AbortController().signal); await engine.settleReleases();
    expect(events.filter(event => event.type === "copy_released")).toEqual([{ type: "copy_released", id: file!.id, bytes: BigInt(3 * MiB), reason: "removed" }]);
    expect(await Bun.file(temp).exists()).toBe(false);
    expect(f.store.shareViews("account")).toEqual([]);
  } finally { await engine.stopActive(); await f.close(); }
});

test.if(nativeFiles)("已取消的文件：任务目录已被删除时视为临时文件已删除，记录照常删除", async () => {
  const f = await engineFixture(localFiles(), 1, [3 * MiB]); f.state.limit = 1000n * BigInt(MiB);
  const { engine, events } = engineFor(f, { fetch: halfFetch(f) });
  try {
    const [file] = await downloadHalf(engine, f);
    const folder = dirname(f.store.delivery("account", file!.id)!.tempPath);
    f.store.cancel("account", file!.id);
    await rm(folder, { recursive: true, force: true });
    engine.release(file!.id, new AbortController().signal); await engine.settleReleases();
    expect(events.some(event => event.type === "task_remove_failed")).toBe(false);
    expect(events.filter(event => event.type === "copy_released")).toEqual([{ type: "copy_released", id: file!.id, bytes: BigInt(3 * MiB), reason: "removed" }]);
    // 清理不重建被删除的任务目录。
    expect(f.store.shareViews("account")).toEqual([]); expect(existsSync(folder)).toBe(false);
  } finally { await engine.stopActive(); await f.close(); }
});

test.if(nativeFiles)("没有文件的已取消分享：可以直接删除分享记录并回收访问资料", async () => {
  const f = await engineFixture(localFiles(), 1);
  const { engine, events } = engineFor(f);
  try {
    const reference = f.store.share("account", f.share.id).secretRef;
    f.store.cancel("account", f.share.id);
    expect(engine.releasable(f.share.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 0, removed: 1 });
    engine.release(f.share.id, new AbortController().signal); await engine.settleReleases();
    expect(events.filter(event => event.type === "share_removed")).toEqual([{ type: "share_removed", id: f.share.id }]);
    expect(f.store.shareViews("account")).toEqual([]); expect(await f.secrets.get(reference)).toBe(null);
  } finally { await f.close(); }
});

test.if(nativeFiles)("等待云端空间或超总容量的未转存文件：不残留未提交意图，取消后可删、也可直接按 x 删除", async () => {
  const f = await engineFixture(localFiles(), 2);
  // 空间已满，预先转存核对来源后放不下，进入 waiting_space。
  f.state.usage = f.state.limit;
  const { engine } = engineFor(f);
  try {
    const signal = new AbortController().signal;
    const reference = f.store.share("account", f.share.id).secretRef;
    await engine.scan(signal);
    const [first, second] = f.store.fileViews("account", f.share.id);
    expect(await engine.presave(signal)).toBe(false);
    expect(f.store.file("account", first!.id).state).toBe("waiting_space");
    // checkSource 不再遗留未提交意图。
    expect(f.store.unresolved("account")).toEqual([]);
    // 未取消时：全部释放不涉及它们，但可以直接选中单个文件或整个未转存分享删除。
    expect(engine.releasable(null)).toEqual({ ok: false, reason: "copy_absent" });
    expect(engine.releasable(first!.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 1, removed: 1 });
    expect(engine.releasable(f.share.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 2, removed: 2 });
    // 单独删除第一个未转存文件，第二个文件与分享保留。
    engine.release(first!.id, signal); await engine.settleReleases();
    expect(f.store.fileViews("account", f.share.id).map(file => file.id)).toEqual([second!.id]);
    // 第二个文件超总容量并取消后，也可通过全部释放删除并回收分享与访问资料。
    f.state.limit = 10n;
    expect(await engine.step(signal)).toBe(true);
    expect(f.store.file("account", second!.id).lastError).toBe("file_exceeds_cloud_capacity");
    expect(f.store.unresolved("account")).toEqual([]);
    f.store.cancel("account", second!.id);
    expect(engine.releasable(null)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 0, removed: 1 });
    engine.release(null, signal); await engine.settleReleases();
    expect(f.store.shareViews("account")).toEqual([]); expect(await f.secrets.get(reference)).toBe(null);
  } finally { await f.close(); }
});

test.if(nativeFiles)("直接删除未转存的分享与未完成文件：不需先取消；混合分享不误删排队文件；删除未完成文件一并清理临时文件", async () => {
  const f = await engineFixture(localFiles(), 2); f.state.limit = 1000n;
  const { engine, events } = engineFor(f);
  try {
    const signal = new AbortController().signal;
    const reference = f.store.share("account", f.share.id).secretRef;
    await engine.scan(signal);
    // 整份分享尚未转存且未取消：直接删除整个分享及所有文件。
    expect(engine.releasable(f.share.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 2, removed: 2 });
    engine.release(f.share.id, signal); await engine.settleReleases();
    expect(events.filter(event => event.type === "share_removed")).toEqual([{ type: "share_removed", id: f.share.id }]);
    expect(f.store.shareViews("account")).toEqual([]); expect(await f.secrets.get(reference)).toBe(null);
  } finally { await f.close(); }

  // 混合分享：一个已完成（带云端副本），一个尚未转存。按分享释放只处理已完成副本，不误删未转存文件。
  const mixed = await engineFixture(localFiles(), 2); mixed.state.limit = 1000n;
  const m = engineFor(mixed);
  try {
    const signal = new AbortController().signal;
    await m.engine.scan(signal);
    const [first, second] = mixed.store.fileViews("account", mixed.share.id);
    await m.engine.step(signal);
    expect(mixed.store.file("account", first!.id).state).toBe("completed");
    expect(mixed.store.copyForFile("account", second!.id)).toBeNull();
    expect(m.engine.releasable(mixed.share.id)).toEqual({ ok: true, copies: 1, bytes: 40n, unfinished: 0, removed: 1 });
    m.engine.release(mixed.share.id, signal); await m.engine.settleReleases();
    expect(mixed.store.fileViews("account", mixed.share.id).map(file => file.id)).toEqual([second!.id]);
    // 此时分享里只剩未转存文件，再对分享按 x 可直接删除整份分享。
    expect(m.engine.releasable(mixed.share.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 1, removed: 1 });
    m.engine.release(mixed.share.id, signal); await m.engine.settleReleases();
    expect(mixed.store.shareViews("account")).toEqual([]);
  } finally { await mixed.close(); }

  // 暂停且副本已释放的未完成文件直接按 x 删除：连同未完成临时文件一并清理。
  const partial = await engineFixture(localFiles(), 1, [3 * MiB]); partial.state.limit = 1000n * BigInt(MiB);
  const p = engineFor(partial, { fetch: halfFetch(partial) });
  try {
    const signal = new AbortController().signal;
    const [file] = await downloadHalf(p.engine, partial);
    const temp = partial.store.delivery("account", file!.id)!.tempPath;
    partial.store.pauseTask("account", file!.id);
    p.engine.release(file!.id, signal); await p.engine.settleReleases();
    expect(await Bun.file(temp).exists()).toBe(true);
    expect(p.engine.releasable(file!.id)).toEqual({ ok: true, copies: 0, bytes: 0n, unfinished: 1, removed: 1 });
    p.engine.release(file!.id, signal); await p.engine.settleReleases();
    expect(await Bun.file(temp).exists()).toBe(false);
    expect(partial.store.shareViews("account")).toEqual([]);
  } finally { await p.engine.stopActive(); await partial.close(); }
});
