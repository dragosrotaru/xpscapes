# XP Scapes OS — 5-Layer Architecture & Boundary Contract

This document defines the strict 5-layer operating-system boundary of XP Scapes. It answers one question unambiguously: **what belongs in the protocol, the language runtime, the standard library, the host/rig OS, and the artist's Scape — and what must never cross a boundary.**

---

## 1. The Five Layers (Strict Downward Dependencies Only)

```text
Layer 5 · Scape Content     (content/*.pal, rig.pal, scape.pal)
   │  uses operators & routes signals declaratively
   ▼
Layer 4 · Rig OS & Studio   (apps/player, Desktop Tauri/Rust Host)
   │  generic hardware I/O, multi-display Output Manager, live Patchbay & Studio shell
   ▼
Layer 3 · Standard Library  (packages/plugins — Signal / Visual / Audio / IO / Gear Library)
   │  composable operators registered via xpscapes-capability@1 contracts
   ▼
Layer 2 · Language & Core   (packages/scape-core — Pal Lisp v2, Compiler, Reactive Graph, .scape)
   │  pure parser, bounded macros, 3-axis types, shader/audio compilers, reactive runtime
   ▼
Layer 1 · Protocol          (packages/protocol + Rust + Lean 4)   [COMPLETE & LIVE]
      identity, PQ signatures, KeyLog v2, scopes, guardians, attestation, sync/mirrors
```

### Hard Boundary Rules
1. **No upward or circular dependencies.**
   - `packages/protocol` imports nothing from Layers 2–5.
   - `packages/scape-core` **must not** import `@xpscapes/plugins` or `apps/player`. Operators register into `scape-core` via the declarative `CapabilityRegistry` (`xpscapes-capability@1`).
   - `packages/plugins` depends only on `packages/scape-core` (for types, ABI, and compiler helpers) — never on `apps/player` DOM or personal hardware heuristics.
   - `apps/player` and the Desktop Host contain **zero** piece-specific logic, **zero** hardcoded display names (`TV`, `Ceiling`), and **zero** hardcoded personal gear regexes (`WIDI`, `Blackbox`, `CHRISTIAAN_NYE_PATCH`).
2. **Disk is the source of truth; transient live signals never thrash disk.**
   - Structural edits (`content/*.pal`, `rig.pal`, `scape.pal`) persist cleanly on disk without reloading windows or dropping fullscreen.
   - High-rate live telemetry (60 Hz audio RMS/bands, MIDI CC/velocity, beat phase, LFOs) flows through a dedicated **fast uniform/signal bus** in memory — never triggering 60 Hz AST recompiles, DOM rebuilds, or disk `PUT` writes.
3. **Every operator is declarative and inspectable.**
   - Every operation in Layer 3 declares its inputs, units, rate tier (`static | control | frame | audio`), bounds, and fallback via `xpscapes-capability@1`. Controls and patchbay ports generate strictly from those declarations.

---

## 2. Layer Responsibilities

### Layer 1 · Protocol (`packages/protocol`, Rust verifier, Lean 4 proofs) — *Complete*
- **Owns:** `csexp1` canonical encoding, SSHSIG + ML-DSA-44/65 + SLH-DSA signatures, KeyLog v2, `tree1:` source digests, scoped delegation (`xpscapes-delegation@1`), k-of-n social guardians, FIDO2/CTAP2 attestation, hybrid ML-KEM + X25519 vault envelopes, live seed nodes (`ulysses.xpscapes.net`, `odysseus.xpscapes.org`).
- **Never owns:** Audio, GPU shaders, Pal evaluation, UI layout, or hardware rigs.

