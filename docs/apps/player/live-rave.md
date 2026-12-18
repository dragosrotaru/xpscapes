# Live Rave setup guide

Use this guide to run XP Scapes on a Windows show laptop with a Zoom LiveTrak L-12 mixer, QLC+, and two displays.
Open the studio in Google Chrome at `http://localhost:5181` after you run `pnpm player`.

## Step 1: Calibrate Windows audio for the Zoom LiveTrak L-12

Windows audio processing distorts kick detection and level meters. Turn it off before the show.

1. Connect the Zoom LiveTrak L-12 to the laptop by USB.
2. Open Windows **Settings**, then select **System** > **Sound** > **More sound settings**.
3. Open the **Recording** tab and select the Zoom LiveTrak L-12 input.
4. Click **Properties**, then open the **Advanced** tab.
5. Set the default format to **2 channel, 24 bit, 48000 Hz (Studio Quality)**.
6. Clear **Enable audio enhancements** (or set **Audio Enhancements** to **Off** in Windows 11).
7. Click **OK** to save the Windows settings.
8. In the XP Scapes studio, open the **Live Audio · VJ Mode** panel.
9. Select the Zoom LiveTrak L-12 from the input device list.
10. Click **Live Audio: Off** so the button reads **Live Audio: On**.
11. Check that the badge reads **SYNTH MUTED**. Live Audio mutes internal synths automatically.
12. Play a loud track from the mixer and adjust **Gain** until `LOW`, `MID`, and `HIGH` peak near 80%.
13. Check the **CLIP** LED. Lower **Gain** or the mixer output if **CLIP** lights up.
14. Tap `T` four times to set the BPM, or click **Auto-BPM**. Press `Shift+T` on beat 1 to align the downbeat.

## Step 2: Launch dual displays

The studio drives two independent WebGPU outputs without mirroring.

1. Open Windows **Display settings** and set all displays to **Extend these displays**.
2. Place the laptop screen as the primary display. Place the 75-inch TV as display 2 and the 1280x800 ceiling projector as display 3.
3. Click **Open TV** in the studio header. Chrome opens `/output.html?out=tv&maxw=1920` on display 2.
4. Click inside the TV window, or press `F`, to enter full screen.
5. Click **Open Ceiling** in the studio header. Chrome opens `/output.html?out=ceiling&maxw=1280` on display 3.
6. Click inside the ceiling window, or press `F`, to enter full screen.
7. Optionally add `content/output/ceiling.pal` to render a separate scene on the ceiling projector.
8. Click **Pause Preview** in the **Live Audio · VJ Mode** panel. Pausing the small studio preview frees integrated GPU headroom for both full-screen outputs while signals and DMX keep running.

## Step 3: Set up a MIDI controller

Web MIDI connects hardware faders, knobs, and pads directly to the studio.

1. Connect the USB MIDI controller to the laptop.
2. Open the **MIDI** panel in the studio.
3. Click **Connect MIDI** if the status does not show your controller name. Allow MIDI permission when Chrome asks.
4. Press `M` (or click **MIDI Learn (M)**) to enter learn mode. Bindable controls show a dashed outline.
5. Click a slider, scene button, palette swatch, FX button, or DMX control to arm it.
6. Move one knob or press one pad on the controller. Press `Esc` to cancel learn mode.
7. Check `content/midi.pal`. Every learned mapping saves automatically as plain Pal Lisp text.
8. Use these built-in DMX actions when binding lighting controls: `dmx-dimmer`, `dmx-blackout`, `dmx-strobe`, and `laser-arm`.
9. If a USB cable disconnects during the set, plug it back in. The MIDI service detects the device again and restores all bindings and pad LEDs without a page reload.

## Step 4: Set up QLC+ for 2-universe DMX512

The studio streams 35 Hz DMX frames to the local Node bridge, which sends Art-Net 4 or sACN UDP packets to QLC+ on `127.0.0.1`.

### Built-in default patch (`CHRISTIAAN_NYE_PATCH`)

Add an optional `content/dmx.pal` file to override these addresses.

| Universe | Channels | Fixtures |
| -------- | -------- | -------- |
| 1 | 1 to 484 | 4 RGB pixel bars (`bar1` at 1, `bar2` at 122, `bar3` at 243, `bar4` at 364; 121 ch each: 1 master + 40 RGB pixels) |
| 1 | 485 to 508 | 8 RGB LED PARs (`par1` to `par8`, 3 ch each) |
| 2 | 1 to 12 | 1 safety-gated 4-color DMX laser (ch 1 mode, ch 2 pattern, ch 3 color) |
| 2 | 20 | 1 QLC+ kick/drop trigger channel |

### Configure QLC+ in 5 minutes

1. Open QLC+ and select the **Inputs/Outputs** tab.
2. Select **Universe 1**. Enable **Input** on `127.0.0.1` for ArtNet (universe 0, port 6454) or E1.31 sACN (universe 1, port 5568).
3. On **Universe 1**, enable **Output** for your USB-DMX interface for the bars and PARs.
4. On **Universe 1**, turn **Passthrough** **ON** so incoming channels flow directly to the DMX output.
5. Select **Universe 2**. Enable **Input** on `127.0.0.1` for ArtNet (universe 1) or E1.31 sACN (universe 2).
6. On **Universe 2**, enable **Output** for your laser USB-DMX interface and turn **Passthrough** **ON**.
7. Check that the **Grand Master** fader in QLC+ stays visible at all times as your emergency kill switch.

### Run the soundcheck chase

Run the standalone soundcheck CLI before enabling live DMX in the browser:

```bash
node apps/player/tools/dmx-bridge.ts --test-chase
```

The 10-second chase runs four stages at 35 Hz and ends with a blackout:

1. Bar ID check: `bar1` red, `bar2` green, `bar3` blue, `bar4` gold.
2. Continuous 160-pixel chase across all four bars.
3. Individual white step across `par1` through `par8` plus a 4x40 bar matrix.
4. Full energy sweep. Pass `--arm-laser` only after you check that the beam area is clear.

Use `--protocol sacn` to test E1.31 instead of Art-Net. Run `node apps/player/tools/dmx-bridge.ts --blackout` to blank all universes immediately.

### Go live and enforce laser safety

1. In the studio **DMX Lighting** panel, select **Art-Net (6454)** or **sACN E1.31 (5568)** and check that the host is `127.0.0.1`.
2. Check the live 168-zone monitor canvas. All four bars and eight PARs should animate with the audio.
3. Click **DMX: Off** so it reads **DMX: On**.
4. Follow the laser safety rules at all times:
   - **Disarmed by default:** The studio starts with **Arm Laser: Off**. The laser stays blanked (`offVal`) until you click **Arm Laser: Off** or trigger `laser-arm`.
   - **Automatic blanking:** Visual blackout (`B`), **DMX Blackout**, **Dimmer** at `0%`, or audio energy below `minEnergy` blanks the laser immediately.
   - **1.5-second watchdog:** If the browser tab freezes or closes, the Node bridge transmits zeroed LED frames and laser blanking values after 1.5 seconds.
   - **Hardware override:** Keep the QLC+ **Grand Master** fader and the laser key switch within reach. Pulling **Grand Master** to 0% kills all DMX output immediately.
