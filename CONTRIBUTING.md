# Contributing

## Checks

```console
npm ci
npm run format:check
npm test
python -m pip install "python-snap7 @ git+https://github.com/gijzelaerr/python-snap7@$(cat SNAP7_PIN)"
python integration/request_vectors.py --check
python integration/run.py
python integration/snap7_compat.py   # Linux and macOS: against native Snap7 (needs git and a C++ compiler)
```

## Conformance corpus

`CORPUS_PIN` is the s7-lean commit whose `conformance/v1` corpus the decoders must pass, and `CORPUS_KINDS` the
decoder kinds the oracle (`bin/s7-decode-oracle.ts`) implements:

```console
git clone https://github.com/gijzelaerr/s7-lean .corpus
git -C .corpus checkout "$(cat CORPUS_PIN)"
python .corpus/integration/conformance.py check-oracle --kinds "$(cat CORPUS_KINDS)" node dist/bin/s7-decode-oracle.js
```

A scheduled workflow opens a pull request when the corpus changes. The library follows python-snap7 and is as
lenient as it is; where s7-lean's model is stricter, the strictness lives in the oracle (`src/oracle/`).

## Rules

- Commits carry the author's own name; no AI attribution.
- Decoders treat PLC data as untrusted: validate every length and throw, never read past the end.
- Keep the request bytes equal to python-snap7's (`test/data/requests.txt`).
