# Standard Library v1 — Signals, Curves, 2D SDFs, Dynamic Text, and Voices

These numeric operations run identically in JavaScript (for controls, synth parameters, and patterns) and in WGSL (for picture layers on the GPU). Every operation returns a finite number for finite inputs and guards division by zero and degenerate widths.

> Note: The rising sawtooth wave is named `sawtooth` (not `saw`) because `saw` is a registered band voice. The threshold comparator is named `gate` (not `step`) because `step` is the rhythm step keyword in patterns.

## Waves and Envelopes

| Form | Meaning |
| --- | --- |
| `(sawtooth x)` | Rising 0..1 sawtooth wave equal to `fract(x)`, one cycle per 1 of `x`. |
| `(square x)` | 50% duty square wave: `1` when `fract(x) < 0.5`, else `0`. |
| `(pulse-wave x width)` | Variable duty pulse wave: `1` when `fract(x) < clamp(width, 0, 1)`, else `0`. Named `pulse-wave` so creators can define `words/pulse`. |
| `(gate x threshold)` | Threshold comparator: `1` when `x >= threshold`, else `0`. |

## Curves and Shaping

| Form | Meaning |
| --- | --- |
| `(remap x inLo inHi outLo outHi)` | Clamped linear remap from `[inLo, inHi]` to `[outLo, outHi]`. Supports inverted ranges. When `inLo = inHi`, returns `outHi` if `x >= inLo`, else `outLo`. |
| `(ease t)` | Smooth cubic curve `c * c * (3 - 2 * c)` for `c = clamp(t, 0, 1)`. |
| `(ease-in t p)` | Power ease-in `pow(clamp(t, 0, 1), max(p, 0))`. Returns `1` when `p <= 0`. |
| `(ease-out t p)` | Power ease-out `1 - ease-in(1 - t, p)`. Returns `0` when `p <= 0`. |
| `(quant x steps)` | Stepped quantization `floor(x * steps) / steps`. Returns `x` unchanged when `steps <= 0`. |

## 2D Signed Distance Fields (SDF) and Masks

Distances are negative inside a shape, `0` on its edge, and positive outside. Combine them with pixel positions `x`, `y`, and existing picture layers (`shade`, `rgb`, `light`, `fade`, `stack`, `tile`, `rotate`, `move`).

| Form | Meaning |
| --- | --- |
| `(sd-circle px py radius)` | Signed distance from `(px, py)` to a circle centred at `(0, 0)`. |
| `(sd-box px py halfW halfH)` | Exact 2D signed distance from `(px, py)` to an axis-aligned box with half-extents `(halfW, halfH)`. |
| `(sd-ring px py radius halfThick)` | Signed distance to a ring of radius `radius` and half-thickness `halfThick`. |
| `(sd-seg px py ax ay bx by)` | Distance from `(px, py)` to the line segment from `(ax, ay)` to `(bx, by)`. When `(ax, ay) = (bx, by)`, returns the distance to `(ax, ay)`. |
| `(smin a b k)` | Quadratic smooth minimum of `a` and `b` with blend width `k`. Returns `min(a, b)` when `k <= 0`. |
| `(stroke d width)` | Smooth 0..1 outline mask around `d = 0`: `1 - smoothstep(0, max(width, 1e-4), abs(d))`. |
| `(fill d edge)` | Smooth 0..1 interior mask: `1 - smoothstep(-e, e, d)` with `e = max(edge, 1e-4)`. |

## Dynamic Text Layer (`layer/text@1`) and 12-Layer Texture Budget

`(text "LABEL" :value expr :digits 0 :size 0.14 :align 0 :weight 600 :mono 0 :box 0 :tint 0 :repeat 0)` draws typography cards, live numeric counters, and timed subtitles as a standard premultiplied RGBA picture layer. It uses system sans-serif and monospace font stacks with zero network requests, and only redraws or uploads to the GPU when the displayed text or quantized style changes.

