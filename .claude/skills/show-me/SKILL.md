---
name: show-me
description: Open the site, the brand bible or a saved change so that the person can see it. Use when a person says "show me", "let me see it", "open the site", "what does it look like", and after each change that a person can see.
---

# Show me

Look at the page yourself first: it must load with no error. Then tell the person where it is. Do not send them a command.

| What | How to open it |
| --- | --- |
| The site, from this computer | Start the entry `site` of [.claude/launch.json](../../launch.json) with your preview tool. With no preview tool, run `pnpm site` in the background and open `http://localhost:3000`. A change to a file shows at once, with no reload. |
| The brand bible | It is a plain page, with no server: `open xp-scapes-source/index.html`. Load it again after a change. |
| A Scape | Use the skill `play-scape`. |
| A saved change to the site, for a person on another computer | Vercel builds a preview of each pull request and writes its address in a comment on the pull request: `gh pr view --json comments --jq '.comments[].body'`. The build takes about one minute. |
| The public site | `https://xpscapes.com`. It shows only what the owner merged. |

- **Do not start a second server.** If the address already answers, use it.
- **A page with a fault:** read the error, correct it, and look again before you tell the person.
- **Phone size:** if your preview tool can change the size of the window, look at the site at phone size too. Most visitors use a phone.
