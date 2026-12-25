/**
 * TCP, TPKT (RFC 1006) and COTP (ISO 8073 class 0) transport for the client, ported from python-snap7's
 * snap7/connection.py and the asyncio connection of snap7/async_client.py.
 */

import { Socket, connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import { S7ConnectionError, S7TimeoutError } from "./errors.js";
import { TPDUSize, buildCotpCr, buildCotpDt, buildTpkt, isLastDataUnit, parseCotpCc, parseCotpData } from "./iso.js";
import { parseSubnetId, routingAddress, type RoutingTarget } from "./routing.js";

/** The most bytes one S7 PDU may be reassembled from (a PDU length is a 16-bit number). */
const MAX_REASSEMBLED = 0xffff;

/** A byte stream over a socket (or any duplex stream, such as a serial port) with exact, time-limited reads. */
export class SocketReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private waiter: (() => void) | undefined;
  private ended = false;
  private error: Error | undefined;

  private readonly onData = (chunk: Buffer): void => {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    this.wake();
  };
  private readonly onEnd = (): void => {
    this.ended = true;
    this.wake();
  };
  private readonly onError = (e: Error): void => {
    this.error = e;
    this.wake();
  };

  constructor(readonly socket: Duplex) {
    socket.on("data", this.onData);
    socket.on("end", this.onEnd);
    socket.on("close", this.onEnd);
    socket.on("error", this.onError);
  }

  /** Stop reading and leave the stream to its owner. */
  detach(): void {
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onEnd);
    this.socket.off("close", this.onEnd);
    this.socket.off("error", this.onError);
    this.onEnd();
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  /** Bytes buffered and not read yet. */
  get available(): number {
    return this.buffered;
  }

  private take(n: number): Buffer {
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const out = Buffer.from(all.subarray(0, n));
    const rest = all.subarray(n);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.buffered = rest.length;
    return out;
  }

  /** Read exactly N bytes within TIMEOUT milliseconds. */
  async readExact(n: number, timeout: number): Promise<Buffer> {
    const deadline = Date.now() + timeout;
    while (this.buffered < n) {
      if (this.error !== undefined) {
        throw new S7ConnectionError(`Receive failed: ${this.error.message}`, undefined, { cause: this.error });
      }
      if (this.ended) throw new S7ConnectionError("Connection closed by peer");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new S7TimeoutError("Receive timeout");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiter = undefined;
          resolve();
        }, remaining);
        this.waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    return this.take(n);
  }

  /** Wait until some data is buffered (true) or TIMEOUT milliseconds pass (false). */
  async waitData(timeout: number): Promise<boolean> {
    if (this.buffered > 0) return true;
    if (this.ended || this.error !== undefined) return false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        resolve();
      }, timeout);
      this.waiter = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    return this.buffered > 0;
  }

  get closed(): boolean {
    return this.ended || this.error !== undefined;
  }
}

/** A routed connection's target, as `set_routing` takes it. */
export interface RoutingOptions {
  subnet: number | string;
  destRack: number;
  destSlot: number;
  destAddress: number | string | Uint8Array;
  connectionType?: number;
}

/** An ISO-on-TCP connection: TCP, then a COTP connection request and confirm, then S7 PDUs in COTP data frames. */
export class ISOTCPConnection {
  connected = false;
  /** The TPDU size the peer confirmed (python-snap7's `pdu_size`). */
  pduSize = 240;
  /** Receive timeout in milliseconds. */
  timeout = 5000;
  readonly srcRef = 1;
  dstRef = 0;
  private socket: Socket | undefined;
  private reader: SocketReader | undefined;
  private routing: RoutingTarget | undefined;
  private stopOpening: (() => void) | undefined;

  constructor(
    readonly host: string,
    readonly port = 102,
    readonly localTsap = 0x0100,
    readonly remoteTsap: number | Uint8Array = 0x0102,
    readonly tpduSize: TPDUSize = TPDUSize.S_1024,
  ) {}

  setReceiveTimeout(timeout: number): void {
    this.timeout = timeout;
  }

  /** Route the connection through a gateway CPU to another subnet (`set_routing`). */
  setRouting(options: RoutingOptions): void {
    const [subnetFirst, subnetSecond] = parseSubnetId(options.subnet);
    this.routing = {
      subnetFirst,
      subnetSecond,
      address: routingAddress(options.destAddress),
      tsap: ((options.connectionType ?? 1) << 8) | (options.destRack << 5) | options.destSlot,
    };
  }

