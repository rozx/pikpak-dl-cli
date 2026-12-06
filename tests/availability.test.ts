import { expect, test } from "bun:test";
import { NodeAvailability, UNAVAILABLE_LIMIT_MS, UNAVAILABLE_REPLACE_MS } from "../src/download/availability";

test("被拒绝后的等待从 1 秒指数退避到 8 秒；有请求被接受后重新开始", () => {
  let now = 0; const node = new NodeAvailability(() => now);
  expect([1, 2, 3, 4, 5, 6].map(() => node.refused()!.pauseMs)).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
  node.accepted();
  expect(node.refused()).toEqual({ pauseMs: 1000, replace: false });
});

test("服务端给出 Retry-After 时取较长的等待，最长 60 秒", () => {
  const node = new NodeAvailability(() => 0);
  expect(node.refused(5000)!.pauseMs).toBe(5000);
  expect(node.refused(500)!.pauseMs).toBe(2000);
  expect(node.refused(600_000)!.pauseMs).toBe(60_000);
});

test("完全没有动静满 30 秒时换一次地址，满 120 秒上报；期间收到数据就重新计时", () => {
  let now = 0; const node = new NodeAvailability(() => now);
  now = UNAVAILABLE_REPLACE_MS - 1; expect(node.refused()!.replace).toBe(false);
  now = UNAVAILABLE_REPLACE_MS; expect(node.refused()!.replace).toBe(true);
  // 同一轮只换一次。
  now = 2 * UNAVAILABLE_REPLACE_MS; expect(node.refused()!.replace).toBe(false);
  now = UNAVAILABLE_LIMIT_MS - 1; expect(node.refused()).not.toBe(null);
  now = UNAVAILABLE_LIMIT_MS; expect(node.refused()).toBe(null);
  // 其他连接还在收数据：不上报，也不换地址。
  node.received();
  now += UNAVAILABLE_REPLACE_MS - 1; expect(node.refused()).toMatchObject({ replace: false });
  // 有请求被接受后是新的一轮，可以再换一次。
  node.accepted();
  now += UNAVAILABLE_REPLACE_MS; expect(node.refused()).toMatchObject({ pauseMs: 1000, replace: true });
});