- **12-layer texture budget (`MAX_IMAGES = 12`)**: A picture can combine up to `12` distinct `(image ...)`, `(model ...)`, `(video ...)`, and `(text ...)` layers (`tex0` through `tex11` at shader bindings `2..13`, plus `lastFrame` at binding `14` = `13 <= 16` WebGPU guaranteed `maxSampledTexturesPerShaderStage`). Identical `(text ...)` layers share one slot even when GPU `:tint` or `:repeat` differ.
- **First argument**: quoted string literal (`<= 256` characters, up to 8 lines separated by `\n`). Use `""` for a pure counter, `"BPM "` to append `:value`, or `"BPM {}"` to substitute `:value` at every `{}` placeholder.
- **CPU-side options** (must not use pixel position `x`, `y`, `r`, or `a`):
  - `:value` — optional numeric expression evaluated per frame. Non-finite values display `--`.
  - `:digits` — decimal places, rounded and clamped to `0..4` (default `0`).
  - `:size` — relative text height (default `0.14`). Long lines scale down automatically to stay inside the frame.
  - `:align` — horizontal alignment: `-1` left, `0` center, `1` right (default `0`).
  - `:weight` — font weight `100..900` snapped to steps of `100` (default `600`).
  - `:mono` — values above `0.5` select the monospace font stack (default `0`).
  - `:box` — backdrop card opacity `0..1` with a rounded rectangle and border (default `0`).
- **GPU-side options** (may use pixel position or music signals):
  - `:tint` — blends text into the active palette `0..1` (default `0`).
  - `:repeat` — tiles copies across the screen when above `0.5` (default `0`).

Because `(text ...)` outputs a normal layer, it composes directly with `stack`, `move`, `rotate`, `zoom`, `fade`, `bright`, `hue`, `swirl`, `warp`, and `add`.

```lisp
(stack
  (mosaic)
  (move 0 0.65 (text "FIRST LIGHT" :size 0.2 :weight 700 :tint 0.5))
  (move -0.6 -0.7 (text "Bars {}" :value bars :mono 1 :box 0.8))
  (fade (gate bars 8) (move 0 -0.72 (text "ACT II\nTHE QUIET SEA" :size 0.08 :box 0.75))))
```

## Built-in Synth and Drum Voices

Four zero-asset Web Audio voices extend the built-in band vocabulary (`packages/plugins/synthesis/voices.ts`) with chords, keys, and percussion:

| Voice | Base MIDI | Visual Track | Controls | Character | Band Example |
| --- | --- | --- | --- | --- | --- |
| `rhodes` | `60` | `lyre` | `gate`, `tone`, `decay`, `drive` | Warm electric piano: sine body, fast-decaying FM bell tine, subtle tremolo, and soft saturation. Supports `:chord`. | `(rhodes :notes (0 . 2 . 4 . 2 .) :chord (0 2 4) :gate 2 :tone 0.6 :decay 0.65 :drive 0.25)` |
| `organ` | `48` | `lyre` | `gate`, `tone`, `decay`, `res` | Drawbar harmonic organ: additive `1x`/`2x`/`3x`/`4x` harmonics with tone-controlled brightness and stereo detune chorus. Supports `:chord`. | `(organ :notes (0 . . . 3 . . .) :chord (0 2 4) :gate 4 :tone 0.55 :decay 0.4 :res 0.3)` |
| `rim` | — | — | `tone`, `decay`, `drive` | Crisp rimshot / woodblock: high-Q resonant bandpass click paired with a short woody pitched transient. | `(rim :when (. . x . . . x .) :tone 0.65 :decay 0.3 :drive 0.2)` |
| `tom` | `48` | — | `tone`, `decay`, `drive` | Pitched tom: exponential pitch-drop sine body, punchy skin/stick transient, and drive saturation. | `(tom :notes (. . . . 4 . 2 0) :tone 0.5 :decay 0.55 :drive 0.35)` |

## Portable Pal Templates

Every template below is self-contained (no external media assets or custom entries required) and compiles directly as a `picture` or `scene/*` entry.

### Smooth SDF Composite

```lisp
(stack
  (shade 0.1)
  (fade
    (fill
      (smin
        (sd-circle (- x 0.2) y (remap (ease-out (sawtooth (* 0.25 bars)) 2) 0 1 0.15 0.35))
        (sd-box (+ x 0.2) y 0.2 0.2)
        0.12)
      0.01)
    (mosaic))
  (light (* (ease kick) (stroke (sd-ring x y 0.5 0.02) 0.015))))
```

