# The player

The [player app](../../../apps/player/) lets you edit a Scape while it runs. The control window plays the sound. A second window can show the picture on a TV. A phone can act as a remote. Read [What is a Scape?](../../concept.md) for the terms.

One branch holds the Scape. The server reads the name, language and capabilities from `scape.pal` on startup (`examples/first-light/scape.pal` by default on `main`; set `XPSCAPES_SCAPE` to select another folder, such as `XPSCAPES_SCAPE=.` on a root-layout Scape branch). A change to a file in `content/` changes the Scape that plays, with no reload. So a person, an editor or an agent can play it. The model comes from Pal ([`roots/pal-ts/`](../../../roots/pal-ts/)): the environment is a folder, and each file is a value.

## Run

To play a portable file, use the [offline viewer](viewer.md).

```bash
pnpm install
pnpm player
```

1. Open the address that the player prints in any modern browser (Chrome, Safari, Firefox, or Edge). The default is `http://localhost:5181`. Each worktree can use a different port. The visuals prefer WebGPU and fall back automatically to WebGL 2 when WebGPU is unavailable.
2. Set AirPlay to "Use As Separate Display", not to mirror. The TV must be a second screen.
3. Click "Open TV window", then click in that window for full screen. Chrome asks one time for the permission to manage windows on all displays. With it, the window opens on the TV. You can also expand the control window or offline viewer directly with the **Full screen** button, by pressing **F**, or by double-clicking the canvas.
4. Press Space.

The sound comes out of the control window, through the sound output of the Mac.

### Programs and AI

Each program on this computer can read and change the Scape while it plays. So an AI or another tool can work on the Scape with you in real time. This is by design: the player asks for no key and no password.

