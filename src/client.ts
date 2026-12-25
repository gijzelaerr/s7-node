/**
 * The S7 client, ported from python-snap7's snap7/client.py and snap7/async_client.py. Every operation is
 * asynchronous; requests on one connection run one at a time.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { abortable, type RequestOptions } from "./abort.js";
import {
  S7Error,
  S7ConnectionError,
  S7PacketLostError,
  S7ProtocolError,
  S7StalePacketError,
  S7TimeoutError,
} from "./errors.js";
import { ISOTCPConnection, type RoutingOptions } from "./connection.js";
import { S7Area, S7WordLen, checkAddressRange, getSizeBytes } from "./datatypes.js";
import {
  S7Protocol,
  S7UserDataGroup,
  S7UserDataSubfunction,
  getReturnCodeDescription,
  mc7Code,
  type PlcDateTime,
  type S7Response,
} from "./protocol.js";
import { RequestRateLimiter, type RateLimitAlgorithm, type RateLimitBehavior } from "./rateLimiter.js";
import {
  MAX_ITEMS_PER_PDU,
  extractResults,
  mergeItems,
  packetize,
  sortItems,
  type ReadItem,
  type ReadPacket,
} from "./optimizer.js";
import {
  diagnosticBufferRecords,
  processImagePartitions,
  parseCpInfoSzl,
  parseCpuInfoSzl,
  parseCpuStateSzl,
  parseDiagnosticBuffer,
  parseOrderCodeSzl,
  parseProtectionSzl,
  szlListIds,
  type DiagnosticEntry,
} from "./szl.js";
import { Tag, decodeTag, encodeTag, type TagValue } from "./tags.js";
import {
  Area,
  Block,
  Parameter,
  WordLen,
  type BlockInfo,
  type BlocksList,
  type CpuState,
  type ProcessImagePartition,
  type S7CpInfo,
  type S7CpuInfo,
  type S7OrderCode,
  type S7Protection,
  type S7SZL,
} from "./types.js";
import * as g from "./util/getters.js";
import * as s from "./util/setters.js";

/** One item of {@link Client.readMultiVars}. */
export interface ReadVarItem {
  area: Area;
  dbNumber?: number;
  start: number;
  size: number;
}

/** One item of {@link Client.writeMultiVars}. */
export interface WriteVarItem {
  area: Area;
  dbNumber?: number;
  start: number;
  data: Uint8Array;
}

/** Client options. */
export interface ClientOptions {
  /** Reconnect and retry once when the connection drops during an operation. */
  autoReconnect?: boolean;
  maxRetries?: number;
  /** Milliseconds before the second reconnection attempt (default 1000). */
  retryDelay?: number;
  /** How much longer each further delay is (default 2). */
  backoffFactor?: number;
  /** The longest delay between attempts in milliseconds (default 30000). */
  maxDelay?: number;
  /** Milliseconds between liveness probes (0, the default, disables them). */
  heartbeatInterval?: number;
  /** Milliseconds to wait for the TCP and ISO connection (default 5000). */
  connectTimeout?: number;
  /** Milliseconds to wait for each reply (default 5000), as `Parameter.RecvTimeout`. */
  receiveTimeout?: number;
  maxRequestsPerSecond?: number;
  rateLimitAlgorithm?: RateLimitAlgorithm;
  rateLimitBehavior?: RateLimitBehavior;
  rateLimitBurst?: number;
}

/** The events of a {@link Client}. An error a listener throws is ignored. */
export interface ClientEvents {
  /** The connection was lost and the client is about to reconnect (with `autoReconnect`). */
  disconnect: [];
  /** The client reconnected. */
  reconnect: [];
  /** An operation ended: its name, duration in milliseconds and whether it failed. */
  operation: [name: string, duration: number, failed: boolean];
}

/** Options of the area reads and writes. */
export interface AreaOptions extends RequestOptions {
  /** The word length of the elements (default: bytes, or timer and counter words). */
  wordLen?: WordLen;
}

/** Options of the tag reads and writes. */
export interface TagOptions extends RequestOptions {
  /** The encoding of CHAR and STRING values (default `latin-1`). */
  encoding?: string;
}

const BLOCK_TYPE_CODES: Record<number, number> = {
  [Block.OB]: 0x38,
  [Block.DB]: 0x41,
  [Block.SDB]: 0x42,
  [Block.FC]: 0x43,
  [Block.SFC]: 0x44,
  [Block.FB]: 0x45,
  [Block.SFB]: 0x46,
};

const AREA_MAP: Record<number, S7Area> = {
  [Area.PE]: S7Area.PE,
  [Area.PA]: S7Area.PA,
  [Area.MK]: S7Area.MK,
  [Area.DB]: S7Area.DB,
  [Area.CT]: S7Area.CT,
  [Area.TM]: S7Area.TM,
};

/** The most follow-up requests for one fragmented answer. */
const MAX_FOLLOWUPS = 1000;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The TSAP has three bits for the rack and five for the slot. */
function checkRackSlot(rack: number, slot: number): void {
  if (!Number.isInteger(rack) || rack < 0 || rack > 7) throw new RangeError(`Rack must be 0 to 7, got ${rack}`);
  if (!Number.isInteger(slot) || slot < 0 || slot > 31) throw new RangeError(`Slot must be 0 to 31, got ${slot}`);
}

/** A simple FIFO mutex. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * An S7 client for S7-300/400 and PUT/GET access on S7-1200/1500. Every time and timeout is in milliseconds. Its
 * events are {@link ClientEvents}.
 */
export class Client extends EventEmitter<ClientEvents> {
  static readonly MAX_VARS = 20;

  connection: ISOTCPConnection | undefined;
  protocol = new S7Protocol();
  connected = false;
  host = "";
  port = 102;
  rack = 0;
  slot = 0;
  pduLength = 960;
  localTsap = 0x0100;
  remoteTsap: number | Uint8Array = 0x0102;
  connectionType = 1;
  /** Gap in bytes the multi-variable read optimizer bridges. */
  multiReadMaxGap = 5;
  /** Merge and pack multi-variable reads (false sends one read per item). */
  useOptimizer = true;
  /** The parallel jobs the PLC granted on connect. */
  private grantedParallel = 1;

  private execTime = 0;
  private parallel = 8;
  private readonly params = new Map<Parameter, number>([
    [Parameter.LocalPort, 0],
    [Parameter.RemotePort, 102],
    [Parameter.PingTimeout, 750],
    [Parameter.SendTimeout, 10],
    [Parameter.RecvTimeout, 5000],
    [Parameter.SrcRef, 256],
    [Parameter.DstRef, 0],
    [Parameter.SrcTSap, 256],
    [Parameter.PDURequest, 960],
  ]);
  private readonly lock = new Mutex();
  private readonly options: Required<Omit<ClientOptions, "rateLimitBurst" | "connectTimeout" | "receiveTimeout">> &
    ClientOptions;
  private readonly rateLimiter: RequestRateLimiter;
  private heartbeat: NodeJS.Timeout | undefined;
  private alive = false;
  /** Set inside an operation, so that the operations it runs itself are not reported again. */
  private readonly operation = new AsyncLocalStorage<true>();
  /** The signal that cancels the running operation; its requests check it before they are sent. */
  private readonly signals = new AsyncLocalStorage<AbortSignal | undefined>();
  private reconnecting: Promise<void> | undefined;
  /** Counts connect and disconnect calls: a reconnection that one of them overtakes gives up. */
  private generation = 0;
  private optPlan: { key: string; packets: ReadPacket[] } | undefined;
  private routing: RoutingOptions | undefined;

