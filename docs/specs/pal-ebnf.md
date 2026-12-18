# Formal Specification: Pal Lisp v2, `.scape` Container, and `csexp1`

This document is the normative language, container, and canonical wire-encoding specification for **XP Scapes Language 2** (`LANGUAGE = 2`). Every grammar production, limit, operator signature, layer default, voice contract, binary layout, and hash prefix is verified against the reference implementation in `@xpscapes/scape-core`, `@xpscapes/plugins`, `@xpscapes/protocol`, and `apps/player`.

## Notation

- Textual grammars use **ISO/IEC 14977 EBNF**: `=` defines a production, `;` terminates it, `,` concatenates, `|` alternates, `[ ... ]` is optional, `{ ... }` repeats zero or more times, `( ... )` groups, `"..."` or `'...'` is a literal terminal, `-` is set difference, and `? ... ?` is a prose/Unicode character class.
- Binary wire formats use **RFC 5234 ABNF** (`%xNN`, `n*m`, `*`, `/`) and explicit byte-offset tables. All multi-byte binary integers are **unsigned big-endian** unless marked signed two's-complement (`i64`).
- Normative keywords (**MUST**, **MUST NOT**, **SHOULD**, **MAY**) follow RFC 2119.

---

## 1. Lexical and Syntactic EBNF of Pal Lisp v2

Reference implementation: [`packages/scape-core/src/modules/lisp/_domain/parse.ts`](../../packages/scape-core/src/modules/lisp/_domain/parse.ts).

### 1.1 Character Classes and Lexical Grammar

A `.pal` source file is UTF-8 encoded text decoded to Unicode scalar values (well-formed UTF-16 in JavaScript).

```ebnf
pal-file      = { trivia }, form, { trivia } ;

trivia        = whitespace | comment ;
whitespace    = ? any character matching ECMAScript /\s/ (Unicode White_Space) ? ;
comment       = ";", { ? any Unicode scalar value except U+000A (LF) ? }, [ ? U+000A ? ] ;

form          = number
              | text
              | keyword
              | symbol
              | list ;

list          = "(", { trivia }, [ form, { { trivia }, form } ], { trivia }, ")" ;

(* Exact regular expression: /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/ *)
number        = [ "-" ],
                ( ( digit, { digit }, [ ".", { digit } ] )
                | ( ".", digit, { digit } ) ),
                [ ( "e" | "E" ), [ "+" | "-" ], digit, { digit } ] ;
digit         = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" ;

(* Quoted string literal with exact 4-escape set *)
text          = '"', { text-char }, '"' ;
text-char     = escape-seq | ( ? any Unicode scalar value ? - ( '"' | "\" ) ) ;
escape-seq    = '\"'   (* U+0022 QUOTATION MARK *)
              | '\\'   (* U+005C REVERSE SOLIDUS *)
              | '\n'   (* U+000A LINE FEED *)
              | '\t' ; (* U+0009 CHARACTER TABULATION *)

(* Bare words: maximal run of non-delimiter characters that is NOT a number *)
word-char     = ? any Unicode scalar value ? - ( whitespace | "(" | ")" | '"' | ";" ) ;
word-token    = word-char, { word-char } ;
keyword       = ":", { word-char } ;
symbol        = word-token - ( number | keyword ) ;
```

### 1.2 Parser Invariants and Limits

1. **Single top-level form:** A `.pal` file MUST contain **exactly one** top-level `form`. Zero forms (empty or trivia-only) and two or more top-level forms are parse errors.
2. **Nesting depth cap (`MAX_PARSE_DEPTH = 256`):** The parser tracks zero-based list depth starting at `0` for the root form. Encountering `(` when `depth >= 256` MUST fail with a parse error. This matches `MAX_CANONICAL_DEPTH = 256` in `csexp1`.
3. **Finite numbers only:** Every `number` token is parsed as an IEEE-754 binary64 floating-point number. If the magnitude overflows to `±Infinity`, parsing MUST fail. Note that `+1` does **not** match `number`; it tokenizes as a `symbol`.
4. **Strict string escapes:** Any backslash inside `"..."` followed by a character other than `"`, `\`, `n`, or `t` (or EOF) MUST fail. Unescaped raw line feeds inside `"..."` are accepted by the reader and re-escaped to `\n` by the canonical printer.
5. **Argument splitting (`splitArguments`):** For forms that take named options, elements after the head symbol are scanned left to right:
   - A `keyword` token (`:key`) consumes the immediately following `form` as the value for key `key` (without the leading `:`).
   - A trailing `:key` with no following form MUST fail.
   - A duplicate `:key` in the same argument list MUST fail.
   - Any other element appends to the ordered positional (`plain`) list.
6. **Lossless printing (`print`):** `print(ast)` MUST reject non-finite numbers (`NaN`, `±Infinity`), preserve `-0`, escape `"`, `\`, LF, and TAB inside text literals, and reject any symbol that is empty, contains a delimiter (`/[\s()";]/`), or matches `number`, ensuring `parse(print(ast))` round-trips identically (modulo comments and whitespace).

---

## 2. `scape.pal` Header, Content Folder, and Word Definitions

Reference implementations: [`header.ts`](../../packages/scape-core/src/modules/scape/_domain/header.ts), [`media.ts`](../../packages/scape-core/src/modules/scape/_domain/media.ts), [`package.ts`](../../packages/scape-core/src/modules/package/_domain/package.ts), [`words.ts`](../../packages/scape-core/src/modules/lisp/_domain/words.ts), [`resolve.ts`](../../packages/scape-core/src/modules/scape/_domain/resolve.ts).

### 2.1 `scape.pal` Header Grammar

```ebnf
scape-header   = "(", "scape", title-text, { header-option }, ")" ;
title-text     = text ; (* MUST be non-empty after whitespace trim *)

header-option  = ":language", "2"
               | ":used", "(", { capability-id }, ")"
               | ":requires", "(", { capability-id }, ")" ;

(* Exact regex: /^[a-z][a-z0-9_-]*\/[a-z][a-z0-9_-]*@[1-9][0-9]*$/ *)
capability-id  = cap-ident, "/", cap-ident, "@", nonzero-digit, { digit } ;
cap-ident      = lower-alpha, { lower-alpha | digit | "_" | "-" } ;
lower-alpha    = "a" | "b" | "c" | "d" | "e" | "f" | "g" | "h" | "i" | "j"
               | "k" | "l" | "m" | "n" | "o" | "p" | "q" | "r" | "s" | "t"
               | "u" | "v" | "w" | "x" | "y" | "z" ;
