# Capability ABI

This guide describes the declarative capability contract format, content digests, the `voice/rings@1` modal resonator, conformance vectors, and fallback rules.

## Capability contract format

Each capability contract is a JSON object under `packages/scape-core/capabilities/<domain>/<name>@<major>.json`.
The schema identifier is `xpscapes-capability@1`.
Each file declares one versioned capability without runtime closures.

A contract contains these fields:

- `v`: Always `1`.
- `id`: Versioned capability name matching `<domain>/<name>@<major>`.
- `domain`: One of `voice`, `layer`, `media`, `lang`, or `io`.
- `name`: Lowercase capability name matching `^[a-z][a-z0-9_-]*$`.
- `major`: Positive integer version number.
- `profiles`: Non-empty list of supported player profiles (`full`, `audio-only`, `headless`, or `hardware`).
- `syntax`: Form head, positional parameters, optional variadic rule, and named parameters sorted by `key`.
- `voice`: Voice metadata (`base`, `track`, `standardControls`, and `polyphony`). Only `voice` contracts include this field.
- `fallback`: Degradation rule when an optional capability is absent.
- `conformance`: Optional relative `vectorPath` and 64-character lowercase hex `vectorSha256`.

Each parameter entry in `syntax.positional` or `syntax.named` defines `key`, `kind`, and optional bounds.
When a parameter declares both `min` and `max`, `min` must stay strictly less than `max`.
When a parameter declares `step`, `step` must stay greater than `0`.
A numeric `default` must stay within `[min, max]`.

The validator `validateCapabilityContract` in `packages/scape-core/src/modules/scape/_domain/capability-abi.ts` checks every field and rejects unknown keys.
The in-memory class `CapabilityRegistry` stores validated contracts and looks up contracts by ID, head, or profile.

## Content digests

The function `encodeCapabilityContract` encodes a validated contract into canonical `csexp1` bytes with the `map@1` record tag.
The encoder sorts record keys by UTF-8 bytes.
It encodes safe integers with the `i` tag and non-integer numbers as IEEE-754 float64 with the `n` tag.

The function `capabilityContractId` computes the contract digest as:

```text
cap1:<hex> = "cap1:" + SHA-256("xpscapes:cap1\0" || encodeCapabilityContract(contract))
```

Two hosts with the same contract JSON produce the same `cap1:` digest.

## Modal resonator voice (`voice/rings@1`)

`voice/rings@1` registers a deterministic modal resonator voice alongside the visual `layer/rings@1` shader layer.
Both `full` and `audio-only` profiles include `voice/rings@1`.
Only the `full` profile includes `layer/rings@1`.

A band entry plays `voice/rings@1` with standard `BAND_OPTIONS` and four custom parameters:

| Parameter | Range | Default | Unit | Rate | Effect |
| --- | --- | --- | --- | --- | --- |
| `:structure` | `0..1` | `0.25` | `0..1` | `control` | Moves modal partial ratios from harmonic to inharmonic. |
| `:brightness` | `0..1` | `0.6` | `0..1` | `control` | Tilts exciter brightness and high-mode decay. |
| `:damping` | `0..1` | `0.5` | `0..1` | `control` | Sets exponential decay time constant (`0` is short, `1` is long). |
| `:position` | `0..1` | `0.5` | `0..1` | `control` | Sets strike point mode weights via `sin(k * pi * pos)`. |

`voice/rings@1` also accepts standard voice controls `:tone`, `:decay`, and `:drive`.
Its MIDI base note is `60` and its mixer track is `lyre`.

### Deterministic DSP kernel

The kernel `renderRingsVoice` in `packages/plugins/synthesis/rings-voice.ts` uses pure IEEE-754 arithmetic and never calls `Math.random()`.
The Web Audio voice wrapper renders into an `AudioBuffer` through `renderRingsVoice` so live playback matches offline conformance renders.

The kernel executes these steps:

1. Clamp `sampleRate` to `[8000, 192000]`, `frames` to `[1, 480000]`, `freqHz` to `[20, 0.4 * sampleRate]`, and unit controls to `[0, 1]`.
2. Clamp `position` to `[0.02, 0.98]` so edge values still excite the resonator.
3. Compute `8` parallel 2-pole resonant modes (`k = 1..8`) with ratio `k * sqrt(1 + stiffness * (k * k - 1))`, where `stiffness = structure * structure * 0.12`.
4. Skip any mode whose frequency exceeds `0.45 * sampleRate`.
5. Compute mode decay `tau_k = (0.06 * 36^damping) / ratio^(1.2 - 0.7 * brightness)` and pole radius `r_k = exp(-1 / (tau_k * sampleRate))`.
6. Excite the bank with a 4 ms `SplitMix64` burst filtered by `excAlpha = 0.15 + 0.85 * brightness` and shaped by `exp(-5 * n / burstLen)`.
7. Sum all 8 mode outputs, apply `tanh(sum * (1 + 2.5 * drive))`, and guard every sample to stay finite within `[-1, 1]`.

## Conformance vectors

The file `packages/scape-core/conformance/capabilities/rings-v1.json` stores portable conformance vectors for TypeScript and Rust verifiers.
Its format uses `xpscapes-conformance@1` and contains three groups:

- `syntax`: Valid and invalid Pal invocations for `voice/rings@1` and `layer/rings@1`.
- `numeric`: Exact 64-bit `SplitMix64` words and bipolar floats for pinned seeds.
- `audio`: Seeded renders covering harmonic bell, inharmonic metallic plate, damped pluck, and edge parameter clamps.

Each audio vector records pinned sample `checkpoints`, `rms`, `peak`, `zeroCrossings`, and Hann-windowed radix-2 FFT `spectralCentroidHz` with explicit absolute tolerances.
The contracts `capabilities/voice/rings@1.json` and `capabilities/layer/rings@1.json` pin the exact SHA-256 hash of `rings-v1.json`.

## Required and optional fallback rules

A Scape declares capabilities in `scape.pal` with `:used` and `:requires`.
Every capability in `:requires` must appear in `:used`.

| Declaration | Host support | Behavior |
| --- | --- | --- |
| Listed in `:requires` | Absent | `LiveEnv.connect` throws `MissingCapabilityError` with `missing` and `profile`. |
| Listed in `:used` only | Absent | `LiveEnv.connect` succeeds and lists the capability in `env.unsupported`. |
| Not listed in `:used` | Absent | The compiler and band reader throw `LispError` so typos fail fast. |

When a picture compiles with `optionalUnsupported`, the compiler checks each layer head against that set before throwing on an unknown form.
A degraded layer records its capability ID in `Picture.degraded` and applies its fallback policy:

- `empty-rgba`: Emits `vec4f(0.0)` in WGSL and `vec4(0.0)` in GLSL so sibling layers stay intact.
- `passthrough-child`: Compiles the child layer at `childIndex` directly.

When a band entry uses a voice in `env.unsupported`, `readInstrument` clears entry faults.
It then returns a stub with `degraded: true` and `capability`.
`hitAt` returns `undefined` for any degraded instrument so the voice stays silent while sibling instruments keep playing.
