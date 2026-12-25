/**
 * S7 errors, ported from python-snap7's snap7/error.py.
 */

/** Base class of every error this package raises for S7 failures. */
export class S7Error extends Error {
  readonly errorCode: number | undefined;
  constructor(message: string, errorCode?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.errorCode = errorCode;
  }
}

/** The connection to the S7 device failed or was lost. */
export class S7ConnectionError extends S7Error {}

/** An S7 PDU was malformed, unexpected or reported a failure. */
export class S7ProtocolError extends S7Error {}

/** An S7 operation timed out. */
export class S7TimeoutError extends S7Error {}

/** S7 authentication (session password) failed. */
export class S7AuthenticationError extends S7Error {}

/** A non-blocking request rate limit was reached. */
export class S7RateLimitError extends S7Error {}

/** A response carried an older PDU reference than the request. */
export class S7StalePacketError extends S7ProtocolError {}

/** A response carried a newer PDU reference than the request (a packet was lost). */
export class S7PacketLostError extends S7ProtocolError {}

export const S7_CLIENT_ERRORS: ReadonlyMap<number, string> = new Map<number, string>([
  [0x100000, "errNegotiatingPDU"],
  [0x200000, "errCliInvalidParams"],
  [0x300000, "errCliJobPending"],
  [0x400000, "errCliTooManyItems"],
  [0x500000, "errCliInvalidWordLen"],
  [0x600000, "errCliPartialDataWritten"],
  [0x700000, "errCliSizeOverPDU"],
  [0x800000, "errCliInvalidPlcAnswer"],
  [0x900000, "errCliAddressOutOfRange"],
  [0xa00000, "errCliInvalidTransportSize"],
  [0xb00000, "errCliWriteDataSizeMismatch"],
  [0xc00000, "errCliItemNotAvailable"],
  [0xd00000, "errCliInvalidValue"],
  [0xe00000, "errCliCannotStartPLC"],
  [0xf00000, "errCliAlreadyRun"],
  [0x1000000, "errCliCannotStopPLC"],
  [0x1100000, "errCliCannotCopyRamToRom"],
  [0x1200000, "errCliCannotCompress"],
  [0x1300000, "errCliAlreadyStop"],
  [0x1400000, "errCliFunNotAvailable"],
  [0x1500000, "errCliUploadSequenceFailed"],
  [0x1600000, "errCliInvalidDataSizeRecvd"],
  [0x1700000, "errCliInvalidBlockType"],
  [0x1800000, "errCliInvalidBlockNumber"],
  [0x1900000, "errCliInvalidBlockSize"],
  [0x1a00000, "errCliDownloadSequenceFailed"],
  [0x1b00000, "errCliInsertRefused"],
  [0x1c00000, "errCliDeleteRefused"],
  [0x1d00000, "errCliNeedPassword"],
  [0x1e00000, "errCliInvalidPassword"],
  [0x1f00000, "errCliNoPasswordToSetOrClear"],
  [0x2000000, "errCliJobTimeout"],
  [0x2100000, "errCliPartialDataRead"],
  [0x2200000, "errCliBufferTooSmall"],
  [0x2300000, "errCliFunctionRefused"],
  [0x2400000, "errCliDestroying"],
  [0x2500000, "errCliInvalidParamNumber"],
  [0x2600000, "errCliCannotChangeParam"],
]);

export const ISOTCP_ERRORS: ReadonlyMap<number, string> = new Map<number, string>([
  [0x10000, "errIsoConnect"],
  [0x20000, "errIsoDisconnect"],
  [0x30000, "errIsoInvalidPDU"],
  [0x40000, "errIsoInvalidDataSize"],
  [0x50000, "errIsoNullPointer"],
  [0x60000, "errIsoShortPacket"],
  [0x70000, "errIsoTooManyFragments"],
  [0x80000, "errIsoPduOverflow"],
  [0x90000, "errIsoSendPacket"],
  [0xa0000, "errIsoRecvPacket"],
  [0xb0000, "errIsoInvalidParams"],
]);

