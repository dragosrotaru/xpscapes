# Standard Library v1 — Signals, Curves, 2D SDFs, and Dynamic Text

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

## Dynamic Text Layer (`layer/text@1`)

`(text "LABEL" :value expr :digits 0 :size 0.14 :align 0 :weight 600 :mono 0 :box 0 :tint 0 :repeat 0)` draws typography cards, live numeric counters, and timed subtitles as a standard premultiplied RGBA picture layer. It uses system sans-serif and monospace font stacks with zero network requests, and only redraws or uploads to the GPU when the displayed text or quantized style changes.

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
  (move -0.6 -0.7 (text "BPM {}" :value bpm :mono 1 :align -1 :size 0.09 :box 0.8))
  (fade (gate bars 8) (move 0 -0.72 (text "ACT II\nTHE QUIET SEA" :size 0.08 :box 0.75))))
```

## Example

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