### Layer 2 · Language, Compiler & Reactive Runtime (`packages/scape-core`)
- **Owns:**
  - Pal Lisp v2 parser (`parse.ts`), hygienic bounded macros (`macros.ts`), 3-axis `Kind × Unit × Rate` type checker (`types.ts`), canonical `form1:` AST hashing.
  - Pure combinational evaluator (`eval.ts`) + **stateful signal-graph runtime** (frame-rate/control-rate state cells for CHOP-style signal ops).
  - Shader compilers (`compilePicture` WGSL + `compilePictureGlsl` GLSL ES 3.00) taking an injected operator registry (not a hardcoded `@xpscapes/plugins` import).
  - Generic **Reactive Environment (`LiveEnv`)** moved out of `apps/player` into `scape-core`, separating:
    - **Structural changes** (entry added/removed/AST changed → recompile shader/audio graph once).
    - **Fast parameter/signal updates** (numeric uniform/signal changed → write GPU uniform buffer / AudioParam directly at 60+ FPS with **zero** shader recompile, **zero** DOM rebuild, and **zero** disk thrash).
  - `.scape` archive packaging, `inspect()` dependency graph, `propose()` surgical edits, `borrow()` (`closure2:`), `CapabilityRegistry` (`xpscapes-capability@1`).
- **Must eliminate from `scape-core`:**
  - Circular dependency `"@xpscapes/plugins": "workspace:*"` in `packages/scape-core/package.json:53` (currently imported by `compile.ts`, `macros.ts`, `types.ts`, `words.ts`, `capabilities.ts`, `edit.ts`, `forms.ts`).
  - Hardcoded personal/rave vocabulary: `DEFAULT_PALETTE = 'wine'` (`resolve.ts`), legacy 7-track rave defaults (`kick/clap/hat/openHat/cymbala/bass/lyre` in `state.ts`), hardcoded `look/*` / `sound/*` / `band/*` special cases where generic capability metadata should drive limits and controls.

### Layer 3 · Standard Library & Gear Library (`packages/plugins`)
Inspired by **TouchDesigner's** clean operator families, every built-in operation lives in `packages/plugins/` with a `xpscapes-capability@1` contract:

| Family | Domain | Purpose & Target Operations |
|---|---|---|
| **Signal Ops (CHOP)** | `sig/*` | Stateful temporal signal processing missing today: `sig/rms`, `sig/band` (arbitrary Hz range), `sig/env-follow` (attack/release), `sig/onset` (kick/transient gate), `sig/smooth` / `sig/lag`, `sig/slew`, `sig/range` / `sig/curve` / `sig/clamp` / `sig/gate`, `sig/lfo` (tempo-synced), `sig/clock-div`, `sig/midi-note`, `sig/midi-vel`, `sig/midi-cc`, `sig/midi-bend`, `sig/sample-hold`. Any signal routes cleanly to any parameter (1-to-many). |
| **Visual Ops (TOP / SOP)** | `layer/*`, `fx/*` | Composable 2D/3D generators, raymarched/SDF primitives, camera/lighting, media (`image`, `video`, `model`, `text`), coordinate transforms, blend modes, and **composable post-FX / multi-pass feedback** (extracting hardcoded `apps/player/src/modules/visual/post.wgsl` — kick zoom, chromatic aberration, vignette, tone-map, strobe, feedback — into explicit composable `fx/*` ops!). Legacy monolithic presets (`caldarium`, `mosaic`, `garden`, etc.) stay versioned under `layer/preset/*` for backward compatibility rather than defining the standard library. |
| **Audio Ops** | `voice/*`, `audio/*` | Modular synth blocks (`osc`, `grain`, `env`, `filter`, `pan`, `chorus`, `tremolo`, `drive`), deterministic modal/drum voices (`voice/rings@1`, etc.), composable mixers/buses/FX chains (replacing the single hardcoded bathhouse master chain in `apps/player/src/modules/audio/engine.ts`), and live hardware audio input nodes (`audio/in`). |
| **I/O & Lighting Ops** | `io/*`, `dmx/*` | Generic Art-Net / sACN DMX fixture & channel writers driven by Pal signals (removing hardcoded `CHRISTIAAN_NYE_PATCH` and 4-bar/8-PAR assumptions), MIDI out, OSC, and display output targets. |
| **Gear Library** | `packages/plugins/gear/` | Declarative hardware profiles (manuals, USB audio channel maps, MIDI clock/sync setup steps, CC maps, known hardware quirks like CH345 ghost ports) for real instruments: Teenage Engineering TX-6, Roland TR-08, Behringer TD-3-MO, Korg microKORG, Arturia MicroBrute, 1010music Blackbox, CME WIDI Uhost/Jack, Zoom L-12, etc. |

