"""Run the Node library against python-snap7: the client tests against its server emulator, s7-cli
against s7-lean's command-line contract, and integration/interop.py (python-snap7's client against the
Node server, and the Partner in both roles).

python-snap7 must be importable (CI installs the commit in SNAP7_PIN). Run ``npm run build`` first.
"""

import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent


def emulator_tests() -> int:
    emulator = subprocess.Popen(
        [sys.executable, str(ROOT / "integration" / "emulator.py")],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert emulator.stdout is not None
        line = emulator.stdout.readline().split()
        if len(line) != 2 or line[0] != "PORT":
            print("the emulator did not start", file=sys.stderr)
            return 1
        env = dict(os.environ, S7_EMULATOR=f"127.0.0.1:{line[1]}")
        return subprocess.call(["node", "--test", str(ROOT / "dist" / "test" / "emulator.test.js")], cwd=ROOT, env=env)
    finally:
        if emulator.stdin is not None:
            emulator.stdin.close()
        emulator.wait(timeout=30)


def main() -> int:
    if emulator_tests() != 0:
        return 1
    for script in ("cli.py", "interop.py"):
        if subprocess.call([sys.executable, str(ROOT / "integration" / script)], cwd=ROOT) != 0:
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