nonzero-digit  = "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" ;
```

Header semantic constraints:

- No extra positional arguments and no keywords other than `:language`, `:used`, `:requires` are permitted.
- `:language` defaults to `2`; any other value is rejected.
- Within `:used` or `:requires`, no two capability IDs may share the same `<ns>/<name>` prefix before `@`.
- Every capability in `:requires` MUST also be present in `:used`. When `:used` is omitted, it defaults to `:requires`. Both lists are normalized to ascending lexicographical order.
- Standard capability namespaces: `layer/<name>@1`, `voice/<name>@1` (including `voice/synth@1` and `voice/sample@1`), and `media/<kind>@1` (`image`, `model`, `sound`, `video`).

### 2.2 Content Folder and Entry Path Grammar

```ebnf
(* Exact regex NAME: /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/ *)
entry-name     = name-segment, { "/", name-segment } ;
name-segment   = ( lower-alpha | digit ), { lower-alpha | digit | "_" | "-" } ;

packed-path    = "scape.pal"
               | "content/", entry-name, ( ".pal" | media-ext )
               | "statements/", stmt-slug, ".json" ;

stmt-slug      = ( lower-alpha | digit | "_" | "-" ),
                 { lower-alpha | digit | "_" | "-" } ;

media-ext      = ".png" | ".jpg" | ".jpeg" | ".webp" | ".svg" | ".gif"   (* image *)
               | ".glb" | ".obj" | ".stl"                                (* model *)
               | ".wav" | ".mp3" | ".ogg" | ".flac" | ".m4a"             (* sound *)
               | ".mp4" | ".webm" ;                                      (* video *)
```

Folder and selection rules:

- Extensions are strictly lowercase (`.PAL` and `.WAV` are ignored, not entries).
- **Stem uniqueness:** No two files under `content/` may have the same `entry-name` across extensions (for example, `content/sky.pal` and `content/sky.png` collide and invalidate the folder).
- **No symbolic links:** Neither `content/` nor any directory or file traversed beneath it may be a symbolic link.
- **Size cap:** `scape.pal` and every `content/<entry-name>.pal` file are limited to `65,536` bytes (`64 KiB`) in packages and live edit history.

### 2.3 Conventional Entry Names

The player and dependency resolver (`resolve.ts`, `state.ts`, `sound.ts`, `song.ts`, `driver.ts`) assign fixed roles to these entry paths:

| Path | Form / Value | Default / Range |
| --- | --- | --- |
| `picture`, `scene`, `scene/<name>` | Picture layer expression (`scene` names the active scene entry) | — |
| `palette/<name>` | `( "#RRGGBB" "#RRGGBB" "#RRGGBB" "#RRGGBB" )` (shadow, body, accent, highlight) | Fallback palette `wine`: `("#0b0408" "#5a1027" "#c8923a" "#ffe6b0")` |
| `look/palette` | Palette leaf symbol (e.g. `wine`) | `wine` |
| `look/change` | `fade \| melt \| zoom \| swirl` | `fade` |
| `look/delay`, `look/auto` | Numeric expressions (`ms`, `bars`) | `0` (`0..2500 ms`, `0..64 bars`) |
| `look/speed`, `look/intensity`, `look/colour`, `look/warp`, `look/flash`, `look/trail`, `look/melt`, `look/trail-zoom`, `look/trail-turn` | Numeric expressions | `0.5`, `0.75`, `0.5`, `0.4`, `0.5`, `0`, `0`, `0`, `0` |
| `tempo`, `swing`, `slot` | Numeric expressions | `122` (`40..220`), `0` (`0..0.9`), `1` (`1..4`) |
| `key` | `c \| c# \| d \| d# \| e \| f \| f# \| g \| g# \| a \| a# \| b` | `a` (semitone `9`) |
| `scale` | `phrygian \| phrygian-dominant \| aeolian \| dorian` | `phrygian` |
| `sound/filter`, `sound/reverb`, `sound/echo`, `sound/drive`, `sound/pump`, `sound/pad`, `sound/basstone`, `sound/kickdepth`, `sound/volume` | Numeric expressions (`0..1`) | `1`, `0.4`, `0.3`, `0.3`, `0.7`, `0.4`, `0.4`, `0.6`, `0.8` |
| `pattern/<1..4>/<track>`, `level/<track>`, `mute/<track>`, `voice/<track>` | Step row/rule, `0..1`, `0\|1`, or sound entry (`<track>` in `kick, clap, hat, openhat, cymbala, bass, lyre`) | `level = 0.6`, `mute = 0` |
| `band/<name>`, `play/<name>`, `synth/<name>`, `control/<name>`, `words/<name>` | Instrument, sample player, synth patch, numeric control, or word definition | — |
| `song` | `( ( <part-sym> <positive-bars-num> )+ )` | Loops modulo sum of bars |
| `journey` | `( ( <part-sym> <scene-entry> [ <change-word> [ <palette-leaf> ] ] )+ )` | Transitions on part change |
| `dmx`, `midi` | `(dmx ...)` patch, `(midi ...)` control map | — |

### 2.4 Reusable Word Definitions (`words/<name>.pal`)

```ebnf
word-def       = "(", "define", word-id, { ":", param-id, param-spec }, num-expr, ")" ;
word-id        = lower-alpha, { lower-alpha | digit | "_" | "-" } ;
param-id       = lower-alpha, { lower-alpha | digit | "_" | "-" } ;

param-spec     = "(", "bars", number, ")"
               | "(", "range", number, number, number, [ number, [ text ] ], ")" ;

word-call      = "(", word-id, { ":", param-id, num-expr }, ")" ;
```

Word rules (`words.ts`, `forms.ts`):

- `word-id` MUST match the stem of `words/<word-id>.pal` and MUST NOT collide with any operator (`OPS`), signal (`SIGNALS`), pixel coordinate (`PLACES`), constant (`CONSTANTS`), registered voice (`VOICES`), registered layer (`LAYERS`), or reserved form (`define`, `sample`, `synth`, `osc`, `env`, `grain`, `filter`, `chorus`, `tremolo`, `drive`, `pan`, `range`, `step`, `part`, `partbar`, `song`, `songbar`).
- `(bars d)` expands to `min = 0.25`, `max = 64`, `fallback = d`, `step = 0.25`, `unit = "bars"`.
- `(range min max fallback [step ["unit"]])` requires finite numbers with `min < max`, `min <= fallback <= max`, and `0 < step <= max - min` (default `step = 0.001`).
- Word calls accept **named arguments only**; omitted parameters receive `fallback`. Literal numeric arguments outside `[min, max]` are rejected at expand time; non-literal arguments are wrapped in `(clamp <arg> min max)`.
- Expansion is lexically scoped (no variable capture from other entries), detects recursive word cycles, and enforces a maximum expansion budget of `4,096` visited AST nodes and `depth <= 32`.

---

## 3. Domain Sub-Grammars

### 3.1 Numeric Expressions, Signals, Patterns, and All 40 Operators

Reference implementations: [`ops.ts`](../../packages/scape-core/src/modules/lisp/_domain/ops.ts), [`eval.ts`](../../packages/scape-core/src/modules/lisp/_domain/eval.ts).

