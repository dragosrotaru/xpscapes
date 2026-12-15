# The harness

A live techno and visuals instrument in the browser. The control window on the laptop makes the music and controls the picture. The output window shows the picture on the TV. Code: [`harness/`](../). The idea and the terms: [docs/concept.md](../../docs/concept.md).

The show is a folder of small Lisp files. A change to a file changes the show that plays, with no reload. So a person, an editor or an agent can play it. The model comes from Pal ([`roots/pal-ts/`](../../roots/pal-ts/)): the environment is a folder, and each file is a value.

## Run

```bash
pnpm install
pnpm harness
```

1. Open the control window in Google Chrome: `open -a "Google Chrome" http://localhost:5181`. The visuals use WebGPU, so a browser with no WebGPU does not show the picture.
2. Set AirPlay to "Use As Separate Display", not to mirror. The TV must be a second screen.
3. Click "Open TV window", then click in that window for full screen. Chrome asks one time for the permission to manage windows on all displays. With it, the window opens on the TV.
4. Press Space.

The sound comes out of the control window, through the sound output of the Mac.

### The remote

A second person can play from a phone or a laptop on the same network. The control window shows the address of the remote page in its header, for example `192.168.2.21:5181/remote.html`. Open it in the browser of the phone.

The remote has the scene buttons, the palettes, the picture sliders, the tempo, and a mute button and a loudness slider for each instrument. It makes no sound and draws no picture: those stay on the main computer. It has no code box and no reset.

## The show folder

- `harness/live/` is the show that plays. It is not in git. The server makes it from `harness/shows/thermae/` when it is absent. "Reset all" in the control window makes it again.
- Each `.pal` file is one entry. Its path without `.pal` is its name: `live/sound/filter.pal` is the entry `sound/filter`.
- Each image file is an entry too: `live/assets/riders.png` is the entry `assets/riders`. The types are PNG, JPG, WebP, SVG and GIF.
- Each sound file is an entry too: `live/assets/wolf.flac` is the entry `assets/wolf`. The types are WAV, MP3, OGG, FLAC and M4A.
- Each 3D model file is an entry too: `live/assets/augustus.stl` is the entry `assets/augustus`. The types are GLB, OBJ and STL.
- Each video file is an entry too: `live/assets/herd.mp4` is the entry `assets/herd`. The types are MP4 and WebM.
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

## Shows

A show is one folder: the picture, the scenes, the music, the samples and the art of one theme. `harness/shows/` holds the saved shows, and `live/` is the one that plays.

| Show              | Theme                                                                                                                                                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `thermae`         | The starter: a Roman bath house, techno                                                                                                                                                                                                                                                                                     |
| `teutoburg`       | The Teutoburg forest at night: warriors, wolves, war drums, a bust of Augustus                                                                                                                                                                                                                                              |
| `western`         | A ride into the sunset: a horse at a gallop, a town at high noon, a campfire, harmonica and guitar                                                                                                                                                                                                                          |
| `prove-you-exist` | The novel "Prove You Exist" as a music video: one scene for each chapter, with its title and the words of its screens, from a dream temple to the rounds of the game show CONQUEST. Half-time bass music at 140 in D minor, as one song of 216 bars with a band. See "Prove You Exist" under "Art".                         |
| `horse-dream`     | A dream with a herd of horses: a flight over a green field, real horses and real surf, the sea, a kaleidoscope. Hard dance at 150, as one song of 128 bars with a band. It also has one example scene for each generated layer, not in the song: `scene/land`, `scene/mandel`, `scene/julia`, `scene/bulb`, `scene/sponge`. |

To save the show that plays: `rsync -a --delete harness/live/ harness/shows/<name>/`.
To play a saved show: `rsync -a --delete harness/shows/<name>/ harness/live/`. The windows follow with no reload, and the music does not stop.

## The language

**Numbers.** `+ - * / sin cos abs floor fract sqrt exp tri min max pow mod mix clamp smoothstep < > = if noise`. `(if test a b)` takes `a` when `test` is more than 0.

**Words from the music**, each 0 to 1 unless noted:

- Hits that fall off: `kick clap hat cymbala bass lyre`. Notes: `bassnote lyrenote`.
- Loudness: `level low mid high`.
- Clock: `beat` and `bar` (the place in the beat and in the bar), `bars` (bars played, counts up), `time` (picture seconds, the speed control applies), `real` (seconds), `playing`.
- `rise` and `drop`: the Rise button.
- The song: one word for each part (1 while that part plays), `part` (the place in the part, 0 to 1), `partbar` (bars since the part started), `song` and `songbar` (the same for the whole song).

