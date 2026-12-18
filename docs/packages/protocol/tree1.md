# The source tree of a release: tree1

A release names a commit and the digest of the tree of that commit: the field `sourceTree`, `tree1:` and 64 hex digits. The owners sign the digest with the release. This page is the contract for each program that computes or checks the digest: a second implementation, the node, the companion app and the site. It gives the record, the rules of the paths, the fold key and its data file, the Git reader, the copy form, the tar form, the contract of each program, and the test vectors. The guide for a person is [Make a release](../../tooling/cli.md#make-a-release).

The code is the reference:

- [`tree.ts`](../../../packages/protocol/src/modules/release/_domain/tree.ts) (`@xpscapes/protocol/tree`): `treeId`, `encodeTree`, `treeListingFault`, `treeFaultText`, `sortListing`, `foldKey`, `showPath`, `attributesFault`, `TreeFault`, `TREE_ID` and `TREE_LIMITS`. It is pure: it imports nothing from Node, it reads no file, and it hashes with WebCrypto. So a page and a single-file bundle run it.
- [`unicode-16.ts`](../../../packages/protocol/src/modules/release/_constants/unicode-16.ts): the constants of the data file. A tool writes it. Do not edit it.
- [`tree-git.ts`](../../../packages/protocol/src/modules/release/_services/tree-git.ts) (`@xpscapes/protocol/tree-git`, Node only): `readWorkTree`, `readBareRepository`, `runGit` and `GitReadFault`.
- [`tree-folder.ts`](../../../packages/protocol/src/modules/release/_services/tree-folder.ts) (`@xpscapes/protocol/tree-folder`, Node only): `readCopy` and `CopyReadFault`.

Use these functions. Do not write a second reader of the rules in a program of this repository. A second implementation in another language reads the [test vectors](#test-vectors-and-the-second-reader).

## The record

The record is canonical csexp1 (`encodeCanonical`), not `encodeRecord`:

```text
(tree1 (:entries (E1 E2 ...)) (:v 1))
```

In bytes, a list is `(`, its items and `)`, with no space. An atom is the decimal length of its tag and payload, `:`, a tag of one byte and the payload. The tags: `s` for the symbol `tree1`, `k` for the keys `entries` and `v`, `t` for the path and the kind, `b` for the SHA-256, and `i` for an integer. The payload of an integer is 8 bytes, two's complement, big-endian, so each integer atom is `9:i` and 8 bytes. So the record starts with `(6:stree1(8:kentries(` and ends with `))(2:kv9:i` and the 8 bytes of 1, then `))`.

1. Each entry `Ei` is a list of four atoms: the path, the kind, the SHA-256 and the size. The path is the full path, with `/` between the parts and no `/` at its start. The kind is `f` (mode `100644`), `x` (mode `100755`) or `l` (mode `120000`; the bytes of the blob are the target of the link). The SHA-256 is a bytes atom of the 32 raw bytes of the digest of the blob. The size is the length of the blob, an integer atom.
2. The record holds no folder, no Git object ID and no mode text. So a SHA-1 repository and a SHA-256 repository with the same files give one ID.
3. The path atom holds exactly the path bytes that Git, the folder or the archive gave. The code decodes the bytes only with `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`. The default decoder drops a U+FEFF at the start.
4. The entries are in strictly ascending order of the bytes of their paths. This is the depth-first order of a Git tree. `treeId` never sorts: an entry that is not after the entry before it is the fault `order` (F15). The copy form and the tar form call `sortListing` first.
5. The ID is `tree1:` and the hex SHA-256 of the UTF-8 bytes of `xpscapes:tree1`, one byte `0x00` and the record (`domainSha256('xpscapes:tree1', record)`). Only the ID is published, never the record.
6. The size of the record is `41 + Σ (55 + L + digits(L + 1))`, where `L` is the number of bytes of a path. The code checks the limit of the record (F7) with this sum before it encodes.

An example: the tree `README.md` = `hi\n` (mode 100644), `link` → `README.md` (mode 120000), `run.sh` = `#!/bin/sh\n` (mode 100755) and `same.txt` = `README.md` (mode 100644). Its record has 293 bytes and starts with `(6:stree1(8:kentries((10:tREADME.md2:tf33:b`. Its ID is `tree1:bd5c5012d0f1fd9228b4f2ee328a1bb60e537defc0197cbd2175ca47046c3d38`. The first `valid` case of the test vectors holds the record in hex.

### Limits

`TREE_LIMITS` holds each number. A reader checks each limit while it reads the listing, before it reads one byte of a blob.

| Limit | Value | Text when it is passed |
| --- | --- | --- |
| `entries` | 100,000 | F1. Each entry of each Git tree object counts: files, links, submodules and folders. In a tar, each file, link and folder record counts. In a listing, its items and its distinct folders count. |
| `pathBytes` | 1,024 | F4. A folder counts before the walk goes into it. |
| `partBytes` | 255 | F14c. The longest name on APFS and ext4. |
| `blobBytes` | 1 GiB (2^30) | F5. |
| `allBlobBytes` | 4 GiB (2^32) | F6. The sum of the sizes of all blobs. |
| `recordBytes` | 16 MiB | F7. The size of the record by the sum above. |
| `attributesBytes` | 64 KiB | One `.gitattributes` file of a copy or an archive. |
| `paxBytes` | 8 KiB | The body of one pax header of an archive. |
| `tarBytes` | 5 GiB (5,368,709,120) | T20. The size of an archive. |

## The rules of the paths

`treeListingFault(listing)` takes the items `{ path, mode, size }` in walk order and gives the first fault `{ code, text }` or null. `mode` is the raw mode of a Git tree entry as text. `size` is null when the reader does not know it yet. An item with mode `40000` is a folder, and its content comes right after it. `treeId` runs the same checks on its entries (a folder there is the fault `mode`).

The checks run in phases, in this order. In a phase, the items come in listing order, and the checks of one item come in the order of the table.

1. Phase 0: the runtime, an empty listing, the number of items.
2. Phase 1, item by item: the mode, the length of the path, the size, the sum of the sizes, the size of the record, an empty folder.
3. Phase 2: the rules of each path. From this phase on, the checks read only the files and links of a listing: the folder items gave their content in phase 1, and the path of each file holds its folders.
4. Phase 3: the order of the paths.
5. Phase 4: collisions of fold keys, and the number of files and folders together.

A Git reader also finds three faults that a listing does not show: F17 for an empty tree object, F14e for a bad name in a tree object, and F18 for a link with a NUL byte. `treeFaultText(code, path, other)` gives their texts.

In each text, `<p>` and `<q>` are paths through `showPath`, and `<m>` is the raw mode through `showPath`. Each text is exact.

| # | Phase | Code | Refused when | Text |
| --- | --- | --- | --- | --- |
| F0 | 0 | `unicode` | `'\u{16D67}\u{16D67}'.normalize('NFC')` is not `'\u{16D68}'` | This program knows a Unicode version older than 16.0, so it cannot check the paths of a tree. |
| F17 | 0 | `empty-folder` | the listing is empty | The tree of the commit is empty. A release must hold files. |
| F1 | 0, 4 | `entries` | more than 100,000 entries | The tree has more than 100000 entries (files and folders). |
| F2 | 1 | `submodule` | the mode is `160000` | The path <p> is a submodule. A release cannot hold a submodule. |
| F3 | 1 | `mode` | the mode is not exactly `100644`, `100755`, `120000` or (in a listing) `40000` | The path <p> has the Git mode <m>. A release holds only the modes 100644, 100755 and 120000. |
| F4 | 1 | `path-long` | a path is longer than 1,024 bytes | The path <p> is longer than 1024 bytes. |
| F5 | 1 | `file-big` | a size is larger than 2^30 | The file <p> is larger than 1 GiB. |
| F6 | 1 | `files-big` | the sum of the sizes is larger than 2^32 | The files of the tree are larger than 4 GiB together. |
| F7 | 1 | `record-big` | the size of the record is larger than 16 MiB | The record of the tree is larger than 16 MiB. |
| F17 | 1 | `empty-folder` | a folder with no entry, at any depth | The folder <p> is empty in Git. A checkout cannot hold an empty folder. Remove it in Git, commit, and sign again. |
| F18 | 1 | `link-nul` | the target of a link holds a byte `0x00` (Git and tar readers only) | The link <p> holds a NUL byte in its target. No disk can hold this link. |
| F14e | 1 | `tree-name` | a name in a Git tree object is empty or holds `/` (Git reader only) | A Git tree in <p> holds a name that is empty or holds "/". Git does not make such a tree. |
| F8 | 2 | `utf8` | the fatal decoder refuses the bytes (overlong forms and surrogates too) | The path <p> is not UTF-8. |
| F9 | 2 | `absolute` | the first byte is `/` | The path <p> starts with "/". |
| F10 | 2 | `control` | a code point U+0000 to U+001F or U+007F to U+009F | The path <p> holds a control character. |
| F11 | 2 | `backslash` | a byte `0x5C` | The path <p> holds a backslash. |
| F12 | 2 | `unassigned` | a code point that is not in `assigned` of the data file | The path <p> holds a code point that Unicode 16.0 does not assign. |
| F13 | 2 | `nfc` | the path is not equal to its NFC | The path <p> is not in the Unicode form NFC. |
| F14a | 2 | `empty-part` | an empty part (`a//b`, `a/`) | The path <p> has an empty part. |
| F14b | 2 | `dot-part` | a part is `.` or `..` | The path <p> has a part "." or "..". |
| F14c | 2 | `part-long` | a part is longer than 255 bytes | The path <p> has a part longer than 255 bytes. |
| F14d | 2 | `git-name` | a part is a Git name (below) | The path <p> has a part that a disk can read as .git or .gitmodules. |
| F19 | 2 | `windows-name` | a Windows name (below) | The path <p> has a part that Windows cannot hold: one of < > : " \| ? *, a dot or space at its end, or a device name such as CON or COM1. |
| F15 | 3 | `order` | a path is not strictly after the path before it, by bytes | The tree lists <p> after <q>. A Git tree lists each path once, in the order of its bytes. |
| F16 | 4 | `collision` | two paths or folders have one fold key | The paths <p> and <q> are one path on a disk that ignores case, the Unicode form or some invisible characters. |

### How a path is shown

`showPath(bytes)` gives the text of a path for a person:

- Valid UTF-8 shows as text. Each code point of this set shows as `\u{X}`, where `X` is upper-case hex with no leading zero: U+0000 to U+001F, U+007F to U+009F, `\` (U+005C), U+2028, U+2029, and each code point of `defaultIgnorable` of the data file (unassigned code points too).
- Invalid UTF-8 is split into maximal subparts, as a WHATWG decoder splits it. Each byte of an invalid subpart shows as `\xHH`, upper-case hex. So the bytes `E2 82 E2 82 AC` show as `\xE2\x82€`.

Each path or name that a person sees goes through `showPath`.

### A Git name (F14d)

Take the fold key of the part up to its first `:` (an NTFS stream name), and remove the dots and spaces at its end. The part is refused when the result is `.git` or `.gitmodules`, or matches `^(git|gitmod|gi7eba)~[0-9]+$` (8.3 short names). So `.GIT`, `.git.`, `.git `, `.git::$INDEX_ALLOCATION`, `git~1`, `GITMOD~1` and `.g<X>it` for each code point X that HFS+ ignores are refused. `.gıt` (with U+0131) is refused too, because the fold key maps `ı` to `i`.

The code points that HFS+ ignores are exactly these 16: U+200C to U+200F, U+202A to U+202E, U+206A to U+206F and U+FEFF. `ab` alone, `a‌b` (with U+200C) alone and `\u{FEFF}a` alone are allowed. `ab` with `a‌b` in one tree is F16. Other invisible code points (U+00AD, U+2060, U+200B) do not fold, and `showPath` escapes them.

### A Windows name (F19)

A part is refused when it holds one of `<` `>` `:` `"` `|` `?` `*`, or when it ends in `.` or a space. For the device test, take the fold key of the part up to its first `.` and remove each space (U+0020) at its end. The part is refused when the result is `con`, `prn`, `aux`, `nul`, `conin$` or `conout$`, or `com` or `lpt` followed by exactly one of `1` to `9`, `¹` (U+00B9), `²` (U+00B2) or `³` (U+00B3). Windows and the Git check for Windows refuse these names at a checkout. So `CON`, `con.txt`, `CON .txt`, `nul  .tar.gz`, `CONOUT$.log`, `COM¹`, `Lpt1` and `com9.a.b` are refused, and `com0`, `lpt0`, `conx`, `conin`, `con x.txt`, `com⁴`, `com10`, `conin$x` and `$con` are allowed. No checkout on Windows was tested.

## The fold key

`foldKey(path)` gives the key under which a disk that ignores case, the Unicode form and some invisible characters stores a name:

1. NFD.
2. Remove each code point of `hfsIgnorable` (the 16 code points above).
3. Replace each code point by the targets of its `ntfs` row or its `fold` row. A target is not folded again.
4. For each code point in `georgian.ranges` of the output (Nuskhuri U+2D00 to U+2D25, U+2D27, U+2D2D), add `georgian.delta` (-7216). This gives Mkhedruli. HFS+ merges Asomtavruli with Mkhedruli by a table of its own.
5. NFC.

The `fold` rows are the full case folding of Unicode 16.0.0: the lines of `CaseFolding.txt` with status C or F, never S or T. The `ntfs` rows are folds that NTFS makes and `CaseFolding.txt` does not. There is one row: the dotless i U+0131 to `i` U+0069. The data file keeps it apart from `fold`, so that `fold` stays equal to the official file. So:

| Tree | Answer |
| --- | --- |
| `i` and `ı` | F16 |
| `I` and `ı` | F16 |
| `i` and `İ` | valid |
| `I` and `İ` | valid |
| `i` + U+0307 and `İ` | F16 |
| `Strasse.ts` and `Straße.ts` | F16 |
| `Ⴀ.txt` and `ა.txt` (U+10A0, U+10D0) | F16 |

A disk merges more names than `toLowerCase` does. Do not use `toLowerCase`, another case folding, a sort by UTF-16 units or another `showPath`: the vectors find each of these.

### The collision check (phase 4)

The paths are sorted, so the entries of one folder are next to each other. Each folder and each file is one node. A node is found by the node of its folder and the fold key of its name. Two paths meet when the fold keys of all their parts are equal: no fold key holds `/`. Each path adds, in order, the folders that the path before it does not have, then its own node. A new node whose place is taken already is F16: another path with the same key came before, or the same path as a file and as a folder. Before it adds its nodes, each path adds the number of its new folders and one to a count, and a count over 100,000 is F1. `<q>` is the path that came first, and a folder shows with `/` at its end. So a file `a` beside `a/b` is F16 too. The work is linear in the bytes of the listing.

## The data file

[`unicode-16.0.0.json`](../../../packages/protocol/data/unicode-16.0.0.json) is the one frozen source of the Unicode data. A second implementer needs nothing else. Its key `about` says what each value means. The keys:

| Key | Content |
| --- | --- |
| `version` | `1` |
| `about` | The meaning of each key, in words. |
| `unicode` | `16.0.0` |
| `made` | The tool, the versions of Node, its Unicode data and ICU, the version of Python and its Unicode, and the counts. |
| `assigned` | The ranges of the code points that Unicode 16.0 assigns. Private use is in it. Surrogates and the 66 noncharacters are not. |
| `defaultIgnorable` | The ranges of Default_Ignorable_Code_Point, unassigned code points too. Only `showPath` uses it. |
| `hfsIgnorable` | The 16 code points that HFS+ ignores. |
| `georgian` | `{ ranges, delta }` of step 4 of the fold key. |
| `fold` | `[code point, status, targets separated by spaces]`, for example `["00DF", "F", "0073 0073"]`, in ascending numeric order. |
| `ntfs` | `[code point, target]`: `[["0131", "0069"]]`. |

A range is `[lo, hi]`: inclusive decimal code points, ascending and disjoint. `hfsIgnorable`, `fold` and `ntfs` give code points as 4 to 6 upper-case hex digits. No code point has two rows.

`UNICODE_DATA_SHA256` is the SHA-256 of `JSON.stringify({unicode, assigned, defaultIgnorable, hfsIgnorable, georgian, fold, ntfs})`, in that key order, with no space. Today it is `6217dddc7f72454f172944d42e38fab50d00bc8b114ea60bf06b38de47ab79df`. The test vectors name this value in `unicodeData`.

### Make the data again

The tool [`unicode-tables.ts`](../../../apps/player/tools/unicode-tables.ts) makes the data file and, from it, the constants. It uses no network. No Unicode file is downloaded or committed. Node gives the assigned code points and Default_Ignorable_Code_Point. Python gives the case folding with `str.casefold()` through [`unicode-casefold.py`](../../../apps/player/tools/unicode-casefold.py). Run from the root:

```sh
node apps/player/tools/unicode-tables.ts write [python]
node apps/player/tools/unicode-tables.ts test [python]
```

1. `write` makes the data file and `unicode-16.ts`, then formats both with oxfmt. It prints the versions, the counts and the hash.
2. `test` makes the data again in memory and compares it with the file. It prints `equal` or each key that differs.
3. `[python]` is the Python program. The default is `python3`.

The tool checks the regular expression data of Node itself, not the label `process.versions.unicode`. Another version gives `This Node has the Unicode data of another version than 16.0. Run the tool with Node 24.13.0.` A Python with Unicode older than 16.0.0 is refused. A Python with a later Unicode is accepted: the folding of a code point of Unicode 16.0 does not change in a later version (the stability policy of Unicode, an assumption). Python 3.14.8 (Unicode 16.0.0) and Python 3.15.2 (Unicode 17.0.0) gave the same data.

The tests in Vitest ([`unicode-16.test.ts`](../../../packages/protocol/src/modules/release/_constants/unicode-16.test.ts)) need no Python. A Node with newer Unicode data runs the checks of a subset there.

### The check against official files

The owner can compare the data file with official files of Unicode 16.0.0. The tool never downloads them: a person gives them.

1. Get `CaseFolding.txt` and `DerivedAge.txt` of Unicode 16.0.0, and if you want `DerivedCoreProperties.txt`.
2. Run from the root:

   ```sh
   node apps/player/tools/unicode-tables.ts check <CaseFolding.txt> <DerivedAge.txt> [<DerivedCoreProperties.txt>]
   ```

3. The tool prints the SHA-256 of each file. Write these lines into the table below.
4. The first line of each file must be `# <Name>-16.0.0.txt`. Else the tool stops with `This is <line>, not the file of Unicode 16.0.0.`
5. The tool compares the C and F lines of `CaseFolding.txt` with `fold`, `DerivedAge.txt` with `assigned`, and `DerivedCoreProperties.txt` with `defaultIgnorable`. It ends with `equal`, or with the first difference and exit code 1. The `ntfs` row is not in `CaseFolding.txt`, so the check does not read it.

| File | SHA-256 | Result |
| --- | --- | --- |
| none yet | | |

## The Git reader

The Git reader computes the digest from the Git objects of a commit. It runs the `git` of the person on a folder that any program can write, so it trusts no object that Git gives: it computes the Git hash of the commit, of each tree and of each blob, and refuses an object whose hash is not its ID. It never uses `git ls-tree`, never fetches an object and never reads the files of the folder.

- `readWorkTree(root, rev, options?)` reads a clone with a work folder. `xpscapes sign`, `sign --proof`, `doctor` and `verify --source` use it. `rev` is `HEAD` or a full commit ID.
- `readBareRepository(gitDir, commitId, options?)` reads a bare repository. It is for the node and for the publisher of the companion app. It gives the same answer for the same objects.
- The options: `algorithm` (`sha1` or `sha256`, the object format that the repository must use), `idleMs` (default 30,000) and `totalMs` (default 600,000).

Each Git call gets an environment of its own. Nothing else of the environment of the caller reaches Git:

| Variable | Value |
| --- | --- |
| `PATH` | The `PATH` of the person. |
| `HOME` | A new empty temporary folder. |
| `LC_ALL` | `C` |
| `GIT_CONFIG_NOSYSTEM`, `GIT_ATTR_NOSYSTEM`, `GIT_NO_LAZY_FETCH`, `GIT_NO_REPLACE_OBJECTS` | `1` |
| `GIT_CONFIG_GLOBAL` | `/dev/null` |
| `GIT_OPTIONAL_LOCKS`, `GIT_TERMINAL_PROMPT` | `0` |
| `GIT_CEILING_DIRECTORIES` | The parent of the realpath of the folder. |

Each Git command after G0 starts with `--no-pager --no-replace-objects --no-lazy-fetch --no-optional-locks -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.sshCommand=false -c protocol.allow=never -c log.showSignature=false -C <folder>`. The reader never sets `safe.directory`. A Git call that is silent for 30 seconds while the reader waits gets SIGKILL, and the whole read stops after 10 minutes.

The commands, in this order:

| # | Command | Check |
| --- | --- | --- |
| G0 | `git version` | 2.44 or later (the first Git with `--no-lazy-fetch`). It runs with the environment above, but without the options and without `-C`: an older Git does not know `--no-lazy-fetch`, and `git version` reads no repository. |
| G1 | `rev-parse --show-toplevel` | The realpath of the answer is the realpath of the folder. |
| G1b | `rev-parse --is-bare-repository --absolute-git-dir` (bare only) | `true`, and the realpath of the answer is the realpath of the folder. |
| G2 | `rev-parse --show-object-format` | `sha1` or `sha256`, and the `algorithm` of the options when it is given. |
| G3 | `rev-parse --verify --end-of-options <rev>^{commit}` | A full ID, equal to the ID that was asked. |
| G4 | `cat-file --batch` (one process) | The commit and each tree, depth-first, each hashed by the reader. |
| G4b | `cat-file --batch-check` | The type and the size of each distinct blob, before one byte of a blob. |
| G5 | `cat-file --batch` | Each distinct blob, hashed as a stream into SHA-256 and the Git hash. |
| G6 | `ls-files --stage -z` (`sign` and `doctor` only) | The index, for the dirty check of `sign`. |

A refusal that is not a fault of the paths is a `GitReadFault` with a `code` and a `detail`:

| Code | When | `sign` | `verify --source` |
| --- | --- | --- | --- |
| `git-old` | Git is older than 2.44 | S10 | V19 |
| `not-top` | G1 fails or names another folder | S1 | V3 (V16 when Git finds no repository) |
| `not-bare` | G1b: not a bare repository, or another folder | not used | not used |
| `object-format` | G2 is not `sha1` or `sha256`, or not the `algorithm` | S2 | V5 |
| `no-commit` | G3 fails | the text of a repository with no commit | V6 |
| `missing` | Git does not have an object, or it is damaged: Git stops on the damaged object and names its ID | S4 | V7 |
| `changed` | the hash of an object is not its ID, a wrong type, bad tree bytes, a tree or commit over 16 MiB | S5 | V8 |
| `dubious` | Git does not trust the folder (another user owns it) | S7 | V4 |
| `failed` | another fault of Git | S8 | V16 |
| `signal` | Git ended on a signal | S8 | V16 |
| `timeout` | the time limit (`idle` or `total`) | S9 | V18 |

The walk parses each tree object whole before it walks into any entry of the tree. In each tree object, each entry must come after the entry before it in the order of Git: compare the name bytes, where the name of a folder (mode `40000`) counts with `/` at its end and any other name with nothing more. So a file `a` comes before a folder `a`, and two entries with one name and one kind are never in order. An entry that does not come after the entry before it is F15, raised by the walker when it parses the tree, with the path of this entry as `<p>` and the path of the entry before as `<q>` (the path of a folder has `/` at its end). The reason: a tree object that lists one folder name twice is an error for `git fsck`, but `git ls-tree -r`, `git archive` and a checkout join the two folders. Their file paths are in order, so phase 3 does not see it. A program that reads a tree into a map by name shows only one of the folders, so a reviewer can see fewer files than the owners sign.

A raw mode longer than 6 bytes is F3 when its tree is parsed, before the entries of that tree that come before it. The text shows the mode cut to its first 6 bytes and `...`, so the text stays short for a tree object of 16 MiB.

The texts of S1 to S10 and V1 to V19 are in [the guide of the tool](../../tooling/cli.md#the-source-tree-of-a-release).

## The copy form

`readCopy(dir)` computes the digest of a plain folder that holds a copy of a commit. It never starts Git. This is the command that makes the copy, in a clone with no file `.git/info/attributes`, into an empty folder on an APFS or ext4 disk:

```sh
git -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null archive --end-of-options <commit> | tar -x -C <dir>
```

The settings of the archiver change a copy: `core.autocrlf=true` gives CRLF line endings, and `export-ignore` in `.git/info/attributes` leaves out a file. The options of the command turn off these settings.

1. The reader reads each folder as a stream, with the names as raw bytes, and sorts the names by bytes. It never follows a link.
2. A link gives the kind `l`, and its bytes are the target from `readlink`.
3. A file opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. It must be the file of the `lstat` (the same device, inode and size), the bytes read must equal its size, and a second `fstat` after the read must give the same size, modification time and change time. The kind is `x` when the owner has the executable bit, else `f`.
4. Before any hash, each `.gitattributes` goes to `attributesFault`. A link named `.gitattributes` is refused with `attributes through a link`, because `git archive` reads its target as attribute lines.
5. The reader checks F1 and F4 to F7 while it walks. Then `sortListing` and `treeId`.

Each file counts, also `.DS_Store` and `._x`. An extra file gives another digest. A FIFO, a socket or a device is refused (`CopyReadFault` `special`). An empty folder is refused (`empty-folder`); an empty top folder is F17. A file that changes while it is read is refused (`unstable`). A setting of `.gitattributes` is refused (`attributes`).

`attributesFault(bytes)` gives the first setting of a `.gitattributes` file under which `git archive` or a checkout changes or leaves out the bytes of a file, or null:

1. A file over 64 KiB gives `a file over 64 KiB`.
2. Git skips a UTF-8 BOM (the bytes `EF BB BF`) at the start of the file, so the check skips it too. Lines split on LF. A line ends at its first NUL byte, because Git keeps a line as a C string: `*.md export-ignore` and a NUL sets `export-ignore`. The check still reads the lines after a NUL: Git does not read them from a blob, but it reads them from a file in the work folder (`git add`, `git check-attr`). A line whose first byte after blanks is `#` is a comment.
3. Tokens split on runs of space, TAB and CR, as Git splits them. So `*.txt<CR>eol=crlf` sets `eol`.
4. A line that starts (after blanks) with `"` has a quoted pattern when Git can read it in the C style: up to the closing quote, with only the escapes `\a \b \f \n \r \t \v \\ \"` and `\` with three octal digits whose first is 0 to 3. The attributes then start right after the closing quote, with no blank needed: `"*.txt"eol=crlf` sets `eol`, and `"a eol=crlf"` sets nothing. Another escape (for example `\4` or `\x`) or no closing quote makes Git split the line on blanks as on any other line: `"*.txt eol=crlf` has the pattern `"*.txt` and sets `eol`.
5. On any other line, the first token is the pattern, and it is not checked.
6. For each token after the pattern, take the name after a `-` or `!` and before a `=`. The names `filter`, `export-subst`, `export-ignore`, `text`, `eol`, `crlf`, `ident` and `working-tree-encoding` are refused, also in an `[attr]` macro line. The answer is the name, for example `eol` for `eol=crlf`.

## The tar form

A page has no Git. It can check the digest against an uncompressed tar archive that `git archive` made. This section is the contract of the reader of such an archive. The site and the offline checker follow these rules. The second reader of the vectors, [`independent.ts`](../../../packages/protocol/conformance/tree1/independent.ts), reads the tar form by these rules.

### What Git writes

These facts come from Git 2.56.1 and Apple Git 2.54.0 on macOS, which gave the same bytes. They do not come from the source of Git.

- Each header is POSIX ustar (`ustar\0` `00`). The numbers are zero-padded octal and a NUL. The entries come in the order of the Git tree.
- An archive of a commit starts with one global header (type `g`, `pax_global_header`) with one record `comment=<commit ID>`. A commit time after 8589934591 (the year 2242) adds `mtime=9999999999`. An archive of a tree has no global header.
- A file has type `0` and the mode `0666` (or `0777` for `100755`) without the bits of `tar.umask`. A link has type `2`, mode `0777`, size 0, and the target in the link name. A folder has type `5`, a `/` at its end, size 0, and comes before its content. A submodule is a folder record with nothing under it.
- A path of up to 100 bytes is in `name`. A longer path is split at a `/` into `prefix` (at most 155 bytes) and `name` (at most 100 bytes). Else an `x` header `<hex>.paxheader` holds `path=`, and the entry has the name `<hex>.data` and an empty prefix. A target over 100 bytes is `linkpath=` in the `x` header, and the link name is `see <hex>.paxheader`. A file of 8 GiB or more gets `size=` in an `x` header.
- The data is padded with zeros to 512 bytes. The end is two zero blocks, then zeros up to a multiple of 10,240 bytes.

`git archive` changes bytes under `.gitattributes` and under the settings of the archiver (`core.autocrlf`, `.git/info/attributes`, `--worktree-attributes`). `--prefix=src/` puts each path under `src/`. A pathspec writes a part of the tree. A tarball of GitHub is gzip with a prefix. Each of these gives another digest or a refusal.

### The mapping

Each step in order. The first refusal stops the read.

1. The file is one uncompressed file. The first bytes `1F 8B` give T1. A length that is not a multiple of 512 gives T2. A file larger than 5 GiB gives T20, before the read. T20 uses the size that the page knows before it reads.
2. Read blocks of 512 bytes in order. A zero block ends the entries: the next block must be zero too (else T3; missing: T5), and each byte after them must be zero (T4). An archive that ends inside a header or inside data, or before two zero blocks, gives T5.
3. Each header: bytes 257 to 264 are `ustar\0` `00` (T6). The checksum is the sum of the 512 bytes, with bytes 148 to 155 counted as spaces (T7). A number (mode, size, checksum) has optional leading spaces, then octal digits up to the first NUL or space or the end of the field. No digit, another byte, or a first byte of `0x80` or more (base-256) gives T8. The reader reads the checksum number first (T8), then compares it (T7), then reads the mode and the size (T8). uid, gid, uname, gname, mtime and dev are not read.
4. Type `g`: only as the first header, and once (T9). The body is at most 8 KiB (T11), with records by the rules of step 5 (T12). It holds exactly one record `comment` with 40 or 64 lower-case hex digits, and at most one `mtime` of decimal digits, which is never read. Any other key gives T9, also `path`. An empty body gives T9. The comment is information only: it never chooses the commit and never changes a result.
5. Type `x`: the body is at most 8 KiB (T11). Each record is `<len> <key>=<value>` and LF. `len` is decimal with no leading zero and counts the whole record. The value is the raw bytes up to the last byte before the LF (T12). A body of zero length is allowed and changes nothing. The keys: `path` and `linkpath`, each at most once; `size` with a decimal value larger than 2^30 gives F5 for the entry of the next header. Any other key, a second `path`, `linkpath` or `size`, or another `size` value gives T10. The header applies to the next header only, which must be of type `0`, `2` or `5` (T13). With `path`, that header must hold the name `<40 or 64 hex>.data` and an empty prefix. With `linkpath`, it must be of type `2` with the link name `see <40 or 64 hex>.paxheader` (T14).
6. The path is the pax `path`. Else it is `prefix` (up to its first NUL), `/` and `name` (up to its first NUL) when the prefix is not empty. Else it is `name`. Nothing is stripped: an archive made with `--prefix=` gives other paths, so another digest.
7. Type `0`: an entry with mode `100755` when `mode & 0o111` is not 0, else `100644`. The digest and the length come from the `size` data bytes, as a stream. Type `2`: the size must be 0 (T15); mode `120000`; the bytes are the pax `linkpath` (a byte `0x00` in it gives F18), else the link name up to its first NUL. Type `5`: the size must be 0 (T15); the path without its `/` is a folder record, not an entry. Each other type gives T16: `1` (hard link), `3` and `4` (devices), `6` (FIFO), `7`, `L` and `K` (GNU long names), `S` (sparse), NUL and others.
8. The limits, checked for each member while the archive is read, in this order: entries and folder records together more than 100,000 (F1); a path longer than 1,024 bytes (F4); a `size` larger than 2^30, before its data (F5); the sum of the sizes (F6); the size of the record (F7).
9. After the end: `sortListing`. Two entries with one path give T18. Each folder record `f` must be a proper prefix of the path of one entry at least (T17). This refuses a submodule and an empty folder. A folder with no record is allowed. To find this, search for the first entry that is not before `f/` (a binary search), and check that it starts with `f/`. Then each entry whose last part is `.gitattributes`, in the order of the paths: a link gives T19 with `attributes through a link`; a file over 64 KiB gives T19 with `a file over 64 KiB`; else `attributesFault`, which gives T19 with its answer. Then `treeId`: F8 to F16 and F19, with their texts. An empty listing is F17.

An unsorted archive gives the same digest. A file `a` beside `a/b` gives F16.

The test vectors pin these details: a member with a path over 1,024 bytes and a pax `size` of 8 GiB gives F4 (`tar-limits-path-before-size`), and a pax `size` of 8 GiB gives F5, not F6 (`tar-pax-size-8g`); numbers that end at a space or at a NUL with bytes after it (`tar-numbers-end`); two `.gitattributes` files that the archive holds out of path order (`tar-attributes-path-order`); an `x` header with an empty body (`tar-pax-empty`); a `g` header with an empty body (`tar-global-empty`); and T20 from the length alone (`tar-big`). The order F1 before F4, and F6 before F7, has no case: such an archive is larger than the file of the vectors can hold.

### The refusals of the tar form

The page shows `This archive cannot be checked: <text>`.

| # | Code | Text |
| --- | --- | --- |
| T1 | `tar-compressed` | The file is compressed. Uncompress it (gunzip), or make it with the command below. |
| T2 | `tar-length` | The length of the file is not a multiple of 512 bytes. The file is cut, or it is not a tar archive. |
| T3 | `tar-zero` | The archive holds a block of zero bytes before more entries. git archive does not write this. |
| T4 | `tar-after-end` | The archive holds bytes that are not zero after its end. git archive does not write this. |
| T5 | `tar-cut` | The archive ends before its end mark. The file is cut. Download it or make it again. |
| T6 | `tar-magic` | A header is not in the POSIX ustar form. git archive does not write this. |
| T7 | `tar-checksum` | A header has a wrong checksum. The archive is damaged. |
| T8 | `tar-number` | A header holds a number that is not plain octal. git archive does not write this. |
| T9 | `pax-global` | The global pax header is not the first header, comes twice, or does not hold one commit ID and nothing else. |
| T10 | `pax-key` | A pax header sets "<key>". The page reads only the keys that git archive writes: path and linkpath, each once. |
| T11 | `pax-big` | A pax header is larger than 8 KiB. The page cannot check this archive. Check a Git clone with xpscapes verify --source. |
| T12 | `pax-record` | A pax header holds a record that is not "<length> <key>=<value>". |
| T13 | `pax-alone` | A pax header is not followed by a file, a link or a folder. |
| T14 | `pax-name` | A pax header gives <p>, and the header after it holds another name. git archive does not write this. |
| T15 | `tar-size` | The link or folder <p> has a size. git archive does not write this. |
| T16 | `tar-type` | <p> is <a hard link, a device, a FIFO, a GNU long name, a sparse file, an entry of type 'c'>. git archive writes only files, links and folders. |
| T17 | `tar-folder` | The archive holds the folder <p> with nothing under it. A Git tree has no empty folder, and Git writes a submodule so. A release cannot hold a submodule. |
| T18 | `tar-twice` | The archive holds <p> twice. |
| T19 | `tar-attributes` | <p> sets <attr>. git archive changes or leaves out files under this setting, so an archive cannot show the signed bytes. Check a Git clone with xpscapes verify --source. |
| T20 | `tar-big` | The archive is larger than 5 GiB. The files of a release are at most 4 GiB together. |

Where the rules do not decide, the second reader chooses so, and a reader of the tar form must give the same answers. The [README of the second reader](../../../packages/protocol/conformance/tree1/README.md) lists each choice:

- T14 with a pax `linkpath` shows the `linkpath` as `<p>`.
- T15 shows the path of a folder with its `/`.
- T16 shows a type that it does not name as `an entry of type 'c'`. A byte that is not visible ASCII shows as `\u{X}`, so NUL is `\u{0}`. The type `K` is a GNU long name.

## The contract of each program

### Who computes the digest from Git

- `xpscapes sign` always writes `sourceTree`. It computes the digest from exactly the commit that the release names.
- `xpscapes sign --proof` (the approval of a co-owner) computes it again from the commit in the clone of the co-owner, and refuses another digest or no digest.
- `xpscapes verify --source <dir>` computes it on request, from a clone or a copy.
- The node must compute it when it accepts a release, after it finds that the commit is in the branch. It holds the objects, so it calls `readBareRepository(bareDir, commit.id, { algorithm })`. It must refuse a release with no `sourceTree`, a fault of the paths, or another digest: `The release names the source tree <want>, and commit <id> gives <got>.` It never fetches an object to compute the digest. The publisher of the companion app does the same when it holds a bare repository.

The node computes and verifies `sourceTree` for every accepted release.

### The companion app

The companion app holds no Git objects and never computes the digest. It labels `sourceTree` `Source tree (named by the owners, not checked here)`. No client calls the acceptance of a node a check: the node signs no statement about it.

### The site

The site shows the commit and `sourceTree` of a verified release with the label `Source tree (named by the owners, not checked here)`. It may check `sourceTree` against an uncompressed archive that the visitor selects:

1. The reader of the site follows [the mapping](#the-mapping) exactly, on `File.stream()`. Per entry it keeps only the path bytes, the mode, the size and the 32 bytes of the digest. It keeps one pax body of at most 8 KiB and one `.gitattributes` of at most 64 KiB. It hashes with a pure incremental SHA-256 (WebCrypto has no stream), tested equal to WebCrypto, then calls `treeId`. F0 runs first, so an old browser gets its text. The page shows the progress and a stop button. No network request carries the archive.
2. A match: `The archive gives <tree1>. It is the source tree that the owners signed for commit <id>.` With a global comment: `The archive says that it comes from commit <c>.` When `<c>` is not `<id>`, it adds `This is not the commit of the release; only the files count.`
3. A mismatch never says only that the source is wrong: `The archive gives <got>, and the release names <want> for commit <id>. This does not show that the source of the release is wrong: an archive can differ from its commit for reasons that it cannot show (line endings or attributes on the computer that made it, a tar.umask that removes the executable bit, --prefix, a part of the tree, a changed file). Check the commit itself: in a Git clone that holds commit <id>, run xpscapes verify <package> --proof <proof> --source <clone>. To make an archive that this page can check, run in a clone with no .git/info/attributes: git -c core.autocrlf=false -c core.eol=lf -c core.attributesFile=/dev/null -c tar.umask=022 archive --format=tar -o source.tar --end-of-options <id>`. When each path starts with one folder `<d>/`, it adds `Every path in the archive starts with <d>/. Make the archive with no --prefix (a GitHub tarball has one).`
4. A refusal: `This archive cannot be checked: <text>`, with the text of T1 to T20 or of an F code. For an F code it adds `A release cannot hold this path, so this archive is not the signed tree.` For F14b on a path that starts with `./` it adds `Each path starts with ./, as tar -cf x.tar . writes it. Make the archive with git archive.`
5. A result is for display only. It stores no checkpoint and installs nothing.

Only after a match (step 2), the page compares the package with the archive. It calls `packageAgainstSource(rows, entries)` of `@xpscapes/scape-core/package` with `unpack().rows` and the entries of its tar reader (the path bytes, the mode, the size and the SHA-256 of each entry). It shows the result apart from the first answer, with the words of the `Package` lines of `xpscapes verify --source` (see [Check the source with `verify --source`](../../tooling/cli.md#check-the-source-with-verify---source)). The result never changes the first answer. For a package that is not a Scape the function gives `null`, and the page shows no result.

`openRelease` of scape-core passes no expected `sourceTree`. A later client that fetches the source of a release (a clone, an update of the tool, a mirror) computes the digest with the Git reader and refuses another digest.

The site and the companion app show `sourceTree` with the label `Source tree (named by the owners, not checked here)`, and the site compares an uncompressed tar archive against it offline.

## Test vectors and the second reader

[`tree1-v1.json`](../../../packages/protocol/test-vectors/tree1-v1.json) holds the test vectors. It has three groups:

- `valid`: a tree, its ID and its record in hex.
- `refused`: a tree or a listing, and the code and the text of the first fault.
- `tar`: an archive (`{length, base64}`: the bytes up to the last block that is not zero, then zeros up to `length`), and its ID and number of entries or the refusal. For an archive that `git archive` made, `objects` is the answer of the Git objects of its commit.

An entry is `{p, m, b}` (the path and the blob in hex, and the Git mode) or `{p, m, s, h}` (the size and the hex SHA-256 of a blob that is not in the file). `many: {count, pad}` gives `count` entries: path `i` is the decimal `i` with zeros in front to `pad` digits, mode `100644`, an empty blob. The form `tree` gives the entries of `treeId`. The form `listing` gives the items of `treeListingFault` in walk order. Each collision case has `keys`: the hex of the UTF-8 of the fold key of each colliding path or folder. `unicodeData` is `UNICODE_DATA_SHA256`.

Each case has `needs`. `normalize`: a path holds a byte of `0x80` or more, so the reader needs NFC and NFD of Unicode 16.0 or later. `fold`: a reader that folds only A to Z gives another answer. A reader that lacks a part reports each case that needs it as skipped, by name. It never reports such a case as passed.

The vectors do not hold F0 (it depends on the runtime) or F14e (a listing or an archive cannot show it). The tests of the Git reader cover F14e.

Make the file again with its tool, never by hand. Run from the root with Node 24 and a Git that has `git archive --mtime`:

```sh
node apps/player/tools/tree1-vectors.ts
node apps/player/tools/tree1-vectors.ts test
```

1. The first command makes each case, checks it with `tree.ts` and with the second reader, writes the file and formats it with oxfmt. It makes the Git archives with `git archive` in temporary repositories with fixed dates, and takes the ID of each from the Git objects. It checks its own writer of archives against `git archive` byte for byte before it writes the refused archives with it.
2. `test` makes the file again in memory and compares it with the file. A second run gives the same bytes: it prints `equal`.

Once this file is on `main`, a case in it never changes, and a new case goes at the end of its list. A change of the rules that gives a case of the file another answer is a new file, `tree1-v2.json`.

The second reader [`independent.ts`](../../../packages/protocol/conformance/tree1/independent.ts) imports nothing from `tree.ts` or its constants. It has its own UTF-8 decoder, csexp1 writer, byte sort, fold key and `showPath` from the data file, and its own tar reader. It hashes with `node:crypto`. [`tree-vectors.test.ts`](../../../packages/protocol/src/modules/release/_domain/tree-vectors.test.ts) checks each case with `tree.ts` and with the second reader. See [its README](../../../packages/protocol/conformance/tree1/README.md).

## What is not tested

- Windows: a checkout of a tree that passes F19, NTFS, Git for Windows. The merge of `ı` and `i` on NTFS comes from memory.
- exFAT, ext4 with case folding, and macOS SMB.
- Git 2.39 and Git 2.44 to 2.53.
- A forged object inside a pack, and a real second user for `safe.directory`.
- The official Unicode files against the data file (see [the check](#the-check-against-official-files)).
- A browser: its NFC, and a reader of the tar form on an archive of 4 GiB.
