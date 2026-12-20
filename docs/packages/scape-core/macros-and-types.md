# Hygienic macros and optional types in Pal

This guide explains hygienic bounded macros and optional type checking for Pal language 2.
Both features preserve `closure2:` compatibility with `RULES = 1`.

## Compatibility with older players

Pal language 2 grew with two additions: hygienic macros (`macros/*`) and optional `;@type` comment pragmas.
Each addition has different behavior in an older Pal 2 player.

- **Macros (`lang/macro@1`):** A Scape that uses macros does not play in an older player that lacks `lang/macro@1` support.
  Declare `lang/macro@1` in both `:used` and `:requires` in `scape.pal`.
  This declaration makes an older player refuse the Scape with a clear missing-capability message instead of an unknown-form error.
- **Type pragmas (`;@type`):** A Scape that uses `;@type` comments stays readable and plays in older Pal 2 players.
  The Pal parser strips `;` comments before evaluation, so `;@type` lines stay outside `closure2:`.
  Older players play the Scape normally, but they do not run the optional type checks.

## Hygienic bounded macros

A macro transforms a Pal AST before evaluation, inspection, or compilation.
Store each macro in `content/macros/<name>.pal`.
Every macro entry declares the `lang/macro@1` capability in `usage()`.

### Syntax and naming rules

Write one macro definition in each file:

```lisp
(macro (pulse-rings ?glow :speed ?s)
  (let ((g (clamp ?glow 0 1)))
    (rings :glow g :speed (* ?s (+ 1 (* 0.5 kick))))))
```

The macro name must follow these rules:

- Match `/^[a-z][a-z0-9_-]*$/` and equal the file stem under `macros/`.
- Do not shadow operators (`OPS`), signals (`SIGNALS`), pixel places (`PLACES`), or constants (`CONSTANTS`).
- Do not shadow registered visual layers (`LAYERS`) or audio voices (`VOICES`).
- Do not shadow reserved forms (`scape`, `define`, `macro`, `let`, `song`, `band`, `voice`, `control`, `picture`, `palette`, `dmx`, `midi`, `synth`, `sample`, and synth block names).
- Do not shadow an existing `words/<name>` entry.

### Pattern matching

A macro signature accepts four pattern elements:

| Pattern | Meaning |
| --- | --- |
| `?x` | Matches one AST node. |
| `?x:number`, `?x:symbol`, `?x:text`, `?x:list` | Matches one AST node that satisfies the syntactic guard. |
| `?...xs` | Matches zero or more trailing nodes in a list pattern. |
| Literal atom or nested list | Matches an identical number, text, keyword, symbol, or list shape. |

Pattern matching enforces three structural constraints:

1. A pattern cannot bind the same variable name twice.
2. Each list pattern accepts at most one `?...xs` variable, and it must appear last.
3. A `?x:symbol` guard matches bare symbols and rejects `:keyword` tokens.

In the template, `?x` inserts the matched node and `?...xs` splices all matched elements into the surrounding list.

### Deterministic hygiene

Macro expansion uses zero randomness so TypeScript and Rust verifiers produce identical ASTs.
The expander resets a pre-order counter `stepId = 1, 2, ...` for each root entry.

When a macro template contains `(let ((v expr) ...) body)`:

1. The expander instantiates each binding expression `expr` in the outer template scope.
2. The expander renames each template local `v` to `<v>$m<stepId>` inside `body`.
3. If the same template shadows `v` in a nested `let`, the expander appends `_2`, `_3`, and so on.
4. Caller arguments keep their own lexical names and never bind to template locals.

If `<v>$m<stepId>` already appears in the caller expression or template, the expander skips colliding names deterministically (`_2`, `_3`, and so on).

Two execution modes handle hygienic `let` forms:

- `evalNumber` evaluates `(let ((v expr) ...) body)` directly in a lexical map without cloning AST nodes.
- `expandMacros(..., { reduceLet: true })` performs bounded capture-avoiding beta-reduction for consumers without runtime `let`.

### Anti-blowup limits and error codes

Every macro definition and expansion runs inside fixed limits:

| Constant | Limit | Purpose |
| --- | --- | --- |
| `MAX_MACRO_DEPTH` | `32` | Caps nested macro calls. |
| `MAX_MACRO_STEPS` | `2048` | Caps total macro rule firings per root entry. |
| `MAX_EXPANDED_NODES` | `4096` | Stops exponential expansion before memory grows. |
| `MAX_AST_DEPTH` | `256` | Matches `MAX_PARSE_DEPTH` and canonical encoding depth. |
| `MAX_PATTERN_VARS` | `32` | Caps pattern variables in one macro signature. |
| `MAX_TEMPLATE_NODES` | `512` | Caps single-step template size. |

The expander tracks active template expansions in a set to detect direct, mutual, and higher-order cycles.
A caller can still nest calls to the same macro, such as `(dup (dup 3))`, because the inner call comes from the caller.

Every fault throws `MacroError` with one machine-readable `code`:

