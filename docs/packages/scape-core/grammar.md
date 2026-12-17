# Local generation

Run these commands from the repository root with Node 24. Each command prints a result. It leaves the Scape files unchanged.

```sh
node apps/player/tools/grammar.ts --target picture
node apps/player/tools/grammar.ts --target picture --schema
printf '%s\n' '[{"layer":"mist","amount":"kick"}]' | node apps/player/tools/grammar.ts --target picture --check
```

The first command lists the registered vocabulary and a smaller grammar. The second exports only the JSON Schema. The third checks one JSON reply. Each command accepts `--target number`, `--target synth` or `--target picture`. The reader uses the language in `scape.pal` unless you give `--language 1` or `--language 2`.

Use a local decoder that supports the emitted Draft 2020-12 rules, including `prefixItems` and local references. The harness checks each reply again. It reads the resulting Lisp, then evaluates a number at rest, reads a synth patch or compiles a picture to WGSL. These checks do not play sound or render a frame.

## Optional on-device trial for a Mac

This trial needs Swift, the Foundation Models framework and an available on-device system model.

```sh
node apps/player/tools/grammar-apple.ts
```

The trial uses three fixed prompts in separate sessions. It passes two fields from the grammar to guided generation for each prompt. The model selects a waveform and level, a layer and amount, or a unary operation and signal. The trial checks the three proposals in language 2 and compares the exact Lisp to the expected answers. A different model version can produce a valid answer that fails the comparison.

The Apple adapter runs a local Swift process per request. It sends the prompt and field constraints to `SystemLanguageModel.default`. It has no cloud fallback. The normal test suite uses fixtures and needs no Apple software.