  constructor(options: ClientOptions = {}) {
    super();
    this.options = {
      autoReconnect: false,
      maxRetries: 3,
      retryDelay: 1000,
      backoffFactor: 2,
      maxDelay: 30_000,
      heartbeatInterval: 0,
      maxRequestsPerSecond: 0,
      rateLimitAlgorithm: "fixed",
      rateLimitBehavior: "block",
      ...options,
    };
    this.rateLimiter = new RequestRateLimiter(this.options.maxRequestsPerSecond, {
      algorithm: this.options.rateLimitAlgorithm,
      behavior: this.options.rateLimitBehavior,
      burstCapacity: this.options.rateLimitBurst,
    });
    if (options.connectTimeout !== undefined) this.connectTimeout = options.connectTimeout;
    if (options.receiveTimeout !== undefined) this.setParam(Parameter.RecvTimeout, options.receiveTimeout);
  }

  // ---- parameters ----

  getPduLength(): number {
    return this.pduLength;
  }

  /** Milliseconds the last operation took. */
  getExecTime(): number {
    return this.execTime;
  }

  /**
   * Read requests that may be in flight at once, 8 unless set. The client asks for it on connect and never sends more
   * than the PLC grants (an S7-1215C and an S7-1512SP: 3). 1 sends one request at a time, as writes always go.
   */
  get maxParallel(): number {
    return this.parallel;
  }

  set maxParallel(requests: number) {
    if (!Number.isInteger(requests) || requests < 1 || requests > 0xffff) {
      throw new RangeError(`maxParallel must be an integer from 1 to 65535, got ${requests}`);
    }
    this.parallel = requests;
  }

  private emitSafely<K extends keyof ClientEvents>(event: K, ...args: ClientEvents[K]): void {
    try {
      // what a listener starts is not part of the operation, so its signal does not cancel it
      this.signals.run(undefined, () => (this as EventEmitter).emit(event, ...args));
    } catch {
      // a failing listener must not change the operation's outcome
    }
  }

  setConnectionParams(address: string, localTsap: number, remoteTsap: number): void {
    this.host = address;
    this.localTsap = localTsap;
    this.remoteTsap = remoteTsap;
  }

  /** Connection type: 1 = PG, 2 = OP, 3 = S7 Basic. */
  setConnectionType(connectionType: number): void {
    this.connectionType = connectionType;
  }

  getParam(param: Parameter): number {
    const nonClient = [
      Parameter.LocalPort,
      Parameter.WorkInterval,
      Parameter.MaxClients,
      Parameter.BSendTimeout,
      Parameter.BRecvTimeout,
      Parameter.RecoveryTime,
      Parameter.KeepAliveTime,
    ];
    if (nonClient.includes(param)) throw new Error(`Parameter ${param} not valid for client`);
    if (param === Parameter.SrcTSap) return this.localTsap;
    return this.params.get(param) ?? 0;
  }

  setParam(param: Parameter, value: number): void {
    if (param === Parameter.RemotePort && this.connected) throw new Error("Cannot change RemotePort while connected");
    if (param === Parameter.PDURequest) this.pduLength = value;
    if (param === Parameter.RecvTimeout) {
      if (value <= 0) throw new RangeError(`RecvTimeout must be a positive number of milliseconds, got ${value}`);
      this.connection?.setReceiveTimeout(value);
    }
    this.params.set(param, value);
  }

  private receiveTimeout(): number {
    return this.params.get(Parameter.RecvTimeout) ?? 5000;
  }

  // ---- connection ----

  /** Whether the connection is up (and, with a heartbeat, answered the last probe). */
  get isAlive(): boolean {
    return this.options.heartbeatInterval <= 0 ? this.connected : this.alive;
  }

  /** Milliseconds to wait for the TCP and ISO connection. */
  connectTimeout = 5000;

  /** Connect to the CPU at RACK and SLOT. */
  async connect(
    address: string,
    rack: number,
    slot: number,
    tcpPort = 102,
    options: RequestOptions = {},
  ): Promise<this> {
    checkRackSlot(rack, slot);
    this.remoteTsap = (this.connectionType << 8) | (rack << 5) | slot;
    this.routing = undefined;
    return this.connectWith(address, rack, slot, tcpPort, this.connectTimeout, options.signal);
  }

  /** Connect with explicit TSAPs (LOGO!, S7-200, CPs). */
  async connectTsap(
    address: string,
    localTsap: number,
    remoteTsap: number | Uint8Array,
    tcpPort = 102,
    options: RequestOptions = {},
  ): Promise<this> {
    this.localTsap = localTsap;
    this.remoteTsap = remoteTsap;
    this.routing = undefined;
    return this.connectWith(address, 0, 0, tcpPort, this.connectTimeout, options.signal);
  }

  /** Connect through a gateway CPU to a CPU on another subnet. */
  async connectRouted(
    host: string,
    routerRack: number,
    routerSlot: number,
    subnet: number | string,
    destRack: number,
    destSlot: number,
    options: { port?: number; timeout?: number; destAddress: number | string | Uint8Array } & RequestOptions,
  ): Promise<this> {
    checkRackSlot(routerRack, routerSlot);
    checkRackSlot(destRack, destSlot);
    this.remoteTsap = (this.connectionType << 8) | (routerRack << 5) | routerSlot;
    this.routing = {
      subnet,
      destRack,
      destSlot,
      destAddress: options.destAddress,
      connectionType: this.connectionType,
    };
    return this.connectWith(
      host,
      routerRack,
      routerSlot,
      options.port ?? 102,
      options.timeout ?? this.connectTimeout,
      options.signal,
    );
  }

  private newConnection(): ISOTCPConnection {
    const conn = new ISOTCPConnection(this.host, this.port, this.localTsap, this.remoteTsap);
    if (this.routing !== undefined) conn.setRouting(this.routing);
    return conn;
  }

  private async connectWith(
    address: string,
    rack: number,
    slot: number,
    tcpPort: number,
    timeout: number,
    signal: AbortSignal | undefined,
  ): Promise<this> {
    signal?.throwIfAborted();
    await this.disconnect();
    const generation = this.generation;
    this.host = address;
    this.port = tcpPort;
    this.rack = rack;
    this.slot = slot;
    this.params.set(Parameter.RemotePort, tcpPort);
    try {
      const started = Date.now();
      await this.openConnection(timeout, generation, signal);
      this.execTime = Date.now() - started;
      this.startHeartbeat();
    } catch (e) {
      signal?.throwIfAborted();
      if (e instanceof S7Error) throw e;
      throw new S7ConnectionError(`Connection failed: ${errorText(e)}`, undefined, { cause: e });
    }
    return this;
  }

  /** Open a connection, negotiate the PDU length and only then hand the connection to the operations. */
  private async openConnection(timeout: number, generation: number, signal?: AbortSignal): Promise<void> {
    const conn = this.newConnection();
    const onAbort = (): void => conn.destroy();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await conn.connect(timeout);
      conn.setReceiveTimeout(this.receiveTimeout());
      this.protocol = new S7Protocol();
      await this.setupCommunication(conn);
      if (generation !== this.generation) throw new S7ConnectionError("Disconnected while connecting");
    } catch (e) {
      await conn.disconnect();
      throw e;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    this.connection = conn;
    this.connected = true;
    this.alive = true;
  }

  async disconnect(): Promise<void> {
    this.generation++;
    this.stopHeartbeat();
    const conn = this.connection;
    this.connection = undefined;
    this.connected = false;
    this.alive = false;
    this.optPlan = undefined;
    if (conn !== undefined) await conn.disconnect();
  }

  /** Whether the client is connected and the TCP connection is open. */
  getConnected(): boolean {
    return this.connected && this.connection !== undefined && this.connection.checkConnection();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.disconnect();
  }

