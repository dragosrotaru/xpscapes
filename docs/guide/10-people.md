---
id: people
order: 10
label: Identity and keys
title: How does Ben know a key belongs to Jane?
---

# How does Ben know a key belongs to Jane?

Two people can use the name Jane. Ben wants to know which one sent him Iris. He and Jane compare a long string of characters called a **person ID**.

Jane has a pair of keys. She keeps the private key secret and uses it to sign records. She shares the public key so Ben can check those signatures. A **key log** lists her public keys and records each change to them.

1. Jane shows Ben her full person ID in person or on a call where he recognizes her.
2. Ben opens Jane’s public `keylog.json` on the [Identity page](/identity). His browser checks the signatures and calculates an ID from the first record.
3. Ben compares the entire ID with the one Jane gave him. If they differ, he stops and contacts Jane. If they match, he saves that ID with her name.

:::compare
**Think of checking an [SSH key fingerprint](https://man.openbsd.org/ssh-keygen).** You compare a short representation of a key with a value you got another way. Here the ID identifies the first record in Jane’s key log. Jane can replace a device and keep her ID.
:::

### Did the key history change?

Jane replaces a lost device and sends Ben an updated public key log. Ben opens his saved copy on the [Identity page](/identity#check) and selects Jane’s file as the second copy. The browser checks both sets of signatures. It then compares the signed entries in order, like checking whether a Git branch can fast-forward.

If the second copy extends the first, it includes every entry Ben saved. An older copy can omit the removal of a lost key. Two copies can also share an ID and disagree about a later entry. In that case, Ben keeps his copy and asks Jane to confirm the ID of the last entry through a separate channel. The site leaves both files unchanged.

### Set up your own signing key

Skip this step if you only want to play or edit a Scape. For signing, install the [client](#local). Run `xpscapes doctor` and `xpscapes init --help` to check what your computer supports.

By default, the client uses a physical security key that supports FIDO2. When you create its key in OpenSSH, include `-O verify-required` and `-O application=ssh:xpscapes`. The first option requires you to verify your identity on the device. The second identifies XP Scapes. OpenSSH creates a local file called a **key handle**. The client uses this file to ask the device to sign.

Use a separate recovery key to authorize future changes to your keys. Keep its private part offline. For [post-quantum signatures](#security), include the optional hybrid key when you create the ID. Replace both paths below. Give the client only the **public** part of the recovery key.

```bash title="Terminal / create your identity once"
xpscapes init --key ./device-handle --recovery ./recovery.pub
```

Run `xpscapes init --show` to see your ID. The automated tests simulate a security key. We have yet to test the full setup with a physical key. Never enter a PIN or upload a private key on this website. The [Identity page](/identity) can also check a log signed with an Ed25519 software key. The client accepts this type of device key with `--software`. A program can use it without a touch or a PIN.

<details>
<summary>What happens if Jane loses her device?</summary>

Each original device signs the first record. The program writes the record in a fixed format and hashes it with a label for the record type. The resulting ID starts with `keylog1:`.

The first record includes a SHA-384 hash of a future public key. To replace a device, Jane can reveal that key and sign a new record with its private key. The verifier checks the hash, the signature and the link to the previous record. This change is called **key rotation**.

Jane signs a change with her recovery key. Each device she adds or adds back signs the same record. A removal alone needs no device signature. A recovery key can never double as a device key.

Ben needs the updated log to learn that Jane removed a device. Suppose Jane keeps release 5. She also keeps release 3 if the proofs show that release 5 follows release 4 and release 4 follows release 3. A different release 3 on another path gets no approval from this decision.

To check release 3 in Explorer, open **Later Scape proofs** and select the proofs for releases 4 and 5 together. The order does not matter. If you need a later release to confirm an earlier one, keep the `*.proof.json` files together in one folder. Run `xpscapes verify` with the proof for the earlier release. The client reads the other proofs in that folder.

Jane runs `xpscapes rotate --help`. She uses `--with` for the current recovery key. She lists **every device she wants to keep** and gives the public key for the next recovery with `--recovery`. She must choose a key she has never used as a device key. Her person ID stays the same.

A device she leaves out loses its authority. Jane can keep approvals from a release folder with `--keep-proofs`, or name a release by ID with `--keep`. If she wants to reject all approvals by the removed device, she uses `--keep-nothing`. She adds `--dry-run` to preview the change before she signs. Once she signs, she shares the new public log with Ben and the nodes that host her work.

</details>

<details>
<summary>Where the client and companion keep their records</summary>

By default both programs use `~/.xpscapes`. The `identity` folder holds the public log in `keylog.json` and the local settings in `config.json`. The settings tell the programs where to find your signing key. Share only the public log when someone needs to check a signature.

If you change the data folder with `XPSCAPES_HOME`, use the same value for both programs. [Check that both show your ID](/tools#companion) before you sign.

</details>
