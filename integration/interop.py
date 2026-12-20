"""python-snap7 against the Node library: its client against the Node server, and its Partner
against the Node Partner in both roles.

Run ``npm run build`` first; python-snap7 must be importable (CI installs the commit in SNAP7_PIN).
"""

from __future__ import annotations

import socket
import subprocess
import sys
import threading
from pathlib import Path

import snap7
from snap7.partner import Partner
from snap7.type import Area, Block

ROOT = Path(__file__).resolve().parent.parent
PEER = [
    "node",
    str(ROOT / "integration" / "node_peer.mjs"),
]


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


class Peer:
    def __init__(self, *args: str) -> None:
        self.process = subprocess.Popen([*PEER, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

    def line(self) -> str:
        assert self.process.stdout is not None
        text = self.process.stdout.readline().strip()
        if not text:
            raise AssertionError("the Node peer stopped")
        return text

    def send(self, command: str) -> None:
        assert self.process.stdin is not None
        self.process.stdin.write(command + "\n")
        self.process.stdin.flush()

    def close(self) -> None:
        try:
            self.send("quit")
        except BrokenPipeError:
            pass
        self.process.wait(timeout=30)


def expect(condition: bool, label: str) -> None:
    if not condition:
        raise AssertionError(label)


def client_against_node_server() -> None:
    peer = Peer("server")
    try:
        port = int(peer.line().split()[1])
        client = snap7.Client()
        client.connect("127.0.0.1", 0, 1, port)
        try:
            expect(client.db_read(1, 0, 1024) == bytearray(bytes(range(256)) * 4), "db read")
            big = bytearray((i * 7) & 0xFF for i in range(5000))
            client.db_write(2, 100, big)
            expect(client.db_read(2, 100, 5000) == big, "large write read back")
            client.mb_write(0, 2, bytearray(b"\x01\x02"))
            expect(client.mb_read(0, 2) == bytearray(b"\x01\x02"), "markers")
            data = client.read_area(Area.DB, 1, 10, 4)
            expect(data == bytearray(b"\x0a\x0b\x0c\x0d"), "read_area")
            client.plc_stop()
            expect(client.get_cpu_state() == "S7CpuStatusStop", "stop")
            client.plc_hot_start()
            expect(client.get_cpu_state() == "S7CpuStatusRun", "hot start")
            expect(client.get_plc_datetime().year >= 2024, "clock")
            expect(client.list_blocks().DBCount >= 3, "list blocks")
            expect(client.get_block_info(Block.DB, 1).BlkNumber == 1, "block info")
            expect(client.get_cpu_info().ModuleTypeName != b"", "cpu info")
            expect(len(client.upload(3)) == 100, "upload")
            raw = bytearray((i * 3) & 0xFF for i in range(600))
            client.download(raw, 2)
            expect(client.db_read(2, 0, 600) == raw, "download")
        finally:
            client.disconnect()
    finally:
        peer.close()
    print("python-snap7 client against the Node server: ok")


def exchange(node: Peer, python: Partner) -> None:
    block = bytes((i * 5) & 0xFF for i in range(3000))
    result: dict[str, int] = {}

    def receive() -> None:
        result["rc"] = python.b_recv()

    thread = threading.Thread(target=receive)
    thread.start()
    node.send("bsend " + block.hex())
    expect(node.line() == "ok", "Node BSEND acknowledged")
    thread.join(timeout=30)
    expect(result.get("rc") == 0 and python.get_recv_data() == block, "python received the Node BSEND")
    expect(python.get_recv_r_id() == 0x1234, "R-ID")

    node.send("usend 616263,6465")
    expect(node.line() == "ok", "Node USEND sent")
    python._connection.socket.settimeout(10)  # type: ignore[union-attr]
    expect(python.b_recv() == 0, "python USEND receive")
    data1, data2, _, _, count = python.get_u_recv_data()
    expect((data1, data2, count) == (b"abc", b"de", 2), "python received the Node USEND")

    reply = bytes(range(200)) * 5
    node.send("brecv")
    python.r_id = 0x55
    python.set_send_data(reply)
    expect(python.b_send() == 0, "python BSEND")
    expect(node.line() == f"0 {0x55} {reply.hex()}", "Node received the python BSEND")

    python.set_u_send_data(b"xyz", b"1", b"22")
    node.send("brecv")
    expect(python.u_send(3) == 0, "python USEND")
    expect(node.line() == f"3 {0x55} {b'xyz'.hex()},{b'1'.hex()},{b'22'.hex()}", "Node received the python USEND")


def partners() -> None:
    # Node passive, python active.
    node = Peer("partner-passive")
    try:
        port = int(node.line().split()[1])
        python = Partner(active=True)
        python.port = port
        python.start_to("127.0.0.1", "127.0.0.1", 0x1001, 0x1002)
        try:
            expect(node.line() == "CONNECTED", "Node passive partner connected")
            exchange(node, python)
        finally:
            python.stop()
    finally:
        node.close()
    print("python-snap7 active partner against the Node passive partner: ok")

    # python passive, Node active.
    python = Partner(active=False)
    python.port = free_port()
    # python-snap7's passive start_to starts its accept thread before it sets running, and that
    # thread ends at once when it sees running false: set it first so the partner accepts.
    python.running = True
    python.start_to("127.0.0.1", "", 0x1002, 0x1001)
    try:
        node = Peer("partner-active", str(python.port))
        try:
            expect(node.line().startswith("PORT"), "Node active partner started")
            expect(node.line() == "CONNECTED", "Node active partner connected")
            for _ in range(100):
                if python.connected:
                    break
                threading.Event().wait(0.05)
            exchange(node, python)
        finally:
            node.close()
    finally:
        python.stop()
    print("Node active partner against the python-snap7 passive partner: ok")


def main() -> int:
    client_against_node_server()
    partners()
    return 0


if __name__ == "__main__":
    sys.exit(main())