  private async setupCommunication(conn: ISOTCPConnection): Promise<void> {
    const request = this.protocol.buildSetupCommunicationRequest(this.maxParallel, this.maxParallel, this.pduLength);
    await this.sendData(conn, request);
    const response = await this.receiveReply(conn, request);
    const negotiated = response.parameters?.pduLength;
    if (negotiated !== undefined) {
      this.pduLength = negotiated < 64 ? 240 : negotiated;
      this.params.set(Parameter.PDURequest, this.pduLength);
    }
    this.grantedParallel = Math.min(response.parameters?.maxAmqCaller ?? 1, response.parameters?.maxAmqCallee ?? 1);
  }

  private startHeartbeat(): void {
    if (this.options.heartbeatInterval <= 0) return;
    this.stopHeartbeat();
    this.alive = true;
    this.heartbeat = setInterval(() => void this.heartbeatTick(), this.options.heartbeatInterval);
    this.heartbeat.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private async heartbeatTick(): Promise<void> {
    if (this.reconnecting !== undefined) return;
    const generation = this.generation;
    if (!this.connected) {
      this.alive = false;
      if (this.options.autoReconnect) await this.doReconnect().catch(() => undefined);
      return;
    }
    try {
      try {
        await this.getCpuState();
      } catch (e) {
        if (e instanceof S7PacketLostError || e instanceof S7StalePacketError || !(e instanceof S7ProtocolError))
          throw e;
      }
      this.alive = true;
    } catch {
      if (generation !== this.generation) return;
      this.alive = false;
      this.connected = false;
      if (this.options.autoReconnect) await this.doReconnect().catch(() => undefined);
    }
  }

  /** Reconnect once for every operation that lost the connection. */
  private doReconnect(): Promise<void> {
    // the reconnection and its heartbeat serve every operation, so the signal of the one that starts it does not count
    this.reconnecting ??= this.signals
      .run(undefined, () => this.reconnect())
      .finally(() => (this.reconnecting = undefined));
    return this.reconnecting;
  }

  private async reconnect(): Promise<void> {
    if (this.connected && this.connection?.checkConnection()) return;
    const generation = this.generation;
    this.alive = false;
    this.emitSafely("disconnect");
    let delay = this.options.retryDelay;
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.options.maxRetries; attempt++) {
      await this.connection?.disconnect().catch(() => undefined);
      this.connection = undefined;
      this.connected = false;
      if (generation !== this.generation) throw new S7ConnectionError("Disconnected while reconnecting");
      try {
        await this.openConnection(this.connectTimeout, generation);
        this.emitSafely("reconnect");
        return;
      } catch (e) {
        lastError = e;
        if (attempt < this.options.maxRetries) {
          await sleep(Math.min(delay + Math.random() * delay * 0.1, this.options.maxDelay));
          delay = Math.min(delay * this.options.backoffFactor, this.options.maxDelay);
        }
      }
    }
    throw new S7ConnectionError(
      `Reconnection failed after ${this.options.maxRetries} attempts: ${errorText(lastError)}`,
      undefined,
      { cause: lastError },
    );
  }

  // ---- request path ----

  private getConnection(): ISOTCPConnection {
    if (this.connection === undefined) throw new S7ConnectionError("Not connected to PLC");
    return this.connection;
  }

  private async sendData(conn: ISOTCPConnection, request: Uint8Array): Promise<void> {
    await this.rateLimiter.acquire();
    await conn.sendData(request);
  }

  private async sendAll(conn: ISOTCPConnection, requests: Buffer[]): Promise<void> {
    if (this.options.maxRequestsPerSecond > 0) for (const request of requests) await this.sendData(conn, request);
    else await conn.sendAll(requests);
  }

  private async receive(conn: ISOTCPConnection): Promise<Buffer> {
    try {
      return await conn.receiveData();
    } catch (e) {
      if (e instanceof S7TimeoutError) conn.fail();
      throw e;
    }
  }

  private async sendReceive(request: Buffer, maxStaleRetries = 3, sent?: boolean[]): Promise<S7Response> {
    return this.lock.run(async () => {
      await this.rateLimiter.acquire();
      this.signals.getStore()?.throwIfAborted();
      const conn = this.getConnection();
      await conn.sendData(request);
      sent?.push(true);
      return this.receiveReply(conn, request, maxStaleRetries);
    });
  }

  /** The reply to REQUEST, passing over replies to older requests. */
  private async receiveReply(conn: ISOTCPConnection, request: Buffer, maxStaleRetries = 3): Promise<S7Response> {
    for (let attempt = 0; attempt <= maxStaleRetries; attempt++) {
      const response = this.protocol.parseResponse(await this.receive(conn));
      try {
        S7Protocol.checkPduReference(request.readUInt16BE(4), response.sequence);
        return response;
      } catch (e) {
        if (!(e instanceof S7StalePacketError)) throw e;
      }
    }
    throw new S7ProtocolError(`Max stale packet retries (${maxStaleRetries}) exceeded`);
  }

  private async sendReceiveWithReconnect(
    build: () => Buffer,
    options: { replaySafe?: boolean } = {},
  ): Promise<S7Response> {
    const sent: boolean[] = [];
    const generation = this.generation;
    try {
      return await this.sendReceive(build(), 3, sent);
    } catch (e) {
      if (!(e instanceof S7ConnectionError) || !this.options.autoReconnect || generation !== this.generation) throw e;
      await this.doReconnect();
      if (sent.length > 0 && options.replaySafe === false) {
        throw new S7ConnectionError(
          "Connection lost after the request was sent; it may have been carried out, so it was not sent again. The connection has been restored.",
        );
      }
      return this.sendReceive(build());
    }
  }

