---
id: local
order: 6
label: Make a Scape
title: Make a Scape on your computer
---

# Make a Scape on your computer

Use the **XP Scapes client** to make a project on your computer. You run it by typing `xpscapes` in a terminal. The client includes a player and a studio for editing files.

### 1. Check the download

Install Node.js 24.7 or later. Node.js runs the client on your computer. These commands use a Mac or Linux shell. On [Tools](/tools#cli), download the client and its checksum file. Save both in the same folder.

<!-- island:CliDownloadCheck -->

### 2. Install the client and create River

Choose a folder where you can create a new folder called `river`. The example uses the download folder.

<!-- island:CliInstallRiver -->

`doctor` checks the tools on your computer and the files in your project. A warning about a missing identity is normal on first use. You can edit and play River without a signing key.

### 3. Change one instrument

```bash title="Terminal / in the river folder"
xpscapes dev
```

1. Open the address the client prints. Select **Play**.
2. Open `content/band/keys.pal` in a text editor. Change `:level 0.45` to `:level 0.2`. Save the file. The keys get quieter. The picture stays the same.
3. Open `content/control/glow.pal`. Replace `(swell)` with `0.8` and save. This fixes the glow at one value. The picture and one part of the sound stop changing with the beat.

While the studio runs, any program on this computer can read and change the Scape without a key or password. For example, your AI can edit the melody while you adjust the volume. The studio blocks edits from pages on other websites.

Choose **Open TV window** in the studio for another display. Keep the default local setting unless you trust the other devices on your network. With `--lan`, anyone who can reach the studio can change its files. On that network you can open the remote address from the studio on your phone.

<details>
<summary>Where does the player keep a live edit?</summary>

An edit to the synth changes a file in `content/`. A temporary choice such as the current palette goes in `.scape-live/session/`. The player records entry edits in `.scape-live/history.ndjson`, one record per line. Undo adds another edit. The package leaves out the entire `.scape-live/` folder.

With client 0.3.0 or later, an AI app can edit these same entries through [a local MCP server](/tools#live-mcp). Try asking it to read `band/keys` and show you the level before making a change. The tool `scape_entry_edit` checks that the original text still matches. If someone else edited the file, read it again before you retry.

</details>

### 4. Make a copy for playback

In the terminal, press <kbd>Ctrl+C</kbd> to stop the studio. Check your files before you share them. The client includes `scape.pal`, content and media, and public records in `statements/`.

```bash title="Terminal / in the river folder"
xpscapes pack --out ../river.scape
xpscapes verify ../river.scape
```

Look for `river.scape` one folder above `river`. Open it in the [offline viewer](/tools). The check above detects damaged files. To let others check your approval, you can [sign a release](#releases).
