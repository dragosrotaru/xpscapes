---
name: save-work
description: Save the change of a person and send it to the owner for approval, as a commit and a pull request. Use when a person says "save this", "send it for approval", "share it", "publish it", "I am done", or when they stop work for the day.
---

# Save work

A save has two parts: a commit on a branch, and a pull request to the owner. Do not show the commands. Never push to `main`, and never merge.

## 1. Look at what changed

Run `git status --short` and `git diff`.

- **Nothing changed:** say so, and stop.
- **The branch is `main`:** make a branch first (skill `start-work`, step 2). The changes come with you.
- **A file that the person did not mean to change:** leave it out of the save, and say so.
- **A secret** (a password, a key, a file named `.env`): never save it. Tell the person.

## 2. Run the checks

Run the checks of each part that changed: the table "Checks" in [AGENTS.md](../../../AGENTS.md).

- A format fault in `site/`: `pnpm format` corrects it.
- Correct each fault before the save. If you cannot, do not hide it: save, and write the fault in the pull request and in your message to the person.
- A change to the brand bible: the Markdown file and `index.html` must say the same words.

## 3. Save

```bash
git add <the files of this change>
git commit -m "<one plain sentence: what changed, for a reader who was not here>"
git push -u origin HEAD
```

## 4. Send it to the owner

Look for a pull request of this branch: `gh pr view`.

- **None:** make one with `gh pr create`. The title is one plain sentence. The text has two short parts, "Why" and "What", in plain words. A picture helps for a change that a person can see.
- **One is open:** the push already added the change to it. Add one line to its text if the change is a new subject.

## 5. Tell the person

Say these things, in plain words:

- The change is saved.
- It waits for the approval of the owner. It is not public yet.
- The link to the pull request.
- For a change to the site: the preview address from Vercel (skill `show-me`), so that they can send it to a friend.
- They can continue to work. The next save goes to the same place.

If the person asks you to make it public now: you cannot. Only the owner merges.