- `MACRO_FORM`: malformed macro syntax, invalid name, duplicate variable, bad variadic position, or template limit overflow.
- `MACRO_SHADOW`: macro name collides with a built-in name, reserved form, or `words/<name>`.
- `MACRO_CYCLE`: direct, mutual, or higher-order recursive macro expansion.
- `MACRO_DEPTH`: nested macro depth exceeds `32`.
- `MACRO_STEPS`: rule firings exceed `2048`.
- `MACRO_NODES`: expanded node count exceeds `4096`.
- `MACRO_AST_DEPTH`: expanded list nesting exceeds `256`.
- `MACRO_MATCH`: argument count, literal token, or list shape does not match the pattern.
- `MACRO_GUARD`: matched argument fails `?x:number`, `?x:symbol`, `?x:text`, or `?x:list`.

### Source-span provenance for Studio controls

`expandMacros` leaves the `Ast` type unchanged and returns a `ProvenanceMap` side table.
Each expanded slash-path (such as `""` or `"/2/1"`) maps to a `NodeOrigin` record:

- `entry`: source entry name that authored the node.
- `sourcePath`: slash-path inside `entry`.
- `span`: UTF-16 `{ start, end }` offset when source spans are supplied.
- `role`: `'direct'`, `'argument'`, or `'template'`.
- `via`: outer-to-inner list of macro names that produced the node.

`inspect()` uses `NodeOrigin` to build safe Studio controls:

- `'direct'` and `'argument'` controls point to the author's original `.pal` span so `propose()` edits the call site in place.
- `'template'` controls carry `readonly: true` and point to `macros/<name>`. `propose()` refuses local edits on read-only controls.
- When a template uses one `?x` argument in several places, `inspect()` deduplicates those uses onto one control ID.

### Conformance vectors

Shared deterministic macro vectors live in `packages/scape-core/conformance/macros/vectors-v1.json`.
Each passing vector pins the canonical printed AST, the `form1:` digest from `expandedFormId()`, step count, node count, and provenance records.
Each failing vector pins the exact `MacroError.code`.

## Optional value, unit, and timing types

Pal supports optional static checks for value kinds, physical units, numeric intervals, and timing rates.
Type annotations are optional and never block valid existing Scapes.

### Comment pragma syntax

Write type annotations in `;@type` comments immediately above an expression or named option:

```lisp
;@type Hz [20..20000] @control
(+ 300 (* 1800 control/light))
```

Each pragma accepts one to three optional parts:

1. Unit: `Hz`, `bars`, `0..1`, `-1..1`, `dB`, `rad`, `s`, `ms`, `semitones`, `steps`, `bpm`, `int`, or `scalar`.
2. Range: `[min..max]` with finite numbers where `min <= max`.
3. Rate: `@static`, `@control`, `@audio`, or `@frame`.

`parseTypePragmas(source)` ignores `;@type` text inside quoted strings and reports malformed pragmas as `PRAGMA_SYNTAX`.

### Rate lattice

Timing rates form a four-tier partial order:

```text
   audio   frame
      \     /
      control
         |
      static
```

- `static` satisfies every slot (`static`, `control`, `audio`, `frame`).
- `control` satisfies `control`, `audio`, and `frame`, and fails `static`.
- `audio` satisfies only `audio`.
- `frame` satisfies only `frame`.

Pixel coordinates (`x`, `y`, `r`, `a`) have rate `frame`.
Music and transport signals (`kick`, `beat`, `bar`, `bars`, `time`, `level`, `control/*`) have rate `control`.
Numeric literals and `pi` have rate `static`.

### Diagnostics

`checkPalTypes(source, options)` returns `{ type, pragmas, types, diagnostics, errors, warnings, ok }`.
`ok` is `true` when `errors` is empty.

Hard errors (`severity: 'error'`):

- `RATE_MISMATCH`: a higher or incomparable rate enters a stricter slot.
  - Pixel `x`, `y`, `r`, or `a` inside CPU-only slots (`text` `:size`, `model` `:turn`, `video` `:speed`, `synth/*`, `band/*`, `control/*`).
  - An `audio` value inside a `static`, `control`, or `frame` slot.
  - A `control` or `frame` value inside a `static` slot (`song` bars and `dmx` `:address`, `:universe`, and `:fps`).
- `BOUNDS_VIOLATION`: a static value falls outside a slot's hard domain, such as `:cutoff 50000`, `:address 999`, or `:bpm 0`.
- `PRAGMA_SYNTAX`: a `;@type` comment has invalid syntax or no following expression.

Advisory warnings (`severity: 'warning'`, non-blocking):

- `UNIT_MISMATCH`: an operation or slot combines incompatible dimensional units, such as `Hz` and `bars`.
- `RANGE_EXCEEDED`: an inferred numeric interval extends outside a declared `[min..max]` range.

## Relationship to `closure2:`

Both features preserve `closure2:` stability with `RULES = 1`:

1. Scapes without `macros/*` entries produce bit-identical closures, capability sets, and `closure2:` digests.
2. Scapes with `macros/*` entries store the unexpanded caller and `macros/*` entries in `closure2:` so `borrow()` stays editable.
   `inspect()`, `resolve.ts`, and `usage()` expand macros internally so every transitive entry, media file, signal, and capability enters the closure along with `lang/macro@1`.
3. Because the Pal reader strips `;` comments, adding, editing, or deleting `;@type` pragmas leaves `print(parse(source))` and `closure2:` digests bit-identical.
