/**
 * A LOGO! 0BA7/0BA8 client, as python-snap7's `snap7.logo.Logo`: a classic S7 client that connects with
 * the TSAPs configured on the LOGO! and reads and writes its variable memory (DB 1) by VM address.
 */

import type { RequestOptions } from "../abort.js";
import { Client } from "../client.js";
import { Area, WordLen } from "../types.js";
import { decodeVm, encodeVm, parseAddress, vmAccess } from "./address.js";

const VM_DB = 1;

export class Logo extends Client {
  /**
   * Connect to the LOGO! at ADDRESS. TSAP_SNAP7 is this client's TSAP and TSAP_LOGO the LOGO!'s, as
   * configured in LOGO!Soft Comfort (10.00 = 0x1000, 20.00 = 0x2000).
   */
  override async connect(
    address: string,
    tsapSnap7: number,
    tsapLogo: number,
    tcpPort = 102,
    options: RequestOptions = {},
  ): Promise<this> {
    return this.connectTsap(address, tsapSnap7, tsapLogo, tcpPort, options);
  }

  /** The value at VM_ADDRESS (`V10.3`, `V10`, `VW12`, `VD20`). Words and double words are signed. */
  async read(vmAddress: string, options: RequestOptions = {}): Promise<number> {
    const a = parseAddress(vmAddress);
    const [start, size] = vmAccess(a);
    return decodeVm(a, await this.readArea(Area.DB, VM_DB, start, size, { signal: options.signal }));
  }

  /** Write VALUE to VM_ADDRESS. A bit write reads its byte first and sets the bit when VALUE is positive. */
  async write(vmAddress: string, value: number, options: RequestOptions = {}): Promise<void> {
    const { signal } = options;
    const a = parseAddress(vmAddress);
    const [start] = vmAccess(a);
    const current = a.wordLen === WordLen.Bit ? (await this.readArea(Area.DB, VM_DB, start, 1, { signal }))[0] : 0;
    await this.writeArea(Area.DB, VM_DB, start, encodeVm(a, value, current), { signal });
  }
}