### Layer 4 · Rig OS & Studio Host (`apps/player` + Desktop Tauri/Rust Host)
- **Owns:**
  - **Generic Output Manager (`TASK-1144`):** Create, name, and connect any number of outputs (TV, projector, XReal glasses, secondary monitor, preview). Auto-detects native display resolution & DPR (native 4K, no `?maxw=1920` hardcoding), completes full state handshake on connect (`scene`, `fx`, `transport`, `rise`, `levels`, and live fast-bus values), locks beat/bar phase cleanly, and **never drops fullscreen on live edits or focus clicks**.
  - **Unified Master Clock:** One canonical clock service unifying internal AudioWorklet clock, live-audio BeatClock, and external 24-PPQN MIDI Clock (replacing the 3 disconnected clocks today).
  - **Rig Patchbay (`TASK-1143`):** TouchDesigner-class visual signal graph backed by `rig.pal` on disk — multi-channel CoreAudio & CoreMIDI I/O, 1-to-many signal fanout, real live signal-activity meters on cables, zero browser-only limits via the native Desktop Host (`TASK-1148`).
  - **Studio Shell (`TASK-1146`):** Calm Apple/Wealthsimple-grade dark obsidian interface matching Vault & `xpscapes.com`, dockable/collapsible panels, plain human language (no `Audition`, `Explore links`, `Synth Live`, or forced 9-panel walls).

### Layer 5 · Scape Content (`content/*.pal`, `rig.pal`, `scape.pal`)
- **Owns:** The artist's creative piece, scenes, custom Pal words/macros, media assets, and local rig patch (`rig.pal`).
- **Rule:** Never requires editing TypeScript in Layers 1–4 to add a scene, map a drum channel to a shader parameter, or connect a new display.

---

## 3. Exact Audit Hit List — Violations & Bugs to Fix

Every violation below was verified directly in the codebase (commit `5af8272`).

### Priority 0 · Runtime Performance, Fullscreen & Sync Bugs (Jam Killers)
| # | File & Lines | Root Cause | Fix Target |
|---|---|---|---|
| P0-1 | `apps/player/src/modules/studio/control/main.ts:1998-2003`, `live/env.ts:219,299`, `visual/picture.ts:134-136,188-194` | `SignalRouter` calls `env.setFast()` at 60 Hz → notifies slow `onChange` listeners → **compiles WGSL+GLSL twice per frame (120 compiles/sec)**, destroys/rebuilds Signal Matrix `<select>` DOM at 60 Hz (`main.ts:1867,1873`), and writes `.pal` files to disk every 180 ms. | Separate fast uniform/signal bus from structural `onChange`; never recompile shaders, rebuild DOM, or write disk on live signal ticks. (`TASK-1143` / `TASK-1144`) |
| P0-2 | `apps/player/src/modules/studio/control/main.ts:1566` | Double-prefix bug: `targets.add('control/' + name)` when `env.names('control')` already returns `'control/<x>'` → produces `'control/control/<x>'`, silently dropping all Signal Matrix routes to `control/*`. | Remove duplicate `'control/'` prefix immediately. (`TASK-1143` / `TASK-1144`) |
| P0-3 | `apps/player/src/modules/output/main.ts:76-80` | `window.addEventListener('click', toggleFullScreen)` exits fullscreen on any click (including focusing the TV window); lacks Safari webkit fallbacks and `.catch()`. | Use double-click or explicit `F` / corner button only; never exit fullscreen on single click. (`TASK-1144`) |
| P0-4 | `apps/player/src/modules/studio/control/main.ts:1833-1835` | Toggling `.hidden` (`display: none`) on `picture`/`side` during transient edits kicks fullscreen immediately. | Never hide the fullscreen container ancestor during entry updates; retain last good frame. (`TASK-1144`) |
| P0-5 | `apps/player/vite.config.ts:39` & `remote/main.ts:191` | Vite watch ignores `content/**` but not `scape.pal`, triggering full-page HMR reloads (dropping fullscreen & killing Web Audio); Remote runs hard `location.reload()` on SSE blip despite snapshot support. | Ignore `scape.pal` in Vite HMR and hot-reload header metadata over SSE; remove hard `location.reload()` in Remote. (`TASK-1144`) |
| P0-6 | `apps/player/src/modules/studio/control/main.ts:154-169`, `live/env.ts:132,294-327`, `visual/driver.ts:153-159` | Output `hello` reply omits `rise`, `levels`, and live fast-bus values; delayed 180 ms SSE writes overwrite newer BroadcastChannel updates (snapback); `driver.ts` ignores `step` when `wasPlaying` is already true; `SignalRouter` computes beat/bar phase from raw `performance.now()` instead of Master Clock. | Send complete state snapshot on output connect, version/isolate fast-bus from disk SSE, resync beat/bar phase cleanly, and bind `SignalRouter` to the unified Master Clock. (`TASK-1144` / `TASK-1143`) |
| P0-7 | `apps/player/src/modules/visual/picture.ts:199-202` | GPU context loss permanently halts rendering (`running = false`) and asks the person to reload the page. | Auto-recreate WebGPU/WebGL2 renderer seamlessly without dropping fullscreen. (`TASK-1144`) |

