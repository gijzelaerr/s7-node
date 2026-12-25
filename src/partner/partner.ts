/**
 * A peer-to-peer partner, as python-snap7's `snap7.partner.Partner`: BSEND/BRCV and USEND/URCV between two
 * S7 stations. An active partner opens the connection; a passive partner waits for it. The frames are
 * those of frames.ts; the received frames are read as leniently as python-snap7 reads them.
 */

import { EventEmitter } from "node:events";
import * as net from "node:net";
import { ISOTCPConnection, SocketReader } from "../connection.js";
import { S7ConnectionError, S7Error } from "../errors.js";
import { S7Protocol } from "../protocol.js";
import { Parameter } from "../types.js";
import { bsendChunks, encodeAck, encodeBsend, encodeUsend, nextSequence } from "./frames.js";

export enum PartnerStatus {
  STOPPED = 0,
  RUNNING = 1,
  CONNECTED = 2,
}

/** One received partner PDU, as `_parse_partner_data_pdu` returns it. */
interface ParsedData {
  items: Buffer[];
  rId: number;
  pduRef: number;
  sequence: number;
  last: number;
  blockLength: number;
  /** 0 for BSEND, 1 to 4 for USEND with that many blocks. */
  frameType: number;
}

/** The result of one reception: up to four blocks, the R-ID and the block count (0 for BSEND). */
interface Received {
  items: (Buffer | undefined)[];
  rId: number;
  count: number;
  bytes: number;
}

const u16 = (b: Uint8Array, i: number): number => b[i] * 256 + b[i + 1];
const u32 = (b: Uint8Array, i: number): number => u16(b, i) * 65536 + u16(b, i + 2);

/** `_parse_partner_data_pdu`. */
export function parsePartnerData(pdu: Uint8Array): ParsedData {
  if (pdu.length < 6) throw new S7Error("Invalid partner PDU: too short");
  if (pdu[0] !== 0x32) throw new S7Error(`Invalid protocol ID: 0x${pdu[0].toString(16)}`);
  if (pdu[1] !== 0x07) throw new S7Error(`Unexpected PDU type in partner data: 0x${pdu[1].toString(16)}`);
  if (pdu.length < 10) throw new S7Error("USERDATA partner PDU too short");
  const pduRef = u16(pdu, 4);
  const paramLen = u16(pdu, 6);
  const dataLen = u16(pdu, 8);
  if (pdu.length < 10 + paramLen + dataLen) throw new S7Error("USERDATA partner PDU too short");
  const param = pdu.subarray(10, 10 + paramLen);
  const data = pdu.subarray(10 + paramLen, 10 + paramLen + dataLen);
  if (param.length < 5) throw new S7Error("USERDATA bsend parameter block too short");
  const [func, items, varSpec, addrLen, syntax] = param;
  if (func === 0x00 && items === 1 && varSpec === 0x12 && addrLen === 8 && syntax === 0x12 && dataLen >= 13) {
    if (param.length < 12) throw new S7Error("USERDATA bsend parameter block too short");
    if (data.length < 12) throw new S7Error("USERDATA bsend data block too short");
    const group = param[5];
    const sub = param[6];
    const sequence = param[7];
    const last = param[9];
    const error = u16(param, 10);
    const dVarSpec = data[4];
    const dVarLen = data[5];
    const dSyntax = data[6];
    const rId = u32(data, 8);
    if (group !== 0x46 || sub !== 0x01 || error !== 0 || dVarSpec !== 0x12 || dVarLen !== 0x06 || dSyntax !== 0x13) {
      throw new S7Error("Unsupported PDU function group, subfunction or b_send parameter");
    }
    if (sequence === 0) {
      if (data.length < 14) throw new S7Error("USERDATA bsend data block too short");
      return {
        items: [Buffer.from(data.subarray(14))],
        rId,
        pduRef,
        sequence,
        last,
        blockLength: u16(data, 12),
        frameType: 0,
      };
    }
    return { items: [Buffer.from(data.subarray(12))], rId, pduRef, sequence, last, blockLength: 0, frameType: 0 };
  }
  if (func === 0x00 && varSpec === 0x12 && syntax === 0x13 && dataLen >= 6) {
    if (param.length < 10) throw new S7Error("USERDATA usend parameter block too short");
    if (data.length < 6) throw new S7Error("USERDATA usend data block too short");
    const rId = u32(param, 6);
    const count = u16(data, 2);
    if (count < 1 || count > 4) throw new S7Error("Invalid number of u_send data blocks");
    const out: Buffer[] = [];
    let at = 4;
    for (let n = 1; n <= count; n++) {
      if (data.length < at + 4) throw new S7Error("USERDATA usend data block too short");
      const ts = data[at + 1];
      const len = u16(data, at + 2);
      let bytes = ts === 3 || ts === 4 ? Math.floor(len / 8) : len;
      if (data.length < at + 4 + bytes) throw new S7Error("USERDATA usend data block too short");
      out.push(Buffer.from(data.subarray(at + 4, at + 4 + bytes)));
      if (bytes % 2 !== 0) bytes += 1;
      at += 4 + bytes;
    }
    return { items: out, rId, pduRef, sequence: 0, last: 0, blockLength: 0, frameType: count };
  }
  throw new S7Error("Unknown USERDATA-Type");
}