export const TCP_ERRORS: ReadonlyMap<number, string> = new Map<number, string>([
  [0x1, "evcServerStarted"],
  [0x2, "evcServerStopped"],
  [0x4, "evcListenerCannotStart"],
  [0x8, "evcClientAdded"],
  [0x10, "evcClientRejected"],
  [0x20, "evcClientNoRoom"],
  [0x40, "evcClientException"],
  [0x80, "evcClientDisconnected"],
  [0x100, "evcClientTerminated"],
  [0x200, "evcClientsDropped"],
]);

export const S7_SERVER_ERRORS: ReadonlyMap<number, string> = new Map<number, string>([
  [0x100000, "errSrvCannotStart"],
  [0x200000, "errSrvDBNullPointer"],
  [0x300000, "errSrvAreaAlreadyExists"],
  [0x400000, "errSrvUnknownArea"],
  [0x500000, "errSrvInvalidParams"],
  [0x600000, "errSrvTooManyDB"],
  [0x700000, "errSrvInvalidParamNumber"],
  [0x800000, "errSrvCannotChangeParam"],
]);

export const S7_PROTOCOL_ERROR_CODES: ReadonlyMap<number, string> = new Map<number, string>([
  [0x0, "No error"],
  [0x110, "Invalid block number"],
  [0x111, "Invalid request length"],
  [0x112, "Invalid parameter"],
  [0x113, "Invalid block type"],
  [0x114, "Block not found"],
  [0x115, "Block already exists"],
  [0x116, "Block is write-protected"],
  [0x117, "The block/operating system update is too large"],
  [0x118, "Invalid block number"],
  [0x119, "Incorrect password entered"],
  [0x11a, "PG resource error"],
  [0x11b, "PLC resource error"],
  [0x11c, "Protocol error"],
  [0x11d, "Too many blocks (module-related restriction)"],
  [0x11e, "There is no longer a connection to the database, or S7DOS handle is invalid"],
  [0x11f, "Result buffer too small"],
  [0x120, "End of block list"],
  [0x140, "Insufficient memory available"],
  [0x141, "Job cannot be processed because of a lack of resources"],
  [0x8001, "The requested service cannot be performed while the block is in the current status"],
  [0x8003, "S7 protocol error: Error occurred while transferring the block"],
  [0x8100, "Application, general error: Service unknown to remote module"],
  [0x8104, "This service is not implemented on the module or a frame error was reported"],
  [0x8204, "The type specification for the object is inconsistent"],
  [0x8205, "A copied block already exists and is not linked"],
  [0x8301, "Insufficient memory space or work memory on the module, or specified storage medium not accessible"],
  [0x8302, "Too few resources available or the processor resources are not available"],
  [0x8304, "No further parallel upload possible. There is a resource bottleneck"],
  [0x8305, "Function not available"],
  [0x8306, "Insufficient work memory (for copying, linking, loading AWP)"],
  [0x8307, "Not enough retentive work memory (for copying, linking, loading AWP)"],
  [0x8401, "S7 protocol error: Invalid service sequence (for example, loading or uploading a block)"],
  [0x8402, "Service cannot execute owing to status of the addressed object"],
  [0x8404, "S7 protocol: The function cannot be performed"],
  [0x8405, "Remote block is in DISABLE state (CFB). The function cannot be performed"],
  [0x8500, "S7 protocol error: Wrong frames"],
  [0x8503, "Alarm from the module: Service canceled prematurely"],
  [0x8701, "Error addressing the object on the communications partner (for example, area length error)"],
  [0x8702, "The requested service is not supported by the module"],
  [0x8703, "Access to object refused"],
  [0x8704, "Access error: Object damaged"],
  [0xd001, "Protocol error: Illegal job number"],
  [0xd002, "Parameter error: Illegal job variant"],
  [0xd003, "Parameter error: Debugging function not supported by module"],
  [0xd004, "Parameter error: Illegal job status"],
  [0xd005, "Parameter error: Illegal job termination"],
  [0xd006, "Parameter error: Illegal link disconnection ID"],
  [0xd007, "Parameter error: Illegal number of buffer elements"],
  [0xd008, "Parameter error: Illegal scan rate"],
  [0xd009, "Parameter error: Illegal number of executions"],
  [0xd00a, "Parameter error: Illegal trigger event"],
  [0xd00b, "Parameter error: Illegal trigger condition"],
  [0xd011, "Parameter error in path of the call environment: Block does not exist"],
  [0xd012, "Parameter error: Wrong address in block"],
  [0xd014, "Parameter error: Block being deleted/overwritten"],
  [0xd015, "Parameter error: Illegal tag address"],
  [0xd016, "Parameter error: Test jobs not possible, because of errors in user program"],
  [0xd017, "Parameter error: Illegal trigger number"],
  [0xd025, "Parameter error: Invalid path"],
  [0xd026, "Parameter error: Illegal access type"],
  [0xd027, "Parameter error: This number of data blocks is not permitted"],
  [0xd031, "Internal protocol error"],
  [0xd032, "Parameter error: Wrong result buffer length"],
  [0xd033, "Protocol error: Wrong job length"],
  [0xd03f, "Coding error: Error in parameter section (for example, reserve bytes not equal to 0)"],
  [0xd041, "Data error: Illegal status list ID"],
  [0xd042, "Data error: Illegal tag address"],
  [0xd043, "Data error: Referenced job not found, check job data"],
  [0xd044, "Data error: Illegal tag value, check job data"],
  [0xd045, "Data error: Exiting the ODIS control is not allowed in HOLD"],
  [0xd046, "Data error: Illegal measuring stage during run-time measurement"],
  [0xd047, "Data error: Illegal hierarchy in 'Read job list'"],
  [0xd048, "Data error: Illegal deletion ID in 'Delete job'"],
  [0xd049, "Invalid substitute ID in 'Replace job'"],
  [0xd04a, "Error executing 'program status'"],
  [0xd05f, "Coding error: Error in data section (for example, reserve bytes not equal to 0, ...)"],
  [0xd061, "Resource error: No memory space for job"],
  [0xd062, "Resource error: Job list full"],
  [0xd063, "Resource error: Trigger event occupied"],
  [0xd064, "Resource error: Not enough memory space for one result buffer element"],
  [0xd065, "Resource error: Not enough memory space for several result buffer elements"],
  [0xd066, "Resource error: The timer available for run-time measurement is occupied by another job"],
  [0xd067, "Resource error: Too many 'modify tag' jobs active (in particular multi-processor operation)"],
  [0xd081, "Function not permitted in current mode"],
  [0xd082, "Mode error: Cannot exit HOLD mode"],
  [0xd0a1, "Function not permitted in current protection level"],
  [0xd0a2, "Function not possible at present, because a function is running that modifies memory"],
  [0xd0a3, "Too many 'modify tag' jobs active on the I/O (in particular multi-processor operation)"],
  [0xd0a4, "'Forcing' has already been established"],
  [0xd0a5, "Referenced job not found"],
  [0xd0a6, "Job cannot be disabled/enabled"],
  [0xd0a7, "Job cannot be deleted, for example because it is currently being read"],
  [0xd0a8, "Job cannot be replaced, for example because it is currently being read or deleted"],
  [0xd0a9, "Job cannot be read, for example because it is currently being deleted"],
  [0xd0aa, "Time limit exceeded in processing operation"],
  [0xd0ab, "Invalid job parameters in process operation"],
  [0xd0ac, "Invalid job data in process operation"],
  [0xd0ad, "Operating mode already set"],
  [0xd0ae, "The job was set up over a different connection and can only be handled over this connection"],
  [0xd0c1, "At least one error has been detected while accessing the tag(s)"],
  [0xd0c2, "Change to STOP/HOLD mode"],
  [0xd0c3, "At least one error was detected while accessing the tag(s). Mode change to STOP/HOLD"],
  [0xd0c4, "Timeout during run-time measurement"],
  [0xd0c5, "Display of block stack inconsistent, because blocks were deleted/reloaded"],
  [0xd0c6, "Job was automatically deleted as the jobs it referenced have been deleted"],
  [0xd0c7, "The job was automatically deleted because STOP mode was exited"],
  [0xd0c8, "'Block status' aborted because of inconsistencies between test job and running program"],
  [0xd0c9, "Exit the status area by resetting OB90"],
  [0xd0ca, "Exiting the status range by resetting OB90 and access error reading tags before exiting"],
  [0xd0cb, "The output disable for the peripheral outputs has been activated again"],
  [0xd0cc, "The amount of data for the debugging functions is restricted by the time limit"],
  [0xd201, "Syntax error in block name"],
  [0xd202, "Syntax error in function parameters"],
  [0xd205, "Linked block already exists in RAM: Conditional copying is not possible"],
  [0xd206, "Linked block already exists in EPROM: Conditional copying is not possible"],
  [0xd208, "Maximum number of copied (not linked) blocks on module exceeded"],
  [0xd209, "(At least) one of the given blocks not found on the module"],
  [0xd20a, "The maximum number of blocks that can be linked with one job was exceeded"],
  [0xd20b, "The maximum number of blocks that can be deleted with one job was exceeded"],
  [0xd20c, "OB cannot be copied because the associated priority class does not exist"],
  [0xd20d, "SDB cannot be interpreted (for example, unknown number)"],
  [0xd20e, "No (further) block available"],
  [0xd20f, "Module-specific maximum block size exceeded"],
  [0xd210, "Invalid block number"],
  [0xd212, "Incorrect header attribute (run-time relevant)"],
  [0xd213, "Too many SDBs. Note the restrictions on the module being used"],
  [0xd216, "Invalid user program - reset module"],
  [0xd217, "Protection level specified in module properties not permitted"],
  [0xd218, "Incorrect attribute (active/passive)"],
  [0xd219, "Incorrect block lengths (for example, incorrect length of first section or of the whole block)"],
  [0xd21a, "Incorrect local data length or write-protection code faulty"],
  [0xd21b, "Module cannot compress or compression was interrupted early"],
  [0xd21d, "The volume of dynamic project data transferred is illegal"],
  [0xd21e, "Unable to assign parameters to a module (such as FM, CP). The system data could not be linked"],
  [0xd220, "Invalid programming language. Note the restrictions on the module being used"],
  [0xd221, "The system data for connections or routing are not valid"],
  [0xd222, "The system data of the global data definition contain invalid parameters"],
  [0xd223, "Error in instance data block for communication function block or maximum number of instance DBs exceeded"],
  [0xd224, "The SCAN system data block contains invalid parameters"],
  [0xd225, "The DP system data block contains invalid parameters"],
  [0xd226, "A structural error occurred in a block"],
  [0xd230, "A structural error occurred in a block"],
  [0xd231, "At least one loaded OB cannot be copied because the associated priority class does not exist"],
  [0xd232, "At least one block number of a loaded block is illegal"],
  [0xd234, "Block exists twice in the specified memory medium or in the job"],
  [0xd235, "The block contains an incorrect checksum"],
  [0xd236, "The block does not contain a checksum"],
  [0xd237, "You are about to load the block twice, i.e. a block with the same time stamp already exists on the CPU"],
  [0xd238, "At least one of the blocks specified is not a DB"],
  [0xd239, "At least one of the DBs specified is not available as a linked variant in the load memory"],
  [0xd23a, "At least one of the specified DBs is considerably different from the copied and linked variant"],
  [0xd240, "Coordination rules violated"],
  [0xd241, "The function is not permitted in the current protection level"],
  [0xd242, "Protection violation while processing F blocks"],
  [0xd250, "Update and module ID or version do not match"],
  [0xd251, "Incorrect sequence of operating system components"],
  [0xd252, "Checksum error"],
  [0xd253, "No executable loader available; update only possible using a memory card"],
  [0xd254, "Storage error in operating system"],
  [0xd280, "Error compiling block in S7-300 CPU"],
  [0xd2a1, "Another block function or a trigger on a block is active"],
  [0xd2a2, "A trigger is active on a block. Complete the debugging function first"],
  [0xd2a3, "The block is not active (linked), the block is occupied or the block is currently marked for deletion"],
  [0xd2a4, "The block is already being processed by another block function"],
  [0xd2a6, "It is not possible to save and change the user program simultaneously"],
  [0xd2a7, "The block has the attribute 'unlinked' or is not processed"],
  [0xd2a8, "An active debugging function is preventing parameters from being assigned to the CPU"],
  [0xd2a9, "New parameters are being assigned to the CPU"],
  [0xd2aa, "New parameters are currently being assigned to the modules"],
  [0xd2ab, "The dynamic configuration limits are currently being changed"],
  [0xd2ac, "A running active or deactivate assignment (SFC 12) is temporarily preventing R-KiR process"],
  [0xd2b0, "An error occurred while configuring in RUN (CiR)"],
  [0xd2c0, "The maximum number of technological objects has been exceeded"],
  [0xd2c1, "The same technology data block already exists on the module"],
  [0xd2c2, "Downloading the user program or downloading the hardware configuration is not possible"],
  [0xd401, "Information function unavailable"],
  [0xd402, "Information function unavailable"],
  [0xd403, "Service has already been logged on/off (Diagnostics/PMC)"],
  [0xd404, "Maximum number of nodes reached. No more logons possible for diagnostics/PMC"],
  [0xd405, "Service not supported or syntax error in function parameters"],
  [0xd406, "Required information currently unavailable"],
  [0xd407, "Diagnostics error occurred"],
  [0xd408, "Update aborted"],
  [0xd409, "Error on DP bus"],
  [0xd601, "Syntax error in function parameter"],
  [0xd602, "Incorrect password entered"],
  [0xd603, "The connection has already been legitimized"],
  [0xd604, "The connection has already been enabled"],
  [0xd605, "Legitimization not possible because password does not exist"],
  [0xd801, "At least one tag address is invalid"],
  [0xd802, "Specified job does not exist"],
  [0xd803, "Illegal job status"],
  [0xd804, "Illegal cycle time (illegal time base or multiple)"],
  [0xd805, "No more cyclic read jobs can be set up"],
  [0xd806, "The referenced job is in a state in which the requested function cannot be performed"],
  [
    0xd807,
    "Function aborted due to overload, meaning executing the read cycle takes longer than the set scan cycle time",
  ],
  [0xdc01, "Date and/or time invalid"],
  [0xe201, "CPU is already the master"],
  [0xe202, "Connect and update not possible due to different user program in flash module"],
  [0xe203, "Connect and update not possible due to different firmware"],
  [0xe204, "Connect and update not possible due to different memory configuration"],
  [0xe205, "Connect/update aborted due to synchronization error"],
  [0xe206, "Connect/update denied due to coordination violation"],
  [0xef01, "S7 protocol error: Error at ID2; only 00H permitted in job"],
  [0xef02, "S7 protocol error: Error at ID2; set of resources does not exist"],
]);

