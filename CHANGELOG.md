# Changelog

## Unreleased

- Reading is up to 3 times as fast on an S7-1200 or S7-1500, for reads that take several requests: long reads now also
  send several requests at once, up to the number the PLC grants (an S7-1215C and an S7-1512SP: 3) and at most
  `maxParallel` (8). Before, only multi-variable reads did, by a number guessed from the PDU length. The client asks
  for a PDU length of 960 instead of 480, which halves the requests of a long read or write on an S7-1500. Writes still
  go one at a time.
- The client's the timeout bounds a whole reply. Before, every byte or fragment that arrived restarted it, so a PLC that
  trickled its reply could hold a call for minutes.
- A connection that fails closes its socket at once; before, it stayed open and kept the process alive.
- Several requests at once on one client (`Promise.all`) work: a reply is matched with its own request instead of the
  last one built, so they no longer fail with a timeout. The heartbeat no longer disturbs requests either.
- Operations that lose the connection together reconnect once, a reconnection waits until the PDU length is negotiated
  before it hands the connection to them, and `disconnect()` stops a reconnection or connection attempt that is running.
- Replies the PLC splits over several COTP frames are put together.
- An error in one of several parallel multi-reads no longer leaves replies behind for the next request.
- A block list or SZL answer whose next fragment fails is an error instead of a shortened list.
- `connect` closes a connection that is still open, and refuses racks above 7 and slots above 31.
- Partner: a peer that closes the connection during `asBRecv` no longer blocks the whole Node process; `bRecv` that
  receives nothing keeps the connection, so it can be called again; a missing acknowledgement closes the connection.
- Server: a failure to accept one client no longer ends the process.
- `PPITransport.close` stops listening to the stream, so it can be opened again.
- `onOperation` reports every operation when several run at once.
- Errors carry the original error as `cause`; `ReadVarItem` and `WriteVarItem` are exported.

## 0.1.0 (2026-12-24)

First release on npm.

- The classic S7 port of python-snap7: client, server emulator, LOGO!, Partner, PPI, PN-DCP discovery, read
  optimizer, SZL records, tags, typed values and DB rows, and `s7-cli`. All 56 decoder kinds of the s7-lean
  conformance corpus pass, and the requests equal python-snap7's byte for byte.
- `Client.readProcessImagePartitions(ob?)` (SZL 0x0025, or 0x0225 for one OB) and `szl.processImagePartitions` read
  the assignment of process image partitions to OBs as python-snap7's `read_process_image_partitions` does, and reject
  with `S7ProtocolError` when the CPU refuses it, as S7-1200 and S7-1500 CPUs do.
- `getPgBlockInfo` (and the new `pgBlockInfo` export) reads native Snap7's `Cli_GetPgBlockInfo` layout: the header's
  flags, language, sub-block type, dates, local data and SBB lengths and the footer's author, family and name. It
  returns a whole `BlockInfo` and throws `S7ProtocolError` for bytes that are not a whole block.
- Server: the event and log masks work (`getMask`, `setMask`, with `MASK_EVENT` and `MASK_LOG`), `lockArea` holds off
  requests to the area until `unlockArea`, `setRwAreaCallback` serves read and write items instead of the areas, and a
  multi-item read or write makes one data event per item. `setEventsCallback` and `setReadEventsCallback` accept
  `undefined`.
- Server: SZL 0x0000 lists its IDs with the SZL header and SZL 0x00A0 returns one diagnostic buffer entry, as
  native Snap7's client expects.
- Server: an uploaded block ends with Snap7's 56-byte footer, so Snap7's `Cli_GetPgBlockInfo` and `Cli_Download`
  accept it, and a downloaded block (header, MC7 code, footer) stores its MC7 code, so an upload downloads back.
  A download of plain bytes is stored as before.
- `Client.upload` returns the MC7 code the block header declares; `Client.readSzlList` returns the SZL IDs without
  the SZL header, as python-snap7 does.
- `integration/snap7_compat.py` (in CI) runs native Snap7's client against the Node server and `s7-cli` against
  Snap7's server.
