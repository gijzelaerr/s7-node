/**
 * The S7 server emulator over TCP, with python-snap7's `snap7.server.Server` API: register areas,
 * start on a port, answer clients, report events. Each connection runs the ISO session of session.ts
 * and the job handling of core.ts. Registered buffers are shared: a client write changes the Buffer
 * passed to `registerArea`, and a change made to it is what clients read next.
 */

import * as net from "node:net";
import { S7ConnectionError } from "../errors.js";
import { Parameter, SrvArea, type SrvEvent } from "../types.js";
import { clockOf, type JobInfo, type ServerArea, type ServerState, servePdu } from "./core.js";
import { ccBytes, dataFrame, MAX_REASSEMBLED, parseCr, readDataFrame, readTpkt } from "./session.js";

export const EVC_SERVER_STARTED = 0x00000001;
export const EVC_SERVER_STOPPED = 0x00000002;
export const EVC_LISTENER_CANNOT_START = 0x00000004;
export const EVC_CLIENT_ADDED = 0x00000008;
export const EVC_CLIENT_NO_ROOM = 0x00000020;
export const EVC_CLIENT_EXCEPTION = 0x00000040;
export const EVC_CLIENT_DISCONNECTED = 0x00000080;
export const EVC_DATA_READ = 0x00020000;
export const EVC_DATA_WRITE = 0x00040000;

const EVENT_QUEUE_CAPACITY = 1024;

/** Wire area codes of the server areas. */
const WIRE_AREA: Record<number, number> = {
  [SrvArea.PE]: 0x81,
  [SrvArea.PA]: 0x82,
  [SrvArea.MK]: 0x83,
  [SrvArea.DB]: 0x84,
  [SrvArea.CT]: 0x1c,
  [SrvArea.TM]: 0x1d,
};
const SRV_AREA: Record<number, number> = Object.fromEntries(Object.entries(WIRE_AREA).map(([k, v]) => [v, Number(k)]));

const EVENT_TEXTS: Record<number, string> = {
  [EVC_SERVER_STARTED]: "Server started",
  [EVC_SERVER_STOPPED]: "Server stopped",
  [EVC_LISTENER_CANNOT_START]: "Listener cannot start",
  [EVC_CLIENT_ADDED]: "Client connected",
  [EVC_CLIENT_NO_ROOM]: "Client rejected: no room",
  [EVC_CLIENT_EXCEPTION]: "Client exception",
  [EVC_CLIENT_DISCONNECTED]: "Client disconnected",
  [EVC_DATA_READ]: "Read operation completed",
  [EVC_DATA_WRITE]: "Write operation completed",
};

export interface ServerOptions {
  /** The most clients served at once (default 64). */
  maxClients?: number;
}

type ServerStatus = "Stopped" | "Running" | "Error";

function senderOf(address: string | undefined): number {
  const m = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address ?? "");
  if (m === null) return 0;
  return ((Number(m[1]) << 24) >>> 0) + (Number(m[2]) << 16) + (Number(m[3]) << 8) + Number(m[4]);
}

/** A PLC emulator for tests and simulations. */
export class Server {
  port = 102;
  host = "0.0.0.0";
  maxClients: number;
  private status: ServerStatus = "Stopped";
  private cpu = 4;
  private readonly mem: ServerArea[] = [];
  private listener: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  private readonly events: SrvEvent[] = [];
  private eventCallback: ((e: SrvEvent) => void) | undefined;
  private readCallback: ((e: SrvEvent) => void) | undefined;
  private readonly locked = new Set<string>();

  constructor(options: ServerOptions = {}) {
    this.maxClients = options.maxClients ?? 64;
    if (this.maxClients < 1) throw new RangeError("maxClients must be at least 1");
  }

  /** Kept for snap7 API compatibility; does nothing. */
  create(): void {}

  /** Stop the server. */
  async destroy(): Promise<void> {
    await this.stop();
  }

