---
id: network
order: 14
label: The social graph
title: How can Ben introduce you to Jane?
---

# How can Ben introduce you to Jane?

You know Ben from a workshop. Ben knows Jane. You want to see Jane’s work because you trust Ben’s judgment. Which connections can your computer check?

The **social graph** is a map of people and their connections. The companion app builds your view of that map from records on your computer. You decide whom to save as a contact.

:::compare
**Think of the contacts on your phone.** You save Ben as “Ben from the print shop”. Jane saves him as “Dad”. You can both use the same person ID and give it different local names. A name you choose for someone is also called a **petname**.
:::

### Save Ben as a contact

1. Ask Ben for his full person ID and the address of a node that has his public key log.
2. In the [companion](/tools#companion), open **People & Discovery**. Enter the node address, Ben’s ID and the name you want to use.
3. Select **Fetch & Verify Contact**. Compare the full ID on the saved contact with the ID Ben gave you. If they differ, do not rely on this contact. Ask Ben to check the ID with you.

The node can see which ID you request. The name you give Ben stays on your computer.

<details>
<summary>Use a Meet link instead of typing Ben’s ID</summary>

Ask Ben to [show his Meet QR code](/identity#meet). Use a QR reader to get the text or ask him to copy the link. In **People & Discovery**, paste the link and select **Inspect Meet URI / Receipt**. This preview stays on your computer.

Compare the person ID and node address with Ben. Only select **Confirm & Fetch from Node** if you want to contact that node. It can see your IP address and the ID you request. The companion checks the signed key log against the hash from Ben’s link. If Ben has changed keys, ask for a fresh code.

</details>

<details>
<summary>Save a contact from a public key log</summary>

With client 0.2 or later, save Ben’s public log as `ben-keylog.json`. In the command below, replace `PERSON_ID` with the full ID you checked with Ben. It starts with `keylog1:`.

```bash title="Terminal / in the folder with Ben’s public log"
xpscapes contact add ben-keylog.json --person PERSON_ID --name Ben
xpscapes contact list
```

The client and companion can read contacts in the same data folder. After Ben changes his keys, add his updated log again. The client checks that it continues the log you already have. You still need Ben’s [vault card](#security) to encrypt a note for him.

</details>

### Check who agreed to an introduction

Ben and Jane must agree to let other people find them through this connection. They also need a record that they met in person. Jane can exclude you from this introduction.

Change one setting at a time below. The example uses fictional contacts. It assumes their signatures and dates are valid. It checks the same permission rule as the software. It never reads your address book or sends a message.

<!-- island:SocialLab -->

An introduction gives you a reason to look at Jane’s work. You still need to [check her signature](#releases) if you want to know which version she approved.

<details>
<summary>What the companion can check today</summary>

A signed meeting record says who met whom, and how. An in-person record can last up to 90 days. An online record can last up to 30 days. A signature tells you who made the claim. You decide whether to believe it.

Set up a [signing identity in the companion](#people). After you meet Ben, select **Record In-Person Meeting** on his contact. If you want introductions, choose Ben under **Shared Contact** and select **Preview Audience**. Select **Enable Mutual Discovery** to sign your side of the agreement. Ben must sign separately.

To exchange signed records, use the offline steps below. If you have a JSON receipt, paste it under **Import Friend’s Signed Receipt** and select **Verify & Import Receipt**.

**Preview Audience** ignores meetings that have expired or that the issuer has withdrawn in your copy of the records. It can still list saved contacts. It does not check every permission again for expiration. A name in the preview does not guarantee a current agreement.

</details>

<details>
<summary>Exchange a signed receipt without a network connection</summary>

First, save each other as contacts. A receipt can record a meeting, permission for introductions or a withdrawal. The QR code carries the signed record itself.

1. In **People & Discovery**, select **Show Offline QR** on a signed record. The companion encodes the receipt as Base32 text and draws one SVG QR code locally. No external QR service receives the record.
2. The other person can read the code or use the text from **Copy Compact URI**. It starts with `XPSCAPES://R/1/`.
3. Paste that text into the Meet field and select **Inspect Meet URI / Receipt**. Check the sender and the kind of record. Select **Confirm & Verify Offline Receipt** to check the signature with the saved keys and import the record.

</details>

### Read the inbox

Open **Inbox** and select **Pull Updates**. The companion reads the node’s catalog. When the owner ID matches a contact, the work appears in **Following**. Other work can appear in **Open Showcase**.

A contact match only tells you which name the node used. The inbox labels that name as unconfirmed. [Check the release](#hosting) before relying on it. Reading the catalog again keeps the first receipt time, even if a second node lists the same release. Select **Mute Locally** to hide an author’s work on your device.

Use **Pull Signed Venues** for collections. The companion checks the curator’s signatures before it saves a collection. Choose **Pull next venues** to continue. Changing the node address starts a new list.

<details>
<summary>How the software chooses which introductions to show</summary>

Another program can supply introductions through the companion’s programming interface. The software removes duplicates. If you already follow the author, the work takes no space in the list of introductions.

The software takes turns among people who offer introductions. It limits how many suggestions each can make. If an author sends 1,000 drafts through several assistants, that author can still take only one place in the current list.

A program can also mute suggestions from one person or filter a topic for that person. These rules reduce repetition. They cannot prove that every account belongs to a different human.

</details>
