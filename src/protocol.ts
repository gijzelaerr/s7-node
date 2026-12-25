/**
 * S7 PDU encoding and decoding, ported from python-snap7's snap7/s7protocol.py.
 */

import { S7Area, S7WordLen, encodeAddress, getSizeBytes } from "./datatypes.js";
import { S7PacketLostError, S7ProtocolError, S7StalePacketError, getProtocolErrorMessage } from "./errors.js";
import type { BlockInfo, BlocksList } from "./types.js";

/** S7 function codes. */
export enum S7Function {
  READ_AREA = 0x04,
  WRITE_AREA = 0x05,
  REQUEST_DOWNLOAD = 0x1a,
  DOWNLOAD_BLOCK = 0x1b,
  DOWNLOAD_ENDED = 0x1c,
  START_UPLOAD = 0x1d,
  UPLOAD = 0x1e,
  END_UPLOAD = 0x1f,
  PLC_CONTROL = 0x28,
  PLC_STOP = 0x29,
  SETUP_COMMUNICATION = 0xf0,
}

/** S7 PDU types. */
export enum S7PDUType {
  REQUEST = 0x01,
  ACK = 0x02,
  ACK_DATA = 0x03,
  USERDATA = 0x07,
}

/** USER_DATA function groups. */
export enum S7UserDataGroup {
  PROGRAMMER = 0x01,
  CYCLIC_DATA = 0x02,
  BLOCK_INFO = 0x03,
  SZL = 0x04,
  SECURITY = 0x05,
  TIME = 0x07,
}

/** USER_DATA subfunctions (the numbers repeat across groups). */
export const S7UserDataSubfunction = {
  LIST_ALL: 0x01,
  LIST_BLOCKS_OF_TYPE: 0x02,
  BLOCK_INFO: 0x03,
  READ_SZL: 0x01,
  SYSTEM_STATE: 0x02,
  SET_SESSION_PASSWORD: 0x01,
  CLEAR_SESSION_PASSWORD: 0x02,
  GET_CLOCK: 0x01,
  SET_CLOCK: 0x02,
} as const;

/** USER_DATA services that may be acknowledged with return code 0x0A and no data (set clock, session passwords). */
/**
 * `mc7_code`: the MC7 code of an uploaded block, the bytes after its 36-byte compact header, as many as the header
 * declares (a footer follows them).
 */
export function mc7Code(block: Uint8Array): Buffer {
  if (block.length < 36)
    throw new S7ProtocolError(`Uploaded block is shorter than its 36-byte header: ${block.length} bytes`);
  const size = (block[34]! << 8) | block[35]!;
  if (36 + size > block.length) {
    throw new S7ProtocolError(`Uploaded block declares ${size} bytes of MC7 code but holds ${block.length - 36}`);
  }
  return Buffer.from(block.subarray(36, 36 + size));
}

export function supportsNullAck(group: number, subfunction: number): boolean {
  return (
    (group === S7UserDataGroup.TIME && subfunction === S7UserDataSubfunction.SET_CLOCK) ||
    (group === S7UserDataGroup.SECURITY &&
      (subfunction === S7UserDataSubfunction.SET_SESSION_PASSWORD ||
        subfunction === S7UserDataSubfunction.CLEAR_SESSION_PASSWORD))
  );
}

// USER_DATA services whose reply is never fragmented: block info, session passwords and the clock.
const SINGLE_RESPONSE_SERVICES = new Set<string>([
  `${S7UserDataGroup.BLOCK_INFO}:${S7UserDataSubfunction.BLOCK_INFO}`,
  `${S7UserDataGroup.SECURITY}:${S7UserDataSubfunction.SET_SESSION_PASSWORD}`,
  `${S7UserDataGroup.SECURITY}:${S7UserDataSubfunction.CLEAR_SESSION_PASSWORD}`,
  `${S7UserDataGroup.TIME}:${S7UserDataSubfunction.GET_CLOCK}`,
  `${S7UserDataGroup.TIME}:${S7UserDataSubfunction.SET_CLOCK}`,
]);

/** S7 data item return codes. */
export const S7_RETURN_CODES: ReadonlyMap<number, string> = new Map([
  [0x00, "Reserved"],
  [0x01, "Hardware error"],
  [0x03, "Accessing the object not allowed"],
  [0x05, "Invalid address"],
  [0x06, "Data type not supported"],
  [0x07, "Data type inconsistent"],
  [0x0a, "Object does not exist"],
  [0x10, "Invalid block type number"],
  [0x11, "Block not found in storage medium"],
  [0x12, "Block already exists"],
  [0x13, "Block is protected"],
  [0x14, "Block download without proper block first"],
  [0x19, "Block download sequence error"],
  [0x1a, "Insufficient working memory"],
  [0x1b, "Insufficient load memory"],
  [0x1c, "Not enough work retentive data (instance DBs)"],
  [0x1d, "Interface error"],
  [0x1e, "Delete block refused"],
  [0x20, "Invalid parameter"],
  [0x21, "PG resource error (max connections reached)"],
  [0xff, "Success"],
]);

/** Text of an S7 data item return code. */
export function getReturnCodeDescription(returnCode: number): string {
  return S7_RETURN_CODES.get(returnCode) ?? "Unknown error";
}

const ascii = (text: string): Buffer => Buffer.from(text, "latin1");

const STOP_PARAMS = Buffer.concat([Buffer.from("29000000000009", "hex"), ascii("P_PROGRAM")]);
const HOT_START_PARAMS = Buffer.concat([Buffer.from("28000000000000fd000009", "hex"), ascii("P_PROGRAM")]);
const COLD_START_PARAMS = Buffer.concat([Buffer.from("28000000000000fd0002432009", "hex"), ascii("P_PROGRAM")]);
const COMPRESS_PARAMS = Buffer.concat([Buffer.from("28000000000000fd000005", "hex"), ascii("_GARB")]);
const COPY_RAM_TO_ROM_PARAMS = Buffer.concat([Buffer.from("28000000000000fd0002455005", "hex"), ascii("_MODU")]);