  /** Listen on TCP_PORT (0 picks a free port; read it back from `port`). */
  async start(tcpPort = 102): Promise<number> {
    if (this.listener !== undefined) throw new S7ConnectionError("Server is already running");
    const listener = net.createServer((socket) => this.accept(socket));
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(tcpPort, this.host, () => {
          listener.off("error", reject);
          resolve();
        });
      });
    } catch (e) {
      this.status = "Error";
      this.emit(EVC_LISTENER_CANNOT_START);
      throw new S7ConnectionError(`Failed to start server: ${(e as Error).message}`);
    }
    const addr = listener.address();
    this.port = typeof addr === "object" && addr !== null ? addr.port : tcpPort;
    this.listener = listener;
    this.status = "Running";
    this.cpu = 8;
    this.emit(EVC_SERVER_STARTED);
    return 0;
  }

  /** Listen on IP and TCP_PORT. */
  async startTo(ip: string, tcpPort = 102): Promise<number> {
    if (net.isIPv4(ip) === false) throw new RangeError(`Invalid IP address: ${ip}`);
    if (this.listener !== undefined) await this.stop();
    this.host = ip;
    return this.start(tcpPort !== 102 ? tcpPort : this.port);
  }

  /** Close the listener and every client connection. */
  async stop(): Promise<number> {
    const listener = this.listener;
    if (listener === undefined) return 0;
    this.listener = undefined;
    this.status = "Stopped";
    this.cpu = 4;
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    this.emit(EVC_SERVER_STOPPED);
    return 0;
  }

  /** Serve DATA as AREA INDEX (the DB number for DBs). With readOnly, client writes are refused. */
  registerArea(area: SrvArea, index: number, data: Buffer, options: { readOnly?: boolean } = {}): number {
    const code = WIRE_AREA[area];
    if (code === undefined) throw new RangeError(`Unsupported area: ${area}`);
    const entry: ServerArea = { code, index, data, readOnly: options.readOnly ?? false };
    const at = this.mem.findIndex((a) => a.code === code && a.index === index);
    if (at >= 0) this.mem[at] = entry;
    else this.mem.push(entry);
    return 0;
  }

  unregisterArea(area: SrvArea, index: number): number {
    const code = WIRE_AREA[area];
    const at = this.mem.findIndex((a) => a.code === code && a.index === index);
    if (at >= 0) this.mem.splice(at, 1);
    return 0;
  }

  /**
   * Mark an area locked, for snap7 API compatibility. Node runs one job at a time, so a job never
   * sees an area half written; the lock only checks that the area is registered.
   */
  lockArea(area: SrvArea, index: number): number {
    const code = WIRE_AREA[area];
    if (code === undefined || !this.mem.some((a) => a.code === code && a.index === index)) {
      throw new Error(`Area ${area} index ${index} not registered`);
    }
    this.locked.add(`${code}:${index}`);
    return 0;
  }

  unlockArea(area: SrvArea, index: number): number {
    const code = WIRE_AREA[area];
    if (code === undefined) return 1;
    this.locked.delete(`${code}:${index}`);
    return 0;
  }

  /** The bytes registered as AREA INDEX. */
  getArea(area: SrvArea, index: number): Buffer | undefined {
    return this.mem.find((a) => a.code === WIRE_AREA[area] && a.index === index)?.data;
  }

  /** Server status, CPU status and the number of clients. */
  getStatus(): [string, string, number] {
    const cpu = this.cpu === 8 ? "Run" : this.cpu === 4 ? "Stop" : "Unknown";
    return [this.status, cpu, this.sockets.size];
  }

  /** 0 unknown, 4 STOP, 8 RUN. */
  setCpuStatus(status: number): number {
    if (![0, 4, 8].includes(status)) throw new RangeError(`Invalid CPU status: ${status}`);
    this.cpu = status;
    return 0;
  }

  setEventsCallback(callback: (e: SrvEvent) => void): number {
    this.eventCallback = callback;
    return 0;
  }

  setReadEventsCallback(callback: (e: SrvEvent) => void): number {
    this.readCallback = callback;
    return 0;
  }

  /** Kept for snap7 API compatibility; does nothing. */
  setRwAreaCallback(_callback: (...args: unknown[]) => number): number {
    return 0;
  }

  eventText(event: SrvEvent): string {
    return EVENT_TEXTS[event.EvtCode] ?? `Event code: 0x${event.EvtCode.toString(16).padStart(6, "0")}`;
  }

  getMask(kind: number): number {
    if (kind === 0 || kind === 1) return 0xffffffff;
    throw new RangeError(`Invalid mask kind: ${kind}`);
  }

  setMask(_kind = 0, _mask = 0): number {
    return 0;
  }

  setParam(param: Parameter, value: number): number {
    if (param === Parameter.LocalPort) this.port = value;
    else if (param === Parameter.MaxClients) {
      if (value < 1) throw new RangeError("MaxClients must be at least 1");
      this.maxClients = value;
    }
    return 0;
  }

  getParam(param: Parameter): number {
    const clientOnly = [
      Parameter.RemotePort,
      Parameter.PingTimeout,
      Parameter.SendTimeout,
      Parameter.RecvTimeout,
      Parameter.SrcRef,
      Parameter.DstRef,
      Parameter.SrcTSap,
      Parameter.PDURequest,
    ];
    if (clientOnly.includes(param)) throw new Error(`Parameter ${param} not valid for server`);
    if (param === Parameter.LocalPort) return this.port;
    if (param === Parameter.WorkInterval) return 100;
    if (param === Parameter.MaxClients) return this.maxClients;
    return 0;
  }

  /** The oldest queued event, or false. */
  pickEvent(): SrvEvent | false {
    return this.events.shift() ?? false;
  }

  clearEvents(): number {
    this.events.length = 0;
    return 0;
  }

  private emit(code: number, sender = 0, params: number[] = [], notifyRead = false, retCode = 0): void {
    const event: SrvEvent = {
      EvtTime: Math.floor(Date.now() / 1000),
      EvtSender: sender,
      EvtCode: code,
      EvtRetCode: retCode,
      EvtParam1: params[0] ?? 0,
      EvtParam2: params[1] ?? 0,
      EvtParam3: params[2] ?? 0,
      EvtParam4: params[3] ?? 0,
    };
    if (this.events.length >= EVENT_QUEUE_CAPACITY) this.events.shift();
    this.events.push(event);
    try {
      if (notifyRead) this.readCallback?.(event);
      this.eventCallback?.(event);
    } catch {
      // A callback's error must not stop the server.
    }
  }

  private accept(socket: net.Socket): void {
    const sender = senderOf(socket.remoteAddress);
    if (this.sockets.size >= this.maxClients) {
      this.emit(EVC_CLIENT_NO_ROOM, sender);
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.setNoDelay(true);
    socket.setKeepAlive(true);
    this.emit(EVC_CLIENT_ADDED, sender);
    const state: ServerState = { cpu: this.cpu, mem: this.mem };
    let stream: Buffer = Buffer.alloc(0);
    let connected = false;
    let fragments: Buffer[] = [];
    let assembled = 0;
    const close = (): void => {
      socket.destroy();
    };
    socket.on("data", (chunk: Buffer) => {
      stream = stream.length === 0 ? chunk : Buffer.concat([stream, chunk]);
      try {
        for (;;) {
          if (!connected) {
            const f = readTpkt(stream);
            if (f.kind === "more") return;
            if (f.kind === "error") return close();
            stream = Buffer.from(f.rest);
            const iso = parseCr(f.payload);
            const cc = iso === undefined ? undefined : ccBytes(iso);
            if (cc === undefined) return close();
            socket.write(cc);
            connected = true;
            continue;
          }
          const step = readDataFrame(stream);
          if (step.kind === "more") return;
          if (step.kind === "close" || step.kind === "disconnect") return close();
          stream = Buffer.from(step.rest);
          fragments.push(step.fragment);
          assembled += step.fragment.length;
          if (assembled > MAX_REASSEMBLED) return close();
          if (!step.eot) continue;
          const pdu = Buffer.concat(fragments);
          fragments = [];
          assembled = 0;
          this.serve(state, pdu, socket, sender);
        }
      } catch {
        this.emit(EVC_CLIENT_EXCEPTION, sender);
        close();
      }
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      this.sockets.delete(socket);
      this.emit(EVC_CLIENT_DISCONNECTED, sender);
    });
  }

  private serve(state: ServerState, pdu: Buffer, socket: net.Socket, sender: number): void {
    state.cpu = this.cpu;
    const info: JobInfo = { func: 0 };
    const replies = servePdu(clockOf(new Date()), state, pdu, info);
    this.cpu = state.cpu;
    for (const r of replies) {
      const frame = dataFrame(r);
      if (frame !== undefined) socket.write(frame);
    }
    if ((info.func === 0x04 || info.func === 0x05) && info.area !== undefined && info.result === 0xff) {
      const params = [SRV_AREA[info.area] ?? 0, info.index ?? 0, info.start ?? 0, info.size ?? 0];
      if (info.func === 0x04) this.emit(EVC_DATA_READ, sender, params, true);
      else this.emit(EVC_DATA_WRITE, sender, params);
    }
  }
}
