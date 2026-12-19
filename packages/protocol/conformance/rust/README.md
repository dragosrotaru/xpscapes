# Check XP Scapes files with Rust

This is a second implementation for compatibility tests. It reads the same public examples as the TypeScript tests and checks the bytes, IDs and decisions independently. It uses only the Rust standard library. You can build and run XP Scapes without installing Rust.

## Run the checks

Use a Rust toolchain with Cargo. From the root of this repository, run the full test suite.

```sh
cargo test --manifest-path packages/protocol/conformance/rust/Cargo.toml --locked --offline
```

For a short report, run the example reader. The final argument is the path to a repository with the example files. Use this checkout for a consistent set of rules.

```sh
cargo run --manifest-path packages/protocol/conformance/rust/Cargo.toml --locked --offline --release -- .
```

Both commands work offline. They use the checked-in files and write build output to Cargo's target directory. They need no account, private key, live node or running app.

## What it checks

| Example file                                                            | What must agree                                                                                                                   |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| [Pal expressions](../../../scape-core/test-vectors/conformance-v1.json) | The reader accepts or rejects each expression and prints the same canonical form.                                                 |
| [Pal corpus](../../../scape-core/test-vectors/pal-corpus-v1.json)       | The reader handles expressions from existing Scapes.                                                                              |
| [Package records](../../../scape-core/conformance/closure/vectors.json) | File roles, package bytes, IDs and relationships between packages agree.                                                          |
| [Release policies](../../test-vectors/release-policy-v1.json)           | Policy and release bytes, IDs, rejection reasons, missing evidence and the effect of saved releases agree.                        |
| [Signed releases](../../test-vectors/release-signed-v1.json)            | The same evidence must give the same decision, policy, change ID, reason and warnings in the same order.                          |
| [Retained releases](../../test-vectors/kept-chain-v1.json)              | A signed key history and later release proofs determine which releases survive the removal of a signing device.                   |
| [Signature examples](../../test-vectors/sshsig-v1.json)                 | The reader checks the supported SSH signatures and the expected result for an unsupported signature.                              |
| [Ownership changes](../../test-vectors/policy-rotation-v1.json)         | Key histories, decisions and changes lead to the expected ownership path or conflict, including with the inputs in reverse order. |
| [Publication rules](../../test-vectors/scope-v1.json)                   | Project roles, folder names, checkpoints, deadlines and the format of permission records agree.                                   |
| [Source trees](../../test-vectors/tree1-v1.json)                        | File names, modes, links, record bytes and IDs agree. Each rejected tree or Git archive gives the expected reason.                |

A [source tree](../../../../docs/packages/protocol/tree1.md) lists the files of a Git commit. The archive reader works in memory. It never unpacks a file or follows a link. It checks the archive against the public examples. It cannot tell you who signed a release.

The reader uses [shared Unicode data](../../data/unicode-16.0.0.json) to compare file names. It has its own table for Unicode normalization. To rebuild that table, use Python 3.14 with Unicode 16.0.0 and run `python3.14 -I packages/protocol/conformance/rust/tools/normalization.py` from the repository root. The checks use the saved table and need no Python installation.

For example, two releases can name the same policy version and follow different approvals. The reader checks the actual change ID and the first release it covers. The policy examples supply no owner approval. Even when the history fits, those examples must stop before granting approval. The signed examples exercise verification separately.

## What changes when publishing permissions change

A project can keep the same owners and change who signs its list of publishing permissions. The policy calls those people `headSigners`. This group has its own list of people and its own minimum number of signatures. An owner cannot be in both groups in one policy. Changing either the list or the minimum changes the policy ID. A policy without this field keeps its original ID.

A change of owners must include `carryDelegations`. Each entry names a project, a branch and the last permission record the owners want to keep. An empty list keeps none. The reader checks the list and the owners’ approval of the change. A record ID alone cannot tell you whether someone can publish today.

The bootstrap file contains the first signed entry in each key history. Within each entry, list each signature once, in ascending order of its UTF-8 bytes. The reader rejects repeated signatures and signatures in the wrong order. A head file can list signatures in any order.

Two histories can use the same project, branch and version number. The first policy ID identifies which history an approval belongs to. The reader accepts at most 256 input records. It counts only changes and decisions for the selected history toward the limit of 64.

## What the permission records mean

