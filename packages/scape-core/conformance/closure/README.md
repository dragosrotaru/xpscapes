# Closure ID vectors

Run `node packages/scape-core/conformance/closure/check.ts` from the project root with Node 24.
It reads [vectors.json](vectors.json) and needs no network. The Vitest test in [closure.test.ts](../../src/modules/package/_domain/closure.test.ts) reads the same file.

A closure ID names a borrowed part: an entry or a media file, and what it needs to do the same thing in another Scape. [closure.ts](../../src/modules/package/_domain/closure.ts) computes it in two versions.

- `closure1:` is the SHA-256 of the JSON text of `closureText` in [resolve.ts](../../src/modules/scape/_domain/resolve.ts).
- `closure2:` is the SHA-256 of the UTF-8 text `xpscapes:closure2`, one zero byte and the `csexp1` record `closure`. This is the construction of `stmt1:` and `keylog1:`.

## What the ID covers

Both versions hold the version of the rules, the language, the versions of the operations that the part uses, the form of each entry, the form of each context entry (null when it is not here), the SHA-256 of each media file and the numbers of the music that the part reads.
A form is the printed entry with no comments and no layout.

`closure2:` also holds the name of the selected entry or file (the root) and the extension of each media file in lower case, with no dot.
So the same bytes as `x.wav` and as `x.mp3` give one `closure1:` and two `closure2:` IDs. Two entries that read each other give one `closure1:` and two `closure2:` IDs.

A part with an entry or a context entry that does not read has no `closure2:` ID. In `closure1:` the form of such a text is `text:` and the text, and a word can print as the same form: an empty entry and the entry `text:` share one `closure1:` ID. Version 2 refuses the part, so it has no such pair.

## What the ID leaves out

Comments, layout, the case of an extension, the extension of an entry file (`a.PAL` is the entry `a`), the file paths and the entries that the part does not read.
A text goes in as it is: there is no Unicode normalization. Two spellings of one number can print as one form, as `1.0` and `1`.

## A second verifier

Each vector gives the files of a package, the entry, the two IDs and the `closure2:` bytes in hex. A verifier in another language must give the same bytes and the same IDs. The `relations` list states which pairs of vectors have equal IDs.

[independent.ts](independent.ts) is such a verifier for the bytes. It has its own `csexp1` reader and writer and it hashes with `node:crypto`: it shares no code with the encoder. For each vector it checks that the bytes are one canonical record, that the ID is the hash of the tag, a zero byte and these bytes, that the root is the entry, and that each file has the extension and the SHA-256 of the file in the input. It does not compute the form of an entry again: the proof for the forms is that `closure1:` gives the same IDs as the code before version 2.
Never change a vector after a writer uses `closure2:`. A change of the rules is a new version of the ID.
