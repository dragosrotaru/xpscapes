# tree1 vectors

[tree1-v1.json](../../test-vectors/tree1-v1.json) holds the test vectors of `tree1`, the digest of the source tree of a release. [tree.ts](../../src/modules/release/_domain/tree.ts) computes it. The Vitest test [tree-vectors.test.ts](../../src/modules/release/_domain/tree-vectors.test.ts) checks each case with tree.ts and with the second reader [independent.ts](independent.ts).

To make the file again, run `node apps/player/tools/tree1-vectors.ts` from the project root with Node 24 and a Git that has `git archive --mtime`. The tool formats the file with oxfmt. `node apps/player/tools/tree1-vectors.ts test` makes the file again in memory and compares it with the file: a second run gives the same bytes. The tool needs no network.

## The cases

- `valid`: a tree and its ID, with the record in hex.
- `refused`: a tree or a listing, and the code and text of the first fault.
- `tar`: an archive of the tar form, and its ID or the refusal. `objects` is the answer of the Git objects of an archive that git archive made. An archive can give another ID than its commit (`tar-umask0111`, `tar-prefix`, `tar-link-nul`).

An entry is `{p, m, b}` (the path and the blob in hex, and the Git mode) or `{p, m, s, h}` (the size and the hex SHA-256 of a blob that is not in the file). `many: {count, pad}` gives `count` entries: path i is the decimal i with zeros in front to `pad` digits, mode `100644`, an empty blob. The form `tree` gives the entries of `treeId`. The form `listing` gives the items of `treeListingFault` in walk order; an item of mode `40000` is a folder. A tar case gives the bytes up to the last block that is not zero, and the length of the file: the bytes after them are zero.

Each collision case has `keys`: the hex of the UTF-8 of the fold key of each colliding path or folder.

## What a reader needs

`unicodeData` is the SHA-256 of the data keys of [unicode-16.0.0.json](../../data/unicode-16.0.0.json). A reader builds its fold key, its `showPath` and its check of assigned code points from that file.

Each case has `needs`. `normalize`: a path holds a byte of 0x80 or more, so the reader needs NFC and NFD of Unicode 16.0 or later. `fold`: a reader that folds only A to Z gives another answer. A reader that lacks a part reports each case that needs it as skipped, by name. It never reports such a case as passed. `checkVectors(file, { lacks: ['fold'] })` shows this.

The vectors do not hold F0 (the Unicode version of the runtime) or F14e (a Git tree object with an empty name or a name with `/`). A listing cannot show them. The tests of the Git reader cover F14e.

## The second reader

[independent.ts](independent.ts) imports nothing from tree.ts or from its constants. It has its own UTF-8 decoder (the decoder of the WHATWG Encoding standard), its own `csexp1` writer of the record, its own byte sort, its own fold key and `showPath` from the data file, and its own tar reader of the tar form ([tree1.md, 'The mapping'](../../../../docs/packages/protocol/tree1.md#the-mapping)). It hashes with `node:crypto`. NFC and NFD come from the runtime. It gives the code and the text of each refusal.

The test also gives the listing of each archive that reaches step 9 of the mapping to tree.ts. The tar reader of the page is in the site. Its tests must read the `tar` cases of this file.

Where the rules of [tree1.md](../../../../docs/packages/protocol/tree1.md) do not decide, the second reader makes the same choice as tree.ts and writes it in a comment:

- A folder item of a listing is empty when the item after it is not under it.
- In the tar form, the limits of step 8 come in the order of the table of the rules of the paths: F1, F4, F5, F6, F7.
- T16 shows a type that it does not name as `an entry of type 'c'`. A byte that is not visible ASCII shows as `\u{X}`, so NUL is `\u{0}`. The type `K` is a GNU long name.
- T14 with a pax `linkpath` shows the `linkpath` as `<p>`.
- T15 shows the path of a folder with its `/`.
- A second `path`, `linkpath` or `size` key in a pax header is T10.

Once this file is on `main`, a case in it never changes, and a new case goes at the end of its list. A change of the rules that gives a case of the file another answer is a new file, `tree1-v2.json`.
