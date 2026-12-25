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
| [Signature suites](../../test-vectors/suites-v1.json)                   | Both readers classify the same keys, apply the same device rules and derive the same attestation challenge.                       |
| [SSH signatures](../../test-vectors/sshsig-v1.json)                     | The reader checks software and hardware signatures and both halves of the ML-DSA-44 and Ed25519 signature.                        |
| [Post-quantum signatures](../../test-vectors/sshsig-pq-v1.json)         | The reader checks ML-DSA-65 with Ed25519 and SLH-DSA-SHAKE-192s. It compares encoded sizes and reasons for refusal.               |
| [Browser signatures](../../test-vectors/sshsig-webauthn-v1.json)        | The browser must use an allowed host. The assertion must bind the origin and message and show user presence and verification.     |
| [Hardware enrollment](../../test-vectors/attestation-v1.json)           | The reader checks which device signed the enrollment, how it connects to a trusted issuer, and which evidence to reject.          |
| [Guardian recovery](../../test-vectors/guardian-rotation-v1.json)       | Both readers must agree on who can replace lost keys, which approvals count and how much history to keep when copies disagree.    |
| [Ownership changes](../../test-vectors/policy-rotation-v1.json)         | Key histories, decisions and changes lead to the expected ownership path or conflict, including with the inputs in reverse order. |
| [Publication rules](../../test-vectors/scope-v1.json)                   | Project roles, folder names, checkpoints, deadlines and the format of permission records agree.                                   |
| [Signed permissions](../../test-vectors/scope-walk-v1.json)             | Both readers accept the same releases, keep the same proofs and ask for the same missing records.                                 |
| [Source trees](../../test-vectors/tree1-v1.json)                        | File names, modes, links, record bytes and IDs agree. Each rejected tree or Git archive gives the expected reason.                |

A [source tree](../../../../docs/packages/protocol/tree1.md) lists the files of a Git commit. The archive reader works in memory. It never unpacks a file or follows a link. It checks the archive against the public examples. It cannot tell you who signed a release.

The reader uses [shared Unicode data](../../data/unicode-16.0.0.json) to compare file names. It has its own table for Unicode normalization. To rebuild that table, use Python 3.14 with Unicode 16.0.0 and run `python3.14 -I packages/protocol/conformance/rust/tools/normalization.py` from the repository root. The checks use the saved table and need no Python installation.

For example, two releases can name the same policy version and follow different approvals. The reader checks the actual change ID and the first release it covers. The policy examples supply no owner approval. Even when the history fits, those examples must stop before granting approval. The signed examples exercise verification separately.

## What changes when publishing permissions change

A project can keep the same owners and change who signs its list of publishing permissions. The policy calls those people `headSigners`. This group has its own list of people and its own minimum number of signatures. An owner cannot be in both groups in one policy. Changing either the list or the minimum changes the policy ID. A policy without this field keeps its original ID.

A change of owners must include `carryDelegations`. Each entry names a project, a branch and the last permission record the owners want to keep. An empty list keeps none. The reader checks the list and the owners’ approval of the change. A record ID alone cannot tell you whether someone can publish today.

The bootstrap file contains the first signed entry in each key history. Within each entry, list each signature once, in ascending order of its UTF-8 bytes. The reader rejects repeated signatures and signatures in the wrong order. A head file can list signatures in any order.

Two histories can use the same project, branch and version number. The first policy ID identifies which history an approval belongs to. The reader accepts at most 256 input records. It counts only changes and decisions for the selected history toward the limit of 64.

## How a reader checks a grant

Suppose Jane maintains a command line tool. The root owners let her publish releases of `software:example` on `main`. That permission is a **grant**. It applies only to that project and branch. Jane can sign a release. She cannot extend her own permission to publish it.

