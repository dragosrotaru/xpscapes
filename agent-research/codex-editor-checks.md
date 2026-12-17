# What the published Scapes can share

Checked 17 December 2026. These are the 15 fetched `origin/scape/*` commits at the time of the check. I used the inspector in `e0b6205`. The table counts each branch separately, including the four versions of Prove You Exist.

All 15 sets of Pal entries opened. The inspector found 769 expressions in files and 271 media files. It reported no missing dependencies or parse faults for those entries. It found 3,162 numeric settings with a starting value. In 12 branches, I selected a part, calculated its ID and dependencies, and tested one numeric edit in a copy. This checks one possible edit per branch. It does not check the rendering, rights, sound or every setting.

| Fetched branch | Commit | Pal entries | Media | Numeric settings | Files for custom screens | First edit tested |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| aurora | `5532b949f0` | 19 | 0 | 88 | 0 | `picture` |
| ebb | `89121f2f98` | 7 | 0 | 53 | 0 | `band/tide` |
| fools-court | `adf1244b2e` | 1 | 0 | 0 | 11 | Screen only |
| horse-dream | `97d0355973` | 67 | 12 | 343 | 0 | `band/acid` |
| inhale | `754216681f` | 12 | 0 | 86 | 0 | `band/bass` |
| inner-sea | `085f801071` | 34 | 0 | 167 | 6 | `band/answer` |
| last-broadcast | `b3f2d6bdce` | 1 | 0 | 0 | 7 | Screen only |
| last-king | `d73ddcc11d` | 1 | 0 | 0 | 20 | Screen only |
| prove-you-exist | `3442507bb2` | 94 | 57 | 527 | 16 | `band/applause` |
| prove-you-exist-crescendo | `e1be92f079` | 85 | 57 | 443 | 0 | `band/applause` |
| prove-you-exist-pre-dream | `582574fc9a` | 88 | 57 | 465 | 0 | `band/applause` |
| prove-you-exist-tuesday | `b51ba3afd2` | 89 | 62 | 465 | 16 | `band/applause` |
| teutoburg | `fddda5d2b4` | 101 | 9 | 272 | 0 | `attack` |
| thermae | `6088b1d807` | 76 | 0 | 45 | 0 | `level/bass` |
| western | `23bf02329c` | 94 | 17 | 208 | 0 | `game/on` |

## What the numbers mean

A setting counts if the shared inspector can calculate its initial number. This excludes controls that need live input. It includes settings the player supplies by default. The last column gives the entry that changed in the test. It is not a recommendation about what to edit.

Aurora offered three settings with the choice between changing the expression itself and changing one linked numeric input. That choice depends on a formula our editor can solve. A value that changes with time can connect many layers without giving the inspector this choice.

Fool’s Court, The Last Broadcast and The Court of the Last King each use one Pal entry to name a page. Their own programs provide the interaction. I opened separate local test packages in Chromium with their supported screen files. Inspection started no program. Removing the page caused a missing page notice. The viewer has separate rules for running a program. No trust policy changed.

## How I read the branches

Run `node agent-research/codex-editor-checks.mjs` from the project root for the current fetched commits. It uses the current inspector. It prints one JSON object per branch. The original check also passed the proposed value through the site’s AI suggestion validator before calling the same editor.

I read Git objects at the listed commit IDs. I included `scape.pal` and supported files under `content/` in an in-memory package. The check did not execute branch code, check out another person’s files, modify branch files or publish those packages. A separate count covers files under the screen folders, including tests and licence files. Package rules do not accept all those paths.

The Tuesday version also has JavaScript and HTML under `content/tuesday/`. Western has `content/game/plan.md` and `content/game/state.json`. The browser's package format leaves those out. A source checkout is still necessary to run those parts as written.

## What a part ID tells you

Two entries can look the same while reading different files. The part ID accounts for dependencies. A saved source record identifies the original selection. A local change can leave that record intact, so it is a credit and cannot establish that the current work is identical to the source. The receiving Scape also supplies its own settings. Its tempo can change how a part sounds even when the part ID is unchanged.
