---
id: overview
order: 1
label: What is XP Scapes?
title: What is XP Scapes?
---

# What is XP Scapes?

:::lead
A **Scape** can be anything you want it to be. It can be a story, an experience or a living piece of software that changes as you use it.
:::

XP stands for experience. XP Scapes is a medium for sharing ideas, stories, music, art, writing and code. You decide what to make and how it works.

We’re building a new foundation for the internet. People can keep a copy of a work, see how it works and make their own versions. Anyone in the audience can become an author.

<!-- island:Journey -->

You can [try Iris](#language) or [write a page](#writing) in this browser. You need no account. To work with files on your computer, [install the creator tools](#local).

<details>
<summary>Build a Scape from a blank package</summary>

Open [Explorer ↗](/explore){external}. Choose **New Scape**. You can start with a page of text. To try the language, choose **Pal expressions**, give your work a title and select **Create in this tab**.

Add these three entries in order. Enter each name without a file extension. Paste its expression in the box below it. Select **Review expression**, then **Keep change**. Open **Add an expression** for the next one.

```pal title="control/glow"
0.35
```

```pal title="picture"
(stack (rings :glow control/glow))
```

```pal title="band/melody"
(pluck :notes (0 . 4 . 7 . 2 .) :level control/glow)
```

Select `control/glow`. The list under **Used by** now includes the melody and the picture. Change the value to `0.55`. Select **Review change**, then **Preview copy**. Start playback at a low volume. The number controls both the brightness of the rings and the level of the instrument.

Close the preview and choose **Keep change**. To come back later, open **Save on this device**. Name this version and choose **Save version**. Open **Saved drafts** in the same browser to find it. If you change the files and save again, both versions stay available.

Try changing `control/glow` from `0.55` to `0.75`. Keep the edit and save another version. In **Saved drafts**, open **Compare two saved drafts**. Choose the first version under **Before** and the next under **After**. Select **Compare files**. Only `content/control/glow.pal` changed. The two values use the same number of bytes, but the file contents changed, so the packages have different IDs.

Anyone who uses this browser profile can read those drafts. Clearing site data removes them. Use **Download draft** to keep a portable backup. Creating a Git branch and publishing a release are separate steps.

</details>