```ebnf
num-expr       = number
               | constant-sym
               | signal-sym
               | place-sym        (* valid inside GPU picture expressions only *)
               | entry-name       (* numeric entry or sample player *)
               | "(", op-sym, num-expr, { num-expr }, ")"
               | word-call ;

constant-sym   = "pi" ;           (* 3.141592653589793 *)
place-sym      = "x" | "y" | "r" | "a" ;

signal-sym     = "kick" | "clap" | "hat" | "cymbala"
               | "bass" | "lyre" | "bassnote" | "lyrenote"
               | "level" | "low" | "mid" | "high"
               | "beat" | "bar" | "playing" | "bars"
               | "time" | "real" | "rise" | "drop"
               (* CPU-only live / transport / song signals: *)
               | "energy" | "onset" | "bpm"
               | "step" | "part" | "partbar" | "song" | "songbar"
               | ? any part name declared in content/song.pal ? ;

pattern-form   = step-row | num-expr | entry-name ;
step-row       = "(", { "x" | "." | number }, ")" ;
```

**Word resolution order (`resolve.ts`, `eval.ts`):** `signals` (music + song words + `step`) -> `CONSTANTS` -> `PLACES` (picture only) -> content `entry` -> `words/<id>` (in call position).

**Evaluation limits (`eval.ts`):** `MAX_DEPTH = 24` entry hops; `MAX_STEPS = 100,000` AST visits per evaluation budget; entry values are memoized per evaluation to prevent DAG blowup. In `step-row`, `.` evaluates to `REST = -1`, `x` evaluates to `1`, numbers evaluate to themselves, an empty list `()` evaluates to `REST`, and indexing wraps modulo row length.

#### Complete Operator Table (`OPS` — 40 operators: 24 Core + 16 Standard Library v1)

Every operator has identical semantics in JavaScript (`eval.ts`) and WGSL (`compile.ts` + `lib.wgsl`):

| Category | Operator | Arity (`min..max`) | Semantics (JS & WGSL) |
| --- | --- | --- | --- |
| Core Arithmetic | `+` | `1..99` | Left-folded sum `a + b + ...` |
| Core Arithmetic | `*` | `1..99` | Left-folded product `a * b * ...` |
| Core Arithmetic | `-` | `1..99` | Unary negation `(-a)` when 1 arg; left-folded `a - b - ...` when `>= 2` |
| Core Arithmetic | `/` | `2..2` | Floating-point quotient `a / b` |
| Core Math | `sin`, `cos`, `abs`, `floor`, `sqrt`, `exp` | `1..1` | Standard unary math functions |
| Core Math | `fract` | `1..1` | Fractional part `x - floor(x)` in `[0, 1)` |
| Core Math | `tri` | `1..1` | Triangle wave `1 - abs(fract(x) * 2 - 1)` in `[0, 1]` |
| Core Math | `min`, `max` | `2..2` | Binary minimum / maximum |
| Core Math | `pow` | `2..2` | `pow(abs(a), b)` (safe for negative bases) |
| Core Math | `mod` | `2..2` | Positive floored modulus `a - b * floor(a / b)` (`pmod`) |
| Core Math | `mix` | `3..3` | Linear interpolation `a + (b - a) * t` |
| Core Math | `clamp` | `3..3` | `min(high, max(low, x))` for `(clamp x low high)` |
| Core Math | `smoothstep` | `3..3` | Hermite interpolation for `(smoothstep low high x)` |
| Core Logic | `<`, `>`, `=` | `2..2` | Returns `1.0` if true, `0.0` if false |
| Core Logic | `if` | `3..3` | `(if test then else)`: returns `then` if `test > 0`, else `else` |
| Core Noise | `noise` | `2..2` | 2D smooth value noise `vnoise(vec2f(x, y))` in `[0, 1)` |
| Stdlib v1 Wave | `sawtooth` | `1..1` | Rising `0..1` sawtooth `fract(x)` |
| Stdlib v1 Wave | `square` | `1..1` | 50% duty square wave: `1` if `fract(x) < 0.5`, else `0` |
| Stdlib v1 Wave | `pulse-wave` | `2..2` | `(pulse-wave x width)`: `1` if `fract(x) < clamp(width, 0, 1)`, else `0` |
| Stdlib v1 Gate | `gate` | `2..2` | `(gate x threshold)`: `1` if `x >= threshold`, else `0` |
| Stdlib v1 Curve | `remap` | `5..5` | `(remap x inLo inHi outLo outHi)`: clamped linear map; if `inLo == inHi`, returns `x >= inLo ? outHi : outLo` |
| Stdlib v1 Curve | `ease` | `1..1` | Cubic ease `c*c*(3 - 2*c)` with `c = clamp(t, 0, 1)` |
| Stdlib v1 Curve | `ease-in` | `2..2` | `(ease-in t p)`: `pow(clamp(t, 0, 1), max(p, 0))` (`1` if `p <= 0`; `0` if `t <= 0` and `p > 0`) |
| Stdlib v1 Curve | `ease-out` | `2..2` | `(ease-out t p)`: `1 - ease-in(1 - t, p)` |
| Stdlib v1 Curve | `quant` | `2..2` | `(quant x steps)`: `floor(x * steps) / steps` (`x` unchanged when `steps <= 0`) |
| Stdlib v1 2D SDF | `sd-circle` | `3..3` | `(sd-circle px py r)`: `hypot(px, py) - r` |
| Stdlib v1 2D SDF | `sd-box` | `4..4` | `(sd-box px py halfW halfH)`: exact axis-aligned 2D box SDF |
| Stdlib v1 2D SDF | `sd-ring` | `4..4` | `(sd-ring px py radius halfThick)`: `abs(hypot(px, py) - radius) - halfThick` |
| Stdlib v1 2D SDF | `sd-seg` | `6..6` | `(sd-seg px py ax ay bx by)`: distance from `(px, py)` to segment `(ax, ay)-(bx, by)` |
| Stdlib v1 2D SDF | `smin` | `3..3` | `(smin a b k)`: quadratic smooth minimum with blend width `k` (`min(a, b)` when `k <= 0`) |
| Stdlib v1 2D SDF | `stroke` | `2..2` | `(stroke d width)`: `1 - smoothstep(0, max(width, 1e-4), abs(d))` |
| Stdlib v1 2D SDF | `fill` | `2..2` | `(fill d edge)`: `1 - smoothstep(-e, e, d)` with `e = max(edge, 1e-4)` |

### 3.2 Picture Layer and Dynamic Text (`layer/text@1`) Sub-Grammar

Reference implementations: [`compile.ts`](../../packages/scape-core/src/modules/lisp/_domain/compile.ts), [`packages/plugins/visuals/index.ts`](../../packages/plugins/visuals/index.ts), [`defaults.ts`](../../packages/plugins/visuals/defaults.ts), [`rings.ts`](../../packages/plugins/rings.ts), [`text.ts`](../../apps/player/src/modules/visual/_domain/text.ts).