/** The PLC control operations {@link S7Protocol.buildPlcControlRequest} knows. */
export type PlcControlOperation = "stop" | "hot_start" | "cold_start" | "compress" | "copy_ram_to_rom";

const CONTROL_PARAMS: Record<PlcControlOperation, Buffer> = {
  stop: STOP_PARAMS,
  hot_start: HOT_START_PARAMS,
  cold_start: COLD_START_PARAMS,
  compress: COMPRESS_PARAMS,
  copy_ram_to_rom: COPY_RAM_TO_ROM_PARAMS,
};

/** Parameters of a parsed response, as far as {@link S7Protocol.parseResponse} decodes them. */
export interface ResponseParameters {
  functionCode?: number;
  itemCount?: number;
  maxAmqCaller?: number;
  maxAmqCallee?: number;
  pduLength?: number;
  group?: number;
  subfunction?: number;
  sequenceNumber?: number;
  dataUnitReference?: number;
  lastDataUnit?: number;
  errorCode?: number;
}

/** The data section of a parsed response. */
export interface ResponseData {
  returnCode?: number;
  transportSize?: number;
  dataLength?: number;
  data?: Buffer;
  rawData?: Buffer;
}

/** A parsed ACK, ACK_DATA or USER_DATA response PDU. */
export interface S7Response {
  sequence: number;
  paramLength: number;
  dataLength: number;
  parameters: ResponseParameters | null;
  data: ResponseData | null;
  errorCode: number;
  rawParameters?: Buffer;
  rawData?: Buffer;
}

function header(pduType: number, sequence: number, paramLength: number, dataLength: number): Buffer {
  const out = Buffer.alloc(10);
  out[0] = 0x32;
  out[1] = pduType;
  out.writeUInt16BE(0, 2);
  out.writeUInt16BE(sequence, 4);
  out.writeUInt16BE(paramLength, 6);
  out.writeUInt16BE(dataLength, 8);
  return out;
}

function u16be(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

function pad5(value: number): string {
  return String(value).padStart(5, "0");
}

function assertByte(value: number, message: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new RangeError(message);
}

/** The USER_DATA request parameters for a first request. */
function userdataParams(typeGroup: number, subfunction: number): Buffer {
  return Buffer.from([0x00, 0x01, 0x12, 0x04, 0x11, typeGroup, subfunction, 0x00]);
}

const EMPTY_REQUEST_DATA = Buffer.from([0x0a, 0x00, 0x00, 0x00]);

function dataSection(returnCode: number, transportSize: number, payload: Uint8Array): Buffer {
  const head = Buffer.alloc(4);
  head[0] = returnCode;
  head[1] = transportSize;
  head.writeUInt16BE(payload.length, 2);
  return Buffer.concat([head, payload]);
}

/** The ten-byte (or legacy eight-byte) S7 clock as python-snap7 reads it. */
export interface PlcDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

/** Days since the epoch for a proleptic Gregorian date; throws for an invalid one. */
function checkDate(year: number, month: number, day: number, hour: number, minute: number, second: number): void {
  if (year < 1 || year > 9999) throw new RangeError("year out of range");
  if (month < 1 || month > 12) throw new RangeError("month must be in 1..12");
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > days) throw new RangeError("day is out of range for month");
  if (hour > 23) throw new RangeError("hour must be in 0..23");
  if (minute > 59) throw new RangeError("minute must be in 0..59");
  if (second > 59) throw new RangeError("second must be in 0..59");
}

/** ISO weekday (Monday 1 .. Sunday 7) of a Gregorian date. */
export function isoWeekday(year: number, month: number, day: number): number {
  const d = new Date(Date.UTC(2000, 0, 1));
  d.setUTCFullYear(year, month - 1, day);
  const js = d.getUTCDay();
  return js === 0 ? 7 : js;
}

/**
 * S7 PDU builder and parser. Each builder takes the next PDU reference from {@link sequence}.
 */
export class S7Protocol {
  /** The PDU reference of the last request built. */
  sequence = 0;

  nextSequence(): number {
    this.sequence = (this.sequence + 1) & 0xffff;
    return this.sequence;
  }

  /** Throw when a response carries another PDU reference than the last request. */
  validatePduReference(responseSequence: number): void {
    S7Protocol.checkPduReference(this.sequence, responseSequence);
  }

  /** Check a reply's reference against its request's; references wrap around after 0xFFFF. */
  static checkPduReference(expected: number, responseSequence: number): void {
    const behind = (expected - responseSequence) & 0xffff;
    if (behind === 0) return;
    if (behind < 0x8000) {
      throw new S7StalePacketError(`Stale packet: expected sequence ${expected}, got ${responseSequence}`);
    }
    throw new S7PacketLostError(`Packet lost: expected sequence ${expected}, got ${responseSequence}`);
  }

  buildReadRequest(area: S7Area, dbNumber: number, start: number, wordLen: S7WordLen, count: number): Buffer {
    const address = encodeAddress(area, dbNumber, start, wordLen, count);
    return Buffer.concat([
      header(S7PDUType.REQUEST, this.nextSequence(), 14, 0),
      Buffer.from([S7Function.READ_AREA, 0x01]),
      address,
    ]);
  }

  /** A multi-item READ_AREA request of byte ranges: [area, db, start, length] per item. */
  buildMultiReadRequest(items: ReadonlyArray<readonly [number, number, number, number]>): Buffer {
    const specs = items.map(([area, db, start, length]) =>
      encodeAddress(area as S7Area, db, start, S7WordLen.BYTE, length),
    );
    const params = Buffer.concat([Buffer.from([S7Function.READ_AREA, items.length & 0xff]), ...specs]);
    return Buffer.concat([header(S7PDUType.REQUEST, this.nextSequence(), params.length, 0), params]);
  }