### SDF Radar Pulse

```lisp
(stack
  (shade 0.05)
  (light (* 0.25 (stroke (sd-ring x y 0.24 0.004) 0.008)))
  (light (* 0.25 (stroke (sd-ring x y 0.48 0.004) 0.008)))
  (light (* 0.35 (stroke (sd-ring x y 0.72 0.005) 0.009)))
  (light
    (*
      (+ 0.3 (* 0.7 (ease kick)))
      (stroke (sd-ring x y (remap (ease-out (sawtooth beat) 2) 0 1 0.08 0.72) 0.008) 0.018)))
  (light
    (*
      0.85
      (stroke
        (sd-seg
          x
          y
          0
          0
          (* 0.72 (cos (* -2 pi (sawtooth (* 0.25 bars)))))
          (* 0.72 (sin (* -2 pi (sawtooth (* 0.25 bars))))))
        0.014)))
  (fade (fill (sd-circle x y (+ 0.03 (* 0.025 kick))) 0.008) (shade 0.95))
  (move -0.62 0.76 (text "RADAR" :size 0.09 :weight 700 :mono 1 :box 0.65)))
```

### Multi-Card Typography HUD

```lisp
(stack
  (shade 0.08)
  (light (* 0.3 (stroke (sd-box x y 0.94 0.86) 0.008)))
  (move -0.58 0.68 (text "LIVE SET" :size 0.09 :align -1 :weight 700 :mono 1 :box 0.75))
  (move 0.58 0.68 (text "BAR {}" :value (+ 1 (floor bars)) :digits 0 :size 0.09 :align 1 :mono 1 :box 0.75))
  (move 0 0.06 (text "STANDARD LIBRARY" :size 0.16 :weight 800 :tint (* 0.6 (ease kick))))
  (move 0 -0.14 (text "12 TEXTURE SLOTS" :size 0.08 :weight 600 :mono 1 :box 0.55))
  (move -0.58 -0.68 (text "LOW {}" :value (* 100 low) :digits 0 :size 0.08 :align -1 :mono 1 :box 0.65))
  (move 0 -0.68 (text "LVL {}" :value (* 100 level) :digits 0 :size 0.08 :mono 1 :box 0.65))
  (move 0.58 -0.68 (text "BEAT {}" :value (+ 1 (floor (* 4 bar))) :digits 0 :size 0.08 :align 1 :mono 1 :box 0.65)))
```

### Audio-Reactive Kaleidoscope and Tile

```lisp
(stack
  (shade 0.04)
  (hue
    (* 0.06 time)
    (kaleid
      (+ 6 (* 3 (quant (+ 0.5 (* 0.5 (sin (* 0.25 bars)))) 3)))
      (rotate
        (* 0.2 time)
        (tile
          (remap (ease low) 0 1 1.5 3.5)
          (stack
            (fade
              (fill
                (smin
                  (sd-circle (- x 0.24) y (remap kick 0 1 0.14 0.3))
                  (sd-box (+ x 0.24) y 0.18 0.18)
                  0.14)
                0.015)
              (shade (+ 0.35 (* 0.5 mid))))
            (light (* (+ 0.2 (* 0.8 high)) (stroke (sd-ring x y 0.44 0.015) 0.02)))))))))
```

### Live-Set Countdown Overlay

```lisp
(stack
  (bright 0.65 (oculus))
  (move
    0
    0.16
    (text "NEXT PHRASE IN {}" :value (- 16 (mod (floor bars) 16)) :digits 0 :size 0.13 :weight 700 :mono 1 :box 0.78))
  (fade
    (* (gate (mod bars 16) 14) (pulse-wave (* 2 beat) 0.5))
    (move 0 -0.16 (text "DROP READY" :size 0.16 :weight 800 :tint 0.85 :box 0.85)))
  (light (* 0.45 (stroke (sd-box x (+ y 0.68) 0.6 0.03) 0.008)))
  (fade
    (* (fill (sd-box x (+ y 0.68) 0.59 0.022) 0.005) (< x (remap (mod bars 16) 0 16 -0.59 0.59)))
    (shade 0.85)))
```