```ebnf
layer-expr     = entry-name            (* bare image/model/video/layer entry *)
               | num-expr              (* shade sugar: vec4f(pal(n), 1.0) *)
               | "(", layer-name, { layer-arg }, ")" ;

layer-arg      = layer-expr | num-expr | entry-name | text | ( ":", symbol, form ) ;
```

**Hard compiler budgets (`compile.ts`):**

| Constant | Value | Meaning |
| --- | --- | --- |
| `MAX_SLOTS` | `32` | Distinct CPU-evaluated entry/word values passed via `u.k: array<vec4f, 8>` |
| `MAX_IMAGES` | `12` | Distinct GPU texture bindings (`tex0`..`tex11`), shared across `image`, `model`, `video`, `text`, and `field :herd` |
| `MAX_TEXT_LENGTH` | `256` | Maximum UTF-16 code units in the quoted string of `(text "...")` |
| `MAX_TEXT_LINES` | `8` | Maximum lines rasterized by Canvas2D (`\r\n`/`\r`/`\n` split; extra lines truncated) |
| `MAX_LAYERS` | `300` | Maximum emitted WGSL `fn layer<n>(p: vec2f) -> vec4f` functions |
| `MAX_DEPTH` | `24` | Maximum recursion depth resolving nested layer/numeric entries |
| `MAX_COMPILE_STEPS` | `200,000` | Maximum AST nodes visited during one picture compilation |

#### Complete Registered Layer Vocabulary (38 Layers)

| Layer | Plain Args | Named Options (with Exact Defaults) | Notes |
| --- | --- | --- | --- |
| `stack` | `1..99` layers | none | Premultiplied alpha-over bottom to top (`over`) |
| `mosaic` | `0` | `:tiles 34`, `:spin (* 0.2 time)` | Fullscreen scene (`a = 1.0`) |
| `caldarium` | `0` | `:heat 1` | Fullscreen scene |
| `garden` | `0` | `:fold 0.92`, `:turn 0.35` | Fullscreen scene |
| `oculus` | `0` | `:panels 28`, `:eye 0.2` | Fullscreen scene |
| `rings` | `0` | `:speed 0.25`, `:glow 0.6` | Additive rings (`a = 0.0`, plugin `rings.ts`) |
| `columns` | `0..1` (`amount = 0.7`) | `:width 0.1`, `:glow 1` | — |
| `mist` | `0..1` (`amount = 0.5`) | none | — |
| `steam` | `0..1` (`amount = 0.5`) | none | — |
| `shade` | `1..2` (`value`, `[cover = 1]`) | none | Palette lookup `pal(value)` premultiplied by `cover` |
| `rgb` | `3..4` (`r g b`, `[cover = 1]`) | none | Linear RGB premultiplied by `cover` |
| `light` | `1` (`value`) | none | Additive highlight `u.col3.rgb * max(value, 0)` (`a = 0`) |
| `add` | `1` (`layer`) | none | Sets alpha to `0.0` so `stack` adds RGB |
| `fade` | `2` (`amount layer`) | none | Multiplies RGBA by `clamp(amount, 0, 1)` |
| `bright` | `2` (`amount layer`) | none | Scales RGB by `max(amount, 0)`, preserves alpha |
| `blend` | `3` (`amount a b`) | none | `mix(a(p), b(p), clamp(amount, 0, 1))` |
| `tint` | `2` (`amount layer`) | none | Blends layer luminance into `pal(light)` |
| `hue` | `2` (`amount layer`) | none | Rotates RGB hue (`1.0` = full turn) |
| `zoom`, `rotate`, `kaleid`, `swirl`, `warp`, `tile`, `pixel` | `2` (`amount layer`) | none | Coordinate transforms on `p` before sampling `layer` |
| `move` | `3` (`dx dy layer`) | none | Translates sample coordinate to `p - vec2f(dx, dy)` |
| `mirror` | `1` (`layer`) | none | Samples `layer` at `vec2f(abs(p.x), p.y)` |
| `image` | `1` (`image-entry`) | `:frame 0`, `:repeat 0`, `:tint 0`, `:ink 0` | Allocates 1 texture slot in `MAX_IMAGES` |
| `model` | `1` (`model-entry`) | CPU-only `:turn 0`, `:tilt 0`, `:light 0.6`; GPU `:tint 0` | CPU options MUST NOT use `x, y, r, a` |
| `video` | `1` (`video-entry`) | CPU-only `:speed 1`; GPU `:tint 0`, `:repeat 0` | CPU `:speed` MUST NOT use `x, y, r, a` |
| `text` | `1` (`text` literal, `<= 256` chars) | CPU-only `:value` (opt), `:digits 0`, `:size 0.14`, `:align 0`, `:weight 600`, `:mono 0`, `:box 0`; GPU `:tint 0`, `:repeat 0` | `layer/text@1`; see detailed rules below |
| `field` | `0` | `:along 0`, `:forward (* 3 time)`, `:eye 1.7`, `:turn 0`, `:tilt 0`, `:roll 0`, `:dusk 0`, `:herd <img-entry>`, `:count 6`, `:gallop (+ beat (* 2 real (- 1 playing)))` | `:herd` allocates 1 texture slot when present |
| `ocean` | `0` | `:along (* 1.5 time)`, `:out -1.5`, `:eye 1.5`, `:turn 0.5`, `:tilt 0`, `:roll 0`, `:dusk 0`, `:swell 1` | 3D procedural beach |
| `land` | `0` | `:seed 1`, `:along 0`, `:forward (* 8 time)`, `:eye 6`, `:turn 0`, `:tilt 0`, `:roll 0`, `:dusk 0`, `:peaks 1`, `:rough 0.5`, `:water 0.3`, `:snow 0.6`, `:green 0.7` | 3D procedural terrain |
| `mandel` | `0` | `:x -0.7436439`, `:y 0.1318259`, `:zoom 0`, `:turn 0`, `:shift 0` | Mandelbrot fractal |
| `julia` | `0` | `:cx -0.8`, `:cy 0.156`, `:x 0`, `:y 0`, `:zoom 0`, `:turn 0`, `:shift 0` | Julia fractal |
| `bulb` | `0` | `:power 8`, `:turn (* 0.3 time)`, `:tilt 0.3`, `:far 2.6`, `:shift 0` | 3D Mandelbulb |
| `sponge` | `0` | `:forward (* 0.5 time)`, `:turn 0`, `:tilt 0`, `:roll 0`, `:twist 0`, `:shift 0` | 3D Menger sponge |

**`layer/text@1` exact semantics:**