### Priority 1 · Hardcoded Displays, Personal Gear & Legacy UI Glue (`TASK-1144` & `TASK-1146`)
| File & Lines | Hardcoded Glue to Remove / Replace |
|---|---|
| `apps/player/src/modules/studio/control/main.ts:79-83, 628-707`, `output/main.ts:15-20`, `output.html:7`, `lib/bus.ts:9,48` | Hardcoded **`Open TV`** (`?out=tv&maxw=1920`), **`Open Ceiling`** (`?out=ceiling&maxw=1280`), `TV_NOT_LINKED`, `BroadcastChannel('rave')`, `rave-output-*`, fixed `screenIndex` 0/1 → replace with generic **Output Manager** (`outputs` registry + native display DPI). |
| `apps/player/src/modules/dmx/{_components/panel.ts,_server/bridge.ts,_services/sender.ts}`, `tools/dmx-bridge.ts`, `packages/plugins/dmx/schema.ts:446-483` | Hardcoded **`CHRISTIAAN_NYE_PATCH`**, `'160 px + 8 PAR · Laser U2'`, and fixed 4-bar/8-PAR monitor → move preset into Gear Library / example patch; default to generic empty DMX rig. |
| `apps/player/src/modules/midi/_domain/clock.ts:231-289`, `midi/_components/panel.ts:220,239,719,861,889` | Hardcoded `/widi\|blackbox/i`, `/microkorg\|korg\|usb2\.0-midi/i`, `CH345` filter, `'Auto (WIDI / Blackbox)'` → move hardware detection & quirks into declarative **Gear Library** profiles (`TASK-1145`). |
| `apps/player/src/modules/studio/control/{board.ts:94,246,375; word.ts:64; inspect.ts:86-90,343; surface.ts:13-99; signal-matrix.ts:218-256; main.ts:1265-1280,1791-1800}` | Hardcoded **`Audition`**, **`Explore links`**, **`Bass → Energy` / `High → Glow` / `Beat → Hue`**, fixed 9-panel studio layout, hardcoded `look/*` / `sound/*` / `band/*` rack assumptions → replace with dockable Studio shell & plain language (`TASK-1146`). |
| `apps/player/src/modules/audio/_components/live-panel.ts:148`, `studio/control/patchbay.ts:518` | Hardcoded `'TV + Aura outputs'` / `'open TV / Aura'` tooltips → generic output labels. |

