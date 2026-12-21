/**
 * Enums and records shared by the client, server and partner, ported from python-snap7's snap7/type.py.
 */

/** Snap7 parameter numbers for getParam/setParam. */
export enum Parameter {
  LocalPort = 1,
  RemotePort = 2,
  PingTimeout = 3,
  SendTimeout = 4,
  RecvTimeout = 5,
  WorkInterval = 6,
  SrcRef = 7,
  DstRef = 8,
  SrcTSap = 9,
  PDURequest = 10,
  MaxClients = 11,
  BSendTimeout = 12,
  BRecvTimeout = 13,
  RecoveryTime = 14,
  KeepAliveTime = 15,
}

/** Snap7 word lengths (transport sizes of an item specification). */
export enum WordLen {
  Bit = 0x01,
  Byte = 0x02,
  Char = 0x03,
  Word = 0x04,
  Int = 0x05,
  DWord = 0x06,
  DInt = 0x07,
  Real = 0x08,
  Counter = 0x1c,
  Timer = 0x1d,
}

/** Memory areas as the client addresses them. */
export enum Area {
  PE = 0x81,
  PA = 0x82,
  MK = 0x83,
  DB = 0x84,
  CT = 0x1c,
  TM = 0x1d,
}

/** The word length the client uses for an area: timers and counters are words, the rest bytes. */
export function areaWordLen(area: Area): WordLen {
  if (area === Area.TM) return WordLen.Timer;
  if (area === Area.CT) return WordLen.Counter;
  return WordLen.Byte;
}

/** Memory areas as the server registers them (different numbers from {@link Area}). */
export enum SrvArea {
  PE = 0,
  PA = 1,
  MK = 2,
  CT = 3,
  TM = 4,
  DB = 5,
}

/** Block type codes. */
export enum Block {
  OB = 0x38,
  DB = 0x41,
  SDB = 0x42,
  FC = 0x43,
  SFC = 0x44,
  FB = 0x45,
  SFB = 0x46,
}

export const SERVER_STATUSES: ReadonlyMap<number, string> = new Map([
  [0, "SrvStopped"],
  [1, "SrvRunning"],
  [2, "SrvError"],
]);

export const CPU_STATUSES: ReadonlyMap<number, string> = new Map([
  [0, "S7CpuStatusUnknown"],
  [4, "S7CpuStatusStop"],
  [8, "S7CpuStatusRun"],
]);

/** A server event (Snap7 TSrvEvent). */
export interface SrvEvent {
  EvtTime: number;
  EvtSender: number;
  EvtCode: number;
  EvtRetCode: number;
  EvtParam1: number;
  EvtParam2: number;
  EvtParam3: number;
  EvtParam4: number;
}

/** Block counts by type. */
export interface BlocksList {
  OBCount: number;
  FBCount: number;
  FCCount: number;
  SFBCount: number;
  SFCCount: number;
  DBCount: number;
  SDBCount: number;
}

/** Block metadata (Snap7 TS7BlockInfo). Dates and texts are the raw bytes. */
export interface BlockInfo {
  BlkType: number;
  /** The sub block type byte (not in snap7's TS7BlockInfo; s7-cli's `blocks info` prints it). */
  SubBlkType?: number;
  BlkNumber: number;
  BlkLang: number;
  BlkFlags: number;
  MC7Size: number;
  LoadSize: number;
  LocalData: number;
  SBBLength: number;
  CheckSum: number;
  Version: number;
  CodeDate: Buffer;
  IntfDate: Buffer;
  Author: Buffer;
  Family: Buffer;
  Header: Buffer;
}

/** One item of a multi-variable read or write (Snap7 TS7DataItem). */
export interface S7DataItem {
  Area: number;
  WordLen: number;
  Result: number;
  DBNumber: number;
  Start: number;
  Amount: number;
  /** Bytes read into, or written from. */
  Data: Buffer;
}

/** CPU identification (SZL 0x001C). */
export interface S7CpuInfo {
  ModuleTypeName: string;
  SerialNumber: string;
  ASName: string;
  Copyright: string;
  ModuleName: string;
}

/** SZL partial list header. */
export interface S7SZLHeader {
  LengthDR: number;
  NDR: number;
}

/** An SZL partial list: header and the record bytes. */
export interface S7SZL {
  Header: S7SZLHeader;
  Data: Buffer;
}

/** The list of available SZL ids. */
export interface S7SZLList {
  Header: S7SZLHeader;
  List: number[];
}

/** Order code and firmware version (SZL 0x0011). */
export interface S7OrderCode {
  OrderCode: string;
  V1: number;
  V2: number;
  V3: number;
}

/** Communication processor limits (SZL 0x0131 index 1). */
export interface S7CpInfo {
  MaxPduLength: number;
  MaxConnections: number;
  MaxMpiRate: number;
  MaxBusRate: number;
}

/** Protection level (SZL 0x0232 index 4). */
export interface S7Protection {
  sch_schal: number;
  sch_par: number;
  sch_rel: number;
  bart_sch: number;
  anl_sch: number;
}

/**
 * One record of SZL 0x0025, "assignment of process image partitions to OBs" (Siemens, S7-300/S7-400 system status
 * list). SZL 0x0025 is not a force table: no S7 CPU reports forced bits through an SZL.
 */
export interface ProcessImagePartition {
  /** Process image partition number (0 is OB 1's). */
  partition: number;
  /**
   * `PPI_use`: bit 0 inputs and bit 1 outputs are updated by the system for the OB, bit 2 inputs and bit 3 outputs
   * by SYNC_PI/SYNC_PO in a clock-synchronous interrupt OB.
   */
  usage: number;
  /** The OB the partition is assigned to. */
  ob: number;
}