- All seven CPU options (`:value`, `:digits`, `:size`, `:align`, `:weight`, `:mono`, `:box`) MUST be numeric expressions that do **not** reference pixel coordinates (`x`, `y`, `r`, `a`).
- Texture slot deduplication key is `text <print(content)> <val:print(value)|none> <print(digits)> <print(size)> <print(align)> <print(weight)> <print(mono)> <print(box)>`. Identical keys share one `texN` slot even when GPU `:tint` or `:repeat` differ.
- Value formatting: `:digits` is rounded and clamped to `0..4`; non-finite `:value` renders as `"--"`; `-0` normalizes to `0`. If `content` contains `{}`, every `{}` is replaced by the formatted number; otherwise the formatted number is appended.
- Canvas2D rasterization uses `1024 × 512` pixels with local system sans-serif (`:mono <= 0.5`) or monospace (`:mono > 0.5`) stacks and zero network font fetches; `:align` quantizes to `-1` (`< -0.33`), `0`, or `1` (`> 0.33`); `:weight` snaps to `100..900` by `100`; `:size` clamps to `[0.02, 1]` quantized to `1/500`; `:box` clamps to `[0, 1]` (`0` when `<= 0.01`, else `1/100`).

### 3.3 Band, Sample Players, and All 21 Built-In Voices

Reference implementations: [`voices.ts`](../../packages/plugins/synthesis/voices.ts), [`plugins.ts`](../../packages/scape-core/src/modules/scape/_domain/plugins.ts), [`band.ts`](../../apps/player/src/modules/studio/live/band.ts), [`players.ts`](../../apps/player/src/modules/studio/live/players.ts).

```ebnf
band-entry     = "(", band-kind, [ sound-entry ], { band-opt }, ")" ;
band-kind      = voice-name | ( "synth/", entry-name ) | "sample" ;

band-opt       = ( ":when" | ":notes" | ":accent" | ":slide" ), pattern-form
               | ":in", ( symbol | "(", { symbol }, ")" )
               | ":chord", "(", { number }, ")"
               | ( ":level" | ":pan" | ":hall" | ":echo" | ":pump"
                 | ":octave" | ":gate" | ":tone" | ":decay" | ":drive"
                 | ":res" | ":bars" | ":down" | ":pitch" | ":from"
                 | ":wobble" | ":attack" ), num-expr ;

play-entry     = "(", "sample", sound-entry, { play-opt }, ")" ;
play-opt       = ":when", pattern-form
               | ( ":level" | ":pitch" | ":hall" | ":echo"
                 | ":from" | ":loop" | ":pump" ), num-expr ;
```

A `band/*` entry MUST declare at least one of `:when` or `:notes`, and `sample` MUST pass a valid sound entry name as its positional argument.

#### All 21 Built-In Band Voices (`VOICES`)

| # | Voice | Base MIDI | Visual Track | Standard Controls | Extra Parameters (`min..max`, default) |
| --- | --- | --- | --- | --- | --- |
| 1 | `growl` | `36` | `bass` | `gate`, `tone`, `decay`, `drive`, `res` | `:wobble` (`0..16`, `0`) |
| 2 | `pad` | `48` | `lyre` | `gate`, `tone`, `decay`, `res` | `:attack` (`0..1`, `0.3`) |
| 3 | `bell` | `72` | `lyre` | `tone`, `decay` | — |
| 4 | `blip` | `84` | `hat` | `gate`, `tone`, `decay`, `drive`, `res` | — |
| 5 | `vox` | `60` | `lyre` | `gate`, `tone`, `decay`, `res` | `:attack` (`0..1`, `0.3`) |
| 6 | `rhodes` | `60` | `lyre` | `gate`, `tone`, `decay`, `drive` | — (supports `:chord`) |
| 7 | `organ` | `48` | `lyre` | `gate`, `tone`, `decay`, `res` | — (supports `:chord`) |
| 8 | `rim` | — | — | `tone`, `decay`, `drive` | — |
| 9 | `tom` | `48` | — | `tone`, `decay`, `drive` | — |
| 10 | `kick` | — | `kick` | `tone`, `decay`, `drive` | — |
| 11 | `donk` | `36` | `bass` | `tone`, `decay`, `drive` | — |
| 12 | `sub` | `24` | `bass` | `gate`, `drive` | — |
| 13 | `saw` | `60` | `lyre` | `gate`, `tone`, `decay`, `res` | — (supports `:chord`) |
| 14 | `acid` | `36` | `bass` | `gate`, `tone`, `decay`, `res` | — (supports `:slide`) |
| 15 | `pluck` | `72` | `lyre` | `tone`, `decay`, `res` | — |
| 16 | `hat` | — | `hat` | `tone`, `decay` | — |
| 17 | `ride` | — | `cymbala` | `tone`, `decay` | — |
| 18 | `clap` | — | `clap` | `tone`, `decay` | — |
| 19 | `snare` | — | `clap` | `tone`, `decay` | — |
| 20 | `sweep` | — | — | `tone`, `res`, `bars`, `down` | — |
| 21 | `impact` | — | — | `decay` | — |

### 3.4 Custom Synth Patch Sub-Grammar (`synth/<name>.pal`)

Reference implementation: [`packages/plugins/synthesis/patch.ts`](../../packages/plugins/synthesis/patch.ts).

```ebnf
synth-entry    = "(", "synth", synth-block, { synth-block }, ")" ;
(* Total blocks: 1..11; sources (osc|grain): 1..4; env: 0..1; effects: 0..6 *)

synth-block    = osc-block | grain-block | env-block
               | filter-block | pan-block | chorus-block | tremolo-block | drive-block ;

osc-block      = "(", "osc",
                 ( "sine" | "saw" | "triangle" | "square"
                 | "table", "(", num-expr, { num-expr }, ")" ),  (* 1..64 harmonics in [-1, 1] *)
                 { ":voices", num-expr    (* 1..8, def 1 *)
                 | ":detune", num-expr    (* 0..1, def 0.12 *)
                 | ":pitch", num-expr     (* -48..48, def 0 *)
                 | ":octave", num-expr    (* -4..4, def 0 *)
                 | ":level", num-expr     (* 0..1, def 1 *)
                 | ":fm", num-expr        (* 0..12, def 0 *)
                 | ":ratio", num-expr },  (* 0.125..16, def 2 *)
                 ")" ;

grain-block    = "(", "grain", entry-name,
                 { ":position", num-expr  (* 0..1, def 0.5 *)
                 | ":spread", num-expr    (* 0..1, def 0.1 *)
                 | ":size", num-expr      (* 0.01..1, def 0.12 *)
                 | ":density", num-expr },(* 1..60, def 16 *)
                 ")" ;

env-block      = "(", "env",
                 { ":attack", num-expr    (* 0..10, def 0.01 *)
                 | ":decay", num-expr     (* 0..10, def 0.15 *)
                 | ":sustain", num-expr   (* 0..1, def 0.7 *)
                 | ":release", num-expr },(* 0..15, def 0.25 *)
                 ")" ;

filter-block   = "(", "filter", ( "lowpass" | "highpass" | "bandpass" ),
                 { ":cutoff", num-expr    (* 20..20000, def 1600 *)
                 | ":res", num-expr       (* 0..1, def 0.1 *)
                 | ":depth", num-expr     (* 0..8, def 0 *)
                 | ":rate", num-expr },   (* 0.01..30, def 1 *)
                 ")" ;

pan-block      = "(", "pan",
                 { ":position", num-expr  (* -1..1, def 0 *)
                 | ":depth", num-expr     (* 0..1, def 0.5 *)
                 | ":rate", num-expr },   (* 0.01..30, def 0.25 *)
                 ")" ;

chorus-block   = "(", "chorus",  { ":depth", num-expr | ":rate", num-expr }, ")" ; (* def 0.5, 0.8 *)
tremolo-block  = "(", "tremolo", { ":depth", num-expr | ":rate", num-expr }, ")" ; (* def 0.5, 0.8 *)
drive-block    = "(", "drive",   [ ":amount", num-expr ], ")" ;                    (* 0..1, def 0.4 *)
```