**A control** is a number form: `(+ 0.5 (* 0.4 (sin (* bars 3))))`. A slider whose entry is a form shows `ƒ` and follows the value. A move of that slider replaces the form with a number.

**A pattern** is a row of steps or a rule.

- A row: `(x . . . x . . .)` for a drum, `(0 . 3 . 5)` for the bass or the lyre (scale degrees 0 to 7). A row shorter than 16 repeats, so `(x . .)` plays against the bar.
- A rule: a number form with the word `step` (0 to 15). A drum plays when the value is more than 0. A note plays the value as a degree, and is silent below 0. Example: `(if (= (mod step 4) 0) 1 0)`.

**The picture** is layers. In a layer, a number can also use the place of the pixel: `x`, `y`, `r` (distance from the centre), `a` (angle). The top of the screen is `y` = 1.

| Kind           | Forms                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scenes         | `(mosaic :tiles 34 :spin n)` `(caldarium :heat 1)` `(garden :fold 0.92 :turn 0.35)` `(oculus :panels 28 :eye 0.2)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| In front       | `(columns amount :width 0.1 :glow 1)` `(mist amount)` `(steam amount)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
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

The first shows have 7 fixed tracks and 4 patterns. A show with a `song` and a `band` has parts and its own instruments. The control window shows the tracks only when the show has an entry under `pattern/`.

**The song.** `song` is a list of parts with their length in bars: `((dawn 8) (peak 32))`. The parts play in order, then the song starts again. The name of a part must not be a word of the language (`drop`, `rise`, `kick`).

**The journey.** `journey` gives a part its scene: `((dawn scene/dawn melt) (peak scene/peak zoom))`. When the part starts, the control window writes the scene to the entry `scene`, the third word to `look/change`, and a fourth word, if there is one, to `look/palette`: `(peak scene/peak zoom night)`.

**An instrument** is an entry under `band/`: `(donk :notes (. . 0 .) :level 0.6 :in (peak))`. The first word is its kind.

| Kind                               | Sound                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| `kick` `clap` `snare` `hat` `ride` | Drums. A `hat` with a long `:decay` is an open hat.                            |
| `donk` `sub` `acid`                | Basses: a hollow knock with a pitch, a clean low tone, a saw in a sharp filter |
| `saw` `pluck`                      | A wide saw chord, a short bright note                                          |
| `sweep` `impact`                   | Noise that climbs or falls for `:bars` bars, and a boom with a crash           |
| `growl`                            | The bass of bass music: two saws and a square in a sharp filter that wobbles   |
| `pad` `vox`                        | A soft wide chord, and a voice with no words that sings a vowel                |
| `bell` `blip`                      | A glass bell, and a short square tone: a beep, or a zap that falls             |
| `sample name`                      | A sound file of the show, at the pitch of its note                             |

| Option                                  | Is                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `:when`                                 | A pattern, as for a drum                                                                          |
| `:notes`                                | A pattern of scale degrees. 7 is one octave up. The key and the scale of the show give the pitch. |
| `:accent`, `:slide`                     | Patterns: the steps that are louder, and (for `acid`) the steps that bend from the note before    |
| `:in`                                   | The parts of the song that the instrument plays in. With no `:in`, it plays in each part.         |
| `:level` `:pan` `:hall` `:echo` `:pump` | The mixer strip: loudness, side (-1 to 1), reverb, echo, and how much it gets quiet on each kick  |
| `:octave` `:pitch` `:gate`              | Octaves up or down, semitones up or down, the length of the note in steps                         |
| `:tone` `:decay` `:drive` `:res`        | The sound of the voice, 0 to 1 each                                                               |
| `:chord`                                | For `saw`: scale degrees over the note, `(0 2 4)` is a triad                                      |
| `:bars` `:down`                         | For `sweep`: its length, and 1 for a sweep that falls                                             |
| `:wobble`                               | For `growl`: how many times its filter opens in one beat. 0 keeps it still.                       |
| `:attack`                               | For `pad` and `vox`: 0 to 1, how slowly the note comes in                                         |
| `:tone` of `vox` and `blip`             | The vowel of `vox`: "oo" (0), "ah" (0.5), "ee" (1). For `blip`: 0 holds the pitch, 1 falls fast.  |