  private async instrumented<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    if (this.listenerCount("operation") === 0 || this.operation.getStore() === true) return fn();
    const started = performance.now();
    let error = false;
    try {
      return await this.operation.run(true, fn);
    } catch (e) {
      error = true;
      throw e;
    } finally {
      this.emitSafely("operation", operation, performance.now() - started, error);
    }
  }

  /** Run FN so that SIGNAL cancels it: see {@link RequestOptions}. */
  private cancellable<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal === undefined) return fn();
    return abortable(signal, () => this.signals.run(signal, fn));
  }

  private requireConnected(): void {
    if (!this.getConnected()) throw new S7ConnectionError("Not connected to PLC");
  }

  // ---- areas ----

  private mapArea(area: Area): S7Area {
    const mapped = AREA_MAP[area];
    if (mapped === undefined) throw new S7ProtocolError(`Unsupported area: ${area}`);
    return mapped;
  }

  private static itemWordLen(area: Area, wordLen?: WordLen): S7WordLen {
    if (wordLen !== undefined) return wordLen as number as S7WordLen;
    if (area === Area.TM) return S7WordLen.TIMER;
    if (area === Area.CT) return S7WordLen.COUNTER;
    return S7WordLen.BYTE;
  }

  private readChunkCount(wordLen: S7WordLen): number {
    const count = Math.floor(Math.min(this.pduLength - 18, 8191) / getSizeBytes(wordLen));
    if (this.pduLength < 24 || count < 1) throw new S7ProtocolError("Negotiated PDU cannot hold one read element");
    return wordLen === S7WordLen.BIT ? 1 : count;
  }

  private writeChunkBytes(wordLen: S7WordLen, size: number): number {
    const width = getSizeBytes(wordLen);
    if (size % width) throw new RangeError("Write data length must be a multiple of the element width");
    const chunk = Math.floor(Math.min(this.pduLength - 35, 8191) / width) * width;
    if (chunk < width) throw new S7ProtocolError("Negotiated PDU cannot hold one write element");
    return wordLen === S7WordLen.BIT ? 1 : chunk;
  }

  private static elementStep(wordLen: S7WordLen): number {
    return wordLen === S7WordLen.BIT || wordLen === S7WordLen.TIMER || wordLen === S7WordLen.COUNTER
      ? 1
      : getSizeBytes(wordLen);
  }

  /** Read SIZE elements of an area (bytes, or timer/counter words), split over as many requests as the PDU needs. */
  async readArea(
    area: Area,
    dbNumber: number,
    start: number,
    size: number,
    options: AreaOptions = {},
  ): Promise<Buffer> {
    return this.cancellable(options.signal, () => this.readElements(area, dbNumber, start, size, options.wordLen));
  }

  private async readElements(
    area: Area,
    dbNumber: number,
    start: number,
    size: number,
    wordLen?: WordLen,
  ): Promise<Buffer> {
    return this.instrumented("read_area", async () => {
      const started = Date.now();
      const s7Area = this.mapArea(area);
      const wl = Client.itemWordLen(area, wordLen);
      const maxChunk = this.readChunkCount(wl);
      checkAddressRange(start, wl, size);
      const count = (i: number) => Math.min(size - i * maxChunk, maxChunk);
      const parts: Buffer[] = [];
      await this.readAll(
        Math.max(1, Math.ceil(size / maxChunk)),
        (i) =>
          this.protocol.buildReadRequest(s7Area, dbNumber, start + i * maxChunk * Client.elementStep(wl), wl, count(i)),
        (i, response) => {
          parts[i] = this.protocol.extractReadData(response, wl, count(i));
        },
      );
      this.execTime = Date.now() - started;
      return Buffer.concat(parts);
    });
  }

  /** Write bytes (or timer/counter words) to an area, split over as many requests as the PDU needs. */
  async writeArea(
    area: Area,
    dbNumber: number,
    start: number,
    data: Uint8Array,
    options: AreaOptions = {},
  ): Promise<void> {
    return this.cancellable(options.signal, () => this.writeElements(area, dbNumber, start, data, options.wordLen));
  }

  private async writeElements(
    area: Area,
    dbNumber: number,
    start: number,
    data: Uint8Array,
    wordLen?: WordLen,
  ): Promise<void> {
    return this.instrumented("write_area", async () => {
      const started = Date.now();
      const s7Area = this.mapArea(area);
      const wl = Client.itemWordLen(area, wordLen);
      const maxChunk = this.writeChunkBytes(wl, data.length);
      const width = getSizeBytes(wl);
      checkAddressRange(start, wl, Math.floor(data.length / width));
      let offset = 0;
      do {
        const chunk = Buffer.from(data.subarray(offset, offset + maxChunk));
        const at = start + Math.floor(offset / width) * Client.elementStep(wl);
        const response = await this.sendReceiveWithReconnect(
          () => this.protocol.buildWriteRequest(s7Area, dbNumber, at, wl, chunk),
          { replaySafe: false },
        );
        this.protocol.checkWriteResponse(response);
        offset += chunk.length;
      } while (offset < data.length);
      this.execTime = Date.now() - started;
    });
  }

  async dbRead(dbNumber: number, start: number, size: number, options: RequestOptions = {}): Promise<Buffer> {
    return this.readArea(Area.DB, dbNumber, start, size, { signal: options.signal });
  }

  async dbWrite(dbNumber: number, start: number, data: Uint8Array, options: RequestOptions = {}): Promise<void> {
    await this.writeArea(Area.DB, dbNumber, start, data, { signal: options.signal });
  }

  /** The whole DB (its size from block info when SIZE is 0). */
  async dbGet(dbNumber: number, size = 0): Promise<Buffer> {
    if (size <= 0) {
      const info = await this.getBlockInfo(Block.DB, dbNumber);
      size = info.mc7Size > 0 ? info.mc7Size : 65536;
    }
    try {
      return await this.dbRead(dbNumber, 0, size);
    } catch (e) {
      if (e instanceof S7Error) {
        throw new S7Error(
          `db_get failed for DB${dbNumber} with auto-detected size ${size}. Some PLCs (e.g. S7-1200) report incorrect MC7Size in block info. Try passing the actual DB size explicitly.`,
          e.errorCode,
          { cause: e },
        );
      }
      throw e;
    }
  }

  /** Fill a DB with one byte value. */
  async dbFill(dbNumber: number, filler: number, size = 0): Promise<void> {
    if (size <= 0) {
      const info = await this.getBlockInfo(Block.DB, dbNumber);
      size = info.mc7Size > 0 ? info.mc7Size : 65536;
    }
    return this.dbWrite(dbNumber, 0, Buffer.alloc(size, filler));
  }

  abRead(start: number, size: number): Promise<Buffer> {
    return this.readArea(Area.PA, 0, start, size);
  }
  abWrite(start: number, data: Uint8Array): Promise<void> {
    return this.writeArea(Area.PA, 0, start, data);
  }
  ebRead(start: number, size: number): Promise<Buffer> {
    return this.readArea(Area.PE, 0, start, size);
  }
  ebWrite(start: number, data: Uint8Array): Promise<void> {
    return this.writeArea(Area.PE, 0, start, data);
  }
  mbRead(start: number, size: number): Promise<Buffer> {
    return this.readArea(Area.MK, 0, start, size);
  }
  mbWrite(start: number, data: Uint8Array): Promise<void> {
    return this.writeArea(Area.MK, 0, start, data);
  }
  tmRead(start: number, size: number): Promise<Buffer> {
    return this.readArea(Area.TM, 0, start, size);
  }
  /** Write timers from number START, two bytes each. */
  tmWrite(start: number, data: Uint8Array): Promise<void> {
    return this.writeArea(Area.TM, 0, start, data);
  }
  ctRead(start: number, size: number): Promise<Buffer> {
    return this.readArea(Area.CT, 0, start, size);
  }
  /** Write counters from number START, two bytes each. */
  ctWrite(start: number, data: Uint8Array): Promise<void> {
    return this.writeArea(Area.CT, 0, start, data);
  }

  // ---- typed DB access ----

  async dbReadBool(db: number, byteOffset: number, bitOffset: number): Promise<boolean> {
    g.checkBitIndex(bitOffset);
    return g.getBool(await this.dbRead(db, byteOffset, 1), 0, bitOffset);
  }
  async dbWriteBool(db: number, byteOffset: number, bitOffset: number, value: boolean): Promise<void> {
    g.checkBitIndex(bitOffset);
    const data = await this.dbRead(db, byteOffset, 1);
    s.setBool(data, 0, bitOffset, value);
    await this.dbWrite(db, byteOffset, data);
  }
  async dbReadByte(db: number, offset: number): Promise<number> {
    return (await this.dbRead(db, offset, 1))[0];
  }
  async dbWriteByte(db: number, offset: number, value: number): Promise<void> {
    await this.dbWrite(db, offset, s.setByte(Buffer.alloc(1), 0, value));
  }
  async dbReadInt(db: number, offset: number): Promise<number> {
    return g.getInt(await this.dbRead(db, offset, 2), 0);
  }
  async dbWriteInt(db: number, offset: number, value: number): Promise<void> {
    await this.dbWrite(db, offset, s.setInt(Buffer.alloc(2), 0, value));
  }
  async dbReadUint(db: number, offset: number): Promise<number> {
    return g.getUint(await this.dbRead(db, offset, 2), 0);
  }
  async dbWriteUint(db: number, offset: number, value: number): Promise<void> {
    await this.dbWrite(db, offset, s.setUint(Buffer.alloc(2), 0, value));
  }
  async dbReadWord(db: number, offset: number): Promise<number> {
    return g.getWord(await this.dbRead(db, offset, 2), 0);
  }
  async dbWriteWord(db: number, offset: number, value: number): Promise<void> {
    await this.dbWrite(db, offset, s.setWord(Buffer.alloc(2), 0, value));
  }
  async dbReadDint(db: number, offset: number): Promise<number> {
    return g.getDint(await this.dbRead(db, offset, 4), 0);
  }
  async dbWriteDint(db: number, offset: number, value: number): Promise<void> {
    await this.dbWrite(db, offset, s.setDint(Buffer.alloc(4), 0, value));
  }
  async dbReadUdint(db: number, offset: number): Promise<number> {
    return g.getUdint(await this.dbRead(db, offset, 4), 0);
  }
  async dbWriteUdint(db: number, offset: number, value: number): Promise<void> {
    await this.dbWrite(db, offset, s.setUdint(Buffer.alloc(4), 0, value));
  }
  async dbReadDword(db: number, offset: number): Promise<number> {
    return g.getDword(await this.dbRead(db, offset, 4), 0);
  }
  async dbWriteDword(db: number, offset: number, value: number): Promise<void> {
    await this.dbWrite(db, offset, s.setDword(Buffer.alloc(4), 0, value));
  }
  async dbReadReal(db: number, offset: number): Promise<number> {
    return g.getReal(await this.dbRead(db, offset, 4), 0);
  }
  async dbWriteReal(db: number, offset: number, value: number): Promise<void> {
    await this.dbWrite(db, offset, s.setReal(Buffer.alloc(4), 0, value));
  }
  async dbReadLreal(db: number, offset: number): Promise<number> {
    return g.getLreal(await this.dbRead(db, offset, 8), 0);
  }
  async dbWriteLreal(db: number, offset: number, value: number): Promise<void> {
    await this.dbWrite(db, offset, s.setLreal(Buffer.alloc(8), 0, value));
  }
  async dbReadString(db: number, offset: number): Promise<string> {
    const head = await this.dbRead(db, offset, 2);
    return g.getString(await this.dbRead(db, offset, 2 + head[0]), 0);
  }
  async dbWriteString(db: number, offset: number, value: string, maxLength = 254): Promise<void> {
    await this.dbWrite(db, offset, s.setString(Buffer.alloc(2 + maxLength), 0, value, maxLength));
  }
  async dbReadWstring(db: number, offset: number): Promise<string> {
    const head = await this.dbRead(db, offset, 4);
    return g.getWstring(await this.dbRead(db, offset, 4 + head.readUInt16BE(0) * 2), 0);
  }
  async dbWriteWstring(db: number, offset: number, value: string, maxLength = 254): Promise<void> {
    await this.dbWrite(db, offset, s.setWstring(Buffer.alloc(4 + maxLength * 2), 0, value, maxLength));
  }

  /** Read COUNT values of FORMAT ('f' REAL, 'd' LREAL, 'h'/'H' INT/UINT, 'i'/'I' DINT/UDINT, 'b'/'B'), big-endian. */
  async dbReadArray(
    db: number,
    start: number,
    count: number,
    format: "f" | "d" | "h" | "H" | "i" | "I" | "b" | "B" = "f",
  ): Promise<number[]> {
    const size = { f: 4, d: 8, h: 2, H: 2, i: 4, I: 4, b: 1, B: 1 }[format];
    const data = await this.dbRead(db, start, size * count);
    return Array.from({ length: count }, (_, i) => readFormat(data, i * size, format));
  }

  async dbWriteArray(
    db: number,
    start: number,
    values: number[],
    format: "f" | "d" | "h" | "H" | "i" | "I" | "b" | "B" = "f",
  ): Promise<void> {
    const size = { f: 4, d: 8, h: 2, H: 2, i: 4, I: 4, b: 1, B: 1 }[format];
    const data = Buffer.alloc(size * values.length);
    values.forEach((v, i) => writeFormat(data, i * size, format, v));
    return this.dbWrite(db, start, data);
  }

  // ---- tags ----

  private static resolveTag(tag: Tag | string): Tag {
    const t = typeof tag === "string" ? Tag.fromString(tag) : tag;
    if (t.isSymbolic) throw new Error("Symbolic (LID-based) tag access is not supported by the classic S7 client.");
    return t;
  }

  /** Read a tag such as `DB1:10:INT` or `DB1,REAL4`. */
  async readTag(tag: Tag | string, options: TagOptions = {}): Promise<TagValue> {
    const t = Client.resolveTag(tag);
    const data = await this.readArea(t.area, t.dbNumber, t.byteOffset, t.size, { signal: options.signal });
    return decodeTag(t, data, options.encoding ?? "latin-1");
  }

  /** Write a tag; a BOOL keeps the other bits of its bytes. */
  async writeTag(tag: Tag | string, value: TagValue, options: TagOptions = {}): Promise<void> {
    const { signal, encoding = "latin-1" } = options;
    const t = Client.resolveTag(tag);
    const size = t.size;
    const buf = Buffer.alloc(size);
    if (t.datatype.toUpperCase() === "BOOL")
      (await this.readArea(t.area, t.dbNumber, t.byteOffset, size, { signal })).copy(buf, 0, 0, size);
    encodeTag(t, buf, value, encoding);
    return this.writeArea(t.area, t.dbNumber, t.byteOffset, buf, { signal });
  }

  /** Read several tags with as few requests as the optimizer can plan. */
  async readTags(tags: Array<Tag | string>, options: TagOptions = {}): Promise<TagValue[]> {
    const resolved = tags.map(Client.resolveTag);
    const data = await this.readMultiVars(
      resolved.map((t) => ({ area: t.area, dbNumber: t.dbNumber, start: t.byteOffset, size: t.size })),
      { signal: options.signal },
    );
    return resolved.map((t, i) => decodeTag(t, data[i], options.encoding ?? "latin-1"));
  }

  // ---- multi-variable ----

  /**
   * Read several items. Byte-addressed items are merged and packed into multi-item requests by the
   * optimizer (when `useOptimizer` is set); timers and counters are read one by one. The results are in the order of
   * ITEMS.
   */
  async readMultiVars(items: ReadVarItem[], options: RequestOptions = {}): Promise<Buffer[]> {
    return this.cancellable(options.signal, () => this.readItems(items));
  }

  private async readItems(items: ReadVarItem[]): Promise<Buffer[]> {
    return this.instrumented("read_multi_vars", async () => {
      if (items.length === 0) return [];
      const byteIndices = items
        .map((d, i) => [d, i] as const)
        .filter(([d]) => d.area !== Area.CT && d.area !== Area.TM)
        .map(([, i]) => i);
      const optimized = byteIndices.length > 1 && this.useOptimizer;
      const byteSet = new Set(optimized ? byteIndices : []);
      items.forEach((d, i) =>
        checkAddressRange(d.start, Client.itemWordLen(d.area, byteSet.has(i) ? WordLen.Byte : undefined), d.size),
      );
      if (!optimized) {
        const out: Buffer[] = [];
        for (const d of items) out.push(await this.readArea(d.area, d.dbNumber ?? 0, d.start, d.size));
        return out;
      }
      const byteResults = await this.readMultiVarsOptimized(byteIndices.map((i) => items[i]));
      const out: Buffer[] = [];
      let next = 0;
      for (let i = 0; i < items.length; i++) {
        const d = items[i];
        out.push(byteSet.has(i) ? byteResults[next++] : await this.readArea(d.area, d.dbNumber ?? 0, d.start, d.size));
      }
      return out;
    });
  }

  private async readMultiVarsOptimized(items: ReadVarItem[]): Promise<Buffer[]> {
    const readItems: ReadItem[] = items.map((d, index) => ({
      area: d.area,
      dbNumber: d.dbNumber ?? 0,
      byteOffset: d.start,
      bitOffset: 0,
      byteLength: d.size,
      index,
    }));
    const key = JSON.stringify(readItems.map((r) => [r.area, r.dbNumber, r.byteOffset, r.byteLength]));
    let packets: ReadPacket[];
    if (this.optPlan?.key === key) packets = this.optPlan.packets;
    else {
      const blocks = mergeItems(sortItems(readItems), this.multiReadMaxGap, Math.max(1, this.pduLength - 18));
      packets = packetize(blocks, this.pduLength, MAX_ITEMS_PER_PDU);
      this.optPlan = { key, packets };
    }
    const working: ReadPacket[] = packets.map((p) => ({
      blocks: p.blocks.map((b) => ({ ...b, items: [...b.items], buffer: undefined })),
    }));
    const whole: ReadPacket[] = [];
    for (const packet of working) {
      const b = packet.blocks[0];
      // Nothing to read, or more than one reply holds: a read of its own.
      if (packet.blocks.length === 1 && (b.byteLength === 0 || b.byteLength > this.readChunkCount(S7WordLen.BYTE))) {
        b.buffer = await this.readArea(
          AREA_MAP[b.area] !== undefined ? (b.area as Area) : Area.DB,
          b.dbNumber,
          b.startOffset,
          b.byteLength,
        );
      } else whole.push(packet);
    }
    await this.readAll(
      whole.length,
      (i) =>
        this.protocol.buildMultiReadRequest(
          whole[i].blocks.map((b) => [b.area, b.dbNumber, b.startOffset, b.byteLength] as const),
        ),
      (i, response) =>
        this.protocol
          .extractMultiReadData(response, whole[i].blocks.length)
          .forEach((buf, k) => (whole[i].blocks[k].buffer = buf)),
    );
    return extractResults(working, items.length);
  }

  /**
   * Send COUNT read requests, as many in flight at once as the PLC granted, and hand each response to HANDLE, which may
   * see them out of order. When the connection is lost and auto-reconnect is on, they are read again one at a time.
   */
  private async readAll(
    count: number,
    build: (i: number) => Buffer,
    handle: (i: number, response: S7Response) => void,
  ): Promise<void> {
    const window = Math.min(this.maxParallel, this.grantedParallel);
    if (window > 1 && count > 1) {
      const generation = this.generation;
      try {
        await this.lock.run(() => this.readParallel(count, window, build, handle));
        return;
      } catch (e) {
        if (!(e instanceof S7ConnectionError) || !this.options.autoReconnect || generation !== this.generation) throw e;
        await this.doReconnect();
      }
    }
    for (let i = 0; i < count; i++) handle(i, await this.sendReceiveWithReconnect(() => build(i)));
  }

  /**
   * Keep up to WINDOW requests in flight. After a refusal nothing more is sent, but every reply still on its way is read,
   * so that none is left for the next request; the refusal of the earliest request is thrown.
   */
  private async readParallel(
    count: number,
    window: number,
    build: (i: number) => Buffer,
    handle: (i: number, response: S7Response) => void,
  ): Promise<void> {
    const conn = this.getConnection();
    const pending = new Map<number, number>();
    let next = 0;
    let unexpected = 0;
    let failure: { index: number; error: unknown } | undefined;
    const signal = this.signals.getStore();
    for (;;) {
      if (signal?.aborted && next < count) failure ??= { index: next, error: signal.reason };
      const burst: Buffer[] = [];
      while (failure === undefined && next < count && pending.size < window) {
        const pdu = build(next);
        pending.set(pdu.readUInt16BE(4), next++);
        burst.push(pdu);
      }
      if (burst.length > 0) await this.sendAll(conn, burst);
      if (pending.size === 0) break;
      const pdu = await this.receive(conn);
      const reference = pdu.length >= 6 ? pdu.readUInt16BE(4) : -1;
      const index = pending.get(reference);
      if (index === undefined) {
        if (++unexpected > 3) {
          conn.fail();
          throw new S7ConnectionError("The PLC keeps answering requests that were not sent");
        }
        continue;
      }
      unexpected = 0;
      pending.delete(reference);
      try {
        handle(index, this.protocol.parseResponse(pdu));
      } catch (error) {
        if (failure === undefined || index < failure.index) failure = { index, error };
      }
    }
    if (failure !== undefined) throw failure.error;
  }

  /** Write several items (at most MAX_VARS), checking every range before the first request. */
  async writeMultiVars(items: WriteVarItem[], options: RequestOptions = {}): Promise<void> {
    return this.cancellable(options.signal, () => this.writeItems(items));
  }

  private async writeItems(items: WriteVarItem[]): Promise<void> {
    return this.instrumented("write_multi_vars", async () => {
      if (items.length > Client.MAX_VARS)
        throw new RangeError(`Too many items: ${items.length} exceeds MAX_VARS (${Client.MAX_VARS})`);
      for (const d of items) {
        const wl = Client.itemWordLen(d.area);
        checkAddressRange(d.start, wl, Math.ceil(d.data.length / getSizeBytes(wl)));
      }
      for (const d of items) await this.writeArea(d.area, d.dbNumber ?? 0, d.start, d.data);
    });
  }

  // ---- blocks ----

  private checkReturnCode(response: S7Response, what: string): void {
    const rc = response.data?.returnCode ?? 0xff;
    if (rc !== 0xff)
      throw new S7ProtocolError(
        `${what} failed: ${getReturnCodeDescription(rc)} (0x${rc.toString(16).padStart(2, "0")})`,
        rc,
      );
  }

  /** How many blocks of each type the CPU holds. */
  async listBlocks(): Promise<BlocksList> {
    this.requireConnected();
    const response = await this.sendReceive(this.protocol.buildListBlocksRequest());
    this.protocol.checkUserdataResponse(response, S7UserDataGroup.BLOCK_INFO, S7UserDataSubfunction.LIST_ALL);
    this.checkReturnCode(response, "List blocks");
    return this.protocol.parseListBlocksResponse(response);
  }

  /** Follow a fragmented USER_DATA answer: the data of every fragment after the first. */
  private async followups(
    first: S7Response,
    group: number,
    subfunction: number,
    fragmentData: (r: S7Response) => Buffer,
  ): Promise<Buffer[]> {
    const out: Buffer[] = [];
    let params = first.parameters;
    const reference = params?.dataUnitReference;
    for (let i = 0; (params?.lastDataUnit ?? 0) !== 0; i++) {
      if (i >= MAX_FOLLOWUPS) throw new S7ProtocolError(`The answer has more than ${MAX_FOLLOWUPS} fragments`);
      const response = await this.sendReceive(
        this.protocol.buildUserdataFollowupRequest(
          params?.group ?? group,
          params?.subfunction ?? subfunction,
          params?.sequenceNumber ?? 0,
        ),
      );
      this.protocol.checkUserdataResponse(response, group, subfunction);
      this.checkReturnCode(response, "Reading the next fragment");
      out.push(fragmentData(response));
      params = response.parameters;
      S7Protocol.checkDataUnitReference(params, reference);
    }
    return out;
  }

  /** The numbers of the blocks of one type, at most MAX_COUNT. */
  async listBlocksOfType(blockType: Block, maxCount: number): Promise<number[]> {
    this.requireConnected();
    const sub = S7UserDataSubfunction.LIST_BLOCKS_OF_TYPE;
    const response = await this.sendReceive(
      this.protocol.buildListBlocksOfTypeRequest(BLOCK_TYPE_CODES[blockType] ?? 0x41),
    );
    this.protocol.checkUserdataResponse(response, S7UserDataGroup.BLOCK_INFO, sub);
    this.checkReturnCode(response, "List blocks of type");
    const parts = [
      response.data?.data ?? Buffer.alloc(0),
      ...(await this.followups(response, S7UserDataGroup.BLOCK_INFO, sub, (r) => r.data?.data ?? Buffer.alloc(0))),
    ];
    const combined: S7Response = {
      sequence: 0,
      paramLength: 0,
      dataLength: 0,
      parameters: null,
      errorCode: 0,
      data: { data: Buffer.concat(parts) },
    };
    return this.protocol.parseListBlocksOfTypeResponse(combined).slice(0, maxCount);
  }

  /** Block information (sizes, dates, author, family, name). */
  async getBlockInfo(blockType: Block, blockNumber: number): Promise<BlockInfo> {
    this.requireConnected();
    const response = await this.sendReceive(
      this.protocol.buildGetBlockInfoRequest(BLOCK_TYPE_CODES[blockType] ?? 0x41, blockNumber),
    );
    this.protocol.checkUserdataResponse(response, S7UserDataGroup.BLOCK_INFO, S7UserDataSubfunction.BLOCK_INFO);
    this.checkReturnCode(response, "Get block info");
    return this.protocol.parseGetBlockInfoResponse(response);
  }

  /**
   * The block info of a whole block as `fullUpload` returns it, without a PLC (native Snap7's
   * `Cli_GetPgBlockInfo`; `pgBlockInfo` without a client). Throws S7ProtocolError for bytes that are
   * not a whole block.
   */
  getPgBlockInfo(data: Uint8Array): BlockInfo {
    return pgBlockInfo(data);
  }

  private async uploadBlock(typeCode: number, blockNum: number, includeBlockHeader: boolean): Promise<Buffer> {
    this.requireConnected();
    const start = await this.sendReceive(this.protocol.buildStartUploadRequest(typeCode, blockNum));
    const { uploadId: uploadId } = this.protocol.parseStartUploadResponse(start);
    const parts: Buffer[] = [];
    for (let i = 0; ; i++) {
      if (i >= 1000) throw new S7ProtocolError("Upload response exceeded fragment limit");
      const response = await this.sendReceive(this.protocol.buildUploadRequest(uploadId));
      const [fragment, isLast] = this.protocol.parseUploadFragment(response, {
        firstFragment: i === 0,
        includeBlockHeader,
      });
      parts.push(fragment);
      if (isLast) break;
    }
    this.protocol.checkEndUploadResponse(await this.sendReceive(this.protocol.buildEndUploadRequest(uploadId)));
    return Buffer.concat(parts);
  }

  /** Upload a DB's MC7 code: as many bytes after the block header as it declares, as python-snap7's `upload`. */
  async upload(blockNum: number): Promise<Buffer> {
    return this.instrumented("upload", async () => mc7Code(await this.uploadBlock(0x41, blockNum, true)));
  }

  /** Upload a whole block, header included. */
  async fullUpload(blockType: Block, blockNum: number): Promise<Buffer> {
    return this.uploadBlock(BLOCK_TYPE_CODES[blockType] ?? 0x41, blockNum, true);
  }

  /**
   * Download DATA into a DB. The PLC drives the transfer: it asks for each fragment with a job of its own.
   * BLOCK_NUM defaults to the number in the block header (bytes 6..7).
   */
  async download(data: Uint8Array, blockNum = -1): Promise<void> {
    return this.instrumented("download", async () => {
      this.requireConnected();
      if (blockNum === -1) blockNum = data.length >= 8 ? (data[6] << 8) | data[7] : 1;
      const request = this.protocol.buildDownloadRequest(0x41, blockNum, data);
      await this.lock.run(async () => {
        const conn = this.getConnection();
        await this.sendData(conn, request);
        const ack = this.protocol.parseResponse(await conn.receiveData());
        if (
          ack.sequence !== request.readUInt16BE(4) ||
          ack.rawParameters === undefined ||
          Buffer.compare(ack.rawParameters, Buffer.from([0x1a])) !== 0
        ) {
          throw new S7ProtocolError("Invalid request-download acknowledgement");
        }
        try {
          let offset = 0;
          const maxSlice = this.pduLength - 18;
          if (maxSlice <= 0) throw new S7ProtocolError("Negotiated PDU is too small for download");
          for (let i = 0; ; i++) {
            if (i >= 1000) throw new S7ProtocolError("Download exceeded fragment limit");
            const sequence = S7Protocol.parseDownloadServiceRequest(await conn.receiveData(), 0x1b, blockNum);
            const fragment = data.subarray(offset, offset + maxSlice);
            offset += fragment.length;
            const isLast = offset === data.length;
            await this.sendData(conn, S7Protocol.buildDownloadFragmentResponse(sequence, isLast, fragment));
            if (isLast) break;
          }
          const sequence = S7Protocol.parseDownloadServiceRequest(await conn.receiveData(), 0x1c, blockNum);
          await this.sendData(conn, S7Protocol.buildDownloadEndedResponse(sequence));
        } catch (e) {
          await conn.disconnect();
          this.connected = false;
          throw e;
        }
      });
    });
  }

  /** Delete a block. */
  async delete(blockType: Block, blockNum: number): Promise<void> {
    this.requireConnected();
    const response = await this.sendReceive(
      this.protocol.buildDeleteBlockRequest(BLOCK_TYPE_CODES[blockType] ?? 0x41, blockNum),
    );
    this.protocol.checkControlResponse(response);
  }

  // ---- CPU control ----

  async plcStop(): Promise<void> {
    this.protocol.checkControlResponse(await this.sendReceive(this.protocol.buildPlcControlRequest("stop")));
  }

  async plcHotStart(): Promise<void> {
    this.protocol.checkControlResponse(await this.sendReceive(this.protocol.buildPlcControlRequest("hot_start")));
  }

  async plcColdStart(): Promise<void> {
    this.protocol.checkControlResponse(await this.sendReceive(this.protocol.buildPlcControlRequest("cold_start")));
  }

  /** Compress the CPU's memory, waiting at most TIMEOUT milliseconds (default: the receive timeout) for the CPU. */
  async compress(timeout?: number): Promise<void> {
    this.requireConnected();
    await this.slowControl(this.protocol.buildCompressRequest(), timeout);
  }

  /** Copy RAM to ROM, waiting at most TIMEOUT milliseconds (default: the receive timeout) for the CPU. */
  async copyRamToRom(timeout?: number): Promise<void> {
    this.requireConnected();
    await this.slowControl(this.protocol.buildCopyRamToRomRequest(), timeout);
  }

  /** A control request that may take longer than other requests. */
  private async slowControl(request: Buffer, timeout = this.receiveTimeout()): Promise<void> {
    if (!(timeout > 0)) throw new RangeError(`The timeout must be positive, got ${timeout}`);
    const response = await this.lock.run(async () => {
      const conn = this.getConnection();
      await this.sendData(conn, request);
      conn.setReceiveTimeout(timeout);
      try {
        return await this.receiveReply(conn, request);
      } finally {
        conn.setReceiveTimeout(this.receiveTimeout());
      }
    });
    this.protocol.checkControlResponse(response);
  }

  // ---- clock ----

  async getPlcDatetime(): Promise<PlcDateTime> {
    this.requireConnected();
    const response = await this.sendReceive(this.protocol.buildGetClockRequest());
    this.protocol.checkUserdataResponse(response, S7UserDataGroup.TIME, S7UserDataSubfunction.GET_CLOCK);
    return this.protocol.parseGetClockResponse(response);
  }

  /** Set the CPU clock (a Date is sent in local time, as python-snap7 sends a naive datetime). */
  async setPlcDatetime(dt: Date | PlcDateTime): Promise<void> {
    this.requireConnected();
    const response = await this.sendReceive(this.protocol.buildSetClockRequest(dt));
    this.protocol.checkUserdataResponse(response, S7UserDataGroup.TIME, S7UserDataSubfunction.SET_CLOCK, {
      acceptNullAck: true,
    });
  }

  async setPlcSystemDatetime(): Promise<void> {
    return this.setPlcDatetime(new Date());
  }

  // ---- SZL ----

  /** Read an SZL partial list, following fragments. */
  async readSzl(szlId: number, index = 0, options: RequestOptions = {}): Promise<S7SZL> {
    this.requireConnected();
    return this.cancellable(options.signal, () => this.readPartialList(szlId, index));
  }

  private async readPartialList(szlId: number, index: number): Promise<S7SZL> {
    const response = await this.sendReceive(this.protocol.buildReadSzlRequest(szlId, index));
    this.protocol.checkUserdataResponse(response, S7UserDataGroup.SZL, S7UserDataSubfunction.READ_SZL);
    this.checkReturnCode(response, "Read SZL");
    const first = this.protocol.parseReadSzlResponse(response);
    const rest = await this.followups(
      response,
      S7UserDataGroup.SZL,
      S7UserDataSubfunction.READ_SZL,
      (r) => this.protocol.parseReadSzlResponse(r, false).data,
    );
    const data = Buffer.concat([first.data, ...rest]);
    return { lengthDr: data.length, nDr: 1, data };
  }

  /** The SZL ids the CPU offers (SZL 0x0000), two bytes each, without the SZL header, as python-snap7. */
  async readSzlList(): Promise<Buffer> {
    return szlListIds((await this.readSzl(0, 0)).data);
  }

  async getCpuInfo(): Promise<S7CpuInfo> {
    this.requireConnected();
    return parseCpuInfoSzl((await this.readSzl(0x001c, 0)).data);
  }

  /** The CPU state (SZL 0x0424). */
  async getCpuState(): Promise<CpuState> {
    return parseCpuStateSzl((await this.readSzl(0x0424, 0)).data);
  }

  async getCpInfo(): Promise<S7CpInfo> {
    this.requireConnected();
    return parseCpInfoSzl((await this.readSzl(0x0131, 1)).data);
  }

  async getOrderCode(): Promise<S7OrderCode> {
    this.requireConnected();
    return parseOrderCodeSzl((await this.readSzl(0x0011, 0)).data);
  }

  async getProtection(): Promise<S7Protection> {
    this.requireConnected();
    return parseProtectionSzl((await this.readSzl(0x0232, 4)).data);
  }

  /** The diagnostic buffer (SZL 0x00A0), newest first. */
  async readDiagnosticBuffer(): Promise<DiagnosticEntry[]> {
    return parseDiagnosticBuffer(diagnosticBufferRecords((await this.readSzl(0x00a0, 0)).data));
  }

  // ---- force ----

  private static checkForce(area: Area, bit: number, what: string): void {
    if (area !== Area.PE && area !== Area.PA)
      throw new RangeError(`${what} is only supported for PE (inputs) and PA (outputs), got ${area}`);
    if (!Number.isInteger(bit) || bit < 0 || bit > 7) throw new RangeError(`Bit must be 0-7, got ${bit}`);
  }

  /** Set or clear one input or output bit (a read-modify-write, as python-snap7 does it). */
  async forceBit(area: Area, byteOffset: number, bit: number, value: boolean): Promise<void> {
    Client.checkForce(area, bit, "Force");
    const current = await this.readArea(area, 0, byteOffset, 1);
    current[0] = value ? current[0] | (1 << bit) : current[0] & ~(1 << bit);
    await this.writeArea(area, 0, byteOffset, current);
  }

  async cancelForce(area: Area, byteOffset: number, bit: number): Promise<void> {
    Client.checkForce(area, bit, "Cancel force");
    const current = await this.readArea(area, 0, byteOffset, 1);
    current[0] &= ~(1 << bit);
    await this.writeArea(area, 0, byteOffset, current);
  }

  /**
   * Which process image partitions are assigned to which OBs: SZL 0x0025, or SZL 0x0225 for one OB
   * (`read_process_image_partitions`). S7-300/S7-400 CPUs answer it; S7-1200/S7-1500 CPUs refuse it.
   */
  async readProcessImagePartitions(ob?: number): Promise<ProcessImagePartition[]> {
    if (ob !== undefined && !(Number.isInteger(ob) && ob >= 0 && ob <= 0xffff)) {
      throw new RangeError(`OB number ${ob} is out of range`);
    }
    const szl = ob === undefined ? await this.readSzl(0x0025, 0) : await this.readSzl(0x0225, ob);
    return processImagePartitions(szl.data);
  }

  // ---- security ----

  async setSessionPassword(password: string): Promise<void> {
    this.requireConnected();
    const response = await this.sendReceive(
      this.protocol.buildSetSessionPasswordRequest(S7Protocol.encodePassword(password)),
    );
    this.protocol.checkUserdataResponse(
      response,
      S7UserDataGroup.SECURITY,
      S7UserDataSubfunction.SET_SESSION_PASSWORD,
      { acceptNullAck: true },
    );
  }

  async clearSessionPassword(): Promise<void> {
    this.requireConnected();
    const response = await this.sendReceive(this.protocol.buildClearSessionPasswordRequest());
    this.protocol.checkUserdataResponse(
      response,
      S7UserDataGroup.SECURITY,
      S7UserDataSubfunction.CLEAR_SESSION_PASSWORD,
      { acceptNullAck: true },
    );
  }

  /** Send a raw S7 PDU and return the raw reply PDU. */
  async isoExchangeBuffer(data: Uint8Array): Promise<Buffer> {
    return this.lock.run(async () => {
      const conn = this.getConnection();
      await this.sendData(conn, data);
      return this.receive(conn);
    });
  }
}

