/**
 * An S7-200 client over PPI, as python-snap7's `snap7.ppi.PPITransport` and `PPIClient`. Node has no
 * serial port of its own: give {@link PPITransport} an open duplex stream set to 8E1 at the station's
 * baud rate, such as a `SerialPort` of the `serialport` package, or give {@link PPIClient} any
 * {@link PPIExchangeTransport}.
 */

import type { Duplex } from "node:stream";
import { SocketReader } from "../connection.js";
import { S7ConnectionError, S7TimeoutError } from "../errors.js";
import { S7Protocol, type S7Response } from "../protocol.js";
import { type S7WordLen } from "../datatypes.js";
import { PPIArea, type PpiPort, areaSpec, buildReadRequest, buildWriteRequest, exchange } from "./frames.js";

/** What {@link PPIClient} needs from a transport: one S7 PDU out, its reply back. */
export interface PPIExchangeTransport {
  open(): Promise<void> | void;
  close(): Promise<void> | void;
  exchange(pdu: Uint8Array): Promise<Buffer>;
}

export interface PPITransportOptions {
  /** The S7-200's PPI address (default 2). */
  station?: number;
  /** This master's PPI address (default 0). */
  localStation?: number;
  /** Milliseconds to wait for each frame (default 150). */
  timeout?: number;
  /** Request attempts (default 3). */
  retries?: number;
}

function checkStation(station: number): void {
  if (!Number.isInteger(station) || station < 0 || station > 126)
    throw new RangeError(`PPI station must be between 0 and 126, got ${station}`);
}

/** A PPI master for one S7-200 on a serial stream. */
export class PPITransport implements PPIExchangeTransport {
  readonly station: number;
  readonly localStation: number;
  readonly timeout: number;
  readonly retries: number;
  private reader: SocketReader | undefined;
  private busy: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly stream: Duplex,
    options: PPITransportOptions = {},
  ) {
    this.station = options.station ?? 2;
    this.localStation = options.localStation ?? 0;
    this.timeout = options.timeout ?? 150;
    this.retries = options.retries ?? 3;
    checkStation(this.station);
    checkStation(this.localStation);
    if (this.timeout <= 0) throw new RangeError("timeout must be positive");
    if (this.retries < 1) throw new RangeError("retries must be at least 1");
  }

  get isOpen(): boolean {
    return this.reader !== undefined;
  }

  open(): void {
    this.reader ??= new SocketReader(this.stream);
  }

  /** Stop reading; the stream stays open (its owner closes it). */
  close(): void {
    this.reader?.detach();
    this.reader = undefined;
  }

  private port(): PpiPort {
    const reader = this.reader;
    if (reader === undefined) throw new S7ConnectionError("PPI serial port is not open");
    return {
      read: async (n: number) => {
        try {
          return await reader.readExact(n, this.timeout);
        } catch (e) {
          if (e instanceof S7TimeoutError) throw new S7ConnectionError("Timeout while reading PPI frame");
          throw e;
        }
      },
      write: (data: Buffer) =>
        new Promise<void>((resolve, reject) =>
          this.stream.write(data, (e) =>
            e ? reject(new S7ConnectionError(`PPI write failed: ${e.message}`)) : resolve(),
          ),
        ),
    };
  }

  /** Exchange one S7 PDU with the station. */
  exchange(pdu: Uint8Array): Promise<Buffer> {
    const port = this.port();
    const run = this.busy.then(() => exchange(port, this.station, this.localStation, this.retries, pdu));
    this.busy = run.catch(() => undefined);
    return run;
  }
}

/** A minimal S7-200 client: setup communication, then reads and writes of its areas. */
export class PPIClient {
  readonly protocol = new S7Protocol();
  connected = false;
  pduLength = 240;
  private busy: Promise<unknown> = Promise.resolve();

  constructor(readonly transport: PPIExchangeTransport) {}

  /** Open the transport and negotiate the PDU length (at most 246, what one SD2 frame carries). */
  async connect(): Promise<this> {
    await this.transport.open();
    try {
      const r = await this.exchangeWith(() => this.protocol.buildSetupCommunicationRequest(1, 1, this.pduLength));
      const negotiated = r.parameters?.pduLength ?? this.pduLength;
      this.pduLength = Math.min(negotiated, 246);
      this.connected = true;
    } catch (e) {
      await this.transport.close();
      throw e;
    }
    return this;
  }

  async disconnect(): Promise<void> {
    await this.transport.close();
    this.connected = false;
  }

  private exchangeWith(build: () => Buffer): Promise<S7Response> {
    const run = this.busy.then(async () => {
      const response = this.protocol.parseResponse(await this.transport.exchange(build()));
      this.protocol.validatePduReference(response.sequence);
      return response;
    });
    this.busy = run.catch(() => undefined);
    return run;
  }

  /** Read COUNT items: bytes for S, SM, I, Q, M and V; 16-bit items for AI, AQ, C and T. */
  async readArea(area: PPIArea, start: number, count: number): Promise<Buffer> {
    if (!this.connected) throw new S7ConnectionError("PPI client is not connected");
    buildReadRequest(0, area, start, count, this.pduLength);
    const response = await this.exchangeWith(() =>
      buildReadRequest(this.protocol.nextSequence(), area, start, count, this.pduLength),
    );
    return this.protocol.extractReadData(response, areaSpec(area)[2] as S7WordLen, count);
  }

  /** Write DATA (a whole number of items) to AREA at START. */
  async writeArea(area: PPIArea, start: number, data: Uint8Array): Promise<void> {
    if (!this.connected) throw new S7ConnectionError("PPI client is not connected");
    buildWriteRequest(0, area, start, data, this.pduLength);
    const response = await this.exchangeWith(() =>
      buildWriteRequest(this.protocol.nextSequence(), area, start, data, this.pduLength),
    );
    this.protocol.checkWriteResponse(response);
  }

  /** Read SIZE bytes of V memory (DB 1 on the wire). */
  vRead(start: number, size: number): Promise<Buffer> {
    return this.readArea(PPIArea.V, start, size);
  }

  vWrite(start: number, data: Uint8Array): Promise<void> {
    return this.writeArea(PPIArea.V, start, data);
  }
}
