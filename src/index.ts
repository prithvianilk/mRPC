import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type RequestListener } from "node:http";
import { createServer as createHttpsServer, type ServerOptions as TlsOptions } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { cacheGoogleTokens, GoogleIdentityError, type GoogleTokenProvider } from "./google-tokens.js";

export { createGoogleMetadataTokenProvider, GoogleIdentityError } from "./google-tokens.js";
export type { GoogleAccessToken, GoogleTokenProvider } from "./google-tokens.js";

export type PhoneState = "pending" | "active" | "offline" | "closed";
export type DeviceStatus = { batteryPercent: number; charging: boolean };
export type ContactSummary = { name: string; number: string };
export type MessageSummary = { address: string; body: string; timestamp: number };
export type MessageFilters = { title?: string; desc?: string };
export type NotificationSummary = { app: string; title: string; text: string; timestamp: number };
export type SearchOptions = { limit?: number };
type ErrorCode = "offline" | "timeout" | "closed" | "permission_required" | "unsupported" | "invalid_request" | "remote_error";

export class PhoneError extends Error {
  constructor(public readonly code: ErrorCode) {
    super(code);
    this.name = "PhoneError";
  }
}

export interface MobilePhone {
  getCode(): string;
  getState(): PhoneState;
  waitUntilActive(options?: { timeoutMs?: number }): Promise<void>;
  close(): void;
  getDeviceStatus(): Promise<DeviceStatus>;
  searchContacts(query: string, options?: SearchOptions): Promise<ContactSummary[]>;
  searchMessages(filters: MessageFilters): Promise<MessageSummary[]>;
  searchNotifications(query: string, options?: SearchOptions): Promise<NotificationSummary[]>;
}

export type WakeSender = (token: string) => Promise<void>;
type RelayOptions = { path?: string; pairingLifetimeMs?: number; sendWake?: WakeSender };

export type FcmWakeOptions = {
  projectId: string;
  getAccessToken: () => Promise<string>;
  origin?: string;
  quotaProject?: string;
};

export class FcmSendError extends PhoneError {
  readonly #httpStatus: number;

  constructor(httpStatus: number) {
    super("offline");
    this.#httpStatus = httpStatus;
  }