Suppose Jane maintains a tool. The root owners give her team permission to publish releases of `software:example` on `main`. That permission is a **grant**. It names one project and branch. A **revoke** ends a grant. The first grant has no predecessor. Its `previous` field is `null`. Each later grant or revoke names the record it follows. Two records that claim the same position under the same owners have the same slot ID. This lets the reader detect competing decisions even when the two records have different IDs.

A **head** lists the latest permission records that its signers know about. The **bootstrap** file supplies the first policy you trust and the signed first entry in each owner's and head signer's key history. Compare the policy ID with a copy from a source you trust before using it.

The examples check each record's fields and IDs, the order of entries and the signatures on the initial key histories. A valid record format alone cannot establish that Jane's team has permission to publish a particular release. That decision also requires the approved history, current permissions and release signatures.

## What a reader saves

A checkpoint identifies the last release a reader accepted. It has four fields. The release ID and sequence number identify the release. The `rotation` field names the ownership change that set its policy. The `segment` field names the grant that covers it. Use an explicit `null` for each field that does not apply. A missing field makes the checkpoint invalid.

The reader compares the old and new checkpoints before replacing one. A lower release number cannot replace a higher one. Two different records with the same number conflict. Within one grant, a release under the first policy cannot replace a release accepted under a later policy. The same rule applies to ordinary releases. A reader cannot switch between ordinary releases and releases under a grant by saving a checkpoint.

The examples also check when a registry stops directing a search. The earliest applicable end time wins. It can come from the registry, the selected server or the approval to use the registry. At that instant the reader must stop. These examples check the time calculation. They do not establish who approved the list.

## How the reader checks signature text

A change of owners includes the signatures of the people who join. The change ID covers those exact bytes. Even an extra line break would change the ID. Before accepting the record, the reader checks the line breaks, the base64 text and the fields of the signature. It never rewrites a signature it receives.

The signature examples include files that must fail the format check. The reader checks the reason for each refusal. For an accepted format it still has to verify the signature against the message, the intended purpose and the expected public key.

## How the reader checks devices

When Jane adds a phone, her recovery key and the phone both sign the same change to her key history. Removing a lost phone needs only the recovery signature. If she adds that phone back later, it must sign the new change. Recovery keys and device keys stay separate throughout the history.

A key history can hold up to 128 entries. Each signature can use up to 32,768 UTF-16 code units. Each entry can hold up to 65,536 bytes, 16 different device keys, 16 commitments to possible next recovery keys and 16 signatures. Listing the same device twice invalidates the entry. The recovery signature uses one of the 16 places, so one change can add at most 15 devices.

A release names each signer once. First the reader checks that each eligible signer supplied every required kind of signature. It then finds device keys that signed for more than one of those people. It sets those keys aside and checks which people still meet all the requirements. An extra signature can reveal a shared key even when its owner did not need that kind of signature. A second, independent key can still count. New owners joining a policy follow the same rule.

If a named owner’s key history is missing, the reader can still check signatures against the public keys supplied with the release. Those signatures never add an approval. If a device also signed for that owner, the reader sets it aside until the missing history arrives. It reports confirmed sharing only when it can check both histories.

The reader accepts one encoding for each key. Device and recovery key lines cannot include comments. The reader rejects Ed25519 points of small order, including in hybrid keys. P-256 hardware keys must use uncompressed points. Hybrid keys must use `ssh-mldsa44-ed25519`. A different spelling of the same key could otherwise count twice.

The ownership examples include key histories that must fail. The checker compares the exact reason in each example, so an unrelated error cannot pass a refusal test.

The reader checks key use. Two different keys can belong to the same person or live on the same physical device.

## Limits

Use this code only to test compatibility with the public examples. The apps use the shared TypeScript protocol. This test implementation has no production security review. For hybrid signatures it can check the Ed25519 part only. It reports the post-quantum check as unsupported. If a bootstrap needs a hybrid signature to establish a key history, this reader cannot accept that bootstrap. Passing these tests gives no assurance about other inputs or a particular live Scape.

The Rust reader compares a release with a saved checkpoint in the ownership history. A signed archive checkpoint is a different record. Only the [TypeScript reader](../../src/modules/release/_domain/checkpoint.ts) checks its author and witnesses.

When a test fails, compare the named example with [the ownership rules](../../../../docs/packages/protocol/policy-change.md) and the TypeScript tests. Preserve the failing case while investigating. An intended format change needs a matching example and an independent check of its expected result.