  /** The data of each item of a multi-item read response; throws when an item failed. */
  extractMultiReadData(response: S7Response, blockCount: number): Buffer[] {
    const raw = response.rawData ?? Buffer.alloc(0);
    if (raw.length === 0) throw new S7ProtocolError("No raw data in multi-read response");
    S7Protocol.validateAreaResponse(response, S7Function.READ_AREA, blockCount);
    const results: Buffer[] = [];
    let offset = 0;
    for (let i = 0; i < blockCount; i++) {
      if (offset + 4 > raw.length) throw new S7ProtocolError(`Multi-read response truncated at item ${i}`);
      const returnCode = raw[offset];
      const transportSize = raw[offset + 1];
      const bitLength = raw.readUInt16BE(offset + 2);
      offset += 4;
      if (returnCode !== 0xff) {
        throw new S7ProtocolError(
          `Multi-read item ${i} failed: ${getReturnCodeDescription(returnCode)} (0x${returnCode.toString(16).padStart(2, "0")})`,
          returnCode,
        );
      }
      const byteLength = transportSize === 0x04 ? Math.floor(bitLength / 8) : bitLength;
      if (offset + byteLength > raw.length) throw new S7ProtocolError(`Multi-read data truncated at item ${i}`);
      results.push(Buffer.from(raw.subarray(offset, offset + byteLength)));
      offset += byteLength;
      if (i < blockCount - 1 && byteLength % 2 !== 0) offset += 1;
    }
    return results;
  }

  buildWriteRequest(area: S7Area, dbNumber: number, start: number, wordLen: S7WordLen, data: Uint8Array): Buffer {
    const itemSize = getSizeBytes(wordLen, 1);
    if (data.length % itemSize) throw new RangeError("Write data length must be a multiple of the element width");
    const count = data.length / itemSize;
    const address = encodeAddress(area, dbNumber, start, wordLen, count);
    const transportSize = WRITE_TRANSPORT_SIZE.get(wordLen) ?? 0x04;
    const dataLength = [0x03, 0x07, 0x09].includes(transportSize) ? data.length : data.length * 8;
    if (dataLength > 0xffff) throw new RangeError("Write data is too long for one item");
    const dataHead = Buffer.alloc(4);
    dataHead[1] = transportSize;
    dataHead.writeUInt16BE(dataLength, 2);
    return Buffer.concat([
      header(S7PDUType.REQUEST, this.nextSequence(), 14, 4 + data.length),
      Buffer.from([S7Function.WRITE_AREA, 0x01]),
      address,
      dataHead,
      data,
    ]);
  }

  buildSetupCommunicationRequest(maxAmqCaller = 1, maxAmqCallee = 1, pduLength = 480): Buffer {
    const params = Buffer.alloc(8);
    params[0] = S7Function.SETUP_COMMUNICATION;
    params.writeUInt16BE(maxAmqCaller, 2);
    params.writeUInt16BE(maxAmqCallee, 4);
    params.writeUInt16BE(pduLength, 6);
    return Buffer.concat([header(S7PDUType.REQUEST, this.nextSequence(), 8, 0), params]);
  }

  buildPlcControlRequest(operation: PlcControlOperation): Buffer {
    const params = CONTROL_PARAMS[operation];
    if (params === undefined) throw new RangeError(`Unknown PLC control operation: ${String(operation)}`);
    return Buffer.concat([header(S7PDUType.REQUEST, this.nextSequence(), params.length, 0), params]);
  }

  checkControlResponse(response: S7Response): void {
    if ((response.errorCode ?? 0) !== 0)
      throw new S7ProtocolError(`PLC control failed with error: ${response.errorCode}`, response.errorCode);
  }

  buildCompressRequest(): Buffer {
    return this.buildPlcControlRequest("compress");
  }

  buildCopyRamToRomRequest(): Buffer {
    return this.buildPlcControlRequest("copy_ram_to_rom");
  }

  buildStartUploadRequest(blockType: number, blockNum: number): Buffer {
    assertByte(blockType, "block_type must fit in one byte");
    if (!Number.isInteger(blockNum) || blockNum < 0 || blockNum > 99999)
      throw new RangeError("block_num must be between 0 and 99999");
    const blockAddr = Buffer.concat([ascii("_0"), Buffer.from([blockType]), ascii(pad5(blockNum)), ascii("A")]);
    const params = Buffer.concat([
      Buffer.from([S7Function.START_UPLOAD]),
      Buffer.alloc(7),
      Buffer.from([blockAddr.length]),
      blockAddr,
    ]);
    return Buffer.concat([header(S7PDUType.REQUEST, this.nextSequence(), params.length, 0), params]);
  }

  buildUploadRequest(uploadId: number): Buffer {
    assertByte(uploadId, "uploadId must fit in one byte");
    const params = Buffer.concat([Buffer.from([S7Function.UPLOAD]), Buffer.alloc(6), Buffer.from([uploadId])]);
    return Buffer.concat([header(S7PDUType.REQUEST, this.nextSequence(), params.length, 0), params]);
  }

  buildEndUploadRequest(uploadId: number): Buffer {
    assertByte(uploadId, "uploadId must fit in one byte");
    const params = Buffer.concat([Buffer.from([S7Function.END_UPLOAD]), Buffer.alloc(6), Buffer.from([uploadId])]);
    return Buffer.concat([header(S7PDUType.REQUEST, this.nextSequence(), params.length, 0), params]);
  }

  parseStartUploadResponse(response: S7Response): { uploadId: number; blockLength: number } {
    const raw = response.rawParameters ?? Buffer.alloc(0);
    if (raw.length !== 16 || raw[0] !== S7Function.START_UPLOAD)
      throw new S7ProtocolError("Invalid start-upload response parameters");
    const text = raw.subarray(11, 16).toString("latin1");
    const blockLength = pythonInt(text);
    if (blockLength === undefined || raw.subarray(11, 16).some((b) => b > 0x7f)) {
      throw new S7ProtocolError("Invalid start-upload block length");
    }
    return { uploadId: raw[7], blockLength: blockLength };
  }

