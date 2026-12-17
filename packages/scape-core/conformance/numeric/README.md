# Native numeric comparison

Run `node packages/scape-core/conformance/numeric/check.ts` from the project root with Node 24 and `rustc` on your path.
This check runs separately from Vitest. It builds a temporary binary. It needs no packages, Git history or network.

Both readers parse the same source in [the corpus](../../test-vectors/pal-corpus-v1.json).
TypeScript finds the source range of the Veil cutoff. Rust receives that text, Light and the optional Breath definition.
Each evaluator resolves the default parameters independently. A mismatch stops the command.

| Expression                                  | Inputs                                                       | Maximum absolute error |
| ------------------------------------------- | ------------------------------------------------------------ | ---------------------- |
| Aurora and Inhale filter cutoffs            | Recorded tempo, Light and optional Breath                    | 0.000000001 Hz         |
| Prove You Exist Crescendo harmony and space | One part starts at bar zero. The test fixes tempo at 137 BPM | Exact                  |
| Horse Dream trail turn                      | Recorded tempo with `dream` set to 1                         | 0.00000000000001       |

Each trace covers 129 sixteenth notes from bar zero through bar eight in both languages.
At each step the readers compare reduced fractions for bars and elapsed seconds exactly.
The reference grid uses four beats per bar, fixed tempo and zero swing. The 137 BPM case tests a non-binary fraction.
Single expressions also check exact numbers, signed zero and rejection at the parse or numeric evaluation stage.

The native reader covers only the numeric operations in these examples, ASCII tokens and one call with default arguments.
It accepts at most 8192 input bytes and 32 levels of nesting.
The test omits the browser audio clock, rendered samples, graphics, text literals and general word expansion.

## Check one idea on a Mac

Run `node packages/scape-core/conformance/numeric/check.ts --on-device` with the [optional local model](../../../../docs/packages/scape-core/grammar.md#optional-on-device-trial-for-a-mac). This adds a public prompt and six expected values for a sine wave to the comparison. The model gets the prompt and two field constraints. It does not get the expected values.

The command puts the prompt, test and generated expression into an in-memory package. It checks the file IDs and passes the expression from the package to both readers. They check the six values within `1e-14` and compare all 129 steps. The output includes separate IDs for the prompt, test and complete package. It does not save or publish the proposal.
