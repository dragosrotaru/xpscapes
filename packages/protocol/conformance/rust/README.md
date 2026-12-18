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
| [Retained releases](../../test-vectors/kept-chain-v1.json)              | A signed key history and later release proofs determine which releases survive the removal of a signing device.                   |
| [Signature examples](../../test-vectors/sshsig-v1.json)                 | The reader checks the supported SSH signatures and the expected result for an unsupported signature.                              |
| [Ownership changes](../../test-vectors/policy-rotation-v1.json)         | Key histories, decisions and changes lead to the expected ownership path or conflict, including with the inputs in reverse order. |
| [Source trees](../../test-vectors/tree1-v1.json)                        | File names, modes, links, record bytes and IDs agree. Each rejected tree or Git archive gives the expected reason.                |

A [source tree](../../../../docs/packages/protocol/tree1.md) lists the files of a Git commit. The archive reader works in memory. It never unpacks a file or follows a link. It checks the archive against the public examples. It cannot tell you who signed a release.

The reader uses [shared Unicode data](../../data/unicode-16.0.0.json) to compare file names. It has its own table for Unicode normalization. To rebuild that table, use Python 3.14 with Unicode 16.0.0 and run `python3.14 -I packages/protocol/conformance/rust/tools/normalization.py` from the repository root. The checks use the saved table and need no Python installation.

For example, two releases can name the same policy version and follow different approvals. The reader checks the actual change ID and the first release it covers. The policy examples supply no owner approval. Even when the history fits, those examples must stop before granting approval. The signed examples exercise verification separately.

## Limits

Use this code only to test compatibility with the public examples. The apps use the shared TypeScript protocol. This test implementation has no production security review. For hybrid signatures it can check the Ed25519 part only. It reports the post-quantum check as unsupported. Passing these tests gives no assurance about other inputs or a particular live Scape.

When a test fails, compare the named example with [the ownership rules](../../../../docs/packages/protocol/policy-change.md) and the TypeScript tests. Preserve the failing case while investigating. An intended format change needs a matching example and an independent check of its expected result.