### 3.5 DMX512 Patch Sub-Grammar (`content/dmx.pal`)

Reference implementation: [`packages/plugins/dmx/schema.ts`](../../packages/plugins/dmx/schema.ts).

```ebnf
dmx-entry      = "(", "dmx", { dmx-item }, ")" ;

dmx-item       = ":fps", int-1-44
               | "(", ":fps", int-1-44, ")"
               | ":layout", dmx-layout
               | "(", ":layout", dmx-layout, ")"
               | dmx-pixel-bar | dmx-rgb-par | dmx-laser | dmx-trigger ;

dmx-layout     = "strip-160" | "grid-4x40" | "zones-4" ;
dmx-id         = ? /^[a-z0-9][a-z0-9_-]*$/i ? ; (* unique across patch *)

dmx-pixel-bar  = "(", "pixel-bar", dmx-id,
                 { ":universe", int-1-16         (* def 1 *)
                 | ":address", int-1-512         (* required *)
                 | ":pixels", int-1-170          (* def 40 *)
                 | ":master", ( "first" | "last" | "none" ) (* def first *)
                 | ":master-value", int-0-255 }, (* def 255 *)
                 ")" ;

dmx-rgb-par    = "(", "rgb-par", dmx-id,
                 { ":universe", int-1-16         (* def 1 *)
                 | ":address", int-1-510         (* required; 3 channels *)
                 | ":role", ( "shadow" | "body" | "accent" | "highlight" ) (* def accent *)
                 | ":band", ( "low" | "mid" | "high" | "kick" | "energy" ) }, (* def energy *)
                 ")" ;

dmx-laser      = "(", "laser", dmx-id,
                 { ":universe", int-1-16         (* def 2 *)
                 | ":address", int-1-512         (* required *)
                 | ":channels", int-maxRef-64    (* def max(mode-ch, pattern-ch, color-ch, intensity-ch) *)
                 | ":mode-ch", int-1-64          (* def 1 *)
                 | ":off-val", int-0-255         (* def 0; safety blanking byte *)
                 | ":active-val", int-0-255      (* def 128 *)
                 | ":pattern-ch", int-1-64       (* def 2 *)
                 | ":patterns", "(", int-0-255, { int-0-255 }, ")" (* required, 1..64 bytes *)
                 | ":color-ch", int-1-64         (* def 3 *)
                 | ":colors", "(", int-0-255, { int-0-255 }, ")"   (* required, 1..64 bytes *)
                 | ":intensity-ch", int-1-64     (* optional *)
                 | ":min-energy", number },      (* 0..1, def 0.18 *)
                 ")" ;

dmx-trigger    = "(", "trigger", dmx-id,
                 { ":universe", int-1-16         (* def 2 *)
                 | ":address", int-1-512         (* required; 1 channel *)
                 | ":source", ( "kick" | "scene" | "energy" ) }, (* def kick *)
                 ")" ;
```

DMX validation invariants:

- Defaults: `:fps 35`, `:layout strip-160`. Neither `:fps` nor `:layout` may appear twice.
- Limits: `MAX_DMX_UNIVERSE = 16`, `DMX_UNIVERSE_CHANNELS = 512`.
- Footprint of `pixel-bar` is `pixels * 3 + (master == "none" ? 0 : 1)`. Every fixture MUST fit within `1..512` and NO two fixtures on the same universe may overlap any DMX channel.
- Inside a `laser`, `:mode-ch`, `:pattern-ch`, `:color-ch`, and optional `:intensity-ch` MUST be mutually distinct. The absolute safety blanking channel is `(universe, address + modeCh - 1, offVal)`.

### 3.6 MIDI Control Map Sub-Grammar (`content/midi.pal`)

Reference implementation: [`apps/player/src/modules/midi/_domain/map.ts`](../../apps/player/src/modules/midi/_domain/map.ts).

```ebnf
midi-entry     = "(", "midi", { cc-binding | note-binding }, ")" ;

cc-binding     = "(", "cc", int-0-16, int-0-127, ( symbol | text ),
                 { ":min", number                (* def 0 *)
                 | ":max", number                (* def 1 *)
                 | ":curve", ( "linear" | "exp" | "log" ) (* def linear *)
                 | ":invert", midi-flag          (* def 0 *)
                 | ":pickup", midi-flag          (* def 0 *)
                 | ":device", ( symbol | text ) },
                 ")" ;

note-binding   = "(", "note", int-0-16, int-0-127,
                 ( ( ":scene", ( symbol | text ) )
                 | ( ":palette", ( symbol | text ) )
                 | ( ":action", ( symbol | text ) ) ),
                 { ":mode", ( "trigger" | "hold" | "toggle" )
                 | ":device", ( symbol | text ) },
                 ")" ;

midi-flag      = number | "true" | "on" | "false" | "off" ; (* numeric > 0.5 is true *)
```

MIDI semantics:

- Channel `0` matches omni (any MIDI channel `1..16`). Note On with velocity `0` normalizes to Note Off.
- In `cc`, `<target>` may be a content entry (`look/intensity`, `tempo`), a continuous built-in action (`dmx-dimmer`, `input-gain`, `onset-sens`), or a quoted nested control ID (`"<entry>#<block>:<key>"`, e.g., `"picture#/1:eye"`).
- In `note`, exactly **one** of `:scene`, `:palette`, or `:action` MUST be specified. A leading `palette/` prefix on `:palette` is stripped.
- All 13 `BUILTIN_ACTIONS`:
  - Continuous (CC): `dmx-dimmer`, `input-gain`, `onset-sens`
  - Default `hold` (Note): `strobe`, `rise`
  - Default `toggle` (Note): `blackout`, `dmx-blackout`, `dmx-strobe`, `laser-arm`
  - Default `trigger` (Note): `tap`, `resync`, `next-scene`, `prev-scene`
