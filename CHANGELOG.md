# Changelog

## Unreleased

- Breaking: `Client.readForceTable`, `parseForceSzl` and `ForceEntry` are gone. SZL 0x0025 is not a force table:
  Siemens defines it as the assignment of process image partitions to OBs, with 4-byte records, and no S7 CPU reports
  forced bits through an SZL. `Client.readProcessImagePartitions(ob?)` (SZL 0x0025, or 0x0225 for one OB) and
  `szl.processImagePartitions` read it as python-snap7's `read_process_image_partitions` does, and reject with
  `S7ProtocolError` when the CPU refuses it, as S7-1200 and S7-1500 CPUs do.
- `getPgBlockInfo` (and the new `pgBlockInfo` export) reads native Snap7's `Cli_GetPgBlockInfo` layout: the header's
  flags, language, sub-block type, dates, local data and SBB lengths and the footer's author, family and name. It
  returns a whole `BlockInfo` and throws `S7ProtocolError` for bytes that are not a whole block, where it returned
  python-snap7's stub fields before.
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

## 0.1.0 (2026-12-21)

- The classic S7 port of python-snap7: client, server emulator, LOGO!, Partner, PPI, PN-DCP discovery, read
  optimizer, SZL records, tags, typed values and DB rows, and `s7-cli`. All 56 decoder kinds of the s7-lean
  conformance corpus pass, and the requests equal python-snap7's byte for byte.
