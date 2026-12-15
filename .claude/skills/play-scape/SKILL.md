---
name: play-scape
description: Start the harness and play a Scape on this computer, on a TV, and from a phone. Use when a person wants to play, hear, see or try a Scape, names one (thermae, teutoburg, western, horse-dream), or wants it on the TV.
---

# Play a Scape

The manual is [harness/docs/harness.md](../../../harness/docs/harness.md). The rules for a change while it plays are in [harness/AGENTS.md](../../../harness/AGENTS.md).

## 1. Start the harness

If `http://localhost:5181` answers, it already runs: do not start a second one.

If not, start the entry `harness` of [.claude/launch.json](../../launch.json) with your preview tool, or run `pnpm harness` in the background.

## 2. Choose the Scape

- `harness/live/` is the Scape that plays. It is not in git.
- `harness/shows/` holds the saved Scapes. The table "Shows" in the manual says what each one is.

To play a saved Scape:

1. **Keep the work of the person.** If they changed the Scape that plays and want to keep it, copy it first: `rsync -a --delete harness/live/ harness/shows/<name>/`. Ask for the name. If you do not know if they changed it, ask.
2. Load the saved one: `rsync -a --delete harness/shows/<name>/ harness/live/`. The windows follow with no reload.

## 3. Open the windows

The picture needs WebGPU, so use Google Chrome.

1. Open the control window: `open -a "Google Chrome" http://localhost:5181`.
2. Tell the person to press Space in that window. The browser starts sound only after a key or a click of a person.
3. For a TV: the TV must be a second screen, not a mirror (on a Mac: AirPlay, "Use As Separate Display"). Then the person clicks "Open TV window" and clicks in that window for full screen.

## 4. Give the remote

A second person can play from a phone on the same Wi-Fi. `curl -s http://localhost:5181/live/address` gives the addresses of the remote page. Give the person the one that starts with `192.168.` or `10.`.

## 5. Change it with words

When the person says what they want ("more blue", "slower", "a new scene with rain"), change the files in `harness/live/` as [harness/AGENTS.md](../../../harness/AGENTS.md) says: one small change, then one line about what changed.