A row counts from the start of the part, so a row of 64 steps is a phrase of 4 bars. In a rule, `step` is the step of the bar (0 to 15), and `partbar` and `part` give the place in the part. Each option is a number form, so `:tone (* 0.8 part)` opens a filter through a build.

## Trails and scene changes

- `look/trail` (0 to 1) keeps a part of the last frame under the new one. `look/melt` bends that old frame like a liquid, `look/trail-zoom` makes it fly toward us, `look/trail-turn` turns it.
- `look/change` is the effect when the scene changes: `fade`, `melt`, `zoom` or `swirl`. The old scene stays for 2.6 seconds and leaves with that effect.
- `look/colour` is the depth of the colours. 0.5 is the usual picture. 1 gives deep colours and more contrast, for video and daylight scenes.

## Samples

A sample is a sound file of the show. There are two ways to play one.

**A track takes it as its sound.** The entry `voice/kick` holds the name of a sound entry, for example `assets/war-drum`. The kick row of the grid then plays that file. The loudness, the mute, the reverb and the echo of the track stay. The bass and the lyre play the file higher for a higher note: degree 0 is the pitch of the file. The key of the show does not move a sample.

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
| `:loop n`        | Fits the file to `n` bars at the tempo of the show, by its speed. With no `:when`, it starts again each `n` bars.                                              |
| `:pump 1`        | The sound gets quiet on each kick, like the bass                                                                                                               |

Each number option is a form, so it can follow the music and use the word `step`.

In the picture, the name of a player is a number: 1 when its sound starts, then it falls. `(light play/wolf)` flashes on each howl.

Limits: a loop changes its pitch with the tempo. The first hit of a new sample can be silent, because the file loads when it is first needed. The samples need one press of Play before they load, because the browser gives no sound engine before that.

## Game mode

A text game can play over the picture. A game master (a person or an agent in its own session) runs it, and the players answer the game master in words.

- The state of the game is one JSON file: `live/game/state.json`. Its fields are in [`game-card.mts`](../tools/game-card.mts).
- After each turn the game master draws the card: `node harness/tools/game-card.mts harness/live/game/state.json harness/live/game/card.svg`. The card is the image entry `game/card`, so the TV shows the new card with no reload.
- The entry `game/overlay` puts the card over the picture. The entry `game/on` shows it (1) or hides it (0).
- The game master can also move the show with the story: the scene (`scene`), the pattern (`slot`), the palette (`look/palette`) and any other entry.
- The tool breaks the story into lines. About 420 characters of story and three choices of 95 characters fit on one card.

## Images

`(image assets/riders)` draws the file. The image is 1 high, and its centre is at the position (0, 0). The clear part of a PNG stays clear. Each layer form works on it: `move`, `zoom`, `rotate`, `fade`, `kaleid`, `tile`.

- `:frame n` picks the frame of a GIF. `(image assets/march :frame (* 8 beat))` plays 8 frames in each beat, so the animation keeps time with the music. A GIF does not play by itself.
- `:repeat 1` fills the screen with copies, for a texture.
- `:tint 1` gives the image the colours of the palette. 0 keeps its own colours.
- `:ink 1` is for a drawing in dark ink on light paper: the paper becomes clear and the ink gets the shadow colour.

Limits: one picture draws 8 images at most. A still image is made smaller when a side is longer than 1536 pixels. A GIF gives 64 frames at most, each 512 pixels at most.

## 3D models

`(model assets/augustus :turn (* 0.25 time))` draws the model with light on it. The model is 1 high, and its centre is at the position (0, 0). Each layer form works on it, as on an image.

- `:turn n` turns it around its up axis, in radians. `:tilt n` tips its top toward us. A file whose up axis is z needs `:tilt -1.5708`.
- `:light n` is the side that the light comes from: 0 is the front, 1.57 is the right.
- These three are numbers from the music or from another entry. They cannot use the position (`x`, `y`, `r`, `a`).
- `:tint 1` gives it the colours of the palette.

Limits:

- Only the shape and the plain colours are read. Not read: texture pictures, bones, animation, and a GLB that is compressed with Draco or Meshopt.
- A model with more than 120,000 triangles is made lighter when it loads, with less fine detail. A file with more than 4,000,000 points is refused.
- A model and an image each use one of the 8 places of a picture. Each `(model ...)` with other numbers is one more place.
- Each model is drawn again on each frame, at 1024 by 1024 pixels.

