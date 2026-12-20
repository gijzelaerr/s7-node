"""Check s7-cli against s7-lean's command-line contract (docs/CLI.md in gijzelaerr/s7-lean).

Follows s7-lean's integration/cli_smoke.py with python-snap7's server emulator on a free
localhost port. Run ``npm run build`` first: the CLI runs from dist/bin/s7-cli.js.
"""

from __future__ import annotations

import socket
import subprocess
import sys
from pathlib import Path

from snap7.server import Server
from snap7.type import SrvArea

ROOT = Path(__file__).resolve().parent.parent
CLI = ["node", str(ROOT / "dist" / "bin" / "s7-cli.js")]


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def run(port: int, *args: str, timeout: float = 60) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [*CLI, "--host", "127.0.0.1", "--port", str(port), "--timeout-ms", "3000", *args],
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def expect(condition: bool, label: str, result: subprocess.CompletedProcess[str] | None = None) -> None:
    if not condition:
        detail = f"\nstdout={result.stdout!r}\nstderr={result.stderr!r}" if result else ""
        raise AssertionError(f"cli: {label}{detail}")


def main() -> int:
    if not (ROOT / "dist" / "bin" / "s7-cli.js").exists():
        print("missing dist/bin/s7-cli.js; run `npm run build` first", file=sys.stderr)
        return 1
    database = bytearray(64)
    database[0:8] = bytes([0x12, 0x34, 0xFF, 0xFE, 0x40, 0x49, 0x0F, 0xDB])
    # Counter n holds C#n and timer n holds S5T#n s (BCD, time base 1 s), like the
    # CPU 315-2 DP of reports/real-s7-300-counters-timers-2026-12-01.md; counter 300 holds
    # a word with a non-BCD digit.
    counters = bytearray(1024)
    timers = bytearray(1024)
    for number in range(256):
        bcd = int(f"{number:03d}", 16)
        counters[2 * number : 2 * number + 2] = bcd.to_bytes(2, "big")
        timers[2 * number : 2 * number + 2] = (0x2000 | bcd).to_bytes(2, "big")
    counters[600:602] = b"\x0a\x00"
    server = Server(log=False)
    server.register_area(SrvArea.DB, 1, database)
    server.register_area(SrvArea.MK, 0, bytearray(16))
    server.register_area(SrvArea.CT, 0, counters)
    server.register_area(SrvArea.TM, 0, timers)
    port = free_port()
    server.start(tcp_port=port)
    try:
        result = run(port, "read", "db", "1", "0", "8")
        expect(
            result.returncode == 0 and result.stdout.strip() == "1234fffe40490fdb",
            "raw read",
            result,
        )
        for spec, want in (("u16", "4660"), ("bit:4", "true")):
            result = run(port, "read", "db", "1", "0", "--as", spec)
            expect(
                result.returncode == 0 and result.stdout.strip() == want,
                f"typed read {spec}",
                result,
            )
        result = run(port, "read", "db", "1", "2", "--as", "i16")
        expect(result.stdout.strip() == "-2", "signed typed read", result)
        result = run(port, "read", "db", "1", "4", "--as", "real")
        expect(result.stdout.strip().startswith("3.14159"), "real typed read", result)

        # Counters and timers by number: odd starts, and a read longer than one request
        # (231 elements at PDU 480) that must advance by elements, not bytes.
        result = run(port, "read", "c", "1", "240")
        lines = result.stdout.strip().splitlines()
        expect(
            result.returncode == 0
            and len(lines) == 240
            and lines[0] == "C1 0001 1"
            and lines[110] == "C111 0111 111"
            and lines[230] == "C231 0231 231"
            and lines[231] == "C232 0232 232"
            and lines[239] == "C240 0240 240",
            "counter read",
            result,
        )
        result = run(port, "read", "t", "7", "1")
        expect(
            result.returncode == 0 and result.stdout.strip() == "T7 2007 7000 ms (7 x 1000 ms)",
            "timer read",
            result,
        )
        result = run(port, "read", "c", "300", "1")
        expect(result.stdout.strip() == "C300 0a00 not BCD", "non-BCD counter", result)
        result = run(port, "--allow-write", "write", "c", "1", "0001")
        expect(
            result.returncode != 0 and "unknown area" in result.stderr,
            "counter writes are not offered",
            result,
        )
        expect(counters[2:4] == b"\x00\x01", "refused counter write left memory unchanged")

        # Every mutating command is refused locally, before any controller access.
        for command in (
            ("write", "db", "1", "10", "deadbeef"),
            ("cpu", "stop"),
            ("cpu", "hot-start"),
            ("cpu", "cold-start"),
            ("blocks", "delete", "db", "1"),
        ):
            result = run(0, *command)  # port 0 would fail to connect if it were attempted
            expect(
                result.returncode != 0 and "--allow-write" in result.stderr,
                f"gate {command}",
                result,
            )
            expect(
                "connection" not in result.stderr,
                f"gate before connect {command}",
                result,
            )
        expect(database[10:14] == bytes(4), "refused write left memory unchanged")

        result = run(port, "--allow-write", "write", "db", "1", "10", "deadbeef")
        expect(
            result.returncode == 0 and bytes(database[10:14]) == bytes.fromhex("deadbeef"),
            "write",
            result,
        )
        result = run(port, "read", "db", "1", "10", "4")
        expect(result.stdout.strip() == "deadbeef", "read back", result)
        result = run(port, "--allow-write", "write", "db", "1", "20", "--as", "i16", "-2")
        expect(bytes(database[20:22]) == b"\xff\xfe", "typed write", result)

        for command in (("state",), ("clock",), ("blocks", "list"), ("info",)):
            result = run(port, *command)
            expect(result.returncode == 0 and result.stdout.strip() != "", f"{command}", result)
        result = run(port, "state")
        expect(result.stdout.strip().split(".")[-1] in ("running", "stopped", "unknown"), "state word", result)
        result = run(port, "blocks", "info", "db", "1")
        expect(result.returncode == 0 and result.stdout.startswith("number: 1\n"), "blocks info", result)
        result = run(port, "--allow-write", "cpu", "stop")
        expect(result.returncode == 0 and result.stdout.strip() == "stop acknowledged", "cpu stop", result)
        result = run(port, "state")
        expect(result.stdout.strip().endswith(".stopped"), "stopped", result)
        result = run(port, "--allow-write", "cpu", "hot-start")
        expect(result.returncode == 0 and result.stdout.strip() == "hot start acknowledged", "hot start", result)
        result = run(port, "state")
        expect(result.stdout.strip().endswith(".running"), "running", result)

        # Invalid input fails cleanly.
        for bad in (
            ("--allow-write", "write", "db", "1", "20", "--as", "u8", "300"),
            ("read", "db", "1", "0", "--as", "nonsense"),
            ("read", "zz", "0", "1"),
            ("read", "db", "1", "x", "1"),
            ("read", "c", "0"),
            ("read", "t", "0", "x"),
            ("blocks", "info", "xx", "1"),
        ):
            result = run(port, *bad)
            expect(
                result.returncode != 0 and result.stderr.strip().splitlines()[-1].startswith("error:"),
                f"bad {bad}",
                result,
            )
        # A failed connection points at the slot, unless --slot 1 was given.
        closed = free_port()
        result = run(closed, "state")
        expect(
            result.returncode != 0 and "try --slot 1" in result.stderr,
            "connect failure suggests --slot 1",
            result,
        )
        result = run(closed, "--slot", "1", "state")
        expect(
            result.returncode != 0 and "error:" in result.stderr and "try --slot 1" not in result.stderr,
            "no slot hint with --slot 1",
            result,
        )
        result = subprocess.run([*CLI, "state"], capture_output=True, text=True, check=False)
        expect(
            result.returncode != 0 and "--host is required" in result.stderr,
            "host required",
            result,
        )
        result = subprocess.run([*CLI, "--help"], capture_output=True, text=True, check=False)
        expect(
            result.returncode == 0 and "WARNING" in result.stdout,
            "help warns",
            result,
        )
    finally:
        server.stop()
    print("cli smoke tests passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