- A program can change a file in `content/`. The player sees the change and plays it at once, with no reload. The player also reads the folders again every 2 seconds: the file watcher of the operating system can lose a change when the computer is very busy.
- A program can also use the live server of the player, at `/live` on the address that the player prints. `GET /live/all` gives the Scape as it plays. `GET /live/events` sends each change as it happens. `PUT /live/entry/<name>` writes an entry: the body is its text. `PATCH /live/entry/<name>` makes a checked edit. Its body is JSON: `{"before": <the text now>, "after": <the new text>, "expected": {<another entry>: <its text now>}}`. The server answers 409 when the entry or an expected entry changed in the meantime, so a person and a program do not write over each other. `DELETE /live/entry/<name>` removes an entry.
- A program needs no key, no password and no browser header. For example, `curl -X PUT --data '100' http://localhost:5181/live/entry/tempo` sets the tempo while the Scape plays.
- The server answers only requests for this computer, and it refuses a page of another site in your browser. With `pnpm work:open --lan`, each device on the network can connect too.
- The development server itself serves only the player, the shared packages and the installed modules. It serves no other file of the checkout.
- `xpscapes mcp` gives the same actions to an AI tool as MCP tools. See [the xpscapes tool](../../tooling/cli.md#let-an-ai-tool-change-the-scape).

A program can change the Scape that you work on. It cannot approve a release: only the keys of the owners can.

#### The live folder

The player keeps no state of its own in memory. The texts are the files of `content/`. The session words and the history of edits are the files of `.scape-live/`, beside `scape.pal` and `content/`. On `main` it is `examples/first-light/.scape-live/`; on a root-layout Scape branch it is `.scape-live/` at the root of the checkout. Each program on this computer can read and change these files too.

| Path                                   | Holds                                                                                         |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| `.scape-live/.gitignore`               | One line, `*`, so Git ignores the folder in each checkout. A package never holds the folder.  |
| `.scape-live/session/scene.pal`        | A session word: its value and one line break. The file exists only while the word is set.     |
| `.scape-live/session/look/palette.pal` | A session word, as above                                                                      |
| `.scape-live/session/look/change.pal`  | A session word, as above                                                                      |
| `.scape-live/history.ndjson`           | The history of edits: one JSON record on each line                                            |
| `.scape-live/lock/`                    | A folder that exists while one writer writes. It holds `owner`, the process ID of the writer. |
| `.scape-live/lock.break/`              | A folder that exists for a moment while a writer removes an old lock                          |

The player makes `.scape-live/`, its `.gitignore` and the session folders when it starts.

- **The session words** are `scene`, `look/palette` and `look/change`: the scene, the palette and the change that the journey plays now. The TV and the phone follow them. A value has the form of an entry name. A program that writes or removes a session file changes the playback at once. `curl -X PUT --data 'scene/dusk' http://localhost:5181/live/session/scene` sets the scene. An empty body clears the word. The words stay after the windows close. A stop of playback in the control window clears them. A change of the entry with the same name (for example `scene`) clears that session word too. The session words are not in the history: a journey changes them again and again.
- **The history** gets one record for each change of an entry through `/live` or `xpscapes mcp`, for each change of an entry or a media file that the player saw in `content/`, and a mark for each new release that `xpscapes sign` makes. A record names the entry and the SHA-256 of its trimmed text before and after (`null`: no file). It also holds the text after the change, and the text before when no earlier record holds it. `via` says how the change came: `live` (the server), `tool` (`xpscapes mcp` or `xpscapes sign`) or `file` (a change in the files). `by` is the label of the writer, or `null`.
- **A label is a hint, not a proof.** A program gives its label with `?by=<label>` on each write route. A label is 1 to 64 letters, digits, spaces and `. _ @ : + -`, with a letter or a digit first. The server answers 400 `bad label` to another value. With no `?by=` the label is `null`. The pages of the player send `by=player`. Each program can give each label, also `player`.
- **An undo is a new edit.** `PUT /live/undo/<n>` writes the text from before record `n` as a new record with `"undoes": n`. When there was no file before the record, the undo removes the file. An undo of an undo writes the change again. The server refuses an undo that would lose a later change.

In this example a program sets the tempo from 96 to 100. Then a person sets it to 120 in the control window.

```bash
curl -X PUT --data '100' 'http://localhost:5181/live/entry/tempo?by=claude'
curl 'http://localhost:5181/live/history?limit=2'
```

The second command gives the last two records, oldest first, with no texts. Each hash is `sha256:` and 64 hex digits. This example cuts them.

```json
{"records":[{"v":1,"n":1,"time":"2026-12-18T02:17:20.318Z","kind":"entry","name":"tempo","before":"sha256:7b1a278f…","after":"sha256:ad573668…","via":"live","by":"claude"},
{"v":1,"n":2,"time":"2026-12-18T02:17:20.321Z","kind":"entry","name":"tempo","before":"sha256:ad573668…","after":"sha256:2abaca49…","via":"live","by":"player"}],"more":false}
```

The first command below gives the text after record 2, `120`. The second command takes back record 2: the tempo is 100 again, in a new record 3 with `"undoes":2`.

```bash
curl http://localhost:5181/live/history/text/2abaca4911e68fa9bfbf3482ee797fd5b9045b841fdff7253557c5fe15de6477
curl -X PUT 'http://localhost:5181/live/undo/2?by=claude'
```

| Route                                    | Answer                                                                                                                                                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /live/history?limit=<n>&before=<n>` | JSON `{ records, more }`: the last `limit` records (default 50, at most 500) with a number below `before`, oldest first, with no texts. `more` is true when older records exist. 400 `bad limit` or `bad before` for a value that is not a whole number of 1 or more. |
| `GET /live/history/text/<64 hex>`        | The text with this SHA-256 (the hex of `before` or `after`, with no `sha256:`), as `text/plain`. 404 `not found` when the history holds no such text. 400 `bad hash`.                                                                                                 |
| `PUT /live/undo/<n>`                     | 204. 404 `no record`. 409 `changed`: the entry does not hold the text after record `n` now. 400 `not an edit`: a media or a release record. 410 `no text`: the history does not hold the text before. 400 `bad record`.                                               |

Limits:

- **The history only grows.** The player and the tool only add lines to `history.ndjson`. They never shorten it or change a line. It has no limit on its size. A reader skips a line that is not one valid record, a line longer than 1 MiB, and a record whose number is not above each number before it or is more than 1,048,576 above the number before it. So a line that a program wrote by hand with a very large number cannot use up the numbers.
- **The history is not proof.** A program with access to the files can write a false record, and it can change or remove `history.ndjson`. The proof of a release is the signature of its owners.
- **The history can miss a change.** The player records a change in `content/` only while it runs. A change while no player runs gets no record of its own. When the history holds an earlier record of that entry, the next write of the entry through `/live` or `xpscapes mcp` first adds a `file` record from the last text of the history to the text on disk. A file that is not UTF-8 text and a file over 1 MiB give no text in the history.
- **A write waits for the lock.** The player, `xpscapes dev` and `xpscapes mcp` use the same lock, so they can work on one folder at the same time. A write through `/live` that waits more than 5 seconds answers 503 `busy`. A lock that is older than 10 seconds, or whose process is gone, is removed.
- **A link stops the edits.** A checkout can come from another person. When `.scape-live`, `session`, `session/look` or `lock` is a link or a file, or `history.ndjson` is not a plain file, each write of an entry, a session word or an undo answers 500 `the live folder is not a plain folder`. The player still plays and reads the files, with no session words and an empty history. Remove the link to edit again.
- **The server does not write over a file that the history cannot keep.** When the file of an entry is not UTF-8 text, or its text is longer than 64 KiB, `PUT` and `DELETE` of that entry answer 409 `the history cannot keep the text of this file`, and the file stays as it is. Change or remove the file itself.
- **An entry can hold no text.** `PUT /live/entry/<name>` with an empty body, or a body of only white space, writes a file with one line break. The control window does this when a person clears the code box. The history holds the empty text as a text. A checked edit (`PATCH`) cannot empty an entry: it answers 400 `bad edit`. Use `DELETE` to remove an entry.

### The remote

Use `pnpm work:open --lan` on a trusted network. A second person can play from a phone or a laptop on the same network. The control window shows the address of the remote page at the bottom, for example `192.168.2.21:5181/remote.html`. Open it in the browser of the phone.

The remote reads the same files as the control window. It has the same instrument, synth, layer and palette controls. It can change the mixer and select a pattern. The main computer plays the sound and draws the picture. The remote has no playback button or code box.

## The content folder

- Git tracks `content/` at the root of a root-layout Scape branch (and `examples/first-light/content/` for the starter on `main`). The board reads and writes these files. Check `git status` to see changes, including new files. A commit saves a version.
- Use lower-case file names and extensions in `content/`. For example, name a picture `content/assets/cloud.jpg`.
- Each `.pal` file is one entry. Its path without `.pal` is its name: `content/sound/filter.pal` is the entry `sound/filter`.
- Each image file is an entry too: `content/assets/riders.png` is the entry `assets/riders`. The types are PNG, JPG, WebP, SVG and GIF.
- Each sound file is an entry too: `content/assets/wolf.flac` is the entry `assets/wolf`. The types are WAV, MP3, OGG, FLAC and M4A.
- Each 3D model file is an entry too: `content/assets/augustus.stl` is the entry `assets/augustus`. The types are GLB, OBJ and STL.
- Each video file is an entry too: `content/assets/herd.mp4` is the entry `assets/herd`. The types are MP4 and WebM.
- Each control of the control window reads and writes one entry. The tooltip of a control gives the name.
- An entry holds one form: a number, a word, a list of texts, or a list in parentheses. `;` starts a comment.
- A form can use the name of another entry. A new file is a new word.

| Entry                                      | Holds                                                                                                                                                                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `picture`                                  | The picture: a stack of layers                                                                                                                                                                                                           |
| `scene`                                    | The name of the scene that shows, for example `scene/mosaic`                                                                                                                                                                             |
| `scene/<name>`                             | One scene. Each one gets a button.                                                                                                                                                                                                       |
| `look/*`                                   | Intensity, colour, mist, columns, warp, speed, flash, delay (ms), auto (bars), palette (a word). Trails: `trail`, `melt`, `trail-zoom`, `trail-turn`. `change` (a word): how one scene goes to the next. See "Trails and scene changes". |
| `palette/<name>`                           | Four colours: shadow, body, accent, highlight                                                                                                                                                                                            |
| `tempo`, `swing`, `key`, `scale`, `slot`   | The transport. `slot` is the pattern that plays, 1 to 4.                                                                                                                                                                                 |
| `sound/*`, `level/<track>`, `mute/<track>` | The sound controls, 0 to 1                                                                                                                                                                                                               |
| `pattern/<slot>/<track>`                   | The steps of one track                                                                                                                                                                                                                   |
| `voice/<track>`                            | The name of a sound entry that the track plays in place of its own sound                                                                                                                                                                 |
| `play/<name>`                              | One sample player: `(sample ...)`. Each one gets a row in the grid.                                                                                                                                                                      |
| `mute/play/<name>`, `level/play/<name>`    | The mute and the loudness of a player, from its row in the grid                                                                                                                                                                          |
| `song`                                     | The parts of the song and their length in bars. See "Song and band".                                                                                                                                                                     |
| `journey`                                  | The scene of each part of the song                                                                                                                                                                                                       |
| `band/<name>`                              | One instrument of the band. Each one gets a row in the control window.                                                                                                                                                                   |
| `mute/band/<name>`, `level/band/<name>`    | The mute and the loudness of an instrument, from its row                                                                                                                                                                                 |

### Make a private copy with separate media

Run these commands from the project root. Choose new output folders. Each parent folder must exist.

```bash
node apps/player/tools/assets.ts pack content ../packed --store ../media
node apps/player/tools/assets.ts restore ../packed ../restored --store ../media
```

Keep both the packed folder and the media store. Use the restored folder for playback.
This copies only `content/`. Keep the Git commit for the player, plugins and title.
The copy includes private files such as game notes. Do not publish the folder as a player view.

The entry name stays local to the Scape. The [HyperFS file ID](../../../roots/hyper-fs/src/hash-id.ts)
uses the SHA-256 hash of the original bytes and their count. Two names can share one recording.
The packed copy uses the three required fields of a [Git LFS pointer](https://github.com/git-lfs/git-lfs/blob/main/docs/spec.md).
The tool does not change Git settings or contact a server. Restore checks each file against its ID.
On a file system with Unix permissions, new objects are private to the owner. Restore uses the
permissions of the pointer. Keep the store private on volumes that do not support permissions.
On a volume without hard links, the store copies the file with exclusive access. A concurrent
reader can fail verification until the copy is complete. Retry after the writer finishes.

## Scape branches

The starter **First Light** uses a word named `swell`. In **Words**, change Length to change the cycle of the upper oscillator, the rings and the mist. The Scape branches each carry the player version that plays their content.

| Branch              | Theme                                                                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scape/inhale`      | A four-bar word named Breath moves the pad filter, the bells and the mist at 96 beats per minute.                                                                                                                                                                                                                           |
| `scape/ebb`         | The same word moves the sea and filter over eight bars. It moves the upper oscillator level over two bars. The tempo is 72 beats per minute.                                                                                                                                                                                |
| `scape/aurora`      | A pad, FM bells and a bass at 96 beats per minute. One control changes the music and the mist.                                                                                                                                                                                                                              |
| `scape/thermae`     | A Roman bath house with techno                                                                                                                                                                                                                                                                                              |
| `scape/teutoburg`   | The Teutoburg forest at night: warriors, wolves, war drums, a bust of Augustus                                                                                                                                                                                                                                              |
| `scape/western`     | A ride into the sunset: a horse at a gallop, a town at high noon, a campfire, harmonica and guitar                                                                                                                                                                                                                          |
| `scape/horse-dream` | A dream with a herd of horses: a flight over a green field, real horses and real surf, the sea, a kaleidoscope. Hard dance at 150, as one song of 128 bars with a band. It also has one example scene for each generated layer, not in the song: `scene/land`, `scene/mandel`, `scene/julia`, `scene/bulb`, `scene/sponge`. |

From the repository root, run `pnpm work:scape aurora` and `pnpm work:open aurora`. See [Workspaces](../../workspaces.md) for task branches and ports.

## The language

Restart the server after a change to the header of a Scape.

```lisp
(scape "Night" :language 2 :used (layer/rings@1 voice/sample@1) :requires (layer/rings@1))
```

- `:language 2` names the one language of a Scape. A header with no `:language` gives the same language. The player refuses another value. The reader reads `1e-7` as a number. It also reads `\"`, `\\`, `\n` and `\t` inside text.
- `:used` lists the capabilities of this Scape. `:requires` lists those that must be present. Without `:used`, the declared list contains only the required items. The file client also reports the operations it detects in the entries.
- The number after `@` is the capability version. The player stops before playback if a required version is missing. The board lists missing optional capabilities. A capability gives no permission to run a program.
- The full profile lists registered layers and voices. The audio profile omits visual features. A headless player and a hardware player supply their capabilities explicitly.

**Numbers.** `+ - * / sin cos abs floor fract sqrt exp tri min max pow mod mix clamp smoothstep < > = if noise`. `(if test a b)` takes `a` when `test` is more than 0.

**Words from the music**, each 0 to 1 unless noted:

- Hits that fall off: `kick clap hat cymbala bass lyre`. Notes: `bassnote lyrenote`.
- Loudness: `level low mid high`.
- Clock: `beat` and `bar` (the place in the beat and in the bar), `bars` (bars played, counts up), `time` (picture seconds, the speed control applies), `real` (seconds), `playing`.
- `rise` and `drop`: the Rise button.
- The song: one word for each part (1 while that part plays), `part` (the place in the part, 0 to 1), `partbar` (bars since the part started), `song` and `songbar` (the same for the whole song).

**A control** is a number form: `(+ 0.5 (* 0.4 (sin (* bars 3))))`. A control with `ƒ` gets its value from a form. Open it to see the form. The main window plots recent values when it can compute one number for the form.

**A pattern** is a row of steps or a rule.

- A row: `(x . . . x . . .)` for a drum, `(0 . 3 . 5)` for the bass or the lyre (scale degrees 0 to 7). A row shorter than 16 repeats, so `(x . .)` plays against the bar.
- A rule: a number form with the word `step` (0 to 15). A drum plays when the value is more than 0. A note plays the value as a degree, and is silent below 0. Example: `(if (= (mod step 4) 0) 1 0)`.

**The picture** is layers. In a layer, a number can also use the place of the pixel: `x`, `y`, `r` (distance from the centre), `a` (angle). The top of the screen is `y` = 1.

| Kind           | Forms                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scenes         | `(mosaic :tiles 34 :spin n)` `(caldarium :heat 1)` `(garden :fold 0.92 :turn 0.35)` `(oculus :panels 28 :eye 0.2)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| In front       | `(columns amount :width 0.1 :glow 1)` `(mist amount)` `(steam amount)` `(rings :speed 0.25 :glow 0.6)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Colour         | `(shade value)` or `(shade value cover)`: a colour of the palette. `(rgb r g b)`. `(light value)` adds light. A bare number form is a shade.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Image          | `(image name :frame 0 :repeat 0 :tint 0 :ink 0)`, or the bare name of an image entry. See "Images" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 3D model       | `(model name :turn 0 :tilt 0 :light 0.6 :tint 0)`, or the bare name of a model entry. See "3D models" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Video          | `(video name :speed 1 :repeat 0 :tint 0)`, or the bare name of a video entry. The video has no sound and starts again at its end. One video fills the screen at `(zoom 2 ...)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 3D world       | `(field :along 0 :forward n :eye 1.7 :turn 0 :tilt 0 :roll 0 :dusk 0 :herd image :count 6 :gallop n)`: hills of grass with flowers, a sky and a sun. `:along` and `:forward` are the place of the camera on the ground, `:eye` its height, `:turn` `:tilt` `:roll` its direction in radians, `:dusk` the time of day (0 day, 1 sunset). `:herd` is an animated image: `:count` copies of it (10 at most) run with the camera, at their depth in the land. `:gallop` picks the frame; with no `:gallop` the herd runs with the beat. `(ocean :along n :out -1.5 :eye 1.5 :turn 0.5 :tilt 0 :roll 0 :dusk 0 :swell 1)`: a sea with waves and foam, and a beach. `:out` is how far the camera is out to sea; below 0 it is on the sand. `:swell` is the height of the waves. A number that changes with `time` makes the camera fly. |
| Generated land | `(land :seed 1 :along 0 :forward n :eye 6 :turn 0 :tilt 0 :roll 0 :dusk 0 :peaks 1 :rough 0.5 :water 0.3 :snow 0.6 :green 0.7)`: a 3D land that the numbers make, with no file. `:seed` picks the land: each whole number is a new one. `:peaks` is the height of the mountains (0 is a plain). `:rough` goes from soft hills (0) to sharp ridges (1). `:water` is the level of the lakes (0 is none). `:snow` is the height of the snow line (1 is none). `:green` goes from red desert (0) to grass and woods (1). The camera is as for `field`, and `:eye` is its height over the land. Each option is a number form, so the music can raise the mountains or the water.                                                                                                                                                       |
| Fractal        | `(mandel :x n :y n :zoom 0 :turn 0 :shift 0)`: the Mandelbrot set in the colours of the palette. `:x` and `:y` are the place at the centre of the screen, each +1 of `:zoom` makes it two times as large, `:shift` moves the colours. `(julia :cx -0.8 :cy 0.156 :x 0 :y 0 :zoom 0 :turn 0 :shift 0)`: a Julia set; a slow change of `:cx` and `:cy` makes its form flow. `(bulb :power 8 :turn n :tilt 0.3 :far 2.6 :shift 0)`: a Mandelbulb, a fractal in 3D. The space around it is clear, so it can stand over another layer. `(sponge :forward n :turn 0 :tilt 0 :roll 0 :twist 0 :shift 0)`: a flight through a Menger sponge with no end.                                                                                                                                                                                  |
| Combine        | `(stack bottom ... top)` `(blend amount a b)` `(fade amount layer)` `(bright amount layer)` `(add layer)` `(tint amount layer)`: the colours of the palette by the light of the layer. `(hue amount layer)`: turns each colour around the colour wheel, 1 is one full turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Move           | `(zoom n layer)` `(rotate n layer)` `(move dx dy layer)` `(kaleid n layer)` `(mirror layer)` `(tile n layer)` `(swirl n layer)` `(warp n layer)` `(pixel n layer)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Example:

```lisp
(stack
  scene
  (fade (smoothstep 0.9 0.2 r) (kaleid 8 (zoom 0.7 (garden))))
  (light (* kick (smoothstep 0.08 0 (abs (- r 0.6)))))
  (columns look/columns)
  (mist (+ 0.3 (* 0.5 bass))))
```

## Song and band

The first Scapes use up to seven tracks and four pattern slots. Each slot shows only the tracks with a file in that slot. A Scape with a `song` and a `band` has parts and its own instruments.

**The song.** `song` is a list of parts with their length in bars: `((dawn 8) (peak 32))`. The parts play in order, then the song starts again. The name of a part must not be a word of the language (`drop`, `rise`, `kick`).

**The journey.** Each part can select a scene, a transition and a palette. In `((dawn scene/dawn melt) (peak scene/peak zoom dusk))`, the second part also selects `palette/dusk`. The board offers a palette control for that fourth word. It updates `look/palette` even when two parts use the same scene.

**Extra screens.** The file `content/screen/prologue.pal` with `(page "Prologue")` adds an **Open Prologue** button. The player opens `/screens/prologue/index.html` on the second screen when available. Put the self-contained page in `public/screens/prologue/`. The file name selects a local page. The label is plain text. Only publish trusted code in that folder. The public folder is visible to visitors.

**An instrument** is an entry under `band/`: `(donk :notes (. . 0 .) :level 0.6 :in (peak))`. The first word is its kind.

| Kind                               | Sound                                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `kick` `clap` `snare` `hat` `ride` | Drums. A `hat` with a long `:decay` is an open hat.                                                               |
| `donk` `sub` `acid`                | Basses: a hollow knock with a pitch, a clean low tone, a saw in a sharp filter                                    |
| `saw` `pluck`                      | A wide saw chord, a short bright note                                                                             |
| `sweep` `impact`                   | Noise that climbs or falls for `:bars` bars, and a boom with a crash                                              |
| `sample name`                      | A sound file of the Scape, at the pitch of its note                                                               |
| `growl`                            | A bass with a moving filter. `:wobble` sets the cycles per beat, from 0 to 16.                                    |
| `pad` and `vox`                    | A wide chord and a vowel. `:attack` sets the rise from 0 to 1. For `vox`, `:tone` moves from oo through ah to ee. |
| `bell` and `blip`                  | A glass bell and a square beep. The `:tone` of a blip sets the pitch drop.                                        |

| Option                                  | Is                                                                                                 |
| --------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `:when`                                 | A pattern, as for a drum                                                                           |
| `:notes`                                | A pattern of scale degrees. 7 is one octave up. The key and the scale of the Scape give the pitch. |
| `:accent`, `:slide`                     | Patterns: the steps that are louder, and (for `acid`) the steps that bend from the note before     |
| `:in`                                   | The parts of the song that the instrument plays in. With no `:in`, it plays in each part.          |
| `:level` `:pan` `:hall` `:echo` `:pump` | The mixer strip: loudness, side (-1 to 1), reverb, echo, and how much it gets quiet on each kick   |
| `:octave` `:pitch` `:gate`              | Octaves up or down, semitones up or down, the length of the note in steps                          |
| `:tone` `:decay` `:drive` `:res`        | The sound of the voice, 0 to 1 each                                                                |
| `:chord`                                | For `saw` and synths: scale degrees over the note, `(0 2 4)` is a triad                            |
| `:bars` `:down`                         | For `sweep`: its length, and 1 for a sweep that falls                                              |

A row counts from the start of the part, so a row of 64 steps is a phrase of 4 bars. In a rule, `step` is the step of the bar (0 to 15), and `partbar` and `part` give the place in the part. Each option is a number form, so `:tone (* 0.8 part)` opens a filter through a build.

### Controls for the Scape

The control window and the remote follow the files in `content/`. A Scape with only a picture has no mixer. A Scape with only music has no picture panel.
Each entry under `control/` has a shared control. A number from 0 to 1 gives a slider with that range.

- **Instruments** shows each band instrument and sample player. Click ≡ on a band row to find its settings. The row slider multiplies the track level. At 1 it leaves the level unchanged.
- **Synths** shows each synth file once. Level in Instruments changes the track. Level under an oscillator changes only that oscillator. All tracks that use the synth hear the change on their next notes. The plots show the shape of a signal or envelope. They do not measure the audio output.
- **Arrangement** shows the parts of the song and the scenes in the journey.
- **Layers** shows the picture and its scenes. **Colours** has a colour picker for each hex colour in a palette.
- **Patterns** shows the rows in the files. Use a blank note for a rest. A click on a rule in the main grid opens Code.
- **Entries** shows other files, including controls with names specific to the Scape.

A slider can show a default. The first change adds the option to the file. The master volume of a Scape with audio starts at 0.8 if the Scape has no `sound/volume`.
Click ↗ to open an entry in Code. The view below the text follows the structure of the expression. Change a number or text there, or follow a name to its file.
Use Code to change the structure of an expression.

### Define a word

A word is a named expression that gives a number. Use it in a control, a pattern rule, a synth or a picture. A word can call other words. A word cannot call itself, even through another word.

In **Code**, click **New word**. Enter a name such as `swell` and click **Create word**. Edit the starter expression in Code. The name after `define` must match the file name. Start the name with a lower-case letter. Use lower-case letters, digits, hyphens or underscores. The built-in names are reserved.

On `scape/inhale`, in `content/words/breath.pal`, the definition is

```lisp
(define breath
  :length (bars 4)
  :depth (range 0 0.5 0.4 0.01)
  (- 0.5 (* depth (cos (* 2 pi (/ bars length))))))
```

Each named parameter gives the board a slider. The last expression gives the output. A parameter name applies only inside the word. `bars` in the last expression counts the bars since playback started.

- `(bars 4)` gives a default of four bars. The slider goes from 0.25 to 64 in steps of 0.25.
- `(range 0 0.5 0.4 0.01)` gives the minimum, maximum, default and step. The default step is 0.001. An optional unit follows the step, as in `(range 20 20000 1200 1 "Hz")`.
- An argument can be a number or another expression. A number outside its limits causes a fault. The player limits a moving input to its range.

In **Words**, change the default length. Each call to `(breath)` follows that change. In **Shared controls**, change Length under Light. This writes the length into that call only, as in `(breath :length 8)`. Click **Inherit length** to use the default again. The sliders write directly to `content/`. Use **Audition** to compare first.

The curve shows eight bars. It samples the expression every sixteenth note. Signals other than the musical clock keep their values in the sketch. The number above the curve follows playback in the control window.

To use a new word named `swell` in Inhale, open `control/light` in Code and change `(breath)` to `(swell)`. Open the word with the arrow on its panel. In Ebb, look in **Synths** and **Layers** for calls with different lengths.

**Download .pal** saves one definition. In another Scape, click **Import word** in Code and choose the file. The player reads the name from the definition. An import stops if the name already exists. For a word with linked files, use the terminal export to copy the full set. Run this example from the project root on `main`. If you have no Inhale checkout yet, run `pnpm work:scape inhale` first.

```bash
inhale=$(pnpm --silent work:path inhale)
node apps/player/tools/scape.ts "$inhale/content" --entry words/breath --export /tmp/inhale-breath
node apps/player/tools/scape.ts "$inhale/content" --control 'control/light#@breath:length' --value 8 --bars 2
```

### Audition and recording

Press Play in the control window. In Audition, select a control and move the slider or type a value. The list shows which values change. This preview stays in this window. The TV and other players get the change when you click **Keep edit**. The other sliders on the board still write directly to the files in `content/`.

In Aurora, select the filter cutoff in `synth/veil`. Type `1740` and press Tab.

- **Shared · light** sets `control/light` to 0.8. The filter opens, the bells change and the mist increases. The shared choice is available when the formula is linear in one numeric control.
- **veil only** changes the constant in the filter formula. Light still controls the filter. Each track that uses Veil gets the new cutoff on its next note.
- **Hear original** and **Hear edit** switch between the two versions. **View proposed source** shows the exact entry. **Cancel** drops the preview.
- **Keep edit** writes one entry in `content/`. The server checks the entry and its known links for changes first. **Undo** restores the last entry you kept in this window if that entry still has the expected text.

Click **Explore links** under a numeric control such as Light. Click **Record move**, move the slider, then click **Finish take**. The result is a Lisp expression. It uses up to six bars in steps of a sixteenth note. Restart playback to hear it from bar zero. The last value holds. Click **Keep edit** to replace the number with the expression.

### Read or copy an instrument from the terminal

Use Node 24 at the project root on `main`. If you have no Aurora checkout yet, run `pnpm work:scape aurora` first. These commands read the same control descriptions as the board. Each command prints JSON.

```bash
aurora=$(pnpm --silent work:path aurora)
node apps/player/tools/scape.ts "$aurora/content" --entry control/light
node apps/player/tools/scape.ts "$aurora/content" --control 'synth/veil#/3:cutoff' --value 1740 --shared
node apps/player/tools/scape.ts "$aurora/content" --entry band/pad --export /tmp/aurora-pad
```

Omit `--entry` to list the whole Scape. The control ID includes the position of a form. Read the ID again after a change to the structure. Use `--bars 2.5` to set a time for the calculation. A value request shows the proposed edit and leaves the files unchanged. Omit `--shared` for a local edit.

Export needs a new folder. It copies the selected entry and the files it names, including indirect links. In this example it copies Pad, Veil and Light. The receiving Scape supplies global settings such as tempo. The original licences still apply to media.

### Synths

A file in `synth/` defines a sound. Use its name as the kind in a band entry.
For example, put this sound in `synth/air.pal`.

```lisp
(synth
  (osc saw :voices 3 :detune 0.12)
  (osc sine :octave -1 :level 0.4)
  (filter lowpass :cutoff 1200 :depth 1 :rate 0.25)
  (chorus :depth 0.5)
  (env :attack 0.2 :decay 0.3 :sustain 0.6 :release 1))
```

Put `(synth/air :notes (0 . . . 3 . . .) :chord (0 2 4) :gate 4 :hall 0.3)` in `band/pad.pal`.
A chord can have up to eight notes. Use 0 to include the root.

The player mixes one to four sources. It applies up to six effects in the order in the file.
One optional envelope sets the volume after the effects.
The player reads number forms at each hit. A fault keeps the last good sound.
Notes that already play keep their settings. The filter, chorus, pan and tremolo can move during the note. The mixer level also changes notes that already play.
On `scape/aurora`, change `control/light` from 0 to 1 to increase the mist, open the filter and brighten the bells.

- `(osc sine)` also takes `saw`, `triangle`, `square` or `table`. In `(osc table (1 0.4 0.1))`, each number sets a harmonic, from the first up to the 64th. Use levels from -1 to 1.
- `:voices` sets the number of copies (1 to 8). `:detune` sets the pitch spread on each side in semitones (0 to 1). `:octave`, `:pitch` in semitones and `:level` apply to all copies.
- `(osc sine :fm 2 :ratio 3)` changes the frequency with a sine wave at three times the base frequency. `:fm` sets the peak change as a multiple of the base frequency (0 to 12).
- `(grain assets/wolf :position 0.5 :spread 0.2 :size 0.12 :density 16)` plays short pieces of a sample. Position and total random spread are fractions of the available start range. Size is in seconds (0.01 to 1). Density is pieces per second per pitch (1 to 60). Middle C gives the original speed. The first hit can be silent while the sample loads.
- `filter` takes `lowpass`, `highpass` or `bandpass`. Set `:cutoff` in Hz, `:res` from 0 to 1 and `:depth` in octaves (0 to 8).
- `chorus` and `tremolo` take `:depth` from 0 to 1. They and the filter take `:rate` in Hz. `drive` takes `:amount` from 0 to 1.
- `(pan :position 0 :depth 0.5 :rate 0.25)` moves the sound from side to side. Position goes from -1 (left) to 1 (right). Depth sets the fraction of the distance to the nearer side. At 0 the position stays fixed. Rate is in Hz.
- `env` takes attack, decay and release in seconds. Sustain is a level from 0 to 1. Release starts at the end of the gate.

The player holds a gate for up to 30 seconds. It schedules up to 256 grains per hit.
When 16 synth hits overlap across the band, the next hit fades out the oldest one.

## Trails and scene changes

- `look/trail` (0 to 1) keeps a part of the last frame under the new one. `look/melt` bends that old frame like a liquid, `look/trail-zoom` makes it fly toward us, `look/trail-turn` turns it.
- `look/change` is the effect when the scene changes: `fade`, `melt`, `zoom` or `swirl`. The old scene stays for 2.6 seconds and leaves with that effect.
- `look/colour` is the depth of the colours. 0.5 is the usual picture. 1 gives deep colours and more contrast, for video and daylight scenes.

## Samples

A sample is a sound file of the Scape. There are two ways to play one.

**A track takes it as its sound.** The entry `voice/kick` holds the name of a sound entry, for example `assets/war-drum`. The kick row of the grid then plays that file. The loudness, the mute, the reverb and the echo of the track stay. The bass and the lyre play the file higher for a higher note: degree 0 is the pitch of the file. The key of the Scape does not move a sample.

**A player has its own pattern.** Each entry under `play/` is one player:

```lisp
(sample assets/wolf :when (* (= step 0) (= (mod (floor bars) 8) 0)) :level 0.45 :hall 0.8)
```

| Option           | Is                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `:when`          | A pattern, as for a drum: a row of steps, a rule with `step`, or the name of a pattern entry. With no `:when`, the sound starts on the first step of each bar. |
| `:level`         | Loudness, 0 to 1. The default is 0.8.                                                                                                                          |
| `:pitch`         | Semitones up or down. It changes the speed too.                                                                                                                |
| `:hall`, `:echo` | How much goes to the reverb and to the echo, 0 to 1                                                                                                            |
| `:from`          | Where in the file the sound starts, 0 to 1                                                                                                                     |
| `:loop n`        | Fits the file to `n` bars at the tempo of the Scape, by its speed. With no `:when`, it starts again each `n` bars.                                             |
| `:pump 1`        | The sound gets quiet on each kick, like the bass                                                                                                               |

Each number option is a form, so it can follow the music and use the word `step`.

In the picture, the name of a player is a number: 1 when its sound starts, then it falls. `(light play/wolf)` flashes on each howl.

Limits: a loop changes its pitch with the tempo. The first hit of a new sample can be silent, because the file loads when it is first needed. The samples need one press of Play before they load, because the browser gives no sound engine before that.

## Game mode

A text game can play over the picture. A game master (a person or an agent in its own session) runs it, and the players answer the game master in words.

- The state of the game is one JSON file: `content/game/state.json`. Its fields are in [`game-card.mts`](../../../apps/player/tools/game-card.mts).
- After each turn the game master draws the card: `node apps/player/tools/game-card.mts content/game/state.json content/game/card.svg`. The card is the image entry `game/card`, so the TV shows the new card with no reload.
- The entry `game/overlay` puts the card over the picture. The entry `game/on` shows it (1) or hides it (0).
- The game master can also move the Scape with the story: the scene (`scene`), the pattern (`slot`), the palette (`look/palette`) and any other entry.
- The tool breaks the story into lines. About 420 characters of story and three choices of 95 characters fit on one card.

## Images

`(image assets/riders)` draws the file. The image is 1 high, and its centre is at the position (0, 0). The clear part of a PNG stays clear. Each layer form works on it: `move`, `zoom`, `rotate`, `fade`, `kaleid`, `tile`.

- `:frame n` picks the frame of a GIF. `(image assets/march :frame (* 8 beat))` plays 8 frames in each beat, so the animation keeps time with the music. A GIF does not play by itself.
- `:repeat 1` fills the screen with copies, for a texture.
- `:tint 1` gives the image the colours of the palette. 0 keeps its own colours.
- `:ink 1` is for a drawing in dark ink on light paper: the paper becomes clear and the ink gets the shadow colour.

Limits: one picture draws 12 images at most. A still image is made smaller when a side is longer than 1536 pixels. A GIF gives 64 frames at most, each 512 pixels at most.

## 3D models

`(model assets/augustus :turn (* 0.25 time))` draws the model with light on it. The model is 1 high, and its centre is at the position (0, 0). Each layer form works on it, as on an image.

- `:turn n` turns it around its up axis, in radians. `:tilt n` tips its top toward us. A file whose up axis is z needs `:tilt -1.5708`.
- `:light n` is the side that the light comes from: 0 is the front, 1.57 is the right.
- These three are numbers from the music or from another entry. They cannot use the position (`x`, `y`, `r`, `a`).
- `:tint 1` gives it the colours of the palette.

Limits:

- Only the shape and the plain colours are read. Not read: texture pictures, bones, animation, and a GLB that is compressed with Draco or Meshopt.
- A model with more than 120,000 triangles is made lighter when it loads, with less fine detail. A file with more than 4,000,000 points is refused.
- A model and an image each use one of the 12 places of a picture. Each `(model ...)` with other numbers is one more place.
- Each model is drawn again on each frame, at 1024 by 1024 pixels.

### Art

The Scape `teutoburg`. The warriors of the forest scene are engravings from "Germania antiqua" by Philipp Clüver (made 1614 to 1616). The Rijksmuseum gives them with the licence CC0. The files come from Wikimedia Commons. The sky and the paper are cut away with ffmpeg.

| File in `assets/`     | Source                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `warriors-swords.png` | [Twee Germaanse krijgers, figura IV, RP-P-1950-372](https://commons.wikimedia.org/wiki/File:Twee_Germaanse_krijgers,_figura_IV,_RP-P-1950-372.jpg) |
| `warriors-spears.png` | [Twee Germaanse krijgers, figura VI, RP-P-1950-374](https://commons.wikimedia.org/wiki/File:Twee_Germaanse_krijgers,_figura_VI,_RP-P-1950-374.jpg) |
| `riders.png`          | [Twee Germaanse krijgers, figura II, RP-P-1950-371](https://commons.wikimedia.org/wiki/File:Twee_Germaanse_krijgers,_figura_II,_RP-P-1950-371.jpg) |
| `warriors-lances.png` | [Twee Germaanse krijgers, figura V, RP-P-1950-375](https://commons.wikimedia.org/wiki/File:Twee_Germaanse_krijgers,_figura_V,_RP-P-1950-375.jpg)   |

The bust in the scene `augustus` is a scan of a marble head of Augustus from the Musée Saint-Raymond in Toulouse (scan by IMA Solutions), with the licence CC0: [MSR-Auguste-Ra57.stl](https://commons.wikimedia.org/wiki/File:MSR-Auguste-Ra57.stl). It is `assets/augustus.stl`, 23 MB and 476,944 triangles. It is too large for git: get it again from that page.

The sounds are from Wikimedia Commons. Each is cut and made even in loudness with ffmpeg.

| File in `assets/` | Source                                                                                                                                                            | Licence       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `wolf.flac`       | [Wolf howls.ogg](https://commons.wikimedia.org/wiki/File:Wolf_howls.ogg)                                                                                          | Public domain |
| `raven.flac`      | [Yellowstone sound library - Common Raven - 001](https://commons.wikimedia.org/wiki/File:Yellowstone_sound_library_-_Common_Raven_-_001.mp3), NPS / David Restivo | Public domain |
| `bugle.flac`      | [Assembly bugle call.ogg](https://commons.wikimedia.org/wiki/File:Assembly_bugle_call.ogg), U.S. Marine Corps                                                     | Public domain |
| `war-drum.flac`   | [Bęben obręczowy uderzenia pojedyncze.flac](https://commons.wikimedia.org/wiki/File:B%C4%99ben_obr%C4%99czowy_uderzenia_pojedyncze.flac), Swietliste              | CC0           |

The Scape `western`:

| File in `assets/`                                                                  | Source                                                                                                                                                                                                                   | Licence       |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| `horse.gif`                                                                        | [Muybridge race horse ~ big transp.gif](https://commons.wikimedia.org/wiki/File:Muybridge_race_horse_~_big_transp.gif): 15 photographs by Eadweard Muybridge, 1878                                                       | Public domain |
| `harmonica-a.flac`, `harmonica-b.flac`                                             | [Harmonica 02.ogg](https://commons.wikimedia.org/wiki/File:Harmonica_02.ogg), [Harmonica 03.ogg](https://commons.wikimedia.org/wiki/File:Harmonica_03.ogg), mastermesh. Both are in A minor, so the Scape is in A minor. | Public domain |
| `gunshot.wav`                                                                      | [Gunshots 8.ogg](https://commons.wikimedia.org/wiki/File:Gunshots_8.ogg), aradlaw                                                                                                                                        | Public domain |
| `gallop.wav`                                                                       | [Six Horses Galloping By.ogg](https://commons.wikimedia.org/wiki/File:Six_Horses_Galloping_By.ogg)                                                                                                                       | CC0           |
| `rattle.wav`                                                                       | [Rattlesnake.ogg](https://commons.wikimedia.org/wiki/File:Rattlesnake.ogg)                                                                                                                                               | Public domain |
| `whinny.wav`                                                                       | [Wiehern.ogg](https://commons.wikimedia.org/wiki/File:Wiehern.ogg)                                                                                                                                                       | Public domain |
| `star.svg`                                                                         | Drawn for this Scape                                                                                                                                                                                                     | Ours          |
| `saguaro.glb`, `mesa.glb`, `windmill.glb`, `fan.glb`, `wagon-wheel.glb`, `hat.glb` | 3D models that a script built for this Scape: a ribbed cactus with arms and flowers, a strip of land with rock towers, a lattice tower, its fan, a wheel with 14 spokes, a hat                                           | Ours          |
| `skull.stl`                                                                        | [Archaeotherium mortoni skull](https://commons.wikimedia.org/wiki/File:Archaeotherium_mortoni_Leidy,_1850_A_Skull.stl), a fossil scan by the Smithsonian. Made lighter from 3.8 million to 235,000 triangles.            | CC0           |
| `horse-statue.stl`                                                                 | [Horse-ingrid-mol-statue.stl](https://commons.wikimedia.org/wiki/File:Horse-ingrid-mol-statue.stl), a scan of a statue of horses that rest. Made lighter from 890,000 to 254,000 triangles.                              | CC0           |

The cut-out command, for a file `in.jpg` that is 1280 pixels wide:

```bash
ffmpeg -i in.jpg -filter_complex "[0]crop=iw*0.92:ih*0.9:iw*0.04:ih*0.035,scale=-2:900,format=gray,split=2[g][m0];[m0]negate,gblur=sigma=9,lutyuv=y='clip((val-92)*7,0,255)',gblur=sigma=24,lutyuv=y='clip((val-46)*7,0,255)',gblur=sigma=7[m];[g]eq=contrast=1.25:brightness=-0.03[g2];[g2][m]alphamerge" out.png
```

It keeps each place where the ink is dense (a body, a shield) and a soft edge around it. It loses thin lines in the sky, such as the point of a spear.

### Horse dream

The videos are from [Pexels](https://www.pexels.com/license/), under the Pexels licence: free to use and to change, with no credit needed. A copy with no change must not be sold, and the files must not go on another stock site. Each one is cut to 9 to 12 seconds at 1280 by 720, with no sound.

| File in `assets/`          | Source                                                                                                                                                                                                                                                                                                                                               | Licence       |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `hills.mp4`                | [Horses running on grassland](https://www.pexels.com/video/horses-running-on-grassland-4215784/)                                                                                                                                                                                                                                                     | Pexels        |
| `herd.mp4`                 | [Wild horses running in open field landscape](https://www.pexels.com/video/wild-horses-running-in-open-field-landscape-28899321/)                                                                                                                                                                                                                    | Pexels        |
| `close.mp4`                | [A horse walking along the shore near a body of water](https://www.pexels.com/video/a-horse-walking-along-the-shore-near-a-body-of-water-18359865/)                                                                                                                                                                                                  | Pexels        |
| `rider.mp4`                | [A person riding a horse on the seashore](https://www.pexels.com/video/a-person-riding-a-horse-on-the-seashore-8344893/)                                                                                                                                                                                                                             | Pexels        |
| `beach.mp4`                | [Caballos en la playa](https://www.pexels.com/video/caballos-en-la-playa-27947200/)                                                                                                                                                                                                                                                                  | Pexels        |
| `surf.mp4`                 | [Drone footage of waves crashing on shoreline](https://www.pexels.com/video/drone-footage-of-waves-crashing-on-shoreline-11428581/)                                                                                                                                                                                                                  | Pexels        |
| `foam.mp4`                 | [Close-up drone footage of waves](https://www.pexels.com/video/close-up-drone-footage-of-waves-8303107/)                                                                                                                                                                                                                                             | Pexels        |
| `shore.mp4`                | [Top view of breaking waves on the beach](https://www.pexels.com/video/top-view-of-breaking-waves-on-the-beach-10540776/)                                                                                                                                                                                                                            | Pexels        |
| `gallop.gif`               | `horse.gif` of the Western Scape, with the rider taken off each frame                                                                                                                                                                                                                                                                                | Public domain |
| `whinny.wav`, `hooves.wav` | The same sources as `whinny.wav` and `gallop.wav` of the Western Scape                                                                                                                                                                                                                                                                               | As there      |
| `aurelius-horse.stl`       | [Hesten fra Marcus Aurelius rytterstatue, KAS1133-2](https://commons.wikimedia.org/wiki/File:Ubekendt,_Hesten_fra_Marcus_Aurelius_rytterstatue,_,_KAS1133-2,_Statens_Museum_for_Kunst,_3D_model.stl): a scan of the plaster cast of the head of the horse of Marcus Aurelius, Statens Museum for Kunst. Made lighter: 1,043,256 triangles to 99,280. | Public domain |

## Facts that the code does not show

- **A fault never stops the Scape.** A picture with a fault does not show: the old picture stays, and the code box of the control window shows the fault under `picture`. A control or a pattern with a fault keeps its last good form.
- **A change of a number is free. A change of the shape of the picture compiles.** The picture becomes code for the graphics card. The value of an entry that the picture names goes to the card on each frame. A new layer or a new literal number in a layer compiles again and fades in.
- **The picture has no loop and no recursion.** The graphics card does not allow them. An entry that names itself is a fault.
- **The backend runs locally.** The [live server](../../../apps/player/live-server.ts) runs with the dev server and the preview server. A static copy of the HTML cannot edit the Scape.
- **The server has no sign-in.** It listens on localhost by default. With `--lan`, each device that can reach it can edit the files in `content/`.
- **Two people can change the same control.** The last change wins. If two controls write to the same file, the last write applies to the whole file.
- **The remote has no local music clock.** It shows `linked` for a formula. You can change a number inside it. The formula stays in the file.
- **The remote needs no secure page.** It uses no sound engine and no WebGPU, so it works on a plain `http` address of the network. The control window and the TV window do not: they work only on `localhost`.
- **Sync delay.** AirPlay and Bluetooth play the sound later than the Mac sends it, and the browser cannot measure that. The entry `look/delay` makes the picture wait. Set it by eye: the flash of the kick must come with the sound of the kick.
- **The two windows must be in the same Chrome profile.** The beats go from the control window to the TV window through a `BroadcastChannel`, which does not cross profiles or browsers.
- **Pause holds the current step, and the scrubber moves the timeline.** Press `Space` to play or pause without resetting the bar and beat position. Click `|<<` or press `Home` or `0` to stop and rewind to `001.1`. Drag the scrub slider or click `-4` and `+4` to jump to another bar while playing or while paused; the preview and every TV or Ceiling window update `bars`, `beat`, and the active song part at once.
- **The fan of the windmill is a second model.** A model turns only around its up axis and tips toward us. The fan must turn around the line of sight, so the entry `windmill` draws the fan as its own model and turns that picture with `rotate`.
- **A large model file loads in a worker.** [`mesh-worker.ts`](../../../apps/player/src/modules/visual/mesh-worker.ts) reads the file and makes it lighter off the main thread. On the main thread, a museum scan stops the picture for some seconds.
- **A video plays only while a scene shows it.** The TV window decodes each video that the picture names and copies its frame to the graphics card on each frame of the picture. The clips of `horse-dream` are 9 to 12 seconds long, at 1280 by 720.
- **Images, 3D models, videos, and text layers share 12 places.** One picture can name 12 of them in total. A scene change needs the places of the old and of the new scene at the same time. When they do not fit, the new scene shows with no effect.
- **The journey changes only the session words.** The control window shares the active scene, transition and palette with the TV and phone through the session files in `.scape-live/session/`. The words stay until playback stops or a program clears them, also when each window closes. Automatic changes leave the files of `content/` intact. Stop playback to see the saved values. In the editor, a click on a scene button saves that scene. In a viewer, controls change only the copy in memory.
- **The loudness of a Scape with a band was set with a meter, not by ear.** The loud parts of `horse-dream` are at -7 dB RMS with peaks at -2 dB, and the calm parts are 8 to 9 dB under them. An instrument that is louder than the others pushes the whole mix into the limiter.
- **The Mandelbrot set turns to blocks past zoom 15.** The graphics card counts with 7 digits. The picture is clean at `:zoom 14` and is blocks at `:zoom 20`. For a long dive, let the zoom start again: `(mod (* 0.25 time) 15)`.
- **The seed of a land moves it.** A change of `:seed` by a small number makes the land slide, so use whole numbers, and change the seed at a scene change.
- **A plugin adds a picture layer.** See the [plugin guide](../../../packages/plugins/README.md). The struct `U` in [the shader library](../../../packages/plugins/visuals/lib.wgsl) and the numbers in [driver.ts](../../../apps/player/src/modules/visual/driver.ts) must have the same order.
