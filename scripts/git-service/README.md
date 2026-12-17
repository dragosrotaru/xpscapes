# Local Git recovery drills

Run `pnpm git-service:test` with Git, Node and OpenSSH. From the project root on macOS or Linux, use the following command to include the locally stored Horse Dream branch.

```sh
XPS_DRILL_REPO="$PWD" pnpm git-service:test
```

The drills generate temporary keys. They use local files and servers on 127.0.0.1. Git reads the source branch and sends a copy to a temporary local server. The hybrid signing check runs only when OpenSSH lists `ssh-mldsa44-ed25519@openssh.com`.

## What the operator supplies

- `createRepository(root, name, {owners, signers, mirrors})` creates a bare repository. Use a new directory. The operator names one or more SSH principals for each full branch reference in `owners` and their public keys in `signers`. Each update needs a signed push. The hook requires a good signature, a known signer, the Git nonce status `OK` and permission for each updated reference. [Git checks the configured time window](https://git-scm.com/docs/git-config#Documentation/git-config.txt-receivecertNonceSlop) before it reports that status.
- `mirrors` is an optional list of local directories. After a successful push the server copies the Git history to each directory and rebuilds its index. The hook uses Node and the installed location of `service.mjs`. A failed copy reports a warning. It does not undo an accepted push. Check the heads before recovery. Run `mirror(primary, target)` to retry a copy, with the full bare repository paths.
- `serve(root)` runs the local Git endpoint. `serveStatic(folder)` reads the index and Git objects of the mirror. Each function returns a URL and a stop function.

## Limits

Keep the directories private. A Git mirror carries repository history, including earlier versions of deleted files. Use a reviewed [package selection](../../harness/docs/viewer.md) to share a work. A push updates a branch. The [release check](../../harness/docs/viewer.md#check-owner-approval) verifies what the owners approved.

The recovery drill uses independent directories on one computer. It starts a new server with a replacement public key that the operator supplies. It does not recover a lost secret key, prove physical custody or test a remote host.