### Art

The show `teutoburg`. The warriors of the forest scene are engravings from "Germania antiqua" by Philipp Clüver (made 1614 to 1616). The Rijksmuseum gives them with the licence CC0. The files come from Wikimedia Commons. The sky and the paper are cut away with ffmpeg.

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

The show `western`:

| File in `assets/`                                                                  | Source                                                                                                                                                                                                                  | Licence       |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `horse.gif`                                                                        | [Muybridge race horse ~ big transp.gif](https://commons.wikimedia.org/wiki/File:Muybridge_race_horse_~_big_transp.gif): 15 photographs by Eadweard Muybridge, 1878                                                      | Public domain |
| `harmonica-a.flac`, `harmonica-b.flac`                                             | [Harmonica 02.ogg](https://commons.wikimedia.org/wiki/File:Harmonica_02.ogg), [Harmonica 03.ogg](https://commons.wikimedia.org/wiki/File:Harmonica_03.ogg), mastermesh. Both are in A minor, so the show is in A minor. | Public domain |
| `gunshot.wav`                                                                      | [Gunshots 8.ogg](https://commons.wikimedia.org/wiki/File:Gunshots_8.ogg), aradlaw                                                                                                                                       | Public domain |
| `gallop.wav`                                                                       | [Six Horses Galloping By.ogg](https://commons.wikimedia.org/wiki/File:Six_Horses_Galloping_By.ogg)                                                                                                                      | CC0           |
| `rattle.wav`                                                                       | [Rattlesnake.ogg](https://commons.wikimedia.org/wiki/File:Rattlesnake.ogg)                                                                                                                                              | Public domain |
| `whinny.wav`                                                                       | [Wiehern.ogg](https://commons.wikimedia.org/wiki/File:Wiehern.ogg)                                                                                                                                                      | Public domain |
| `star.svg`                                                                         | Drawn for this show                                                                                                                                                                                                     | Ours          |
| `saguaro.glb`, `mesa.glb`, `windmill.glb`, `fan.glb`, `wagon-wheel.glb`, `hat.glb` | 3D models that a script built for this show: a ribbed cactus with arms and flowers, a strip of land with rock towers, a lattice tower, its fan, a wheel with 14 spokes, a hat                                           | Ours          |
| `skull.stl`                                                                        | [Archaeotherium mortoni skull](https://commons.wikimedia.org/wiki/File:Archaeotherium_mortoni_Leidy,_1850_A_Skull.stl), a fossil scan by the Smithsonian. Made lighter from 3.8 million to 235,000 triangles.           | CC0           |
| `horse-statue.stl`                                                                 | [Horse-ingrid-mol-statue.stl](https://commons.wikimedia.org/wiki/File:Horse-ingrid-mol-statue.stl), a scan of a statue of horses that rest. Made lighter from 890,000 to 254,000 triangles.                             | CC0           |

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
| `gallop.gif`               | `horse.gif` of the western show, with the rider taken off each frame                                                                                                                                                                                                                                                                                 | Public domain |
| `whinny.wav`, `hooves.wav` | The same sources as `whinny.wav` and `gallop.wav` of the western show                                                                                                                                                                                                                                                                                | As there      |
| `aurelius-horse.stl`       | [Hesten fra Marcus Aurelius rytterstatue, KAS1133-2](https://commons.wikimedia.org/wiki/File:Ubekendt,_Hesten_fra_Marcus_Aurelius_rytterstatue,_,_KAS1133-2,_Statens_Museum_for_Kunst,_3D_model.stl): a scan of the plaster cast of the head of the horse of Marcus Aurelius, Statens Museum for Kunst. Made lighter: 1,043,256 triangles to 99,280. | Public domain |

### Prove You Exist

The show `prove-you-exist` is made from the novel "Prove You Exist". The words on the screen come from the novel. The music tries for the feel of "Remembrance" by Ferrofluid (downtempo, experimental bass music): a half-time beat, a growl bass that wobbles, a glass bell for the hook, and voices with no words.

- **The cards.** Each title and each screen of the game show is an SVG in `card/`, 1536 by 864, with a clear background. [`tools/pye-cards.mts`](../tools/pye-cards.mts) draws them again: `node harness/tools/pye-cards.mts harness/shows/prove-you-exist/card`. They use the fonts of the Mac (Didot, Futura, Bradley Hand, Menlo).
- **The score.** The entry `score` is the number on the screen of a round. `layer/digits` writes it with two copies of `card/digits`, a column of the digits 0 to 9. A `move` brings the right digit to the line, and a `fade` on `y` hides the others.
- **The places.** The drops (`verified`, `justcause`, `freeplay`) use 5 to 7 images, so the change into them and out of them is a cut, not a melt.

The videos are from Pexels, under the Pexels licence, as for "Horse dream". Each is cut to 10 seconds or less at 1280 by 720, with no sound.

| File in `assets/`    | Source                                                                                                                                                                                                                          | Licence       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `columns.mp4`        | [Parthenon columns in Nashville, Tennessee](https://www.pexels.com/video/parthenon-columns-in-nashville-tennessee-35897380/)                                                                                                    | Pexels        |
| `forklift.mp4`       | [A person operating a fork lifter](https://www.pexels.com/video/a-person-operating-a-fork-lifter-6079419/)                                                                                                                      | Pexels        |
| `smoke.mp4`          | [Blowing cigarette smoke in the air](https://www.pexels.com/video/blowing-cigarette-smoke-in-the-air-5152378/)                                                                                                                  | Pexels        |
| `highway.mp4`        | [Nighttime highway drive with headlights](https://www.pexels.com/video/nighttime-highway-drive-with-headlights-863860/)                                                                                                         | Pexels        |
| `hall.mp4`           | [Dramatic foggy light show in dark hallway](https://www.pexels.com/video/dramatic-foggy-light-show-in-dark-hallway-28957437/)                                                                                                   | Pexels        |
| `stage.mp4`          | [Dynamic stage lighting with fog effects](https://www.pexels.com/video/dynamic-stage-lighting-with-fog-effects-39472140/)                                                                                                       | Pexels        |
| `tunnel.mp4`         | [Fluorescent lights in the underpass hallway](https://www.pexels.com/video/fluorescent-lights-in-the-underpass-hallway-4761733/)                                                                                                | Pexels        |
| `tubes.mp4`          | [Video of a fluorescent lights](https://www.pexels.com/video/video-of-a-fluorescent-lights-9945020/)                                                                                                                            | Pexels        |
| `altar.mp4`          | [Candlelit altar in a dimly lit church](https://www.pexels.com/video/candlelit-altar-in-a-dimly-lit-church-31799465/)                                                                                                           | Pexels        |
| `candles.mp4`        | [Sacred candles flickering in dark church](https://www.pexels.com/video/sacred-candles-flickering-in-dark-church-31799466/)                                                                                                     | Pexels        |
| `static.mp4`         | [CRT no signal static](https://www.pexels.com/video/crt-no-signal-static-20063221/)                                                                                                                                             | Pexels        |
| `glitch.mp4`         | [Black and white glitch effect](https://www.pexels.com/video/black-and-white-glitch-effect-8482843/)                                                                                                                            | Pexels        |
| `priestess.jpg`      | [RWS Tarot 02 High Priestess.jpg](https://commons.wikimedia.org/wiki/File:RWS_Tarot_02_High_Priestess.jpg): Rider–Waite tarot, drawn by Pamela Colman Smith, 1909                                                               | Public domain |
| `wheel.jpg`          | [RWS Tarot 10 Wheel of Fortune.jpg](https://commons.wikimedia.org/wiki/File:RWS_Tarot_10_Wheel_of_Fortune.jpg): Rider–Waite tarot, drawn by Pamela Colman Smith, 1909                                                           | Public domain |
| `judgement.jpg`      | [RWS Tarot 20 Judgement.jpg](https://commons.wikimedia.org/wiki/File:RWS_Tarot_20_Judgement.jpg): Rider–Waite tarot, drawn by Pamela Colman Smith, 1909                                                                         | Public domain |
| `lovers.jpg`         | [RWS Tarot 06 Lovers.jpg](https://commons.wikimedia.org/wiki/File:RWS_Tarot_06_Lovers.jpg): Rider–Waite tarot, drawn by Pamela Colman Smith, 1909                                                                               | Public domain |
| `goddess.stl`        | [MSR-Tranquillina-Ra166.stl](https://commons.wikimedia.org/wiki/File:MSR-Tranquillina-Ra166.stl): a scan of a marble head of the empress Tranquillina, Musée Saint-Raymond, Toulouse. It stands in for the statue of Aphrodite. | CC0           |
| `applause.flac`      | [Sound Effects - Applause after a concert.ogg](https://commons.wikimedia.org/wiki/File:Sound_Effects_-_Applause_after_a_concert.ogg)                                                                                            | CC0           |
| `applause-slow.flac` | [Slow starting applause.ogg](https://commons.wikimedia.org/wiki/File:Slow_starting_applause.ogg)                                                                                                                                | Public domain |
| `card/*.svg`         | Drawn for this show by [`tools/pye-cards.mts`](../tools/pye-cards.mts)                                                                                                                                                          | Ours          |

## Facts that the code does not show

- **A fault never stops the show.** A picture with a fault does not show: the old picture stays, and the code box of the control window shows the fault under `picture`. A control or a pattern with a fault keeps its last good form.
- **A change of a number is free. A change of the shape of the picture compiles.** The picture becomes code for the graphics card. The value of an entry that the picture names goes to the card on each frame. A new layer or a new literal number in a layer compiles again and fades in.
- **The picture has no loop and no recursion.** The graphics card does not allow them. An entry that names itself is a fault.
- **It runs only on the Mac.** It has no deploy and no secret. The live server ([`live-server.ts`](../live-server.ts)) is part of the dev server, so the app needs `pnpm dev`. The folder `live/` has no backup: copy a show to `harness/shows/<name>/` to keep it in git.
- **The server has no sign-in.** It listens on each network of the computer (the home Wi-Fi, and a VPN such as Tailscale when one is on). Each device that can reach it can open the control window and change the show. Use it only on a network that you trust.
- **Two people can change the same control.** The last change wins. A slider that a finger holds on the remote does not follow a change from another device until the finger lifts.
- **The remote does not replace a rule.** When a form computes an entry (as `look/colour` in `horse-dream`), the remote shows its slider as locked, with the word "song". The control window can replace the form with a number; the remote cannot.
- **The remote needs no secure page.** It uses no sound engine and no WebGPU, so it works on a plain `http` address of the network. The control window and the TV window do not: they work only on `localhost`.
- **Sync delay.** AirPlay and Bluetooth play the sound later than the Mac sends it, and the browser cannot measure that. The entry `look/delay` makes the picture wait. Set it by eye: the flash of the kick must come with the sound of the kick.
- **The two windows must be in the same Chrome profile.** The beats go from the control window to the TV window through a `BroadcastChannel`, which does not cross profiles or browsers.
- **The fan of the windmill is a second model.** A model turns only around its up axis and tips toward us. The fan must turn around the line of sight, so the entry `windmill` draws the fan as its own model and turns that picture with `rotate`.
- **A large model file loads in a worker.** [`mesh-worker.ts`](../src/visual/mesh-worker.ts) reads the file and makes it lighter off the main thread. On the main thread, a museum scan stops the picture for some seconds.
- **A video plays only while a scene shows it.** The TV window decodes each video that the picture names and copies its frame to the graphics card on each frame of the picture. The clips of `horse-dream` are 9 to 12 seconds long, at 1280 by 720.
- **Images, 3D models and videos share 8 places.** One picture can name 8 of them in total. A scene change needs the places of the old and of the new scene at the same time. When they do not fit, the new scene shows with no effect.
- **The journey writes to the show.** While the song plays, the control window saves the scene of each part to the entry `scene`. A click on a scene button holds only until the next part starts.
- **The loudness of a band show was set with a meter, not by ear.** The loud parts of `horse-dream` are at -7 dB RMS with peaks at -2 dB, and the calm parts are 8 to 9 dB under them. An instrument that is louder than the others pushes the whole mix into the limiter.
- **The Mandelbrot set turns to blocks past zoom 15.** The graphics card counts with 7 digits. The picture is clean at `:zoom 14` and is blocks at `:zoom 20`. For a long dive, let the zoom start again: `(mod (* 0.25 time) 15)`.
- **The seed of a land moves it.** A change of `:seed` by a small number makes the land slide, so use whole numbers, and change the seed at a scene change.
- **A new layer needs code.** A layer is a function in [`lib.wgsl`](../src/visual/lib.wgsl) and one line in the table `LAYERS` of [`compile.ts`](../src/lisp/compile.ts). A new number function goes in [`ops.ts`](../src/lisp/ops.ts), in JavaScript and in WGSL. The struct `U` in the library and the numbers in [`driver.ts`](../src/visual/driver.ts) must have the same order.
