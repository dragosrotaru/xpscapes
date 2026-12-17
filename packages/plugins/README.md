# TypeScript plugins

Use a plugin when a Scape needs a new operation. Use a Lisp word when the existing operations can express it. [scape-core](../scape-core/src/modules/scape/_domain/plugins.ts) defines the types. [index.ts](index.ts) registers the plugins for this branch. Both the browser and the command line use that list.

- [rings.ts](rings.ts) is a complete picture layer. Its `defaults` give the controls their names and initial values. Its `compile` function produces WGSL for a pixel. Use `c.number` for a numeric argument so the player can use a literal, an expression or a linked entry.
- [synthesis/voices.ts](synthesis/voices.ts) defines voices. A voice supplies `play`, its controls and an optional MIDI base pitch. For example, `sub` uses gate and drive. The board adds the pitch controls because the voice supplies a base pitch.
- A voice can declare numeric `parameters`. Give each a `key`, `fallback`, `min` and `max`. The board generates a control and the player evaluates its expression on each hit. The voice reads the result from `note.parameters`. For example, `growl` declares `wobble`. Set `track` to connect hits to an existing visual signal.
- [synthesis/patch.ts](synthesis/patch.ts) reads synth blocks. The same reader gives the board parameter ranges and defaults. [synthesis/synth.ts](synthesis/synth.ts) plays the patch.

Register a module with `registerPlugins` in [index.ts](index.ts). A name must be unique. The loader runs at build time. Review plugin code before running it. A change to TypeScript can reload the player.

To share a plugin, share the module, its dependencies, tests and registration. To share an instrument that uses it, export the Lisp entry from its Scape. The export contains content only.
