// Terminal streams begin snapshot catch-up at 4 MiB. The physical socket gets
// another 4 MiB to recover before the daemon enforces the hard memory bound.
export const MAX_PHYSICAL_SOCKET_BUFFERED_BYTES = 8 * 1024 * 1024;
// Current clients ping every 10 seconds. Four delayed cycles fit inside the
// lease without making an abandoned application socket linger for minutes.
// Warn before the hard bound so a socket trending toward the cap is visible in
// logs while it is still usable, instead of only at the moment it is closed.
export const PHYSICAL_SOCKET_BUFFER_WARN_RATIO = 0.75;
export const APPLICATION_SOCKET_LEASE_MS = 45_000;
export const APPLICATION_SOCKET_LEASE_CHECK_INTERVAL_MS = 10_000;

type Clock = () => number;

export class ApplicationSocketLease<TSocket extends object> {
  private readonly deadlines = new Map<TSocket, number>();

  constructor(private readonly clock: Clock = Date.now) {}

  claim(socket: TSocket): void {
    this.deadlines.set(socket, this.clock() + APPLICATION_SOCKET_LEASE_MS);
  }

  renew(socket: TSocket): void {
    if (this.deadlines.has(socket)) {
      this.claim(socket);
    }
  }

  release(socket: TSocket): void {
    this.deadlines.delete(socket);
  }

  listExpired(): TSocket[] {
    const now = this.clock();
    const expired: TSocket[] = [];
    for (const [socket, deadline] of this.deadlines) {
      if (deadline > now) continue;
      expired.push(socket);
    }
    return expired;
  }

  clear(): void {
    this.deadlines.clear();
  }
}

export function outboundFrameByteLength(data: string | Uint8Array | ArrayBuffer): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  return data.byteLength;
}

/**
 * Why a frame could not be written.
 *
 * `oversized_frame` means one frame exceeds the whole budget on its own, so the
 * socket is not congested at all — retrying or draining will never help, and the
 * producer of that frame is the thing that has to be bounded. `backpressure`
 * means the peer is not draining fast enough.
 */
export type OutboundCapacityRejection = "oversized_frame" | "backpressure";

export interface OutboundCapacityReport {
  reason: OutboundCapacityRejection;
  frameBytes: number;
  bufferedAmount: number;
  maxBufferedBytes: number;
}

interface BoundedPhysicalSocket {
  readyState: number;
  bufferedAmount?: number;
  send: (
    data: string | Uint8Array | ArrayBuffer,
    callback?: (error?: Error) => void,
  ) => void | Promise<void>;
}

export async function sendBoundedPhysicalFrameAndWait(params: {
  socket: BoundedPhysicalSocket;
  frame: string | Uint8Array | ArrayBuffer;
  frameBytes?: number;
  onHighWater: (report: OutboundCapacityReport) => void;
}): Promise<boolean> {
  const { socket, frame, frameBytes = outboundFrameByteLength(frame), onHighWater } = params;
  if (socket.readyState !== 1) return false;
  if (!physicalSocketHasCapacity(socket, frameBytes)) {
    onHighWater(describeOutboundCapacity(socket, frameBytes));
    return false;
  }

  await new Promise<void>((resolve, reject) => {
    let callbackUsed = false;
    const result = socket.send(frame, (error) => {
      callbackUsed = true;
      if (error) reject(error);
      else resolve();
    });
    if (result && typeof result.then === "function") {
      result.then(resolve, reject);
    } else if (socket.send.length < 2 && !callbackUsed) {
      resolve();
    }
  });
  return true;
}

export function physicalSocketHasCapacity(
  socket: Pick<BoundedPhysicalSocket, "bufferedAmount">,
  frameBytes: number,
): boolean {
  if (typeof socket.bufferedAmount !== "number") return true;
  return socket.bufferedAmount + frameBytes <= MAX_PHYSICAL_SOCKET_BUFFERED_BYTES;
}

/**
 * Classifies a rejected write so the caller can log why the socket is being
 * closed. A single frame larger than the whole budget is not congestion.
 */
export function describeOutboundCapacity(
  socket: Pick<BoundedPhysicalSocket, "bufferedAmount">,
  frameBytes: number,
): OutboundCapacityReport {
  const bufferedAmount = typeof socket.bufferedAmount === "number" ? socket.bufferedAmount : 0;
  return {
    reason: frameBytes > MAX_PHYSICAL_SOCKET_BUFFERED_BYTES ? "oversized_frame" : "backpressure",
    frameBytes,
    bufferedAmount,
    maxBufferedBytes: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
  };
}

/**
 * True when the socket is buffering past the warning ratio but still has room.
 * Used to surface approaching backpressure before the hard cutoff.
 */
export function physicalSocketNearHighWater(
  socket: Pick<BoundedPhysicalSocket, "bufferedAmount">,
  frameBytes: number,
): boolean {
  if (typeof socket.bufferedAmount !== "number") return false;
  const projected = socket.bufferedAmount + frameBytes;
  if (projected > MAX_PHYSICAL_SOCKET_BUFFERED_BYTES) return false;
  return projected >= MAX_PHYSICAL_SOCKET_BUFFERED_BYTES * PHYSICAL_SOCKET_BUFFER_WARN_RATIO;
}

export function sendBoundedPhysicalFrame(params: {
  socket: BoundedPhysicalSocket;
  frame: string | Uint8Array | ArrayBuffer;
  frameBytes?: number;
  onHighWater: (report: OutboundCapacityReport) => void;
}): boolean {
  const { socket, frame, frameBytes = outboundFrameByteLength(frame), onHighWater } = params;
  if (socket.readyState !== 1) return false;
  if (!physicalSocketHasCapacity(socket, frameBytes)) {
    onHighWater(describeOutboundCapacity(socket, frameBytes));
    return false;
  }
  const result = socket.send(frame);
  if (result && typeof result.then === "function") {
    void result.catch(() => undefined);
  }
  return true;
}