function hex(code: number, width: number): string {
  return "0x" + code.toString(16).padStart(width, "0");
}

/** Human-readable text of an S7 protocol-level error code (USERDATA or header error word). */
export function getProtocolErrorMessage(code: number): string {
  return S7_PROTOCOL_ERROR_CODES.get(code) ?? `Unknown protocol error: ${hex(code, 4)}`;
}

const CLIENT_ERRORS = new Map<number, string>([...S7_CLIENT_ERRORS, ...ISOTCP_ERRORS, ...TCP_ERRORS]);
const SERVER_ERRORS = new Map<number, string>([...S7_SERVER_ERRORS, ...ISOTCP_ERRORS, ...TCP_ERRORS]);
const ALL_ERRORS = new Map<number, string>([
  [0, "Success"],
  ...S7_CLIENT_ERRORS,
  ...ISOTCP_ERRORS,
  ...S7_SERVER_ERRORS,
]);

/** Text of a Snap7 error code. */
export function getErrorMessage(errorCode: number): string {
  return ALL_ERRORS.get(errorCode) ?? `Unknown error: ${hex(errorCode, 6)}`;
}

/** Text of a Snap7 error code in the context of a client, server or partner. */
export function errorText(error: number, context: "client" | "server" | "partner" = "client"): string {
  const table = context === "server" ? SERVER_ERRORS : CLIENT_ERRORS;
  return table.get(error) ?? `Unknown error: ${hex(error, 6)}`;
}

/** Throw the error that matches a nonzero Snap7 error code. */
export function checkError(code: number, context: "client" | "server" | "partner" = "client"): void {
  if (code === 0) return;
  const message = errorText(code, context);
  if (code === 0x00010000 || code === 0x00020000) throw new S7ConnectionError(message, code);
  if (code === 0x02000000) throw new S7TimeoutError(message, code);
  if (ISOTCP_ERRORS.has(code)) throw new S7ConnectionError(message, code);
  throw new S7Error(message, code);
}