  /** Validate and decode one upload response fragment: the payload and whether it was the last. */
  parseUploadFragment(
    response: S7Response,
    options: { firstFragment?: boolean; includeBlockHeader?: boolean } = {},
  ): [Buffer, boolean] {
    const raw = response.rawParameters ?? Buffer.alloc(0);
    if (raw.length !== 2 || raw[0] !== S7Function.UPLOAD || (raw[1] !== 0 && raw[1] !== 1)) {
      throw new S7ProtocolError("Invalid upload response parameters");
    }
    const data = response.rawData ?? Buffer.alloc(0);
    if (data.length < 4) throw new S7ProtocolError("Upload response data is truncated");
    const declared = data.readUInt16BE(0);
    const marker = data.readUInt16BE(2);
    if (marker !== 0x00fb) throw new S7ProtocolError("Invalid upload response data marker");
    if (declared !== data.length - 4) throw new S7ProtocolError("Upload response data length mismatch");
    let payload = data.subarray(4);
    if (options.firstFragment && !options.includeBlockHeader) {
      if (payload.length < 36) throw new S7ProtocolError("First upload response is missing its compact block header");
      payload = payload.subarray(36);
    }
    return [Buffer.from(payload), raw[1] === 0];
  }

  parseUploadResponse(response: S7Response): Buffer {
    return this.parseUploadFragment(response)[0];
  }

  checkEndUploadResponse(response: S7Response): void {
    const raw = response.rawParameters ?? Buffer.alloc(0);
    if (!(raw.length === 1 && raw[0] === S7Function.END_UPLOAD))
      throw new S7ProtocolError("Invalid end-upload response");
    if ((response.rawData ?? Buffer.alloc(0)).length)
      throw new S7ProtocolError("End-upload response must not contain data");
  }

  buildDownloadRequest(blockType: number, blockNum: number, blockData: Uint8Array): Buffer {
    if (
      !(Number.isInteger(blockType) && blockType >= 0 && blockType <= 0xff) ||
      !(Number.isInteger(blockNum) && blockNum >= 0 && blockNum <= 99999)
    ) {
      throw new RangeError("Invalid block type or number");
    }
    if (blockData.length > 999999) throw new RangeError("Block is too large for the download request");
    let mc7Size: number;
    if (blockData.length >= 36 && blockData[2] === 1 && blockData[4] === 5) {
      mc7Size = (blockData[34] << 8) | blockData[35];
    } else {
      mc7Size = blockData.length >= 36 ? blockData.length - 36 : blockData.length;
    }
    return this.buildDownloadRequestSizes(blockType, blockNum, blockData.length, mc7Size);
  }

  /** The request-download PDU for a block with these load and MC7 sizes. */
  buildDownloadRequestSizes(blockType: number, blockNum: number, loadSize: number, mc7Size: number): Buffer {
    if (mc7Size > 999999) throw new RangeError("MC7 size is too large for the download request");
    if (loadSize > 999999) throw new RangeError("Block is too large for the download request");
    const blockAddr = Buffer.concat([ascii("_0"), Buffer.from([blockType]), ascii(pad5(blockNum)), ascii("P")]);
    const sizes = ascii("1" + String(loadSize).padStart(6, "0") + String(mc7Size).padStart(6, "0"));
    const params = Buffer.concat([
      Buffer.from([S7Function.REQUEST_DOWNLOAD, 0, 1]),
      Buffer.alloc(5),
      Buffer.from([0x09]),
      blockAddr,
      Buffer.from([0x0d]),
      sizes,
    ]);
    return Buffer.concat([header(S7PDUType.REQUEST, this.nextSequence(), params.length, 0), params]);
  }

  /** Validate a PLC request for a download slice or the download end; returns its PDU reference. */
  static parseDownloadServiceRequest(pdu: Uint8Array, func: number, blockNum: number, blockType = 0x41): number {
    const buf = Buffer.from(pdu.buffer, pdu.byteOffset, pdu.byteLength);
    if (buf.length !== 28 || buf[0] !== 0x32 || buf[1] !== S7PDUType.REQUEST)
      throw new S7ProtocolError("Invalid PLC download request header");
    const sequence = buf.readUInt16BE(4);
    const paramLen = buf.readUInt16BE(6);
    const dataLen = buf.readUInt16BE(8);
    if (paramLen !== 18 || dataLen !== 0) throw new S7ProtocolError("Invalid PLC download request lengths");
    const params = buf.subarray(10);
    const expected = Buffer.concat([
      Buffer.from([func, 0, 0, 0, 0, 0, 0, 0, 9]),
      ascii("_0"),
      Buffer.from([blockType]),
      ascii(pad5(blockNum)),
      ascii("P"),
    ]);
    if (!params.equals(expected)) {
      throw new S7ProtocolError("Unexpected PLC download request");
    }
    return sequence;
  }

  /** Reply to a PLC DOWNLOAD_BLOCK request with one fragment. */
  static buildDownloadFragmentResponse(sequence: number, isLast: boolean, data: Uint8Array): Buffer {
    if (!(sequence >= 0 && sequence <= 0xffff) || data.length > 0xffff)
      throw new RangeError("Invalid download response sequence or payload length");
    const payload = Buffer.concat([u16be(data.length), u16be(0x00fb), data]);
    const head = Buffer.alloc(12);
    head[0] = 0x32;
    head[1] = S7PDUType.ACK_DATA;
    head.writeUInt16BE(sequence, 4);
    head.writeUInt16BE(2, 6);
    head.writeUInt16BE(payload.length, 8);
    return Buffer.concat([head, Buffer.from([S7Function.DOWNLOAD_BLOCK, isLast ? 0 : 1]), payload]);
  }

  /** Acknowledge the PLC's DOWNLOAD_ENDED request. */
  static buildDownloadEndedResponse(sequence: number): Buffer {
    if (!(sequence >= 0 && sequence <= 0xffff)) throw new RangeError("Invalid download response sequence");
    const head = Buffer.alloc(12);
    head[0] = 0x32;
    head[1] = S7PDUType.ACK_DATA;
    head.writeUInt16BE(sequence, 4);
    head.writeUInt16BE(1, 6);
    return Buffer.concat([head, Buffer.from([S7Function.DOWNLOAD_ENDED])]);
  }

