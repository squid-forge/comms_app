import * as clientEvents from "../lib/clientEvents.js";
import { monotonicNow } from "../lib/monotonicClock.js";
import type { SocketState } from "../lib/appPresentation.js";
import type { WebSocketEvent } from "../lib/types.js";

const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;
const MAX_RECONNECT_DELAY_MS = 15_000;
const SESSION_ENDED_CLOSE_CODE = 4001;
const WEBSOCKET_TICKET_PATTERN = /^scws_[A-Za-z0-9_-]{32,256}$/u;

interface ClientConnectionOptions {
  issueTicket: () => Promise<{ ticket: string }>;
  socketUrl: () => string;
  getPairingId: () => string;
  createSocket?: (url: string, protocols: string[]) => WebSocket;
  setTimeoutFn?: (callback: () => void, milliseconds: number) => number;
  clearTimeoutFn?: (timer: number) => void;
  onStateChange: (state: SocketState) => void;
  onEvent: (event: WebSocketEvent) => void;
  onConnected: () => void;
  onSessionEnded?: () => void;
  onInvalidEvent: () => void;
  onMessageBytes?: (bytes: number) => void;
  onOpenMetric?: (durationMs: number) => void;
  onLog: (
    level: "debug" | "warning",
    message: string,
    detail?: unknown,
  ) => void;
}

export function reconnectDelay(attempt: number): number {
  const boundedAttempt = Math.max(0, Math.min(Math.trunc(attempt), 5));
  return Math.min(MAX_RECONNECT_DELAY_MS, 1_000 * 2 ** boundedAttempt);
}

export function validWebSocketTicket(ticket: string): boolean {
  return WEBSOCKET_TICKET_PATTERN.test(ticket);
}

export class ClientConnectionController {
  private readonly createSocket: NonNullable<
    ClientConnectionOptions["createSocket"]
  >;
  private readonly setTimeoutFn: NonNullable<
    ClientConnectionOptions["setTimeoutFn"]
  >;
  private readonly clearTimeoutFn: NonNullable<
    ClientConnectionOptions["clearTimeoutFn"]
  >;
  private socket: WebSocket | null = null;
  private ticketGeneration: number | null = null;
  private stopped = true;
  private generation = 0;
  private reconnectAttempt = 0;
  private reconnectTimer = 0;

  constructor(private readonly options: ClientConnectionOptions) {
    this.createSocket =
      options.createSocket ??
      ((url, protocols) => new WebSocket(url, protocols));
    this.setTimeoutFn =
      options.setTimeoutFn ??
      ((callback, milliseconds) => window.setTimeout(callback, milliseconds));
    this.clearTimeoutFn =
      options.clearTimeoutFn ?? ((timer) => window.clearTimeout(timer));
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.generation += 1;
    void this.connect();
  }

  retry(): void {
    if (this.stopped) return;
    this.generation += 1;
    this.ticketGeneration = null;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.ticketGeneration = null;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  private async connect(): Promise<void> {
    const generation = this.generation;
    this.clearReconnectTimer();
    if (!this.isCurrent(generation) || this.ticketGeneration === generation)
      return;
    if (
      this.socket &&
      (this.socket.readyState === SOCKET_OPEN ||
        this.socket.readyState === SOCKET_CONNECTING)
    )
      return;

    this.options.onStateChange("connecting");
    this.ticketGeneration = generation;
    let ticket: string;
    try {
      ticket = (await this.options.issueTicket()).ticket;
      if (!validWebSocketTicket(ticket)) {
        throw new Error("local service returned an invalid WebSocket ticket");
      }
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.options.onStateChange("disconnected");
      this.options.onLog("warning", "WebSocket ticket request failed", error);
      this.scheduleReconnect();
      return;
    } finally {
      if (this.ticketGeneration === generation) this.ticketGeneration = null;
    }
    if (!this.isCurrent(generation)) return;

    const socketStartedAt = monotonicNow();
    let client: WebSocket;
    try {
      client = this.createSocket(this.options.socketUrl(), [
        "secure-comms-v1",
        ticket,
      ]);
    } catch (error) {
      this.options.onStateChange("disconnected");
      this.options.onLog("warning", "WebSocket could not be opened", error);
      this.scheduleReconnect();
      return;
    }
    this.socket = client;
    client.onopen = () => {
      if (this.socket !== client) return;
      this.reconnectAttempt = 0;
      this.options.onStateChange("connected");
      this.options.onLog("debug", "WebSocket connected");
      this.options.onOpenMetric?.(monotonicNow() - socketStartedAt);
      this.options.onConnected();
    };
    client.onmessage = (event) => {
      if (this.socket !== client) return;
      this.options.onMessageBytes?.(wireBytes(event.data));
      const parsed = this.parseEvent(event.data);
      if (!parsed) {
        this.options.onLog("warning", "Ignored an invalid WebSocket event");
        this.options.onInvalidEvent();
        return;
      }
      if (
        clientEvents.eventMatchesPairing(parsed, this.options.getPairingId())
      ) {
        this.options.onEvent(parsed);
      }
    };
    client.onerror = () => {
      if (this.socket !== client) return;
      this.socket = null;
      this.options.onStateChange("disconnected");
      this.options.onLog(
        "warning",
        "WebSocket connection failed; reconnect scheduled",
      );
      client.close();
      this.scheduleReconnect();
    };
    client.onclose = (event) => {
      if (this.socket !== client) return;
      this.socket = null;
      if (event?.code === SESSION_ENDED_CLOSE_CODE) {
        this.stop();
        this.options.onSessionEnded?.();
        return;
      }
      this.options.onStateChange("disconnected");
      this.options.onLog(
        "debug",
        "WebSocket disconnected; reconnect scheduled",
      );
      this.scheduleReconnect();
    };
  }

  private parseEvent(value: unknown): WebSocketEvent | null {
    try {
      const decoded: unknown = JSON.parse(String(value));
      return clientEvents.parseClientEvent(decoded);
    } catch {
      return null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectAttempt += 1;
    const generation = this.generation;
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = 0;
      if (this.isCurrent(generation)) void this.connect();
    }, reconnectDelay(this.reconnectAttempt));
  }

  private isCurrent(generation: number): boolean {
    return !this.stopped && this.generation === generation;
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimer) return;
    this.clearTimeoutFn(this.reconnectTimer);
    this.reconnectTimer = 0;
  }
}

function wireBytes(value: unknown): number {
  if (typeof value === "string") {
    return typeof TextEncoder === "function"
      ? new TextEncoder().encode(value).byteLength
      : value.length;
  }
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof Blob === "function" && value instanceof Blob) return value.size;
  return 0;
}