function readFormat(b: Buffer, at: number, format: string): number {
  switch (format) {
    case "f":
      return b.readFloatBE(at);
    case "d":
      return b.readDoubleBE(at);
    case "h":
      return b.readInt16BE(at);
    case "H":
      return b.readUInt16BE(at);
    case "i":
      return b.readInt32BE(at);
    case "I":
      return b.readUInt32BE(at);
    case "b":
      return b.readInt8(at);
    default:
      return b.readUInt8(at);
  }
}

function writeFormat(b: Buffer, at: number, format: string, v: number): void {
  switch (format) {
    case "f":
      b.writeFloatBE(v, at);
      return;
    case "d":
      b.writeDoubleBE(v, at);
      return;
    case "h":
      b.writeInt16BE(v, at);
      return;
    case "H":
      b.writeUInt16BE(v, at);
      return;
    case "i":
      b.writeInt32BE(v, at);
      return;
    case "I":
      b.writeUInt32BE(v, at);
      return;
    case "b":
      b.writeInt8(v, at);
      return;
    default:
      b.writeUInt8(v, at);
  }
}

/**
 * The block info of a whole block, without a PLC (native Snap7's `Cli_GetPgBlockInfo`): the 36-byte
 * compact header, whose load size must equal the block's length, the MC7 code and the 56-byte footer
 * with the author, family and name (8 bytes each). `blkType` and `subBlkType` are both the header's
 * sub-block type (0x0A for a DB), as Snap7 reports it; `checksum` and `version` are 0, as Snap7 leaves
 * them; the dates are the header's raw six bytes.
 */