  /**
   * PLC_CONTROL `_INSE` (insert block) request that activates a downloaded block, in native Snap7's layout
   * (python-snap7 has no insert; s7-lean's `encodeInsertBlock`).
   */
  buildInsertBlockRequest(blockType: number, blockNum: number): Buffer {
    if (!(Number.isInteger(blockNum) && blockNum >= 0 && blockNum <= 99999))
      throw new RangeError("block_num must be between 0 and 99999");
    const params = Buffer.concat([
      Buffer.from([S7Function.PLC_CONTROL, 0, 0, 0, 0, 0, 0, 0xfd, 0, 10, 1, 0, 0x30, blockType]),
      ascii(pad5(blockNum)),
      Buffer.from([0x50, 5]),
      ascii("_INSE"),
    ]);
    return Buffer.concat([header(S7PDUType.REQUEST, this.nextSequence(), params.length, 0), params]);
  }

  buildDeleteBlockRequest(blockType: number, blockNum: number): Buffer {
    const service = ascii("_DELE");
    const blockSpec = ascii(blockType.toString(16).toUpperCase().padStart(2, "0") + pad5(blockNum) + "P");
    const params = Buffer.concat([
      Buffer.from([S7Function.PLC_CONTROL, 0, 0, 0, 0, 0, blockSpec.length, service.length, 0]),
      blockSpec,
      service,
    ]);
    return Buffer.concat([header(S7PDUType.REQUEST, this.nextSequence(), params.length, 0), params]);
  }

  buildListBlocksRequest(): Buffer {
    const params = userdataParams(0x43, S7UserDataSubfunction.LIST_ALL);
    return Buffer.concat([
      header(S7PDUType.USERDATA, this.nextSequence(), params.length, 4),
      params,
      EMPTY_REQUEST_DATA,
    ]);
  }

  buildListBlocksOfTypeRequest(blockType: number): Buffer {
    const params = userdataParams(0x43, S7UserDataSubfunction.LIST_BLOCKS_OF_TYPE);
    const data = dataSection(0xff, 0x09, Buffer.from([0x30, blockType]));
    return Buffer.concat([header(S7PDUType.USERDATA, this.nextSequence(), params.length, data.length), params, data]);
  }

  parseListBlocksResponse(response: S7Response): BlocksList {
    const result: BlocksList = {
      obCount: 0,
      fbCount: 0,
      fcCount: 0,
      sfbCount: 0,
      sfcCount: 0,
      dbCount: 0,
      sdbCount: 0,
    };
    const raw = response.data?.data ?? Buffer.alloc(0);
    if (raw.length !== 28)
      throw new S7ProtocolError("Block-count response must contain exactly seven entries (28 bytes)");
    const names: Record<number, keyof BlocksList> = {
      0x38: "obCount",
      0x41: "dbCount",
      0x42: "sdbCount",
      0x43: "fcCount",
      0x44: "sfcCount",
      0x45: "fbCount",
      0x46: "sfbCount",
    };
    const seen = new Set<number>();
    for (let offset = 0; offset < 28; offset += 4) {
      const indicator = raw[offset];
      const blockType = raw[offset + 1];
      const count = raw.readUInt16BE(offset + 2);
      const name = names[blockType];
      if (indicator !== 0x30 || name === undefined) throw new S7ProtocolError("Invalid block-count response entry");
      if (seen.has(blockType)) throw new S7ProtocolError("Duplicate block type in block-count response");
      seen.add(blockType);
      result[name] = count;
    }
    return result;
  }

  parseListBlocksOfTypeResponse(response: S7Response): number[] {
    const raw = response.data?.data ?? Buffer.alloc(0);
    if (raw.length === 0) return [];
    if (raw.length % 4 !== 0) throw new S7ProtocolError("Block-list response length is not a multiple of four");
    const result: number[] = [];
    for (let offset = 0; offset + 4 <= raw.length; offset += 4) result.push(raw.readUInt16BE(offset));
    return result;
  }

  buildGetBlockInfoRequest(blockType: number, blockNum: number): Buffer {
    const params = userdataParams(0x43, S7UserDataSubfunction.BLOCK_INFO);
    const payload = Buffer.concat([Buffer.from([0x30, blockType]), ascii(pad5(blockNum)), ascii("A")]);
    const data = dataSection(0xff, 0x09, payload);
    return Buffer.concat([header(S7PDUType.USERDATA, this.nextSequence(), params.length, data.length), params, data]);
  }

  parseGetBlockInfoResponse(response: S7Response): BlockInfo {
    const raw = response.data?.data ?? Buffer.alloc(0);
    if (raw.length !== 78) throw new S7ProtocolError("Block-info response must contain exactly 78 bytes");
    return {
      blkType: raw[1],
      subBlkType: raw[11],
      blkFlags: raw[9],
      blkLang: raw[10],
      blkNumber: raw.readUInt16BE(12),
      loadSize: raw.readUInt32BE(14),
      sbbLength: raw.readUInt16BE(34),
      localData: raw.readUInt16BE(38),
      mc7Size: raw.readUInt16BE(40),
      version: raw[66],
      checksum: raw.readUInt16BE(68),
      codeDate: Buffer.from(raw.subarray(22, 28)),
      intfDate: Buffer.from(raw.subarray(28, 34)),
      author: Buffer.from(raw.subarray(42, 50)),
      family: Buffer.from(raw.subarray(50, 58)),
      header: Buffer.from(raw.subarray(58, 66)),
    };
  }

  buildReadSzlRequest(szlId: number, szlIndex: number): Buffer {
    const params = userdataParams(0x44, S7UserDataSubfunction.READ_SZL);
    const ids = Buffer.alloc(4);
    ids.writeUInt16BE(szlId & 0xffff, 0);
    ids.writeUInt16BE(szlIndex & 0xffff, 2);
    const data = dataSection(0xff, 0x09, ids);
    return Buffer.concat([header(S7PDUType.USERDATA, this.nextSequence(), params.length, data.length), params, data]);
  }