- Soft-pickup (`:pickup 1`) uses a normalized tolerance of `0.03` (`PickupTracker`). Curves map normalized `t` (`0..1` after optional invert `1 - t`): `linear -> t`, `exp -> t^2`, `log -> sqrt(t)`.

---

## 4. `.scape` Binary Container Wire Format

Reference implementation: [`packages/scape-core/src/modules/package/_domain/package.ts`](../../packages/scape-core/src/modules/package/_domain/package.ts).

### 4.1 Binary Layout

```abnf
scape-archive  = magic manifest-len manifest-hash manifest *object-blob

magic          = %x58.50.53.43.41.50.45.31   ; ASCII "XPSCAPE1" (8 bytes)
manifest-len   = 4OCTET                      ; uint32 big-endian, 0 .. 2,097,152 (2 MiB)
manifest-hash  = 32OCTET                     ; raw SHA-256(manifest)
manifest       = *OCTET                      ; exact length = manifest-len, canonical UTF-8 JSON
object-blob    = *OCTET                      ; raw bytes of each unique file, deduplicated
```

| Byte Offset | Length | Field | Validation Rule |
| --- | --- | --- | --- |
| `0` | `8` | `magic` | MUST equal `"XPSCAPE1"` (`58 50 53 43 41 50 45 31`) |
| `8` | `4` | `manifest_len` | Unsigned 32-bit big-endian; MUST satisfy `manifest_len <= 2,097,152` and `44 + manifest_len <= total_bytes` |
| `12` | `32` | `manifest_sha256` | MUST equal `SHA-256(manifest)`; formatted as `"sha256:" + hex` this is the **package / manifest ID** |
| `44` | `manifest_len` | `manifest` | Strict UTF-8 JSON array of `[path, "sha256:<64hex>", size]` tuples with **zero extra whitespace** (`JSON.stringify(entries) === raw`) |
| `44 + manifest_len` | remainder | `objects` | Concatenated raw payloads of unique `sha256:` digests in **first-appearance order** in `manifest` |

### 4.2 Manifest and Container Invariants

1. **Package ID:** `id = "sha256:" || lowercase_hex(SHA-256(manifest))`. A detached pin (`expected`) MUST be compared against `id` before trusting any unpacked bytes.
2. **Canonical ordering:** Manifest rows MUST be strictly ascending by `path` (`path > previous` in ASCII/UTF-8 byte order; duplicates forbidden).
3. **Deduplication & exact framing:** When two entries share the same `sha256:` digest, their payload bytes appear **once** at the offset of the first entry referencing that digest. Every entry's `size` MUST match its blob length, every blob's `SHA-256` MUST match its declared digest, and the final cursor offset MUST equal the exact archive length (trailing bytes MUST fail).
4. **Hard limits:**
   - Total archive bytes and sum of declared entry sizes: `MAX_BYTES = 268,435,456` (`256 MiB`).
   - Manifest JSON bytes: `MAX_MANIFEST = 2,097,152` (`2 MiB`).
   - Maximum entries: `MAX_FILES = 8,192`.
   - Path length: `<= 512` ASCII bytes matching `/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)*$/`.
   - Individual `header` (`scape.pal`) and `entry` (`content/*.pal`) files: `<= 65,536` bytes (`64 KiB`).
5. **Allowed file roles (`fileRole`):**
   - `header`: `scape.pal`
   - `entry`: `content/<NAME>.pal`
   - `media`: `content/<NAME><media-ext>` (no two `entry`/`media` files may share `<NAME>`)
   - `statement`: `statements/<stmt-slug>.json`
   - `program`: `public/screens/<stmt-slug>/<rel>.(html|css|js|png|jpg|jpeg|gif|webp|wav|mp3|woff2)`
   - `book`: `book.txt` (exclusively with optional `statement` files; MUST NOT be mixed with `scape.pal` or other roles; otherwise `scape.pal` is REQUIRED)

---

## 5. `csexp1` Canonical Record Encoding and Content-Addressed Identifiers

Reference implementations: [`canonical.ts`](../../packages/protocol/src/modules/canonical/_domain/canonical.ts), [`record.ts`](../../packages/protocol/src/modules/release/_domain/record.ts), [`policy.ts`](../../packages/protocol/src/modules/release/_domain/policy.ts), [`tree.ts`](../../packages/protocol/src/modules/release/_domain/tree.ts), [`closure.ts`](../../packages/scape-core/src/modules/package/_domain/closure.ts), [`sshsig.ts`](../../packages/protocol/src/modules/identity/_domain/sshsig.ts).

### 5.1 Byte-Level ABNF of `csexp1`

`csexp1` uses RFC 9804 canonical S-expression framing with a mandatory 1-byte atom type tag so every value has a unique, collision-free byte representation with zero whitespace.

```abnf
csexp1         = value                       ; MUST consume entire buffer (no trailing bytes)
value          = list / atom
list           = %x28 *value %x29            ; "(" ... ")"

atom           = nz-length %x3A typed-body   ; decimal byte length of typed-body, ":", typed-body
nz-length      = %x31-39 *%x30-39            ; minimal decimal >= 1, NO leading zero

typed-body     = ( %x73 *OCTET )             ; 's' Symbol (valid UTF-8, no BOM)
               / ( %x6B *OCTET )             ; 'k' Keyword (valid UTF-8, without leading ':')
               / ( %x74 *OCTET )             ; 't' Text string (valid UTF-8, exact bytes)
               / ( %x62 *OCTET )             ; 'b' Raw bytes
               / ( %x6E 8OCTET )             ; 'n' IEEE-754 float64 BE (finite, -0.0 forbidden)
               / ( %x69 8OCTET )             ; 'i' Signed int64 two's-complement BE
               / %x30                        ; '0' Boolean false -> exact wire bytes "1:0"
               / %x31                        ; '1' Boolean true  -> exact wire bytes "1:1"
               / %x7A                        ; 'z' Null / None   -> exact wire bytes "1:z"
```

Decoder constraints (`canonical.ts`):

