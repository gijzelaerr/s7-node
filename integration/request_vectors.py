"""Record the request bytes python-snap7's S7Protocol builds, for test/protocol.test.ts.

Writes src/test/resources/requests.txt: one ``NAME HEX`` line per request, each built by a
fresh protocol object whose sequence starts at 0 (so every request carries PDU reference 1).
With ``--check`` it compares against the file instead. Needs python-snap7 (SNAP7_PIN).
"""

import datetime
import pathlib
import sys

from snap7.datatypes import S7Area, S7WordLen
from snap7.s7protocol import S7Protocol

OUT = pathlib.Path(__file__).resolve().parent.parent / "test" / "data" / "requests.txt"


def vectors() -> list[tuple[str, bytes]]:
    def p() -> S7Protocol:
        return S7Protocol()

    block = bytes(range(36)) + bytes([7] * 20)
    return [
        ("read_db", p().build_read_request(S7Area.DB, 7, 100, S7WordLen.BYTE, 16)),
        ("read_mk_bit", p().build_read_request(S7Area.MK, 0, 13, S7WordLen.BIT, 1)),
        ("read_ct", p().build_read_request(S7Area.CT, 0, 5, S7WordLen.COUNTER, 3)),
        ("read_tm", p().build_read_request(S7Area.TM, 0, 9, S7WordLen.TIMER, 2)),
        ("multi_read", p().build_multi_read_request([(0x84, 1, 0, 4), (0x83, 0, 10, 2), (0x81, 0, 3, 1)])),
        ("write_db", p().build_write_request(S7Area.DB, 3, 4, S7WordLen.BYTE, b"\x01\x02\x03")),
        ("write_bit", p().build_write_request(S7Area.MK, 0, 17, S7WordLen.BIT, b"\x01")),
        ("write_ct", p().build_write_request(S7Area.CT, 0, 2, S7WordLen.COUNTER, b"\x00\x12\x00\x34")),
        ("setup", p().build_setup_communication_request(1, 1, 480)),
        ("stop", p().build_plc_control_request("stop")),
        ("hot_start", p().build_plc_control_request("hot_start")),
        ("cold_start", p().build_plc_control_request("cold_start")),
        ("compress", p().build_compress_request()),
        ("copy_ram_to_rom", p().build_copy_ram_to_rom_request()),
        ("start_upload", p().build_start_upload_request(0x41, 12)),
        ("upload", p().build_upload_request(7)),
        ("end_upload", p().build_end_upload_request(7)),
        ("download", p().build_download_request(0x41, 3, block)),
        ("download_fragment", S7Protocol.build_download_fragment_response(5, False, b"\xaa\xbb")),
        ("download_fragment_last", S7Protocol.build_download_fragment_response(5, True, b"\xcc")),
        ("download_ended", S7Protocol.build_download_ended_response(5)),
        ("delete", p().build_delete_block_request(0x41, 42)),
        ("list_blocks", p().build_list_blocks_request()),
        ("list_blocks_of_type", p().build_list_blocks_of_type_request(0x41)),
        ("block_info", p().build_get_block_info_request(0x45, 1234)),
        ("read_szl", p().build_read_szl_request(0x0424, 0)),
        ("szl_followup", p().build_userdata_followup_request(4, 1, 9)),
        ("get_clock", p().build_get_clock_request()),
        ("set_clock", p().build_set_clock_request(datetime.datetime(2024, 2, 29, 13, 14, 15, 160000))),
        ("set_password", p().build_set_session_password_request(bytes(range(8)))),
        ("clear_password", p().build_clear_session_password_request()),
    ]


def main() -> int:
    text = "".join(f"{name} {data.hex()}\n" for name, data in vectors())
    if "--check" in sys.argv:
        if OUT.read_text(encoding="utf-8") != text:
            print(f"{OUT} differs from python-snap7's requests; rerun without --check", file=sys.stderr)
            return 1
        return 0
    OUT.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