1. Start with the first policy you trust. Follow the changes that its owners approved. At each change, check which grants the new owners kept.
2. Find the grant for this release number. When a grant ends, the owners can name the last release they accept. The reader follows the links between releases to check that this release belongs to the history they kept. Matching numbers alone cannot prove that.
3. For a new release under a current grant, check the signed list of permissions, called a **head**. The root policy specifies who can sign it. Jane’s signature cannot vouch for her own grant. Both the grant and the head must still be valid. The earlier end time is the deadline.
4. Check the release against the signing policy the grant permits. Compare it with the checkpoint you saved. A missing link means the reader needs more evidence. It must not discard your checkpoint to make the release pass.

A head can list several projects. A change to the root can affect all of them. A missing release or grant for another project does not prevent you from checking Jane’s tool.

The examples give the reader a time and a list of key histories. The caller selects up to 1,025 other releases. The reader indexes that many entries from `held` by ID, like Git objects in a local repository. Within that limit, their order does not matter. The `later` records form an ordered path of releases. They show which releases a person chose to keep when removing a signing device. The reader checks these two inputs separately.

### How the reader keeps signed lists

Two files may contain the same list with different signatures. The reader checks each file’s format before combining signatures on identical bytes. It counts each person once. If two people use the same device key to sign the list, that key counts for neither. The reader checks all qualifying lists before applying the storage limit.

A computer can sign a list on a schedule. Its signature covers only the list. The reader checks that the signing device is still on the signer’s key history and that the current root policy names the signer. A signature on a list cannot approve a release, a grant or a change of owners.

When Jane checks one project, she only needs the permissions for that project and branch. A host keeps records for all the projects it serves. For example, a missing registry update can change which lists a host keeps. It cannot displace a notice about Jane’s CLI just because she has no copy of the registry. A test with `"holder": "node"` checks what the host keeps.

The reader groups lists by the people whose signatures counted. It gives priority to lists that point to missing evidence, then to current lists, then to older ones. A list that names an earlier root policy in the same history is already out of date. Missing grants on that list cannot give it priority over the current list. The reader keeps up to two lists per group and 16 in total. The tests reopen each saved list and check that the same people still count.

## What a reader saves

A checkpoint identifies the last release a reader accepted. It has four fields. The release ID and sequence number identify the release. The `rotation` field names the ownership change that set its policy. The `segment` field names the grant that covers it. Use an explicit `null` for each field that does not apply. A missing field makes the checkpoint invalid.

The reader compares the old and new checkpoints before replacing one. A lower release number cannot replace a higher one. Two different records with the same number conflict. Within one grant, a release under the first policy cannot replace a release accepted under a later policy. The same rule applies to ordinary releases. A reader cannot switch between ordinary releases and releases under a grant by saving a checkpoint.

Suppose Jane’s team published releases 0 through 4. A second team published release 5. The owners then ended the second team’s grant and kept none of its releases. If your last saved release is 5, the reader can suggest going back to 4. The suggested checkpoint names Jane’s original grant and the signing policy that covered release 4. The reader does not apply that change for you.

A device that has only part of the ownership history may have no way to check the grant you saved. In that case it asks for the missing records and leaves your checkpoint alone. An older copy of the history cannot tell you that the new owners withdrew a grant.

The examples also check when a registry stops directing a search. The earliest applicable end time wins. It can come from the registry, the selected server or the approval to use the registry. At that instant the reader must stop. These examples check the time calculation. They do not establish who approved the list.

## How the reader checks signature text

A change of owners includes the signatures of the people who join. The change ID covers those exact bytes. Even an extra line break would change the ID. Before accepting the record, the reader checks the line breaks, the base64 text and the fields of the signature. It never rewrites a signature it receives.

The signature examples include files that must fail the format check. The reader checks the reason for each refusal. For an accepted format it still has to verify the signature against the message, the intended purpose and the expected public key.

## How the reader checks devices

Each person keeps a signed list of changes to their keys. A version 2 entry can name recovery keys, trusted people called guardians, or both. When you recover with your own keys, you list them in `reveals`. A guardian recovery uses a separate list of approvals. The ID prefix stays `keylog1:` because the way the reader computes an ID has stayed the same.

Suppose Jane wants two of her three recovery keys to approve any change. She saves a hash of each public key in `next` and sets `nextThreshold` to 2. She can also list the kinds of recovery keys she requires in `nextRequiredSuites`. When Jane adds a phone, she reveals two of the keys she committed to. Both recovery keys and the phone sign the same change. The reader checks the recovery requirements that were already in force before the change.