/** `_parse_partner_ack`: the PDU reference and sequence number, or [-1, -1] for another USERDATA PDU. */
export function parsePartnerAck(pdu: Uint8Array): [number, number] {
  if (pdu.length < 6) throw new S7Error("Invalid partner ACK: too short");
  if (pdu[0] !== 0x32) throw new S7Error(`Invalid protocol ID in ACK: 0x${pdu[0].toString(16)}`);
  if (pdu[1] !== 0x07) throw new S7Error(`Expected partner ACK (USERDATA), got 0x${pdu[1].toString(16)}`);
  let pduRef = 0;
  let sequence = 0;
  if (pdu.length >= 10) {
    pduRef = u16(pdu, 4);
    const param = pdu.subarray(10, 10 + u16(pdu, 6));
    if (param.length >= 12 && param[3] >= 8) {
      if (param[5] !== 0x86) return [-1, -1];
      sequence = param[7];
      const error = u16(param, 10);
      if (error !== 0) throw new S7Error(`Partner ACK error: 0x${error.toString(16).padStart(4, "0")}`);
    }
  }
  return [pduRef, sequence];
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The events of a {@link Partner}. An error a listener throws is ignored. */
export interface PartnerEvents {
  /** A BSEND block or the first block of a USEND frame arrived. */
  receive: [data: Buffer];
  /** A background BSEND ended: 0, or -1 when it failed. */
  sent: [result: number];
}

/** A peer-to-peer partner. Every time and timeout is in milliseconds. Its events are {@link PartnerEvents}. */
export class Partner extends EventEmitter<PartnerEvents> {
  localIp = "0.0.0.0";
  remoteIp = "";
  localTsap = 0x0100;
  remoteTsap = 0x0102;
  /** The TCP port: the active partner connects to it, the passive partner listens on it. */
  port = 1102;
  localPort = 0;
  remotePort = 1102;
  pduLength = 480;
  /** The R-ID sent with BSEND and USEND. */
  rId = 0;
  /** Milliseconds an asynchronous receive waits for each first frame before it looks again. */
  recvTimeout = 200;
  connected = false;
  running = false;
  bytesSent = 0;
  bytesRecv = 0;
  sendErrors = 0;
  recvErrors = 0;
  lastSendTime = 0;
  lastRecvTime = 0;
  lastError = 0;

  private connection: ISOTCPConnection | undefined;
  private listener: net.Server | undefined;
  private accepted: Promise<void> | undefined;
  private readonly protocol = new S7Protocol();
  private bsendSequence = 1;
  private duRef = 1;
  private sendData: (Buffer | undefined)[] = [undefined, undefined, undefined, undefined];
  private recvData: (Buffer | undefined)[] = [undefined, undefined, undefined, undefined];
  private recvCount = 0;
  private recvRId = 0;
  private io: Promise<unknown> = Promise.resolve();
  private asyncSend: Promise<number> | undefined;
  private asyncSendResult = 0;
  private asyncRecv: Promise<number> | undefined;
  private asyncRecvResult = 0;
  private asyncRecvQueue: Received[] = [];
  private stopping = false;

  constructor(readonly active = false) {
    super();
  }

  private emitSafely<K extends keyof PartnerEvents>(event: K, ...args: PartnerEvents[K]): void {
    try {
      (this as EventEmitter).emit(event, ...args);
    } catch {
      // a failing listener must not change the outcome of a send or receive
    }
  }

  /** Kept for snap7 API compatibility; does nothing. */
  create(_active = false): void {}

  async destroy(): Promise<void> {
    return this.stop();
  }

  async start(): Promise<void> {
    return this.startTo(this.localIp, this.remoteIp, this.localTsap, this.remoteTsap);
  }

  /**
   * Start the partner. An active partner connects to REMOTE_IP and negotiates the PDU size before this
   * returns; a passive partner listens on LOCAL_IP and accepts one partner in the background (see
   * {@link waitConnected}).
   */
  async startTo(localIp: string, remoteIp: string, localTsap: number, remoteTsap: number): Promise<void> {
    this.localIp = localIp;
    this.remoteIp = remoteIp;
    this.localTsap = localTsap;
    this.remoteTsap = remoteTsap;
    this.stopping = false;
    try {
      if (this.active) await this.connectToRemote();
      else await this.startListening();
      this.running = true;
    } catch (e) {
      this.lastError = -1;
      throw new S7ConnectionError(`Partner start failed: ${(e as Error).message}`, undefined, { cause: e });
    }
  }

  /** Wait until a passive partner has accepted its partner (or TIMEOUT milliseconds pass). */
  async waitConnected(timeout = 10_000): Promise<boolean> {
    if (this.connected) return true;
    if (this.accepted === undefined) return false;
    await Promise.race([this.accepted.catch(() => undefined), sleep(timeout)]);
    return this.connected;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const conn = this.connection;
    this.connection = undefined;
    if (conn !== undefined) await conn.disconnect();
    const listener = this.listener;
    this.listener = undefined;
    if (listener !== undefined) await new Promise<void>((r) => listener.close(() => r()));
    this.connected = false;
    this.running = false;
  }

  private async connectToRemote(): Promise<void> {
    if (!this.remoteIp) throw new S7ConnectionError("Remote IP not specified for active partner");
    const conn = new ISOTCPConnection(this.remoteIp, this.port, this.localTsap, this.remoteTsap);
    await conn.connect();
    let reply: Buffer;
    try {
      await conn.sendData(this.protocol.buildSetupCommunicationRequest(1, 1, this.pduLength));
      reply = await conn.receiveData();
    } catch (e) {
      await conn.disconnect();
      throw e;
    }
    this.connection = conn;
    if (reply.length >= 20 && reply[1] === 0x03 && reply[12] === 0xf0) this.pduLength = u16(reply, 18);
    this.connected = true;
  }

  private async startListening(): Promise<void> {
    const listener = net.createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(this.port, this.localIp, () => {
        listener.off("error", reject);
        resolve();
      });
    });
    const addr = listener.address();
    if (typeof addr === "object" && addr !== null) this.port = addr.port;
    this.listener = listener;
    this.accepted = new Promise<void>((resolve, reject) => {
      listener.once("connection", (socket: net.Socket) => {
        listener.close();
        this.listener = undefined;
        this.accept(socket).then(resolve, (e) => {
          socket.destroy();
          this.connection = undefined;
          reject(e);
        });
      });
    });
    this.accepted.catch(() => {
      this.lastError = -1;
    });
  }

  /** `_handle_cotp_cr` and `_handle_setup_communication` on an accepted socket. */
  private async accept(socket: net.Socket): Promise<void> {
    socket.setNoDelay(true);
    socket.setKeepAlive(true);
    const reader = new SocketReader(socket);
    const head = await reader.readExact(4, 10_000);
    if (head[0] !== 3) throw new S7ConnectionError(`Invalid TPKT version: ${head[0]}`);
    const payload = await reader.readExact(head.readUInt16BE(2) - 4, 10_000);
    if (payload.length < 7) throw new S7ConnectionError("COTP CR too short");
    if (payload[1] !== 0xe0) throw new S7ConnectionError(`Expected COTP CR (0xE0), got 0x${payload[1].toString(16)}`);
    const peerRef = u16(payload, 4);
    const conn = new ISOTCPConnection(
      socket.remoteAddress ?? "",
      socket.remotePort ?? 0,
      this.localTsap,
      this.remoteTsap,
    );
    const cc = Buffer.from([3, 0, 0, 14, 9, 0xd0, peerRef >> 8, peerRef & 0xff, 0, conn.srcRef, 0, 0xc0, 1, 0x0a]);
    socket.write(cc);
    conn.attach(socket, reader, peerRef);
    this.connection = conn;
    const req = await conn.receiveData();
    if (req.length < 10) throw new S7ConnectionError("S7 setup request too short");
    if (req[0] !== 0x32 || req[1] !== 0x01)
      throw new S7ConnectionError(`Expected S7 setup request, got type 0x${req[1].toString(16)}`);
    const sequence = u16(req, 4);
    const paramLen = u16(req, 6);
    let requested = this.pduLength;
    if (paramLen >= 8 && req.length >= 18) requested = u16(req, 16);
    const negotiated = Math.min(requested, this.pduLength);
    this.pduLength = negotiated;
    await conn.sendData(
      Buffer.from([
        0x32,
        0x03,
        0,
        0,
        sequence >> 8,
        sequence & 0xff,
        0,
        8,
        0,
        0,
        0,
        0,
        0xf0,
        0,
        0,
        1,
        0,
        1,
        negotiated >> 8,
        negotiated & 0xff,
      ]),
    );
    if (this.stopping) throw new S7ConnectionError("The partner was stopped");
    this.connected = true;
  }

  /** Run FN after every earlier send or receive has finished. */
  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.io.then(fn, fn);
    this.io = run.catch(() => undefined);
    return run;
  }

  private nextDuRef(): number {
    this.duRef = nextSequence(this.duRef);
    return this.duRef;
  }

  private nextPduRef(): number {
    let s = this.protocol.nextSequence();
    if (s === 0) s = this.protocol.nextSequence();
    return s;
  }

  /** Send the data of {@link setSendData} with BSEND, waiting for each acknowledgement. */
  async bSend(): Promise<void> {
    const data = this.sendData[0];
    if (data === undefined) throw new RangeError("Send data not set");
    return this.serialized(() => this.doBSend(data));
  }

  private async doBSend(data: Buffer): Promise<void> {
    const conn = this.connection;
    if (!this.connected || conn === undefined) {
      this.sendErrors++;
      throw new S7ConnectionError("Not connected");
    }
    if (data.length > 65534) {
      this.sendErrors++;
      throw new RangeError("B_send data too long (>65534 bytes)");
    }
    const started = Date.now();
    const duRef = this.nextDuRef();
    const chunks = bsendChunks(this.pduLength, data);
    let sequence = 0;
    try {
      for (let i = 0; i < chunks.length; i++) {
        const pduRef = this.nextPduRef();
        const frame = encodeBsend({
          pduRef,
          sequence,
          duRef,
          last: i === chunks.length - 1,
          rId: this.rId,
          blockLength: i === 0 ? data.length : undefined,
          payload: chunks[i],
        });
        await conn.sendData(frame);
        let [ackRef, ackSeq] = parsePartnerAck(await conn.receiveData());
        if (ackRef === -1) [ackRef, ackSeq] = parsePartnerAck(await conn.receiveData());
        if (ackRef !== pduRef) throw new S7Error("Send failed: received wrong pdu-referenze-number");
        sequence = ackSeq;
      }
    } catch (e) {
      this.sendErrors++;
      this.lastError = -1;
      // After a missing or wrong acknowledgement a late one would be taken for the next block's.
      await this.dropConnection(conn);
      throw new S7ConnectionError(`Send failed: ${(e as Error).message}`, undefined, { cause: e });
    }
    this.bytesSent += data.length;
    this.lastSendTime = Date.now() - started;
  }

  /** Send the first ITEM_COUNT blocks of {@link setUSendData} in one USEND frame (no acknowledgement). */
  async uSend(itemCount = 1): Promise<void> {
    if (itemCount < 1 || itemCount > 4) {
      this.sendErrors++;
      throw new RangeError("incorrect number of data blocks");
    }
    const items = this.sendData.slice(0, itemCount);
    if (items.some((x) => x === undefined)) {
      this.sendErrors++;
      throw new RangeError("Send data not set");
    }
    const blocks = items as Buffer[];
    const size = blocks.reduce((n, x, i) => n + (i === 0 ? 0 : 4) + x.length + (x.length % 2), 0);
    if (size > this.pduLength - 28) {
      this.sendErrors++;
      throw new RangeError("U_send data too long, does not fit into one PDU");
    }
    return this.serialized(async () => {
      const conn = this.connection;
      if (!this.connected || conn === undefined) {
        this.sendErrors++;
        throw new S7ConnectionError("Not connected");
      }
      const started = Date.now();
      try {
        await conn.sendData(encodeUsend({ pduRef: 0, rId: this.rId, items: blocks }));
      } catch (e) {
        this.sendErrors++;
        this.lastError = -1;
        throw new S7ConnectionError(`Send failed: ${(e as Error).message}`, undefined, { cause: e });
      }
      this.bytesSent += blocks.reduce((n, x) => n + x.length, 0);
      this.lastSendTime = Date.now() - started;
    });
  }

  /** Close CONN, which can no longer be used, so that the partner reports the lost connection. */
  private async dropConnection(conn: ISOTCPConnection): Promise<void> {
    if (this.connection === conn) this.connected = false;
    await conn.disconnect();
  }

  /** `_b_recv_loop`: read frames until a BSEND block is complete or a USEND frame arrives. */
  private async recvLoop(conn: ISOTCPConnection): Promise<Received> {
    let fragmented = false;
    let acc = Buffer.alloc(0);
    let total = 0;
    for (;;) {
      const p = parsePartnerData(await conn.receiveData());
      if (p.frameType !== 0) {
        if (fragmented) throw new S7Error("Received u_send data during a fragmented `bsend` reception");
        const items: (Buffer | undefined)[] = [p.items[0], p.items[1], p.items[2], p.items[3]];
        return { items, rId: p.rId, count: p.frameType, bytes: p.items.reduce((n, x) => n + x.length, 0) };
      }
      let sequence = p.sequence;
      if (p.sequence === 0) {
        this.bsendSequence = nextSequence(this.bsendSequence);
        sequence = this.bsendSequence;
        total = p.blockLength;
      }
      let received = p.items[0];
      const last = p.last === 0;
      if (last) {
        if (fragmented) {
          acc = Buffer.concat([acc, received]);
          received = acc;
          if (total !== received.length) throw new S7Error("Incorrect bsend-lenght");
        }
      } else {
        fragmented = true;
        acc = Buffer.concat([acc, received]);
      }
      if (acc.length > 65534 || received.length > 65534)
        throw new S7Error("Received b_send data too long (>65534 bytes)");
      if (acc.length > total) throw new S7Error("Received b_send data too long (>announced length)");
      await conn.sendData(encodeAck({ pduRef: p.pduRef, sequence, errorCode: 0 }));
      if (last)
        return { items: [received, undefined, undefined, undefined], rId: p.rId, count: 0, bytes: received.length };
    }
  }

  private keep(r: Received): void {
    this.recvData = r.items;
    this.recvCount = r.count;
    this.recvRId = r.rId;
    this.bytesRecv += r.bytes;
  }

  /**
   * Receive one BSEND block or USEND frame, waiting at most TIMEOUT milliseconds (default: the
   * connection's timeout) for it to start. True when it arrived ({@link getRecvData}), false when nothing did: receive
   * again later. A frame or block that stops halfway is an error and closes the connection.
   */
  async bRecv(timeout?: number): Promise<boolean> {
    return this.serialized(async () => {
      const conn = this.connection;
      if (!this.connected || conn === undefined) {
        this.recvErrors++;
        this.recvData[0] = undefined;
        throw new S7ConnectionError("Not connected");
      }
      const started = Date.now();
      try {
        if (!(await conn.dataAvailable(timeout ?? conn.timeout)) && conn.checkConnection()) {
          this.recvData[0] = undefined;
          return false;
        }
        const r = await this.recvLoop(conn);
        this.lastRecvTime = Date.now() - started;
        this.keep(r);
        if (r.items[0] !== undefined) this.emitSafely("receive", r.items[0]);
        return true;
      } catch (e) {
        this.recvData[0] = undefined;
        this.recvErrors++;
        this.lastError = -1;
        if (!conn.checkConnection()) await this.dropConnection(conn);
        throw e;
      }
    });
  }

  /** Start a BSEND of {@link setSendData} in the background. */
  asBSend(): number {
    const data = this.sendData[0];
    if (data === undefined) return -1;
    if (!this.connected) {
      this.sendErrors++;
      return -1;
    }
    this.asyncSendResult = 1;
    const run = this.serialized(() => this.doBSend(data))
      .then(
        () => 0,
        () => -1,
      )
      .then((result) => {
        this.asyncSendResult = result;
        this.asyncSend = undefined;
        this.emitSafely("sent", result);
        return result;
      });
    this.asyncSend = run;
    return 0;
  }

  /** ["job in progress" or "job complete", the result]. */
  checkAsBSendCompletion(): [string, number] {
    if (this.asyncSend !== undefined) return ["job in progress", 0];
    return ["job complete", this.asyncSendResult];
  }

  /** Wait for the background BSEND (TIMEOUT milliseconds, 0 = no limit): its result, or -1 on timeout. */
  async waitAsBSendCompletion(timeout = 0): Promise<number> {
    const run = this.asyncSend;
    if (run === undefined) throw new Error("No async send operation in progress");
    if (timeout <= 0) return run;
    return Promise.race([run, sleep(timeout).then(() => -1)]);
  }

  /** Start receiving in the background; the result is kept until checked. */
  asBRecv(): number {
    if (!this.connected) {
      this.recvErrors++;
      return -1;
    }
    if (this.asyncRecv !== undefined) return -1;
    this.asyncRecvResult = 1;
    this.asyncRecv = this.backgroundReceive().then((result) => {
      this.asyncRecvResult = result;
      this.asyncRecv = undefined;
      return result;
    });
    return 0;
  }

  /** Poll for one reception, giving way to sends between polls. */
  private async backgroundReceive(): Promise<number> {
    while (!this.stopping) {
      const conn = this.connection;
      if (!this.connected || conn === undefined) return -1;
      const outcome = await this.serialized(async () => {
        try {
          if (!(await conn.dataAvailable(this.recvTimeout)) && conn.checkConnection()) return "idle" as const;
          return await this.recvLoop(conn);
        } catch (e) {
          if (!conn.checkConnection()) await this.dropConnection(conn);
          return e as Error;
        }
      });
      if (outcome === "idle") continue;
      if (outcome instanceof Error) {
        this.recvErrors++;
        return -1;
      }
      this.keep(outcome);
      this.asyncRecvQueue.push(outcome);
      if (outcome.items[0] !== undefined) this.emitSafely("receive", outcome.items[0]);
      return 0;
    }
    return -1;
  }

  /** 0 when data arrived (and is now in {@link getRecvData}), 1 while waiting, -1 on error. */
  checkAsBRecvCompletion(): number {
    if (this.asyncRecvResult === -1) return -1;
    const r = this.asyncRecvQueue.shift();
    if (r === undefined) return 1;
    this.recvData = r.items;
    this.recvCount = r.count;
    this.recvRId = r.rId;
    return 0;
  }

  /** Wait for the background receive (TIMEOUT milliseconds, 0 = no limit): 0, or -1 on timeout or error. */
  async waitAsBRecvCompletion(timeout = 0): Promise<number> {
    const run = this.asyncRecv;
    if (run === undefined) {
      if (this.asyncRecvResult !== 1) return this.asyncRecvResult;
      throw new Error("No async receive operation in progress");
    }
    if (timeout <= 0) return run;
    return Promise.race([run, sleep(timeout).then(() => -1)]);
  }

  getStatus(): PartnerStatus {
    if (this.connected && this.connection?.connected === true) return PartnerStatus.CONNECTED;
    return this.running ? PartnerStatus.RUNNING : PartnerStatus.STOPPED;
  }

  /** [bytes sent, bytes received, send errors, receive errors]. */
  getStats(): [number, number, number, number] {
    return [this.bytesSent, this.bytesRecv, this.sendErrors, this.recvErrors];
  }

  /** Milliseconds the last send and receive took. */
  getTimes(): [number, number] {
    return [this.lastSendTime, this.lastRecvTime];
  }

  getLastError(): number {
    return this.lastError;
  }

  getParam(param: Parameter): number {
    const values: Partial<Record<Parameter, number>> = {
      [Parameter.LocalPort]: this.localPort,
      [Parameter.RemotePort]: this.remotePort,
      [Parameter.PingTimeout]: 750,
      [Parameter.SendTimeout]: 10,
      [Parameter.RecvTimeout]: 3000,
      [Parameter.SrcRef]: 256,
      [Parameter.DstRef]: 0,
      [Parameter.PDURequest]: 480,
      [Parameter.WorkInterval]: 100,
      [Parameter.BSendTimeout]: 3000,
      [Parameter.BRecvTimeout]: 3000,
      [Parameter.RecoveryTime]: 500,
      [Parameter.KeepAliveTime]: 5000,
    };
    const v = values[param];
    if (v === undefined) throw new Error(`Parameter ${param} not supported`);
    return v;
  }

  setParam(param: Parameter, value: number): void {
    if (param === Parameter.RemotePort) throw new Error(`Cannot set parameter ${param}`);
    if (param === Parameter.LocalPort) this.localPort = value;
  }

  /** The block BSEND sends (also USEND's first block). */
  setSendData(data: Uint8Array): void {
    this.sendData[0] = Buffer.from(data);
  }

  /** The blocks USEND sends; DATA1 is also BSEND's block. */
  setUSendData(data1: Uint8Array, data2?: Uint8Array, data3?: Uint8Array, data4?: Uint8Array): void {
    this.sendData = [data1, data2, data3, data4].map((x) => (x === undefined ? undefined : Buffer.from(x)));
  }

  getRecvData(): Buffer | undefined {
    return this.recvData[0];
  }

  /** The received blocks and their count (0 for BSEND, 1 to 4 for USEND). */
  getURecvData(): [Buffer | undefined, Buffer | undefined, Buffer | undefined, Buffer | undefined, number] {
    return [this.recvData[0], this.recvData[1], this.recvData[2], this.recvData[3], this.recvCount];
  }

  getRecvRId(): number {
    return this.recvRId;
  }
}
