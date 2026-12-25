# s7-node

[![CI](https://github.com/gijzelaerr/s7-node/actions/workflows/ci.yml/badge.svg)](https://github.com/gijzelaerr/s7-node/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A native TypeScript implementation of the classic Siemens S7 protocol (S7-300/400, and PUT/GET access on
S7-1200/1500) for Node.js, ported from [python-snap7](https://github.com/gijzelaerr/python-snap7): the client,
the server emulator, LOGO!, peer-to-peer Partner, S7-200 PPI and PROFINET DCP discovery. It needs Node.js 22 or
newer and has no runtime dependencies. Its decoders are checked against the
[s7-lean](https://github.com/gijzelaerr/s7-lean) conformance corpus and its requests byte for byte against
python-snap7's.

> [!WARNING]
> This is an unofficial implementation, not a Siemens product. It has been tested against the python-snap7
> emulator and, for reads only, against real S7-1200 and S7-1500 CPUs with PUT/GET enabled. Use it only with
> an isolated, non-safety-critical controller.

## Status

Everything python-snap7 ships, with the same operations under camelCase names:

- `Client`: area, typed, tag, multi-variable and optimized reads and writes, SZL and the typed SZL records, CPU
  state and control, clock, block lists and information, upload and download, block deletion, the diagnostic
  buffer, process image partitions, routed connections, session passwords, auto-reconnect, heartbeat and rate limiting.
- `Server`: the emulator, with shared area buffers, read-only areas, and native Snap7's events, masks, area locks,
  read/write area callback and client limit.
- `Logo` (VM addresses such as `V10.3` and `VW20`), `Partner` (BSEND/BRCV and USEND/URCV, active and passive),
  `PPIClient` (over any serial stream) and `discovery` (over any raw Ethernet link).
- `util`, `DB` and `Row`: python-snap7's byte getters and setters and DB specification rows.
- `s7-cli`, the command-line contract of s7-lean ([docs/CLI.md](https://github.com/gijzelaerr/s7-lean/blob/main/docs/CLI.md)).

All 56 decoder kinds of the conformance corpus pass.

## Install

```console
npm install @gijzelaerr/s7
```

From a checkout:

```console
npm install
npm run build
```

## Quick start

```ts
import { Client } from "@gijzelaerr/s7";

const client = await new Client().connect("192.168.1.10", 0, 1);
try {
  const data = await client.dbRead(1, 0, 4);
  await client.dbWrite(1, 0, Buffer.from([1, 2, 3, 4]));
  console.log(await client.getCpuState(), await client.readTag("DB1.DBW2:INT"));
} finally {
  await client.disconnect();
}
```

Every time and timeout is in milliseconds, a refused request rejects with an `S7ProtocolError` whose `errorCode` is the
PLC's code, and an `AbortSignal` cancels a request:

```ts
const client = new Client({ autoReconnect: true, connectTimeout: 2000 });
client.on("reconnect", () => console.log("connected again"));
await client.connect("192.168.1.10", 0, 1);
const data = await client.dbRead(1, 0, 4, { signal: AbortSignal.timeout(500) });
```

A server emulator for tests:

```ts
import { Server, SrvArea } from "@gijzelaerr/s7";

const server = new Server();
server.registerArea(SrvArea.DB, 1, Buffer.alloc(100));
await server.start(1102);
```

```console
node dist/bin/s7-cli.js --host 192.168.1.10 --slot 1 read db 1 0 4
```

Node has no serial port or raw Ethernet socket of its own: give `PPITransport` an open serial stream (8E1, for
example a `SerialPort` of the `serialport` package) and `discovery.discover` a `RawLink` over a raw-socket package.

## Testing

```console
npm test                                    # build, unit tests, loopback tests, python-snap7 request vectors
python integration/run.py                   # against python-snap7: emulator, s7-cli contract, server and Partner interop
python integration/snap7_compat.py          # Linux/macOS: native Snap7's client vs the Node server, s7-cli vs Snap7's server
git clone https://github.com/gijzelaerr/s7-lean .corpus && git -C .corpus checkout "$(cat CORPUS_PIN)"
python .corpus/integration/conformance.py check-oracle --kinds "$(cat CORPUS_KINDS)" node dist/bin/s7-decode-oracle.js
```

`integration/snap7_compat.py` clones [Snap7](https://github.com/davenardella/snap7) at a pinned revision and builds
it with the harness in `integration/native_snap7/` (needs git and a C++ compiler); every check must pass.

`integration/stress.py` puts the client behind a proxy that delays, drops, repeats and damages the replies of the
python-snap7 emulator, and checks that it never hangs, crashes or returns data of the wrong size, and that it recovers
(CI runs it once a week, not on pull requests):

```console
python integration/stress.py -- node dist/test/stress.js
```

`SNAP7_PIN` names the python-snap7 commit CI installs; `integration/request_vectors.py` records its request bytes.
`CORPUS_PIN` names the s7-lean commit and `CORPUS_KINDS` the corpus kinds the oracle answers.

## Feedback

Tried it on a real PLC? [Tell us how it went](https://github.com/gijzelaerr/s7-node/issues/new?template=plc-report.yml),
also when everything worked: it shows which CPUs and firmware versions the library works with. For anything that
fails, open a [bug report](https://github.com/gijzelaerr/s7-node/issues/new?template=bug.yml).

## Related projects

This project is one of a family of open-source Siemens S7 libraries and tools:

**Classic S7 (S7-300/400, and PUT/GET on S7-1200/1500)**

- [python-snap7](https://github.com/gijzelaerr/python-snap7): Python client, server emulator and tools (`pip install python-snap7`).
- [s7-lean](https://github.com/gijzelaerr/s7-lean): Lean 4 implementation with machine-checked codec properties; its conformance corpus checks the other implementations.
- [s7-c](https://github.com/gijzelaerr/s7-c): C11 client, server and tools with a header-only C++17 wrapper.
- [s7-go](https://github.com/gijzelaerr/s7-go): Go client, server and tools.
- [s7-rust](https://github.com/gijzelaerr/s7-rust): Rust client, server and tools.
- [s7-java](https://github.com/gijzelaerr/s7-java): Java client, server and tools.
- [s7-dotnet](https://github.com/gijzelaerr/s7-dotnet): C# client, server and tools for .NET.

**S7CommPlus (S7-1200/1500)**

- [s7commplus-python](https://github.com/gijzelaerr/s7commplus-python): Python client and server emulator (`pip install s7commplus`); the behavioural reference for the other implementations.
- [s7commplus-lean](https://github.com/gijzelaerr/s7commplus-lean): Lean 4 implementation with machine-checked codec properties; its conformance corpus checks the other implementations.
- [s7commplus-c](https://github.com/gijzelaerr/s7commplus-c): C11 client with a header-only C++17 wrapper.
- [s7commplus-go](https://github.com/gijzelaerr/s7commplus-go): Go client.
- [s7commplus-rust](https://github.com/gijzelaerr/s7commplus-rust): Rust client.
- [s7commplus-java](https://github.com/gijzelaerr/s7commplus-java): Java client.
- [s7commplus-dotnet](https://github.com/gijzelaerr/s7commplus-dotnet): C# client for .NET.
- [s7commplus-node](https://github.com/gijzelaerr/s7commplus-node): TypeScript client for Node.js.

**Applications, research and test material**

- [ha-s7](https://github.com/gijzelaerr/ha-s7): Home Assistant integration built on python-snap7 and s7commplus-python.
- [s7-ground-truth](https://github.com/gijzelaerr/s7-ground-truth): TIA Portal test project with expected values, for checking S7 client libraries against real PLCs.
- [s7commplus-research](https://github.com/gijzelaerr/s7commplus-research): Research behind the V1 SessionKey implementation of s7commplus-python.

## License

MIT, see [LICENSE](LICENSE).
