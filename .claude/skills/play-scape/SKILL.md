---
name: play-scape
description: Play a Scape, open the output on a TV or use the phone remote.
---

# Play a Scape

Use `pnpm work:list` to find the piece. Open a missing checkout with `pnpm work:scape <name>` after fetching origin. Use `pnpm work:open <name>` and the address it prints. Reuse a running preview only if it belongs to this checkout.

Use Chrome. The player presses Space to start audio. For a TV, use a separate screen and open the TV window there. For a phone, get permission to use the trusted network before adding `--lan`. Use the remote address the player shows. The preview has no sign-in.

Follow the [player rules](../../../apps/player/AGENTS.md). Edit the active Scape's `content/` files (`examples/first-light/content/` on `main`, or `content/` on a root-layout Scape branch). Keep the original when the person wants a variation.