  /** The continuation request of a fragmented USER_DATA answer. */
  buildUserdataFollowupRequest(group: number, subfunction: number, sequenceNumber: number): Buffer {
    const params = Buffer.from([
      0x00,
      0x01,
      0x12,
      0x08,
      0x12,
      0x40 | (group & 0x0f),
      subfunction,
      sequenceNumber,
      0,
      0,
      0,
      0,
    ]);
    return Buffer.concat([
      header(S7PDUType.USERDATA, this.nextSequence(), params.length, 4),
      params,
      EMPTY_REQUEST_DATA,
    ]);
  }

  parseReadSzlResponse(
    response: S7Response,
    firstFragment = true,
  ): { szl_id: number; szl_index: number; data: Buffer } {
    const raw = response.data?.data ?? Buffer.alloc(0);
    if (!firstFragment) return { szl_id: 0, szl_index: 0, data: Buffer.from(raw) };
    if (raw.length < 4) return { szl_id: 0, szl_index: 0, data: Buffer.alloc(0) };
    return { szl_id: raw.readUInt16BE(0), szl_index: raw.readUInt16BE(2), data: Buffer.from(raw.subarray(4)) };
  }

  buildGetClockRequest(): Buffer {
    const params = userdataParams(0x47, S7UserDataSubfunction.GET_CLOCK);
    return Buffer.concat([
      header(S7PDUType.USERDATA, this.nextSequence(), params.length, 4),
      params,
      EMPTY_REQUEST_DATA,
    ]);
  }

  /**
   * The set-clock request. The date is taken in local time fields, as python-snap7 takes a naive datetime.
   */
  buildSetClockRequest(dt: Date | PlcDateTime): Buffer {
    const t =
      dt instanceof Date
        ? {
            year: dt.getFullYear(),
            month: dt.getMonth() + 1,
            day: dt.getDate(),
            hour: dt.getHours(),
            minute: dt.getMinutes(),
            second: dt.getSeconds(),
            millisecond: dt.getMilliseconds(),
          }
        : dt;
    if (!(t.year >= 1990 && t.year <= 2089)) throw new RangeError(`S7 clock supports years 1990-2089, got ${t.year}`);
    const bcd = (v: number): number => ((Math.floor(v / 10) << 4) | (v % 10)) & 0xff;
    const weekday = (isoWeekday(t.year, t.month, t.day) % 7) + 1;
    const time = Buffer.from([
      0x00,
      0x19,
      bcd(t.year % 100),
      bcd(t.month),
      bcd(t.day),
      bcd(t.hour),
      bcd(t.minute),
      bcd(t.second),
      bcd(Math.floor(t.millisecond / 10)),
      ((t.millisecond % 10) << 4) | weekday,
    ]);
    const params = userdataParams(0x47, S7UserDataSubfunction.SET_CLOCK);
    const data = dataSection(0xff, 0x09, time);
    return Buffer.concat([header(S7PDUType.USERDATA, this.nextSequence(), params.length, data.length), params, data]);
  }

  /** The PLC clock of a get-clock answer. */
  parseGetClockResponse(response: S7Response): PlcDateTime {
    return decodeClockPayload(response.data?.data ?? Buffer.alloc(0));
  }

  /** Encode a session password: pad with spaces, XOR with 0x55 and chain every byte with the one two before. */
  static encodePassword(password: string): Buffer {
    if (!/^[\x00-\x7f]*$/.test(password))
      throw new RangeError("Session password must contain between one and eight ASCII characters");
    const raw = Buffer.from(password, "latin1");
    if (raw.length < 1 || raw.length > 8)
      throw new RangeError("Session password must contain between one and eight ASCII characters");
    const padded = Buffer.alloc(8, 0x20);
    raw.copy(padded);
    const encoded = Buffer.alloc(8);
    for (let i = 0; i < 8; i++) encoded[i] = padded[i] ^ 0x55 ^ (i >= 2 ? encoded[i - 2] : 0);
    return encoded;
  }

  buildSetSessionPasswordRequest(encodedPassword: Uint8Array): Buffer {
    if (encodedPassword.length !== 8) throw new RangeError("Encoded session password must contain eight bytes");
    const params = userdataParams(0x45, S7UserDataSubfunction.SET_SESSION_PASSWORD);
    const data = dataSection(0xff, 0x09, encodedPassword);
    return Buffer.concat([header(S7PDUType.USERDATA, this.nextSequence(), params.length, data.length), params, data]);
  }

  buildClearSessionPasswordRequest(): Buffer {
    const params = userdataParams(0x45, S7UserDataSubfunction.CLEAR_SESSION_PASSWORD);
    return Buffer.concat([
      header(S7PDUType.USERDATA, this.nextSequence(), params.length, 4),
      params,
      EMPTY_REQUEST_DATA,
    ]);
  }

  /** Check a USER_DATA response's parameter error, function and data return code. */
  checkUserdataResponse(
    response: S7Response,
    expectedGroup?: number,
    expectedSubfunction?: number,
    options: { acceptNullAck?: boolean } = {},
  ): void {
    const params = response.parameters;
    if (params === null || params === undefined) throw new S7ProtocolError("Missing USERDATA response parameters");
    const paramError = params.errorCode ?? 0;
    if (paramError !== 0) {
      throw new S7ProtocolError(
        `USERDATA request failed: ${getProtocolErrorMessage(paramError)} (0x${paramError.toString(16).padStart(4, "0")})`,
        paramError,
      );
    }
    const ldu = params.lastDataUnit ?? 0;
    if (ldu !== 0 && ldu !== 1)
      throw new S7ProtocolError(`Invalid USERDATA last data unit value 0x${ldu.toString(16).padStart(2, "0")}`);
    if (expectedGroup !== undefined && params.group !== expectedGroup)
      throw new S7ProtocolError("Unexpected USERDATA response function group");
    if (expectedSubfunction !== undefined && params.subfunction !== expectedSubfunction) {
      throw new S7ProtocolError("Unexpected USERDATA response subfunction");
    }
    if (SINGLE_RESPONSE_SERVICES.has(`${expectedGroup}:${expectedSubfunction}`) && ldu !== 0) {
      throw new S7ProtocolError("USERDATA response announces more data for a service that is never fragmented");
    }
    const data = response.data;
    if (data === null || data === undefined) throw new S7ProtocolError("Missing USERDATA response data");
    const returnCode = data.returnCode ?? 0xff;
    const nullAck =
      options.acceptNullAck === true &&
      returnCode === 0x0a &&
      (data.transportSize ?? 0) === 0 &&
      (data.dataLength ?? 0) === 0;
    if (returnCode !== 0xff && !nullAck) {
      throw new S7ProtocolError(
        `USERDATA request failed: ${getReturnCodeDescription(returnCode)} (0x${returnCode.toString(16).padStart(2, "0")})`,
        returnCode,
      );
    }
    if (returnCode === 0xff && data.transportSize !== 0x09) {
      throw new S7ProtocolError(
        `Invalid USERDATA response transport size 0x${(data.transportSize ?? 0).toString(16).padStart(2, "0")} (expected 0x09)`,
      );
    }
  }

