/**
 * Oracle answers for the S7 PDU kinds of s7-lean's decode.json: USER_DATA, upload, read, block lists and
 * information, clock, the request encoders, download and upload acknowledgements, PLC control and routing.
 */

import { S7Area, S7WordLen } from "../datatypes.js";
import { buildCotpCr } from "../iso.js";
import { S7Function, S7Protocol, decodeClockPayload, isoWeekday, supportsNullAck } from "../protocol.js";
import { buildRoutingTsaps, decodeCalledTsap } from "../routing.js";
import { type Answer, REJECT, accept, fromHex, nat, toHex } from "./util.js";

const BLOCK_TYPES = new Set([0x38, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46]);

/** A protocol whose next request carries reference REF. */
function protocolAt(reference: number): S7Protocol {
  const protocol = new S7Protocol();
  protocol.sequence = (reference - 1) & 0xffff;
  return protocol;
}

/** A USER_DATA response PDU around a payload, as python-snap7's consumer builds it for block payloads. */
export function userdataResponse(group: number, subfunction: number, payload: Uint8Array): Buffer {
  const params = Buffer.from([0x00, 0x01, 0x12, 0x08, 0x12, 0x80 | group, subfunction, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const data = Buffer.concat([Buffer.from([0xff, 0x09, payload.length >> 8, payload.length & 0xff]), payload]);
  const head = Buffer.from([0x32, 0x07, 0, 0, 0, 1, 0, params.length, data.length >> 8, data.length & 0xff]);
  return Buffer.concat([head, params, data]);
}

/** The parsed ACK/ACK_DATA response with the expected reference, as the client reads it. */
function response(reference: number, pdu: Buffer) {
  const protocol = protocolAt(reference + 1);
  protocol.sequence = reference;
  const parsed = protocol.parseResponse(pdu);
  protocol.validatePduReference(parsed.sequence);
  return { protocol, parsed };
}

/** s7-lean's job-response checks: header lengths exact, reference, no error, ACK_DATA (or any ACK), function. */
function strictAck(
  reference: number,
  pdu: Buffer,
  func: number,
  anyAck = false,
): { parameters: Buffer; data: Buffer } | undefined {
  if (pdu.length < 12 || pdu[0] !== 0x32 || (pdu[1] !== 2 && pdu[1] !== 3)) return undefined;
  const paramLength = pdu.readUInt16BE(6);
  const dataLength = pdu.readUInt16BE(8);
  if (12 + paramLength + dataLength !== pdu.length) return undefined;
  if (pdu.readUInt16BE(4) !== reference || pdu[10] !== 0 || pdu[11] !== 0) return undefined;
  if (!anyAck && pdu[1] !== 3) return undefined;
  const parameters = pdu.subarray(12, 12 + paramLength);
  if (parameters.length < 1 || parameters[0] !== func) return undefined;
  return { parameters, data: pdu.subarray(12 + paramLength) };
}

function enc(parts: string[]): Answer {
  const n = (i: number): number | undefined => nat(parts[i]);
  const verb = parts[0];
  const r = n(1);
  if (r === undefined) return REJECT;
  const p = protocolAt(r);
  const blockType = (i: number): number | undefined => {
    const t = n(i);
    return t !== undefined && BLOCK_TYPES.has(t) ? t : undefined;
  };
  const blockNumber = (i: number): number | undefined => {
    const v = n(i);
    return v !== undefined && v <= 99999 ? v : undefined;
  };
  const done = (pdu: Buffer): Answer => accept(toHex(pdu));
  switch (parts.length === 2 ? verb : "") {
    case "readclock":
      return done(p.buildGetClockRequest());
    case "listblocks":
      return done(p.buildListBlocksRequest());
    case "compress":
      return done(p.buildCompressRequest());
    case "copyramrom":
      return done(p.buildCopyRamToRomRequest());
    case "plcstop":
      return done(p.buildPlcControlRequest("stop"));
    case "plchot":
      return done(p.buildPlcControlRequest("hot_start"));
    case "plccold":
      return done(p.buildPlcControlRequest("cold_start"));
    case "dlended":
      return done(S7Protocol.buildDownloadEndedResponse(r));
  }
  if (verb === "listblocksoftype" && parts.length === 3) {
    const t = blockType(2);
    return t === undefined ? REJECT : done(p.buildListBlocksOfTypeRequest(t));
  }
  if ((verb === "blockinfo" || verb === "startupload" || verb === "insert") && parts.length === 4) {
    const t = blockType(2);
    const number = blockNumber(3);
    if (t === undefined || number === undefined) return REJECT;
    if (verb === "blockinfo") return done(p.buildGetBlockInfoRequest(t, number));
    if (verb === "startupload") return done(p.buildStartUploadRequest(t, number));
    return done(p.buildInsertBlockRequest(t, number));
  }
  if (verb === "szl" && parts.length === 4) {
    const id = n(2);
    const index = n(3);
    return id === undefined || index === undefined ? REJECT : done(p.buildReadSzlRequest(id, index));
  }
  if (verb === "szlnext" && parts.length === 3) {
    const sequence = n(2);
    return sequence === undefined ? REJECT : done(p.buildUserdataFollowupRequest(4, 1, sequence & 0xff));
  }
  if ((verb === "upload" || verb === "endupload") && parts.length === 3) {
    const id = n(2);
    if (id === undefined) return REJECT;
    return done(verb === "upload" ? p.buildUploadRequest(id & 0xff) : p.buildEndUploadRequest(id & 0xff));
  }
  if (verb === "download" && parts.length === 6) {
    const t = blockType(2);
    const number = blockNumber(3);
    const load = n(4);
    const mc7 = n(5);
    if (
      t === undefined ||
      number === undefined ||
      load === undefined ||
      mc7 === undefined ||
      load > 999999 ||
      mc7 > 999999
    )
      return REJECT;
    return done(p.buildDownloadRequestSizes(t, number, load, mc7));
  }
  if (verb === "dlfrag" && parts.length === 4) {
    const last = n(2);
    const payload = fromHex(parts[3]);
    if (last === undefined || payload === undefined || payload.length > 0xffff - 4) return REJECT;
    return done(S7Protocol.buildDownloadFragmentResponse(r, last !== 0, payload));
  }
  if (verb === "dbread" && parts.length === 5) {
    const db = n(2);
    const start = n(3);
    const size = n(4);
    if (db === undefined || start === undefined || size === undefined) return REJECT;
    if (size === 0 || size > 0xffff || start >= 2097152 || db > 0xffff) return REJECT;
    try {
      return done(p.buildReadRequest(S7Area.DB, db, start, S7WordLen.BYTE, size));
    } catch {
      return REJECT;
    }
  }
  if (verb === "routedcr" && parts.length === 8) {
    const localTsap = n(2);
    const first = n(3);
    const second = n(4);
    const address = fromHex(parts[5]);
    const tsap = n(6);
    const exponent = n(7);
    if ([localTsap, first, second, tsap, exponent].some((v) => v === undefined) || address === undefined) return REJECT;
    const target = { subnetFirst: first!, subnetSecond: second!, address, tsap: tsap! };
    try {
      buildRoutingTsaps(localTsap!, target);
    } catch {
      return REJECT;
    }
    return done(
      buildCotpCr({ srcRef: r, localTsap: localTsap!, remoteTsap: 0, tpduSize: exponent! & 0xff, routing: target }),
    );
  }
  return REJECT;
}

/** Answer one request of the core kinds, or undefined when the kind is not one of them. */
export function answerCore(parts: string[]): Answer | undefined {
  const [kind] = parts;
  switch (kind) {
    case "enc":
      return enc(parts.slice(1));
    case "userdata": {
      if (parts.length !== 5) return REJECT;
      const [r, g, s] = [nat(parts[1]), nat(parts[2]), nat(parts[3])];
      const pdu = fromHex(parts[4]);
      if (r === undefined || g === undefined || s === undefined || pdu === undefined) return REJECT;
      const { protocol, parsed } = response(r, pdu);
      if (pdu[1] !== 0x07) return REJECT;
      protocol.checkUserdataResponse(parsed, g, s, { acceptNullAck: supportsNullAck(g, s) });
      const params = parsed.parameters ?? {};
      return accept(
        String(params.sequence_number),
        params.last_data_unit ? "1" : "0",
        toHex(parsed.data?.data ?? Buffer.alloc(0)),
      );
    }
    case "upload": {
      if (parts.length !== 3) return REJECT;
      const r = nat(parts[1]);
      const pdu = fromHex(parts[2]);
      if (r === undefined || pdu === undefined) return REJECT;
      const { protocol, parsed } = response(r, pdu);
      if (pdu[1] !== 3) return REJECT;
      const [payload, last] = protocol.parseUploadFragment(parsed);
      return accept(last ? "1" : "0", toHex(payload));
    }
    case "read": {
      if (parts.length !== 4) return REJECT;
      const r = nat(parts[1]);
      const size = nat(parts[2]);
      const pdu = fromHex(parts[3]);
      if (r === undefined || size === undefined || pdu === undefined) return REJECT;
      if (strictAck(r, pdu, S7Function.READ_AREA) === undefined) return REJECT;
      const { protocol, parsed } = response(r, pdu);
      return accept(toHex(protocol.extractReadData(parsed, S7WordLen.BYTE, size)));
    }
    case "blockcounts":
    case "blocklist":
    case "blockinfo": {
      if (parts.length !== 2) return REJECT;
      const payload = fromHex(parts[1]);
      if (payload === undefined) return REJECT;
      const sub = kind === "blockcounts" ? 1 : kind === "blocklist" ? 2 : 3;
      const protocol = new S7Protocol();
      const parsed = protocol.parseResponse(userdataResponse(3, sub, payload));
      if (kind === "blockcounts") {
        const c = protocol.parseListBlocksResponse(parsed);
        return accept(...[c.OBCount, c.FBCount, c.FCCount, c.SFBCount, c.SFCCount, c.DBCount, c.SDBCount].map(String));
      }
      if (kind === "blocklist") return accept(...protocol.parseListBlocksOfTypeResponse(parsed).map(String));
      const i = protocol.parseGetBlockInfoResponse(parsed);
      return accept(
        ...[
          i.BlkNumber,
          i.MC7Size,
          i.LoadSize,
          i.LocalData,
          i.SBBLength,
          i.CheckSum,
          i.Version,
          i.BlkFlags,
          i.BlkLang,
        ].map(String),
      );
    }
    case "clock": {
      if (parts.length !== 2) return REJECT;
      const payload = fromHex(parts[1]);
      if (payload === undefined || payload.length !== 10) return REJECT;
      const t = decodeClockPayload(payload);
      const weekday = payload[9] & 0x0f;
      if (weekday < 1 || weekday > 7) return REJECT;
      void isoWeekday;
      return accept(...[t.year, t.month, t.day, t.hour, t.minute, t.second, t.millisecond, weekday].map(String));
    }
    case "dlreq": {
      if (parts.length !== 5) return REJECT;
      const [f, t, number] = [nat(parts[1]), nat(parts[2]), nat(parts[3])];
      const pdu = fromHex(parts[4]);
      if (
        f === undefined ||
        t === undefined ||
        number === undefined ||
        pdu === undefined ||
        !BLOCK_TYPES.has(t) ||
        number > 99999
      )
        return REJECT;
      S7Protocol.parseDownloadServiceRequest(pdu, f & 0xff, number, t);
      return accept();
    }
    case "startupresp": {
      if (parts.length !== 3) return REJECT;
      const r = nat(parts[1]);
      const pdu = fromHex(parts[2]);
      if (r === undefined || pdu === undefined) return REJECT;
      const ack = strictAck(r, pdu, S7Function.START_UPLOAD);
      if (ack === undefined || (ack.parameters.length !== 8 && ack.parameters.length !== 16) || ack.data.length !== 0)
        return REJECT;
      let load = "-";
      if (ack.parameters.length === 16) {
        const digits = ack.parameters.subarray(11, 16);
        if (digits.some((b) => b < 0x30 || b > 0x39)) return REJECT;
        load = String(Number.parseInt(digits.toString("latin1"), 10));
      }
      return accept(String(ack.parameters[7]), load);
    }
    case "endupresp": {
      if (parts.length !== 3) return REJECT;
      const r = nat(parts[1]);
      const pdu = fromHex(parts[2]);
      if (r === undefined || pdu === undefined) return REJECT;
      const ack = strictAck(r, pdu, S7Function.END_UPLOAD);
      return ack === undefined || ack.parameters.length !== 1 || ack.data.length !== 0 ? REJECT : accept();
    }
    case "ctrlresp": {
      if (parts.length !== 4) return REJECT;
      const r = nat(parts[1]);
      const f = nat(parts[2]);
      const pdu = fromHex(parts[3]);
      if (r === undefined || f === undefined || pdu === undefined) return REJECT;
      const ack = strictAck(r, pdu, f & 0xff, true);
      return ack === undefined || (ack.parameters.length !== 1 && ack.parameters.length !== 2) || ack.data.length !== 0
        ? REJECT
        : accept();
    }
    case "routedtsap": {
      if (parts.length !== 2) return REJECT;
      const tsap = fromHex(parts[1]);
      const target = tsap === undefined ? undefined : decodeCalledTsap(tsap);
      if (target === undefined) return REJECT;
      return accept(
        String(target.subnetFirst),
        String(target.subnetSecond),
        toHex(target.address),
        String(target.tsap),
      );
    }
  }
  return undefined;
}
