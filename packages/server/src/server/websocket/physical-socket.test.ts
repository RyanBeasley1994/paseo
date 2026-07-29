import { expect, test } from "vitest";
import {
  APPLICATION_SOCKET_LEASE_MS,
  ApplicationSocketLease,
  MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
  physicalSocketNearHighWater,
  sendBoundedPhysicalFrame,
  sendBoundedPhysicalFrameAndWait,
  type OutboundCapacityReport,
} from "./physical-socket.js";

test("sockets remain exempt until they send an application ping", () => {
  let now = 0;
  const lease = new ApplicationSocketLease<object>(() => now);
  const legacySocket = {};
  now = APPLICATION_SOCKET_LEASE_MS * 10;

  expect(lease.listExpired()).toEqual([]);
  lease.renew(legacySocket);
  expect(lease.listExpired()).toEqual([]);
});

test("inbound activity renews a claimed lease", () => {
  let now = 0;
  const lease = new ApplicationSocketLease<object>(() => now);
  const applicationSocket = {};
  lease.claim(applicationSocket);

  now = APPLICATION_SOCKET_LEASE_MS - 1;
  lease.renew(applicationSocket);
  now += APPLICATION_SOCKET_LEASE_MS - 1;
  expect(lease.listExpired()).toEqual([]);

  now += 1;
  expect(lease.listExpired()).toEqual([applicationSocket]);
  lease.release(applicationSocket);
  expect(lease.listExpired()).toEqual([]);
});

test("an application ping claims a socket lease", () => {
  let now = 0;
  const lease = new ApplicationSocketLease<object>(() => now);
  const rawSocket = {};

  lease.claim(rawSocket);
  now = APPLICATION_SOCKET_LEASE_MS;

  expect(lease.listExpired()).toEqual([rawSocket]);
});

test("the shared physical send boundary rejects binary above the hard bound", () => {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];
  let terminated = false;
  const socket = {
    readyState: 1,
    bufferedAmount: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES - 1,
    send: (data: string | Uint8Array | ArrayBuffer) => sent.push(data),
  };

  const accepted = sendBoundedPhysicalFrame({
    socket,
    frame: new Uint8Array(2),
    onHighWater: () => {
      terminated = true;
    },
  });

  expect(accepted).toBe(false);
  expect(sent).toEqual([]);
  expect(terminated).toBe(true);
});

test("the awaitable physical send resolves only when that frame send completes", async () => {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];
  let completeSend: (() => void) | undefined;
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (_data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) => {
      sent.push(_data);
      if (callback) completeSend = () => callback();
    },
  };
  let completed = false;

  const sending = sendBoundedPhysicalFrameAndWait({
    socket,
    frame: new Uint8Array([1, 2, 3]),
    onHighWater: () => undefined,
  }).then(() => {
    return (completed = true);
  });

  await Promise.resolve();
  expect(completed).toBe(false);
  expect(
    sendBoundedPhysicalFrame({
      socket,
      frame: "unrelated",
      onHighWater: () => undefined,
    }),
  ).toBe(true);
  expect(sent).toEqual([new Uint8Array([1, 2, 3]), "unrelated"]);
  completeSend?.();
  await sending;
  expect(completed).toBe(true);
});

test("the awaitable physical send rejects callback errors", async () => {
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (_data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) =>
      callback?.(new Error("send failed")),
  };

  await expect(
    sendBoundedPhysicalFrameAndWait({
      socket,
      frame: new Uint8Array([1]),
      onHighWater: () => undefined,
    }),
  ).rejects.toThrow("send failed");
});

test("a single oversized frame is reported as oversized, not as backpressure", () => {
  const reports: OutboundCapacityReport[] = [];
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: () => {
      throw new Error("should not send an oversized frame");
    },
  };

  const sent = sendBoundedPhysicalFrame({
    socket,
    frame: "x",
    frameBytes: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES + 1,
    onHighWater: (report) => reports.push(report),
  });

  expect(sent).toBe(false);
  // An idle socket closed at bufferedAmount 0 previously looked like a slow
  // client; the reason makes the real cause explicit.
  expect(reports).toEqual([
    {
      reason: "oversized_frame",
      frameBytes: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES + 1,
      bufferedAmount: 0,
      maxBufferedBytes: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
    },
  ]);
});

test("a congested socket is reported as backpressure", () => {
  const reports: OutboundCapacityReport[] = [];
  const socket = {
    readyState: 1,
    bufferedAmount: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES - 10,
    send: () => undefined,
  };

  sendBoundedPhysicalFrame({
    socket,
    frame: "x",
    frameBytes: 100,
    onHighWater: (report) => reports.push(report),
  });

  expect(reports[0]?.reason).toBe("backpressure");
  expect(reports[0]?.frameBytes).toBe(100);
});

test("approaching the high-water mark is detectable before the socket is closed", () => {
  const idle = { bufferedAmount: 0 };
  const busy = { bufferedAmount: Math.floor(MAX_PHYSICAL_SOCKET_BUFFERED_BYTES * 0.8) };
  const over = { bufferedAmount: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES };

  expect(physicalSocketNearHighWater(idle, 1024)).toBe(false);
  expect(physicalSocketNearHighWater(busy, 1024)).toBe(true);
  // Past the hard bound the socket is closed outright, so it is not "near".
  expect(physicalSocketNearHighWater(over, 1024)).toBe(false);
});