export function pgBlockInfo(data: Uint8Array): BlockInfo {
  const b = Buffer.from(data);
  if (b.length < 36) throw new S7ProtocolError(`A block has a 36-byte header: ${b.length} bytes`);
  const load = b.readUInt32BE(8);
  if (load !== b.length) throw new S7ProtocolError(`Block header gives a load size of ${load} for ${b.length} bytes`);
  const mc7 = b.readUInt16BE(34);
  if (36 + mc7 + 56 > b.length) throw new S7ProtocolError(`MC7 code of ${mc7} bytes leaves no room for the footer`);
  const footer = b.length - 56;
  return {
    blkType: b[5],
    subBlkType: b[5],
    blkNumber: b.readUInt16BE(6),
    blkLang: b[4],
    blkFlags: b[3],
    mc7Size: mc7,
    loadSize: load,
    localData: b.readUInt16BE(32),
    sbbLength: b.readUInt16BE(28),
    checksum: 0,
    version: 0,
    codeDate: Buffer.from(b.subarray(16, 22)),
    intfDate: Buffer.from(b.subarray(22, 28)),
    author: Buffer.from(b.subarray(footer + 20, footer + 28)),
    family: Buffer.from(b.subarray(footer + 28, footer + 36)),
    header: Buffer.from(b.subarray(footer + 36, footer + 44)),
  };
}