If Jane loses the phone, her recovery keys can remove it. Nobody can add the removed device key again. If she gets the phone back, she needs a fresh key. A recovery key cannot serve as a device key.

The reader accepts up to 128 entries of 65,536 bytes each. An entry can name 16 devices and 16 commitments to future recovery keys. The first entry needs a signature from each device. A rotation with your own recovery keys can have up to 32 signatures. A guardian recovery can have up to 112. Each revealed recovery key and each new device signs once. The reader counts the length of each signature the same way JavaScript does, in UTF-16 code units. It rejects a signature longer than 32,768 units and a set of signatures longer than 1,048,576 units before decoding an entry.

An entry can use a browser passkey for everyday access. It cannot mix passkeys with hardware keys or use a passkey to recover an account or approve a record. After a person switches to hardware keys, their history cannot go back to passkeys.

A release names each signer once. First the reader checks that each eligible signer supplied every required kind of signature. It then finds device keys that signed for more than one of those people. It sets those keys aside and checks which people still meet all the requirements. An extra signature can reveal a shared key even when its owner did not need that kind of signature. A second, independent key can still count. New owners joining a policy follow the same rule.

If a named owner’s key history is missing, the reader can still check signatures against the public keys supplied with the release. Those signatures never add an approval. If a device also signed for that owner, the reader sets it aside until the missing history arrives. It reports confirmed sharing only when it can check both histories.

The reader accepts one encoding for each key. Device and recovery key lines cannot include comments. The reader rejects Ed25519 points of small order, including in hybrid keys. P-256 hardware keys must use uncompressed points. A different spelling of the same key could otherwise count twice.

When a policy requires hardware attestation, at least one of the owner’s independent signatures must come from a device with verified enrollment. An unknown issuer can leave the reader without enough evidence to decide. The default policy excludes people with guardian recovery anywhere in their history. A policy can explicitly allow that history. Removing the guardian list later does not erase the earlier choice.

The ownership examples include key histories that must fail. The checker compares the exact reason in each example, so an unrelated error cannot pass a refusal test.

The reader checks key use. Two different keys can belong to the same person or live on the same physical device.

## How guardian recovery works

Suppose Jane loses all her devices. Earlier, she chose three people she trusts and required two of them to agree. Those two people can replace **every key in her account**. Jane can use her own recovery keys as another way back in if she also set them up. Without either a working recovery key set or enough guardians, she cannot recover this identity.

A guardian list has 2 to 16 people. The minimum number who must approve is 2. The reader always checks the list in force **before** the recovery. Jane cannot approve her own guardian recovery. A device key alone cannot change the list.

1. Each guardian names a signed entry in their own key history. Think of a Git commit ID that stays the same when a branch moves on. The reader checks the guardian’s keys at that entry. If entries are missing, the reader names all the guardians whose entries it needs, in the order listed in the signed record.
2. A guardian must sign once for each required signature type. If they have a hardware key, they must also use it. A hardware signature that already satisfies one of the required types counts for both checks. A passkey cannot approve a recovery.
3. The reader compares all the signing guardians’ device keys. A key held by two guardians counts for neither. Guardians can still approve with their independent keys. A guardian can hold a key Jane uses or used for a device or for rotation. That key cannot approve Jane’s recovery. The guardian must sign with a different eligible key. The hardware requirement still applies if the excluded key is a hardware key.
4. Each new device separately signs the same entry to prove it holds its key. The two kinds of signatures have different purposes. The reader rejects duplicates and extra signatures. Guardians cannot approve a project record as part of recovery.

To check a recovery, pass the independently verified histories in `VerifyLogOptions.guardian_logs`, indexed by person. Filing a history under the wrong person returns a caller error. If the reader lacks a signature provider, the result is `CannotVerify`. The reader does not fetch histories or use a clock. A host can delay publication, but that delay does not affect offline verification.

### When two copies disagree

