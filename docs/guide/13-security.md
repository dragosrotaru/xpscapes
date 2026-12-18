---
id: security
order: 13
label: Post-quantum security
title: Who can sign a file? Who can read it?
---

# Who can sign a file? Who can read it?

Jane wants everyone to check that she approved Iris. She also wants only Ben to read a draft. She needs two different protections.

Signing
: Jane uses her signing key. Anyone with her public key can check her signature. The signature leaves the contents readable.

Encryption
: Jane selects recipients in the companion app. It encrypts the data on her device. Ben needs his private decryption key to read his copy.

:::compare
**Think of signed and encrypted email.** You can sign a public announcement. You can encrypt a private message. The same distinction applies to a Scape. Signing a release does not encrypt the package or the Git history.
:::

### Open your private vault

In the [companion app](/tools#companion), open **Private Vault**. The first time, enter two different passphrases. One is for daily use. The other is for recovery. Select **Create Encrypted Vault Keystore**. When you restart the companion, the vault is locked. Enter either passphrase and select **Unlock Vault**.

A vault passphrase unlocks the keys that decrypt your files. Your identity recovery key lets you replace a signing device.

<details>
<summary>How does Jane encrypt a note for Ben?</summary>

1. Ben opens **Identity** in the companion. He selects **Copy Public Identity & Vault Card**. He uses his security key to sign a record that links his person ID to his public encryption key. The card includes this record and his public key log.
2. Jane checks the full person ID directly with Ben. A stranger could give her a valid card under Ben’s name. The name on its own cannot tell her who signed it.
3. Under **People & Discovery**, Jane pastes the card and selects **Import Identity & PQ Vault Card**. The companion checks the signature and the link to the encryption key. If the key differs from the one she saved earlier, Jane checks the change with Ben before sharing a note.
4. In **Private Vault**, Jane writes a note, selects Ben and chooses **Encrypt & Save Locally**. She still needs to give him the encrypted data and its envelope.

</details>

### What does post-quantum mean?

A sufficiently powerful quantum computer could break some methods we use today to sign data or share secret keys. Post-quantum algorithms aim to resist that type of attack. XP Scapes can combine a conventional algorithm with a post-quantum algorithm. We call this a **hybrid** method.

Check the settings for the specific release or private file. A hardware key can require a PIN and a touch. That tells you how the device approved a signature. It does not tell you whether the signature uses a post-quantum algorithm.

### What to keep for a private file

1. Keep the encrypted data. Its ID starts with `cipher1:`.
2. Keep the **envelope**. This separate file contains a protected copy of the data key for each recipient. Its ID starts with `env1:`.
3. Protect your private decryption key. You need it to recover the data key from your envelope.

When you set up a vault, the companion creates new keys. It encrypts the private keys and saves them in `vault/keystore.v1.json`. Keep a protected backup of the keys you used for earlier messages. New keys cannot open those messages.

<details>
<summary>Which backup do I need?</summary>

Keep editing in this browser
: In Explorer, **Save on this device** keeps a version in this browser profile. Clearing site data can erase it.

Take a Scape to another computer
: Choose **Download draft** for a `.scape` file. A draft has no owner approval. To check a published release later, keep its original package, its proof and the trust file you checked with the owners. Keep the Git history separately.

Recover the companion app
: A Vault snapshot copies local records such as your identity log, contacts, inbox, release checkpoints and encrypted keys. It leaves out browser drafts, earlier snapshots and keys on a separate signing device. Keep your Vault passphrases separately.

### Make and test a Vault snapshot

1. In the companion, open **Private Vault**. Under **Local Verified Home Backups**, choose **Create Verified Backup**. Select **Verify SHA-256** beside the new copy.
2. The companion compares each file with the list of hashes in `manifest.json`. It checks the format of the encrypted key file if one exists. It does not try your passphrase. Anyone who can replace both the files and the list can make them match.
3. Copy the whole snapshot folder, including `manifest.json` and `home`, to a second, protected device. The backup stays on the original disk until you copy it. Some records, including contacts, are readable without a passphrase.

To test the copy, stop the companion. From the XP Scapes source folder on macOS or Linux, run each command in order. Replace `/media/drive/snapshot` with the path to your copy. Use a new, empty folder outside the project for the restored files. Stop if a check fails.

```bash title="Terminal / check and restore a copy"
node apps/vault/src/tools/backup.ts verify "/media/drive/snapshot"
node apps/vault/src/tools/backup.ts restore "/media/drive/snapshot" "../restored-vault"
XPSCAPES_HOME="$PWD/../restored-vault" node apps/vault/src/server.ts
```

Open the local address printed in the terminal. Under **Private Vault**, unlock the copy and open a private file you recognize. This checks that the keys work. Stop the test app with Ctrl+C. The folder setting applies only to that run. Your original Vault stays in place.

</details>

<details>
<summary>What changes when Jane adds or removes a reader?</summary>

To share the same note with another reader, Jane checks both contacts and selects **Add Checked Contacts (Re-wrap)**. The companion makes a new envelope. The encrypted file keeps its ID.

To remove Ben, Jane checks only the contacts who should keep access and selects **Rekey for Checked Contacts Only**. The companion encrypts the file again with a new key. Jane shares the new file and envelope with the remaining readers. Ben can still read any old copy for which he has the key.

Anyone who knows the IDs can request the encrypted files from the host. The host can see file sizes and requests.

</details>

<details>
<summary>What if Jane changes her own encryption key?</summary>

**Rotate PQ Keypair** makes a new key pair. The companion keeps the previous private key encrypted so Jane can open older files. She signs a new vault card and gives it to her contacts so they can use her new key.

</details>

<details>
<summary>Which signatures can the software check?</summary>

The verifier checks SSH signatures from Ed25519 software keys and FIDO2 Ed25519 or P-256 security keys. For a hardware signature, it checks that the device reported user presence and verification. This cannot prove that a person read the files or that each ID belongs to a different human.

The optional hybrid key combines Ed25519 with ML-DSA-44. Both signatures must pass. [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) defines ML-DSA. Use `xpscapes init --pq` with the hybrid key file and your other setup options.

Each owner must meet the requirements of both the release rules and their key log. If all owners use the same hybrid key type, the first release can require it for everyone. If the software cannot check a required method, it can report `cannot-verify`. Use a reader that supports that method. Keep the original requirements.

</details>

<details>
<summary>How does the companion encrypt a private file?</summary>

The companion generates a random 32-byte data key. It uses ChaCha20-Poly1305 to encrypt the file in 64 KiB blocks and detect changes to those blocks.

For each recipient, the protocol combines X25519 with ML-KEM-768 or ML-KEM-1024. The companion defaults to ML-KEM-1024. The two methods produce secrets. The software combines them with SHA3-256 to protect the data key for that recipient.

[NIST FIPS 203](https://www.nist.gov/publications/module-lattice-based-key-encapsulation-mechanism-standard) defines ML-KEM, a way to establish a shared secret. XP Scapes defines the combination of methods and the envelope format.

</details>