- **Hard limits:** `MAX_CANONICAL_DEPTH = 256` (zero-based depth; `depth > 256` fails); `MAX_CANONICAL_BYTES = 16,777,216` (`16 MiB`); empty payloads and trailing bytes MUST fail.
- **No leading zeros:** `0:` or `01:` MUST fail; `nz-length` MUST equal `1 + len(payload)`.
- **UTF-8 strictness:** Payloads for `'s'`, `'k'`, `'t'` MUST be valid UTF-8 (fatal decoding, BOM not stripped) and well-formed Unicode scalar values (no lone surrogates).
- **Float64 canonicalization:** Encoders MUST reject `NaN` and `±Infinity` and normalize `-0.0` to `+0.0`. Decoders MUST reject non-finite values and `-0.0` (`0x8000000000000000`).
- **Tagged records (`cRecord(tag, fields)`):** Encoded as `( <'s' tag> ( <'k' k1> v1 ) ( <'k' k2> v2 ) ... )` where field keys are unique and strictly ascending in **UTF-8 byte order** (`compareUtf8`, equivalent to Unicode scalar value order — **not** UTF-16 code-unit order).
- **Signed JSON-like records (`encodeRecord` / `decodeRecord` in `record.ts`):**
  - Objects encode as tagged record `cRecord("map@1", fields)` (skipping `undefined`).
  - Numbers MUST be safe integers (`int64` `'i'`; floats are forbidden in signed protocol records).
  - Every string value and object key MUST already be in **Unicode NFC** (`s.normalize('NFC') === s`).
  - `decodeRecord` MUST verify round-trip canonicality: re-encoding the decoded value MUST reproduce the exact input bytes bit-for-bit.

### 5.2 Content-Addressed Identifier Prefixes and Domain Separation

Where domain separation applies, `domainSha256(prefix, bytes)` computes `lowercase_hex(SHA-256(UTF8(prefix) || 0x00 || bytes))`.

| Prefix | Format | Exact Hash Formula | Canonical Record Structure |
| --- | --- | --- | --- |
| `sha256:` | `sha256:<64 hex>` | `SHA-256(raw_bytes)` | Raw file/blob digests, `.scape` manifest digest, RFC 6962 checkpoint Merkle root |
| `sha384:` | `sha384:<96 hex>` | `SHA-384(pub_key_blob)` | Key-log `next` rotation key commitments |
| `keylog1:` | `keylog1:<64 hex>` | `domainSha256("xpscapes:keylog1", entry_bytes)` | `map@1` key-log entry (9 fields, or 10 with `anchors`); entry 0 ID = person ID |
| `stmt1:` | `stmt1:<64 hex>` | `domainSha256("xpscapes:stmt1", record_bytes)` | `map@1` signed statement (`release`, `policy-rotate`, `policy-resolve`, `checkpoint`, `venue`, `host-grant`, etc.) |
| `policy1:` | `policy1:<64 hex>` | `SHA-256(policy_record_bytes)` *(no domain prefix)* | `map@1` `{ v: 1, kind: "policy", owners, threshold, ... }` with canonical omission of default fields |
| `slot1:` | `slot1:<64 hex>` | `SHA-256(slot_record_bytes)` *(no domain prefix)* | `map@1` `{ kind, project, branch, version, after }` (`previousRotation` for rotate, `previousPolicy` for resolve) |
| `tree1:` | `tree1:<64 hex>` | `domainSha256("xpscapes:tree1", tree_bytes)` | `(tree1 (:entries ((path kind sha256 size) ...)) (:v 1))` (`kind` in `f\|x\|l`, `sha256` 32B `b`, `size` `i64`) |
| `closure2:` | `closure2:<64 hex>` | `domainSha256("xpscapes:closure2", closure_bytes)` | `(closure (:capabilities ...) (:context ...) (:entries ...) (:files ...) (:language 2) (:root ...) (:rules 1) (:signals ...) (:v 2))` |
| `form1:` | `form1:<64 hex>` | `domainSha256("xpscapes:form1", ast_bytes)` | Direct `csexp1` encoding of parsed Pal AST (`num`->`'n'`, `:kw`->`'k'`, sym->`'s'`, text->`'t'`, list->`(...)`) |
| `nodekey1:` | `nodekey1:<64 hex>` | `domainSha256("xpscapes:nodekey1", spki_der)` | Node Ed25519 SubjectPublicKeyInfo DER bytes |
| `cipher1:` / `env1:` | `(cipher1\|env1):<64 hex>` | `SHA-256(raw_bytes)` | Opaque Vault ciphertext blob / hybrid ML-KEM-1024 + X25519 key envelope |
| `vaultkey1:` | `vaultkey1:<32 hex>` | `SHA-384("hybrid-mlkem1024-x25519@1\0" \|\| x25519_spki \|\| mlkem_spki)[0..32]` | Hybrid post-quantum Vault public key identifier |

> **Implementation Pitfall Warning:** Notice that `policy1:` and `slot1:` hash the raw `csexp1` record bytes directly with `SHA-256` (no `xpscapes:<tag>\0` prefix), whereas `keylog1:`, `stmt1:`, `tree1:`, `closure2:`, `form1:`, and `nodekey1:` prepend `"xpscapes:<tag>\0"`. Clean-room verifiers MUST match this distinction byte-for-byte; see `packages/protocol/test-vectors/release-policy-v1.json` and `tree1-v1.json`.

### 5.3 SSHSIG Key Suites and Post-Quantum Convergence

All signed records use armored OpenSSH signatures (`SSHSIG` v1, hash algorithm strictly `"sha512"`, empty `reserved` field, and hardware application strictly `"ssh:xpscapes"` with flags `PRESENT = 0x01` and `VERIFIED = 0x04` enforced on human acts). Accepted `KEY_TYPES`:

1. `ssh-ed25519` — classical Ed25519 software key (`32`-byte pubkey, `64`-byte sig).
2. `sk-ssh-ed25519@openssh.com` — FIDO2 hardware Ed25519 (`32`-byte pubkey + `application` string; sig carries `flags` byte + `u32` counter).
3. `sk-ecdsa-sha2-nistp256@openssh.com` — FIDO2 hardware ECDSA P-256 (`curve = "nistp256"`, **uncompressed 65-byte SEC1 point** starting with `0x04` (`0x04 || X(32) || Y(32)`), `application` string; signature holds two SSH `mpint` values `r, s` normalized to 32-byte big-endian integers plus `flags` and `counter`).
4. `ssh-mldsa44-ed25519` *(standardized OpenSSH 10.6+ name)* and `ssh-mldsa44-ed25519@openssh.com` *(OpenSSH 10.5 legacy name)* — hybrid post-quantum composite signature (`1312`-byte ML-DSA-44 + `32`-byte Ed25519 = `1344`-byte key blob; `2420`-byte ML-DSA-44 + `64`-byte Ed25519 = `2484`-byte signature blob). Both halves sign `"CompositeAlgorithmSignatures2025" || "COMPSIG-MLDSA44-Ed25519-SHA512" || 0x00 || SHA-512(SSHSIG_data)` (with ML-DSA-44 context `"COMPSIG-MLDSA44-Ed25519-SHA512"`), and **both halves MUST verify**.

> **Crypto-Agility Migration Note:** The protocol currently accepts both `ssh-mldsa44-ed25519@openssh.com` and `ssh-mldsa44-ed25519` for backward compatibility, while moving to the single standardized OpenSSH 10.6+ identifier `ssh-mldsa44-ed25519` for all new keys and policies, alongside strict validation of uncompressed 65-byte P-256 SEC1 points (`0x04`) for `sk-ecdsa-sha2-nistp256@openssh.com`.