  /** Require a follow-up fragment to keep the first fragment's data-unit reference. */
  static checkDataUnitReference(params: ResponseParameters | null, first: number | undefined): void {
    if (first === undefined || params === null) return;
    if (params.dataUnitReference !== first)
      throw new S7ProtocolError("USERDATA fragment changes the data-unit reference of the conversation");
  }

  /** Parse an ACK, ACK_DATA or USER_DATA response PDU. */
  parseResponse(pdu: Uint8Array): S7Response {
    const buf = Buffer.from(pdu.buffer, pdu.byteOffset, pdu.byteLength);
    if (buf.length < 10) throw new S7ProtocolError("PDU too short for S7 response header");
    const pduType = buf[1];
    let errorClass = 0;
    let errorCode = 0;
    let offset: number;
    if (pduType === S7PDUType.USERDATA) {
      offset = 10;
    } else {
      if (buf.length < 12) throw new S7ProtocolError("PDU too short for ACK/ACK_DATA header");
      errorClass = buf[10];
      errorCode = buf[11];
      offset = 12;
    }
    const protocolId = buf[0];
    const sequence = buf.readUInt16BE(4);
    const paramLen = buf.readUInt16BE(6);
    const dataLen = buf.readUInt16BE(8);
    if (protocolId !== 0x32) throw new S7ProtocolError(`Invalid protocol ID: 0x${protocolId.toString(16)}`);
    if (pduType !== S7PDUType.ACK && pduType !== S7PDUType.ACK_DATA && pduType !== S7PDUType.USERDATA) {
      throw new S7ProtocolError(`Expected response PDU, got ${pduType}`);
    }
    const combined = (errorClass << 8) | errorCode;
    if (combined !== 0) {
      throw new S7ProtocolError(
        `S7 protocol error (class=0x${errorClass.toString(16).padStart(2, "0")}, code=0x${errorCode.toString(16).padStart(2, "0")}): ${getProtocolErrorMessage(combined)}`,
        combined,
      );
    }
    const response: S7Response = {
      sequence,
      paramLength: paramLen,
      dataLength: dataLen,
      parameters: null,
      data: null,
      errorCode: combined,
    };
    if (paramLen > 0) {
      if (offset + paramLen > buf.length) throw new S7ProtocolError("Parameter section extends beyond PDU");
      const params = Buffer.from(buf.subarray(offset, offset + paramLen));
      response.rawParameters = params;
      response.parameters = parseParameters(params);
      offset += paramLen;
    }
    if (dataLen > 0) {
      if (offset + dataLen > buf.length) throw new S7ProtocolError("Data section extends beyond PDU");
      const section = Buffer.from(buf.subarray(offset, offset + dataLen));
      const functionCode = response.parameters?.functionCode;
      if (functionCode === S7Function.WRITE_AREA) {
        response.data = { returnCode: section[0] };
      } else if (functionCode === S7Function.UPLOAD) {
        response.data = { data: section };
      } else {
        const validate = functionCode !== S7Function.READ_AREA || response.parameters?.itemCount === 1;
        response.data = parseDataSection(section, validate);
      }
      response.rawData = section;
      offset += dataLen;
    }
    if (offset !== buf.length) throw new S7ProtocolError("S7 response contains trailing bytes");
    if (pduType === S7PDUType.USERDATA)
      this.checkUserdataResponse(response, undefined, undefined, { acceptNullAck: true });
    return response;
  }

  /** The bytes of a single-item read response, checked against the requested size. */
  extractReadData(response: S7Response, wordLen: S7WordLen, count: number): Buffer {
    const data = response.data;
    if (!data || Object.keys(data).length === 0) throw new S7ProtocolError("No data in response");
    const returnCode = data.returnCode ?? 0;
    if (returnCode !== 0xff) {
      throw new S7ProtocolError(
        `Read operation failed: ${getReturnCodeDescription(returnCode)} (0x${returnCode.toString(16).padStart(2, "0")})`,
        returnCode,
      );
    }
    const raw = data.data ?? Buffer.alloc(0);
    S7Protocol.validateAreaResponse(response, S7Function.READ_AREA, 1);
    const expected = getSizeBytes(wordLen, count);
    if (raw.length !== expected)
      throw new S7ProtocolError(`Read response size mismatch: expected ${expected} bytes, received ${raw.length}`);
    const transportSize = data.transportSize;
    let expectedLength = wordLen === S7WordLen.BIT ? count : expected;
    if (transportSize === 0x04 || transportSize === 0x05) {
      expectedLength = expected * 8;
    } else if (!(
      transportSize === 0x03 ||
      transportSize === 0x06 ||
      transportSize === 0x07 ||
      transportSize === 0x09
    )) {
      throw new S7ProtocolError("Invalid read response transport size");
    }
    if (data.dataLength !== expectedLength)
      throw new S7ProtocolError("Read response declared length does not match requested size");
    return Buffer.from(raw);
  }

  /** Require the response to acknowledge the requested function and item count. */
  static validateAreaResponse(response: S7Response, func: S7Function, count: number): void {
    const params = response.parameters ?? {};
    if (params.functionCode !== func) throw new S7ProtocolError("Unexpected S7 response function");
    if (params.itemCount !== count) throw new S7ProtocolError("Unexpected S7 response item count");
  }

