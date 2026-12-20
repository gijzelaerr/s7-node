"""Run the decoder oracle over s7-lean's decode.json and report pass/fail per kind.

    python integration/kinds.py [--kinds K,K] [--show N] S7_LEAN_DIR -- node dist/bin/s7-decode-oracle.js

A development aid; CI uses s7-lean's own `integration/conformance.py check-oracle`.
"""

from __future__ import annotations

import argparse
import collections
import json
import subprocess
import sys
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("corpus", type=Path)
    parser.add_argument("--kinds", default="")
    parser.add_argument("--show", type=int, default=3)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    cases = json.loads((args.corpus / "conformance" / "v1" / "decode.json").read_text(encoding="utf-8"))["cases"]
    if args.kinds:
        wanted = set(args.kinds.split(","))
        cases = [c for c in cases if c["kind"] in wanted]
    lines = "".join(c["request"] + "\n" for c in cases)
    out = subprocess.run(command, check=False, input=lines, capture_output=True, text=True, encoding="utf-8")
    answers = out.stdout.splitlines()
    if len(answers) != len(cases):
        print(out.stderr[-3000:], file=sys.stderr)
        print(f"oracle gave {len(answers)} answers for {len(cases)} cases", file=sys.stderr)
        return 1
    passed: collections.Counter[str] = collections.Counter()
    total: collections.Counter[str] = collections.Counter()
    failures: dict[str, list[str]] = collections.defaultdict(list)
    for case, answer in zip(cases, answers):
        exp = case["expected"]
        want = "reject" if exp["status"] == "reject" else " ".join(["accept", *exp["fields"]])
        total[case["kind"]] += 1
        if answer == want:
            passed[case["kind"]] += 1
        else:
            failures[case["kind"]].append(
                f"    {case['id']}: {case['request'][:160]}\n      want {want[:200]}\n      got  {answer[:200]}"
            )
    for kind in sorted(total):
        mark = "ok  " if passed[kind] == total[kind] else "FAIL"
        print(f"{mark} {kind:22} {passed[kind]}/{total[kind]}")
        for line in failures[kind][: args.show]:
            print(line)
    return 0 if sum(passed.values()) == sum(total.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