  /** Open TCP and the ISO connection, waiting at most TIMEOUT milliseconds for each step. */
  async connect(timeout = 5000): Promise<void> {
    this.timeout = timeout;
    try {
      const socket = await new Promise<Socket>((resolve, reject) => {
        const s = netConnect({
          host: this.host,
          port: this.port,
          noDelay: true,
          keepAlive: true,
          keepAliveInitialDelay: 60_000,
        });
        const timer = setTimeout(() => {
          s.destroy();
          reject(new S7TimeoutError(`Connection timeout to ${this.host}:${this.port}`));
        }, timeout);
        this.stopOpening = () => {
          clearTimeout(timer);
          s.destroy();
          reject(new S7ConnectionError("The connection was closed while it was opened"));
        };
        s.once("connect", () => {
          clearTimeout(timer);
          resolve(s);
        });
        s.once("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
      this.stopOpening = undefined;
      this.socket = socket;
      this.reader = new SocketReader(socket);
      await this.isoConnect();
      this.connected = true;
    } catch (e) {
      await this.disconnect();
      if (e instanceof S7ConnectionError || e instanceof S7TimeoutError) throw e;
      throw new S7ConnectionError(`Connection failed: ${e instanceof Error ? e.message : String(e)}`, undefined, {
        cause: e,
      });
    }
  }

  private async isoConnect(): Promise<void> {
    const cr = buildCotpCr({
      srcRef: this.srcRef,
      localTsap: this.localTsap,
      remoteTsap: this.remoteTsap,
      tpduSize: this.tpduSize,
      routing: this.routing,
    });
    await this.write(buildTpkt(cr));
    const deadline = performance.now() + this.timeout;
    const head = await this.readExact(4, deadline);
    if (head[0] !== 3) throw new S7ConnectionError(`Invalid TPKT version in response: ${head[0]}`);
    const length = head.readUInt16BE(2);
    if (length < 7) throw new S7ConnectionError("Invalid TPKT length");
    const cc = parseCotpCc(await this.readExact(length - 4, deadline));
    this.dstRef = cc.dstRef;
    if (cc.tpduSize !== undefined) this.pduSize = cc.tpduSize;
  }

  private async write(data: Buffer): Promise<void> {
    const socket = this.socket;
    if (socket === undefined) throw new S7ConnectionError("Not connected");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        this.connected = false;
        reject(new S7TimeoutError(`The PLC accepted no data for ${this.timeout} ms`));
      }, this.timeout);
      socket.write(data, (e) => {
        clearTimeout(timer);
        if (e) reject(new S7ConnectionError(`Send failed: ${e.message}`, undefined, { cause: e }));
        else resolve();
      });
    });
  }

  /** Give up on the connection: a later reply could not be told from the answer to another request. */
  fail(): void {
    this.connected = false;
    this.socket?.destroy();
  }

  /** Read N bytes before DEADLINE (a performance.now() time), however slowly they arrive. */
  private async readExact(n: number, deadline: number): Promise<Buffer> {
    if (this.reader === undefined) throw new S7ConnectionError("Stream not initialized");
    try {
      return await this.reader.readExact(n, deadline - performance.now());
    } catch (e) {
      this.fail();
      throw e;
    }
  }

  /**
   * Use an accepted SOCKET whose ISO connection is already set up (a passive partner answers the
   * connection request itself), reading from READER.
   */
  attach(socket: Socket, reader: SocketReader, dstRef: number): void {
    this.socket = socket;
    this.reader = reader;
    this.dstRef = dstRef;
    this.connected = true;
  }

  /** Send one S7 PDU in a COTP data frame. */
  async sendData(data: Uint8Array): Promise<void> {
    await this.sendAll([data]);
  }

  /** Send S7 PDUs, each in a COTP data frame of its own, with one write. */
  async sendAll(pdus: readonly Uint8Array[]): Promise<void> {
    if (!this.connected) throw new S7ConnectionError("Not connected");
    try {
      await this.write(Buffer.concat(pdus.map((pdu) => buildTpkt(buildCotpDt(pdu)))));
    } catch (e) {
      this.fail();
      throw e;
    }
  }

  /** Receive one S7 PDU, reassembled when the peer split it over several COTP data frames, within the timeout. */
  async receiveData(): Promise<Buffer> {
    if (!this.connected) throw new S7ConnectionError("Not connected");
    const deadline = performance.now() + this.timeout;
    const parts: Buffer[] = [];
    let size = 0;
    for (;;) {
      const [part, last] = await this.receiveDataUnit(deadline);
      parts.push(part);
      size += part.length;
      if (size > MAX_REASSEMBLED) {
        this.fail();
        throw new S7ConnectionError(`The peer sent an S7 PDU of more than ${MAX_REASSEMBLED} bytes`);
      }
      if (last) return parts.length === 1 ? part : Buffer.concat(parts);
    }
  }

  private async receiveDataUnit(deadline: number): Promise<[Buffer, boolean]> {
    const head = await this.readExact(4, deadline);
    if (head[0] !== 3) {
      this.fail();
      throw new S7ConnectionError(`Invalid TPKT version: ${head[0]}`);
    }
    const length = head.readUInt16BE(2);
    if (length < 7) {
      this.fail();
      throw new S7ConnectionError("Invalid TPKT length");
    }
    const payload = await this.readExact(length - 4, deadline);
    try {
      return [parseCotpData(payload), isLastDataUnit(payload)];
    } catch (e) {
      this.fail();
      throw e;
    }
  }

  /** Whether a reply is waiting, within TIMEOUT milliseconds. */
  async dataAvailable(timeout: number): Promise<boolean> {
    return this.reader !== undefined && (await this.reader.waitData(timeout));
  }

  /** Whether the TCP connection is still open. */
  checkConnection(): boolean {
    return this.connected && this.reader !== undefined && !this.reader.closed;
  }

  /** Drop the connection at once, also while it is being opened: whatever waits for it fails. */
  destroy(): void {
    this.stopOpening?.();
    this.fail();
  }

  /** Close the connection: half-close, wait briefly for the peer, then destroy. */
  async disconnect(): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    this.reader = undefined;
    const wasConnected = this.connected;
    this.connected = false;
    if (socket === undefined) return;
    if (wasConnected && !socket.destroyed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(this.timeout, 1000));
        socket.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        socket.end();
      });
    }
    socket.destroy();
  }
}