  checkWriteResponse(response: S7Response): void {
    const headerError = response.errorCode ?? 0;
    if (headerError !== 0)
      throw new S7ProtocolError(
        `Write operation failed with S7 error code: 0x${headerError.toString(16).padStart(4, "0")}`,
        headerError,
      );
    S7Protocol.validateAreaResponse(response, S7Function.WRITE_AREA, 1);
    if ((response.rawData ?? Buffer.alloc(0)).length !== 1)
      throw new S7ProtocolError("Write response must contain one item acknowledgement");
    const data = response.data;
    if (!data) throw new S7ProtocolError("Missing write acknowledgement");
    const returnCode = data.returnCode ?? 0;
    if (returnCode !== 0xff) {
      throw new S7ProtocolError(
        `Write operation failed: ${getReturnCodeDescription(returnCode)} (0x${returnCode.toString(16).padStart(2, "0")})`,
        returnCode,
      );
    }
  }
}

const WRITE_TRANSPORT_SIZE = new Map<number, number>([
  [S7WordLen.BIT, 0x03],
  [S7WordLen.BYTE, 0x04],
  [S7WordLen.CHAR, 0x09],
  [S7WordLen.WORD, 0x04],
  [S7WordLen.INT, 0x05],
  [S7WordLen.DWORD, 0x04],
  [S7WordLen.DINT, 0x05],
  [S7WordLen.REAL, 0x07],
  [S7WordLen.COUNTER, 0x09],
  [S7WordLen.TIMER, 0x09],
  [S7WordLen.COUNTER_200, 0x04],
  [S7WordLen.TIMER_200, 0x04],
]);

/** Python's int() on an ASCII text: optional spaces and sign, digits with single underscores between them. */
export function pythonInt(text: string): number | undefined {
  const trimmed = text.replace(/^[\s]+|[\s]+$/g, "");
  if (!/^[+-]?\d+(_\d+)*$/.test(trimmed)) return undefined;
  return Number.parseInt(trimmed.replace(/_/g, ""), 10);
}

function parseParameters(params: Buffer): ResponseParameters {
  if (params.length < 1) return {};
  if (params[0] === 0x00 && params.length >= 5 && params[2] === 0x12 && params[4] === 0x12) {
    if (params.length !== 12) throw new S7ProtocolError("USERDATA response parameters must contain exactly 12 bytes");
    if (params[1] !== 0x01 || params[3] !== 0x08 || (params[5] & 0xf0) !== 0x80)
      throw new S7ProtocolError("Invalid USERDATA response parameter header");
    return {
      group: params[5] & 0x0f,
      subfunction: params[6],
      sequenceNumber: params[7],
      dataUnitReference: params[8],
      lastDataUnit: params[9],
      errorCode: params.readUInt16BE(10),
    };
  }
  const functionCode = params[0];
  if (functionCode === S7Function.READ_AREA || functionCode === S7Function.WRITE_AREA) {
    if (params.length < 2)
      throw new S7ProtocolError(
        functionCode === S7Function.READ_AREA
          ? "Read response parameters too short"
          : "Write response parameters too short",
      );
    return { functionCode: functionCode, itemCount: params[1] };
  }
  if (functionCode === S7Function.SETUP_COMMUNICATION) {
    if (params.length < 8) throw new S7ProtocolError("Setup communication response parameters too short");
    return {
      functionCode: functionCode,
      maxAmqCaller: params.readUInt16BE(2),
      maxAmqCallee: params.readUInt16BE(4),
      pduLength: params.readUInt16BE(6),
    };
  }
  return { functionCode: functionCode };
}

function parseDataSection(section: Buffer, validateLength: boolean): ResponseData {
  if (section.length === 1) return { returnCode: section[0], transportSize: 0, dataLength: 0, data: Buffer.alloc(0) };
  if (section.length >= 4) {
    const returnCode = section[0];
    const transportSize = section[1];
    const dataLength = section.readUInt16BE(2);
    const byteLength = [0x00, 0x03, 0x06, 0x07, 0x09].includes(transportSize) ? dataLength : Math.floor(dataLength / 8);
    if (validateLength && 4 + byteLength > section.length) throw new S7ProtocolError("Data item is truncated");
    if (validateLength && 4 + byteLength < section.length)
      throw new S7ProtocolError("Data item contains trailing bytes");
    return {
      returnCode: returnCode,
      transportSize: transportSize,
      dataLength: dataLength,
      data: Buffer.from(section.subarray(4, 4 + byteLength)),
    };
  }
  return { rawData: section };
}

/** Decode the S7 clock payload: ten bytes (or eight in the legacy form) of BCD date and time. */
export function decodeClockPayload(raw: Uint8Array): PlcDateTime {
  let time: Uint8Array;
  if (raw.length === 10) time = raw.subarray(2);
  else if (raw.length === 8) time = raw.subarray(1);
  else throw new S7ProtocolError("Clock response must contain ten bytes (or eight in the legacy form)");
  const fromBcd = (v: number): number => {
    if (v >> 4 > 9 || (v & 0x0f) > 9) throw new S7ProtocolError("Clock response contains an invalid BCD timestamp");
    return (v >> 4) * 10 + (v & 0x0f);
  };
  const year = fromBcd(time[0]);
  const month = fromBcd(time[1]);
  const day = fromBcd(time[2]);
  const hour = fromBcd(time[3]);
  const minute = fromBcd(time[4]);
  const second = fromBcd(time[5]);
  let millisecond = 0;
  if (raw.length === 10) {
    const ones = time[7] >> 4;
    if (ones > 9) throw new S7ProtocolError("Clock response contains an invalid BCD timestamp");
    millisecond = fromBcd(time[6]) * 10 + ones;
  }
  const fullYear = year < 90 ? 2000 + year : 1900 + year;
  try {
    checkDate(fullYear, month, day, hour, minute, second);
  } catch {
    throw new S7ProtocolError("Clock response contains an invalid BCD timestamp");
  }
  return { year: fullYear, month, day, hour, minute, second, millisecond };
}
