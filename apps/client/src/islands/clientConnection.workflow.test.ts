import { describe, expect, it, vi } from "vitest";

import {
  ClientConnectionController,
  reconnectDelay,
  validWebSocketTicket,
} from "./clientConnection.js";

const VALID_TICKET = `scws_${"A".repeat(32)}`;

class FakeSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  message(data: unknown) {
    this.onmessage?.({ data });
  }

  error() {
    this.onerror?.();
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

function callbacks() {
  return {
    onStateChange: vi.fn(),
    onEvent: vi.fn(),
    onConnected: vi.fn(),
    onInvalidEvent: vi.fn(),
    onLog: vi.fn(),
  };
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("ClientConnectionController", () => {
  it("bounds reconnect backoff and validates ticket shape", () => {
    expect([0, 1, 2, 3, 4, 20].map(reconnectDelay)).toEqual([
      1_000, 2_000, 4_000, 8_000, 15_000, 15_000,
    ]);
    expect(validWebSocketTicket(VALID_TICKET)).toBe(true);
    expect(validWebSocketTicket("scws_short")).toBe(false);
    expect(validWebSocketTicket(`scws_${"!".repeat(32)}`)).toBe(false);
  });

  it("recovers when WebSocket construction fails synchronously", async () => {
    const events = callbacks();
    const timers: Array<{ callback: () => void; delay: number }> = [];
    const controller = new ClientConnectionController({
      issueTicket: () => Promise.resolve({ ticket: VALID_TICKET }),
      socketUrl: () => "ws://127.0.0.1/ws/client",
      getPairingId: () => "pairing-current",
      createSocket: () => {
        throw new DOMException("blocked", "SecurityError");
      },
      setTimeoutFn: (callback, delay) => {
        timers.push({ callback, delay });
        return timers.length;
      },
      clearTimeoutFn: vi.fn(),
      ...events,
    });

    controller.start();
    await settle();

    expect(events.onStateChange).toHaveBeenNthCalledWith(1, "connecting");
    expect(events.onStateChange).toHaveBeenLastCalledWith("disconnected");
    expect(events.onLog).toHaveBeenCalledWith(
      "warning",
      "WebSocket could not be opened",
      expect.any(DOMException),
    );
    expect(timers).toHaveLength(1);
    expect(timers[0]?.delay).toBe(2_000);
  });

  it("routes only validated events for the active pairing", async () => {
    const events = callbacks();
    const socket = new FakeSocket();
    const controller = new ClientConnectionController({
      issueTicket: () => Promise.resolve({ ticket: VALID_TICKET }),
      socketUrl: () => "ws://127.0.0.1/ws/client",
      getPairingId: () => "pairing-current",
      createSocket: () => socket as unknown as WebSocket,
      ...events,
    });

    controller.start();
    await settle();
    socket.open();
    socket.message("not-json");
    socket.message(
      JSON.stringify({
        type: "conversation_cleared",
        pairingId: "pairing-stale",
      }),
    );
    socket.message(
      JSON.stringify({
        type: "conversation_cleared",
        pairingId: "pairing-current",
      }),
    );
    socket.message(JSON.stringify({ type: "resync_required" }));

    expect(events.onConnected).toHaveBeenCalledOnce();
    expect(events.onInvalidEvent).toHaveBeenCalledOnce();
    expect(events.onEvent).toHaveBeenCalledTimes(2);
    expect(events.onEvent).toHaveBeenNthCalledWith(1, {
      type: "conversation_cleared",
      pairingId: "pairing-current",
    });
    expect(events.onEvent).toHaveBeenNthCalledWith(2, {
      type: "resync_required",
    });
    controller.stop();
  });

  it("reconnects when a WebSocket errors without emitting close", async () => {
    const events = callbacks();
    const socket = new FakeSocket();
    const timers: Array<{ callback: () => void; delay: number }> = [];
    const createSocket = vi.fn(() => socket as unknown as WebSocket);
    const controller = new ClientConnectionController({
      issueTicket: () => Promise.resolve({ ticket: VALID_TICKET }),
      socketUrl: () => "ws://127.0.0.1/ws/client",
      getPairingId: () => "pairing-current",
      createSocket,
      setTimeoutFn: (callback, delay) => {
        timers.push({ callback, delay });
        return timers.length;
      },
      clearTimeoutFn: vi.fn(),
      ...events,
    });

    controller.start();
    await settle();
    socket.error();

    expect(events.onStateChange).toHaveBeenLastCalledWith("disconnected");
    expect(events.onLog).toHaveBeenCalledWith(
      "warning",
      "WebSocket connection failed; reconnect scheduled",
    );
    expect(timers).toHaveLength(1);
    expect(timers[0]?.delay).toBe(2_000);

    timers[0]?.callback();
    await settle();
    expect(createSocket).toHaveBeenCalledTimes(2);
    controller.stop();
  });

  it("does not open a socket after shutdown while a ticket is pending", async () => {
    const events = callbacks();
    let resolveTicket: ((value: { ticket: string }) => void) | undefined;
    const issueTicket = new Promise<{ ticket: string }>((resolve) => {
      resolveTicket = resolve;
    });
    const createSocket = vi.fn(() => new FakeSocket() as unknown as WebSocket);
    const controller = new ClientConnectionController({
      issueTicket: () => issueTicket,
      socketUrl: () => "ws://127.0.0.1/ws/client",
      getPairingId: () => "pairing-current",
      createSocket,
      ...events,
    });

    controller.start();
    controller.stop();
    resolveTicket?.({ ticket: VALID_TICKET });
    await settle();

    expect(createSocket).not.toHaveBeenCalled();
  });

  it("invalidates an in-flight ticket when the user retries", async () => {
    const events = callbacks();
    const ticketResolvers: Array<(value: { ticket: string }) => void> = [];
    const issueTicket = vi.fn(
      () =>
        new Promise<{ ticket: string }>((resolve) => {
          ticketResolvers.push(resolve);
        }),
    );
    const createSocket = vi.fn(() => new FakeSocket() as unknown as WebSocket);
    const controller = new ClientConnectionController({
      issueTicket,
      socketUrl: () => "ws://127.0.0.1/ws/client",
      getPairingId: () => "pairing-current",
      createSocket,
      ...events,
    });

    controller.start();
    await settle();
    controller.retry();
    await settle();
    expect(issueTicket).toHaveBeenCalledTimes(2);

    ticketResolvers[1]?.({ ticket: VALID_TICKET });
    await settle();
    expect(createSocket).toHaveBeenCalledOnce();

    ticketResolvers[0]?.({ ticket: VALID_TICKET });
    await settle();
    expect(createSocket).toHaveBeenCalledOnce();
    controller.stop();
  });

  it("suppresses a late ticket failure after shutdown", async () => {
    const events = callbacks();
    let rejectTicket: ((reason: unknown) => void) | undefined;
    const issueTicket = new Promise<{ ticket: string }>((_resolve, reject) => {
      rejectTicket = reject;
    });
    const controller = new ClientConnectionController({
      issueTicket: () => issueTicket,
      socketUrl: () => "ws://127.0.0.1/ws/client",
      getPairingId: () => "pairing-current",
      ...events,
    });

    controller.start();
    controller.stop();
    rejectTicket?.(new Error("late failure"));
    await settle();

    expect(events.onStateChange).toHaveBeenCalledTimes(1);
    expect(events.onStateChange).toHaveBeenCalledWith("connecting");
    expect(events.onLog).not.toHaveBeenCalled();
  });
});