If Jane and her guardians publish different changes at the same point, a reader that already accepted one change keeps its copy. A reader that trusted only the earlier entries keeps the common history. A reader seeing both versions for the first time accepts neither. The conflict report names the person and the competing entry IDs.

A freeze has no automatic winner. To leave it, Jane can start a new key history. The project owners must then approve replacing her old identity in their policy.

## Signature checks

A hybrid signature combines Ed25519 with ML-DSA. Both signatures must verify the same message with the suite’s label. The reader also checks SLH-DSA-SHAKE-192s as a separate signature. The implementations follow [FIPS 202](https://doi.org/10.6028/NIST.FIPS.202), [FIPS 204](https://doi.org/10.6028/NIST.FIPS.204) and [FIPS 205](https://doi.org/10.6028/NIST.FIPS.205).

For a browser signature, pass the allowed relying party IDs to `verify_signature_with_rp_ids`. A relying party ID is the site name the authenticator associates with the key. The default list is empty. The reader checks the signed client data in its original byte form. It accepts the project's narrow ASCII host and origin format. It does not implement a general browser URL parser.

### How the reader checks a hardware key

When you enroll a hardware key, the device can sign a statement about the key it created. This is an _attestation_. The reader compares the enrolled key with the one in that statement. It checks the application name and ties the enrollment to the previous entry in the key history. The caller must say whether the device signed the raw challenge or its SHA-256 digest. The reader never retries the other mode.

Use `verify_log_with_options` to supply permitted browser sites and an enrollment policy. The default accepts no browser sites. Without an enrollment policy the reader reports that it cannot check a history containing attestations.

The caller also supplies the root certificates it trusts. The reader checks each signature in the certificate chain and the device signature. It reports three different outcomes for the shared examples.

- **Valid** means the device passed the checks and its certificate chain ends at a trusted root.
- **Unrecognized root** means the available evidence passed the checks, but the reader has no matching trusted issuer. This cannot establish trust.
- **Invalid** means a check failed. A bad signature from a known issuer is invalid even when the issuer name matches.

An unsupported algorithm also prevents approval. The reader handles the narrow OpenSSH enrollment format in these examples. It checks the structure of certificate dates without using today's date to judge an archived enrollment. It has no built-in manufacturer list and makes no network requests.

### Optional NIST examples

The normal tests use the files in this repository. One extra test reads the published [NIST ACVP signature verification samples](https://github.com/usnistgov/ACVP-Server/tree/3adf0837732eab0f801b387692b2db2166687208/gen-val/json-files). From the Rust package directory, download the four public files once.

```sh
revision=3adf0837732eab0f801b387692b2db2166687208
base="https://raw.githubusercontent.com/usnistgov/ACVP-Server/$revision/gen-val/json-files"
mkdir -p target/nist-acvp
for suite in ML-DSA-sigVer-FIPS204 SLH-DSA-sigVer-FIPS205
do
  for file in prompt expectedResults
  do
    curl --fail --location "$base/$suite/$file.json" --output "target/nist-acvp/$suite-$file.json"
  done
done
```

Run the test offline. It checks each file’s SHA-256 digest before reading the examples.

```sh
cargo test --locked --offline --lib nist_acvp_verification -- --ignored
```

The test compares 88 results across ML-DSA-44, ML-DSA-65 and SLH-DSA-SHAKE-192s. These groups cover the pure signature interface and its internal message format. They exclude prehashed messages and caller-supplied ML-DSA message representatives. Passing the examples is a compatibility check. It gives no certification.

## Limits

Use this code only to test compatibility with the public examples. The apps use the shared TypeScript protocol. This test implementation has no production security review. Passing these tests gives no assurance about other inputs or a particular live Scape.

The Rust reader compares a release with a saved checkpoint in the ownership history. A signed archive checkpoint is a different record. Only the [TypeScript reader](../../src/modules/release/_domain/checkpoint.ts) checks its author and witnesses.

When a test fails, compare the named example with [the ownership rules](../../../../docs/packages/protocol/policy-change.md) and the TypeScript tests. Preserve the failing case while investigating. An intended format change needs a matching example and an independent check of its expected result.