### Priority 2 · Core / Standard Library Decoupling (`packages/scape-core` & `packages/plugins`)
| Issue | Exact Location | Refactor |
|---|---|---|
| Circular dependency `scape-core → @xpscapes/plugins → scape-core` | `packages/scape-core/package.json:53`, `compile.ts:3`, `macros.ts:1`, `types.ts:1`, `words.ts:1`, `capabilities.ts:1`, `edit.ts:6`, `forms.ts:3-5` | Define operator registry interfaces in `scape-core`; pass `registry` into compiler/typechecker/inspector; remove `@xpscapes/plugins` from `scape-core/package.json` dependencies. |
| `LiveEnv` trapped inside `apps/player` | `apps/player/src/modules/studio/live/env.ts` (even imported by `scape-core` tests!) | Move clean `LiveEnv` (with fast uniform bus + structural bus) into `packages/scape-core/src/modules/live/`, keeping a thin re-export at the old `apps/player` path for `apps/site`. |
| Only 3 / 68 ops have `xpscapes-capability@1` contracts | `packages/scape-core/capabilities/*.json`, `packages/plugins/index.ts` | Wire `CapabilityRegistry` directly into `registerPlugins()` so validation, types, units, rate tiers, and UI controls derive from one single contract per op. |
| Zero stateful signal ops (CHOPs) | `packages/scape-core/.../ops.ts`, `packages/plugins/` | Add `packages/plugins/signals/` (`sig/*`) + stateful frame/control evaluator in `scape-core`. |
| Hardcoded post-FX & audio master chain | `apps/player/src/modules/visual/post.wgsl`, `apps/player/src/modules/audio/engine.ts` | Extract into composable `fx/*` visual ops and `audio/*` mixer/FX ops in `packages/plugins/`. |

---

## 4. Preserved `apps/site/` Compatibility Contract (Do Not Break)

`apps/site/` (Next.js Vercel app) currently imports internal relative paths across all three packages. Any refactor **must preserve these paths** (via clean re-export shims if underlying implementations move) until `apps/site` migrates to package subpath exports:

- **`apps/player/`**: `src/lib/browser-mldsa.ts`, `src/modules/audio/engine.ts`, `src/modules/audio/clock.worklet.js`, `src/modules/studio/live/{env,band,sound,synth}.ts`, `src/modules/visual/{driver,mesh-files}.ts`, `tools/viewer.ts`.
- **`packages/plugins/`**: `synthesis/{synth,patch}.ts`.
- **`packages/scape-core/`**: `src/modules/lisp/_domain/{parse,eval,compile}.ts`, `src/modules/scape/_domain/{header,capabilities,inspect,edit,media,state,source}.ts`, `src/modules/package/_domain/{package,proof,reuse,closure,ideas}.ts`, `src/modules/package/_services/selection.ts`, `src/modules/ai/{_domain/action-monitor,_domain/prompt-prefix,_domain/qa-sweep,_services/helium-client,_services/variants}.ts`.

---

## 5. Execution Order

1. **`TASK-1147` (This Spec):** Lock the 5-layer boundary & audit hit list.
2. **Standard Library v2 & Core Decoupling:** Break `scape-core ↔ plugins` cycle, move `LiveEnv` + fast signal bus into `scape-core`, ship `sig/*` (CHOP-style signal ops) and composable `fx/*` visual ops in `packages/plugins/`.
3. **`TASK-1144` (De-Hardcode Player & Output Manager):** Fix all P0 fullscreen/sync/60 Hz-recompile bugs, rip out `Open TV`/`Open Ceiling`/`CHRISTIAAN_NYE_PATCH`/personal hardware regexes, ship generic multi-display Output Manager with native 4K DPI.
4. **`TASK-1146` (Studio Creative UX Overhaul):** Rebuild Player Studio in the calm Apple/Wealthsimple dark obsidian shell with dockable panels and plain language.
5. **`TASK-1143` + `TASK-1145` + `TASK-1148` (Rig Patchbay, Gear Library & Native Desktop Host):** Live signal-activity graph backed by `rig.pal`, declarative hardware profiles (TX-6, TR-08, TD-3-MO, microKORG, MicroBrute, Blackbox, WIDI), and native Tauri/Rust CoreAudio + CoreMIDI host.