  getHttpStatus(): number { return this.#httpStatus; }
}

export function createFcmWakeSender({
  projectId, getAccessToken, quotaProject, origin = "https://fcm.googleapis.com"
}: FcmWakeOptions): WakeSender {
  const url = new URL(`/v1/projects/${encodeURIComponent(projectId)}/messages:send`, origin);
  return async token => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await getAccessToken()}`,
        "content-type": "application/json",
        ...(quotaProject ? { "x-goog-user-project": quotaProject } : {})
      },
      redirect: "error",
      body: JSON.stringify({ message: { token, data: { type: "wake" },
        android: { priority: "HIGH", ttl: "30s" } } }),
      signal: AbortSignal.timeout(5000)
    });
    await response.body?.cancel();
    if (!response.ok) throw new FcmSendError(response.status);
  };
}

export type WakeFailure =
  | { kind: "identity" | "transport" }
  | { kind: "fcm"; httpStatus: number };

export type RelayFcmOptions = Omit<FcmWakeOptions, "getAccessToken"> & {
  tokenProvider: GoogleTokenProvider;
  onWakeFailure?: (failure: WakeFailure) => void;
};

function configureRelayFcm(options: RelayFcmOptions) {
  if (!options.projectId?.trim()) throw new TypeError("FCM requires a Firebase project ID.");
  if (typeof options.tokenProvider !== "function") {
    throw new TypeError("FCM requires a renewable Google token provider.");
  }
  const tokens = cacheGoogleTokens(options.tokenProvider);
  const send = createFcmWakeSender({ ...options, getAccessToken: tokens.getAccessToken });
  return {
    preflight: async () => { await tokens.getAccessToken(); },
    close: tokens.close,
    async sendWake(deviceToken: string) {
      try {
        await send(deviceToken);
      } catch (error) {
        let failure: WakeFailure;
        if (error instanceof FcmSendError) {
          const httpStatus = error.getHttpStatus();
          if (httpStatus === 401) tokens.invalidate();
          failure = { kind: "fcm", httpStatus };
        } else {
          failure = { kind: error instanceof GoogleIdentityError ? "identity" : "transport" };
        }
        try { options.onWakeFailure?.(failure); } catch { /* Diagnostics must not interrupt recovery. */ }
        throw new PhoneError("offline");
      }
    }
  };
}

export type MobilePhoneServerOptions = RelayOptions & {
  fcm?: RelayFcmOptions;
  host?: string;
  port?: number;
  tls?: TlsOptions;
};

const createPhone = Symbol("createPhone");

export interface MobilePhoneServer {
  getUrl(): Promise<string>;
  [createPhone](): MobilePhone;
  close(): Promise<void>;
}

export const MobilePhone = {
  new(server: MobilePhoneServer): MobilePhone {
    return server[createPhone]();
  }
};

type Frame = Record<string, unknown>;

function decode(raw: string): Frame {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Frame;
  } catch {
    // Invalid frames are handled by the caller.
  }
  return {};
}

const fields = {
  "device.status": { batteryPercent: "number", charging: "boolean" },
  "contacts.search": { name: "string", number: "string" },
  "messages.search": { address: "string", body: "string", timestamp: "number" },
  "notifications.search": { app: "string", title: "string", text: "string", timestamp: "number" }
} as const;
type Operation = keyof typeof fields;

function validResult(operation: Operation, value: unknown): boolean {
  const validRecord = (entry: unknown) => typeof entry === "object" && entry !== null && !Array.isArray(entry)
    && Object.entries(fields[operation]).every(([key, type]) => typeof (entry as Frame)[key] === type);
  return operation === "device.status" ? validRecord(value)
    : Array.isArray(value) && value.length <= 50 && value.every(validRecord);
}

class PhoneSession implements MobilePhone {
  readonly #code: string;
  #state: PhoneState = "pending";
  #socket?: WebSocket;
  #pending = new Map<string, { result: (frame: Frame) => void; fail: (error: PhoneError) => void }>();
  #waiters = new Set<() => void>();

  #wakeToken?: string;
  #waking?: Promise<void>;
  #lastWake = -Infinity;

  constructor(code: string, private readonly release: () => void, private readonly sendWake?: WakeSender) {
    this.#code = code;
  }

  getCode(): string { return this.#code; }
  getState(): PhoneState { return this.#state; }

  attach(socket: WebSocket, credential?: string) {
    const previous = this.#socket;
    this.#socket = socket;
    previous?.terminate();
    for (const pending of this.#pending.values()) pending.fail(new PhoneError("offline"));
    socket.on("message", raw => {
      if (this.#socket !== socket) return;
      const frame = decode(raw.toString());
      if (frame.type === "revoke") this.close();
      if (frame.type === "wake.register" && this.sendWake && typeof frame.token === "string"
          && frame.token.length > 0 && frame.token.length <= 4096) {
        this.#wakeToken = frame.token;
        socket.send(JSON.stringify({ type: "wake.registered" }));
      }
      if (frame.type === "result" && typeof frame.id === "string") {
        this.#pending.get(frame.id)?.result(frame);
      }
    });
    socket.on("close", () => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      this.#state = "offline";
      for (const pending of this.#pending.values()) pending.fail(new PhoneError("offline"));
    });
    socket.send(JSON.stringify({ type: "ready", credential, wake: !!this.sendWake }));
    this.#state = "active";
    for (const notify of this.#waiters) notify();
  }

  waitUntilActive({ timeoutMs = 10_000 } = {}): Promise<void> {
    return new Promise((resolve, reject) => {
      const notify = () => {
        if (this.#state !== "active" && this.#state !== "closed") return;
        clearTimeout(timer);
        this.#waiters.delete(notify);
        if (this.#state === "active") resolve();
        else reject(new PhoneError("closed"));
      };
      const timer = setTimeout(() => {
        this.#waiters.delete(notify);
        reject(new PhoneError("timeout"));
      }, timeoutMs);
      this.#waiters.add(notify);
      notify();
    });
  }

  close() {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#wakeToken = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close(1008, "Pairing closed");
    for (const pending of this.#pending.values()) pending.fail(new PhoneError("closed"));
    for (const notify of this.#waiters) notify();
    this.release();
  }

  getDeviceStatus() { return this.#invoke<DeviceStatus>("device.status"); }
  searchContacts(query: string, options?: SearchOptions) { return this.#search<ContactSummary>("contacts.search", query, options); }
  async searchMessages(filters: MessageFilters): Promise<MessageSummary[]> {
    if (typeof filters !== "object" || filters === null || Array.isArray(filters)) {
      throw new PhoneError("invalid_request");
    }
    const { title, desc } = filters;
    const invalid = (value: string | undefined) =>
      value !== undefined && (typeof value !== "string" || value.length > 200);
    if (invalid(title) || invalid(desc)) throw new PhoneError("invalid_request");

    const trimmedTitle = title?.trim() || undefined;
    const trimmedDesc = desc?.trim() || undefined;
    if (!trimmedTitle && !trimmedDesc) throw new PhoneError("invalid_request");
    return this.#invoke<MessageSummary[]>("messages.search", { title: trimmedTitle, desc: trimmedDesc });
  }

  searchNotifications(query: string, options?: SearchOptions) { return this.#search<NotificationSummary>("notifications.search", query, options); }

  async #search<T>(operation: "contacts.search" | "notifications.search", query: string, { limit = 20 }: SearchOptions = {}) {
    if (!query.trim() || query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new PhoneError("invalid_request");
    }
    return this.#invoke<T[]>(operation, { query: query.trim(), limit });
  }

  async #wakeIfOffline() {
    if (this.#state !== "offline" || !this.#wakeToken || !this.sendWake) return;
    if (!this.#waking) {
      if (performance.now() - this.#lastWake < 5000) throw new PhoneError("offline");
      this.#lastWake = performance.now();
      const send = this.sendWake;
      const token = this.#wakeToken;
      this.#waking = this.waitUntilActive({ timeoutMs: 30_000 }).finally(() => {
        this.#waking = undefined;
      });
      // The phone may reconnect independently even if push delivery fails.
      void Promise.resolve().then(() => send(token)).catch(() => {});
    }
    await this.#waking;
  }

  async #invoke<T>(operation: Operation, params = {}): Promise<T> {
    if (this.#socket?.readyState !== WebSocket.OPEN) await this.#wakeIfOffline();
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new PhoneError(this.#state === "closed" ? "closed" : "offline");
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        this.#pending.delete(id);
      };
      const fail = (error: PhoneError) => { finish(); reject(error); };
      const timer = setTimeout(() => fail(new PhoneError("timeout")), 10_000);
      this.#pending.set(id, {
        fail,
        result: frame => {
          finish();
          if (frame.ok === true && validResult(operation, frame.value)) resolve(frame.value as T);
          else if (frame.error === "permission_required" || frame.error === "unsupported" || frame.error === "invalid_request") reject(new PhoneError(frame.error));
          else reject(new PhoneError("remote_error"));
        }
      });
      socket.send(JSON.stringify({ type: "request", id, operation, params }), error => {
        if (error) fail(new PhoneError("offline"));
      });
    });
  }
}

export function createPhoneServer({ path = "/phone", pairingLifetimeMs = 120_000, sendWake }: RelayOptions = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  const codes = new Map<string, { phone: PhoneSession; expiresAt: number; redeem: () => string }>();
  const sessions = new Map<string, PhoneSession>();
  const attempts = new Map<string, number>();
  const resetAttempts = setInterval(() => attempts.clear(), 60_000);
  resetAttempts.unref();

  function newPhone(): { phone: MobilePhone; code: string } {
    let code: string;
    do {
      code = randomInt(1_000_000).toString().padStart(6, "0");
    } while (codes.has(code));
    let token: string | undefined;
    const phone = new PhoneSession(code, () => {
      clearTimeout(expiry);
      if (token) sessions.delete(token);
      else codes.delete(code);
    }, sendWake);
    const expiry = setTimeout(() => phone.close(), pairingLifetimeMs);
    expiry.unref();
    codes.set(code, {
      phone,
      expiresAt: Date.now() + pairingLifetimeMs,
      redeem() {
        codes.delete(code);
        clearTimeout(expiry);
        token = randomBytes(32).toString("base64url");
        sessions.set(token, phone);
        return token;
      }
    });
    return { phone, code };
  }

  let closed = false;

  return {
    MobilePhone: { new() { if (closed) throw new PhoneError("closed"); return newPhone(); } },
    handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      if (request.url !== path) return false;
      if (closed) { socket.destroy(); return true; }
      wss.handleUpgrade(request, socket, head, ws => {
        ws.on("error", () => ws.terminate());
        const timer = setTimeout(() => ws.close(1008, "Authentication timeout"), 5000);
        timer.unref();
        ws.once("close", () => clearTimeout(timer));
        ws.once("message", raw => {
          clearTimeout(timer);
          const frame = decode(raw.toString());
          if (frame.type === "pair" && typeof frame.code === "string") {
            const ip = request.socket.remoteAddress ?? "";
            const count = (attempts.get(ip) ?? 0) + 1;
            attempts.set(ip, count);
            const pairing = count <= 15 ? codes.get(frame.code.trim()) : undefined;
            if (pairing && pairing.expiresAt > Date.now()) {
              pairing.phone.attach(ws, pairing.redeem());
              return;
            }
          }
          if (frame.type === "resume" && typeof frame.credential === "string") {
            const phone = sessions.get(frame.credential);
            if (phone) { phone.attach(ws); return; }
          }
          ws.close(1008, "Authentication failed");
        });
      });
      return true;
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(resetAttempts);
      for (const { phone } of codes.values()) phone.close();
      for (const phone of sessions.values()) phone.close();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    }
  };
}

export function newMobilePhoneServer({
  host = "127.0.0.1", port = 0, tls, path = "/phone", pairingLifetimeMs, sendWake, fcm
}: MobilePhoneServerOptions = {}): MobilePhoneServer {
  if (!tls && !["127.0.0.1", "::1", "localhost"].includes(host)) {
    throw new TypeError("TLS is required when listening outside loopback.");
  }

  if (fcm && sendWake) throw new TypeError("Configure either fcm or sendWake, not both.");
  const configuredFcm = fcm ? configureRelayFcm(fcm) : undefined;
  const notFound: RequestListener = (_request, response) => response.writeHead(404).end();
  const listener = tls ? createHttpsServer(tls, notFound) : createHttpServer(notFound);
  const relay = createPhoneServer({ path, pairingLifetimeMs, sendWake: configuredFcm?.sendWake ?? sendWake });
  const connections = new Set<Socket>();
  listener.on("connection", socket => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  listener.on("upgrade", (request, socket, head) => {
    if (!relay.handleUpgrade(request, socket, head)) socket.destroy();
  });
  const hostname = host.includes(":") ? `[${host}]` : host;
  const listen = () => new Promise<string>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(port, host, () => {
      const address = listener.address() as AddressInfo;
      resolve(`${tls ? "wss" : "ws"}://${hostname}:${address.port}${path}`);
    });
  });
  let closing: Promise<void> | undefined;
  const url = configuredFcm ? configuredFcm.preflight().then(() => {
    if (closing) throw new PhoneError("closed");
    return listen();
  }) : listen();
  void url.catch(() => {
    relay.close();
    configuredFcm?.close();
  });

  return {
    getUrl() { return url; },
    [createPhone]() { return relay.MobilePhone.new().phone; },
    close() {
      if (!closing) {
        relay.close();
        configuredFcm?.close();
        closing = url.then(() => new Promise<void>((resolve, reject) => {
          listener.close(error => error ? reject(error) : resolve());
          // Include connections still negotiating TLS or sending their HTTP headers.
          for (const socket of connections) socket.destroy();
        }), () => {});
      }
      return closing;
    }
  };
}
