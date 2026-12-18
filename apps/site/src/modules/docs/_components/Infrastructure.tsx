import { Snippet } from './Tools'
import { ownershipExample } from '../../../lib/ownership-example.mjs'
import { sourceExamples } from '../_domain/source-examples'
import { SourceLab } from './SourceLab'
import { HandoverLab, ProofLab, ExampleFiles } from './Labs'
import s from './Guide.module.css'

export function Identity() {
  return (
    <>
      <p>
        Two people can use the name Jane. Ben wants to know which one sent him Iris. He and Jane compare a long string
        of characters called a <strong>person ID</strong>.
      </p>
      <p>
        Jane has a pair of keys. She keeps the private key secret and uses it to sign records. She shares the public key
        so Ben can check those signatures. A <strong>key log</strong> lists her public keys and records each change to
        them.
      </p>
      <ol>
        <li>Jane shows Ben her full person ID in person or on a call where he recognizes her.</li>
        <li>
          Ben opens Jane’s public <code>keylog.json</code> on the <a href="/identity">Identity page</a>. His browser
          checks the signatures and calculates an ID from the first record.
        </li>
        <li>
          Ben compares the entire ID with the one Jane gave him. If they differ, he stops and contacts Jane. If they
          match, he saves that ID with her name.
        </li>
      </ol>
      <p className={s.compare}>
        <strong>
          Think of checking an <a href="https://man.openbsd.org/ssh-keygen">SSH key fingerprint</a>.
        </strong>{' '}
        You compare a short representation of a key with a value you got another way. Here the ID identifies the first
        record in Jane’s key log. Jane can replace a device and keep her ID.
      </p>
      <h3>Did the key history change?</h3>
      <p>
        Jane replaces a lost device and sends Ben an updated public key log. Ben opens his saved copy on the{' '}
        <a href="/identity#check">Identity page</a> and selects Jane’s file as the second copy. The browser checks both
        sets of signatures. It then compares the signed entries in order, like checking whether a Git branch can
        fast-forward.
      </p>
      <p>
        If the second copy extends the first, it includes every entry Ben saved. An older copy can omit the removal of a
        lost key. Two copies can also share an ID and disagree about a later entry. In that case, Ben keeps his copy and
        asks Jane to confirm the ID of the last entry through a separate channel. The site leaves both files unchanged.
      </p>
      <h3>Set up your own signing key</h3>
      <p>
        Skip this step if you only want to play or edit a Scape. For signing, install the <a href="#local">client</a>.
        Run <code>xpscapes doctor</code> and <code>xpscapes init --help</code> to check what your computer supports.
      </p>
      <p>
        By default, the client uses a physical security key that supports FIDO2. When you create its key in OpenSSH,
        include <code>-O verify-required</code> and <code>-O application=ssh:xpscapes</code>. The first option requires
        you to verify your identity on the device. The second identifies XP Scapes. OpenSSH creates a local file called
        a <strong>key handle</strong>. The client uses this file to ask the device to sign.
      </p>
      <p>
        Use a separate recovery key to authorize future changes to your keys. Keep its private part offline. For{' '}
        <a href="#security">post-quantum signatures</a>, include the optional hybrid key when you create the ID. Replace
        both paths below. Give the client only the <strong>public</strong> part of the recovery key.
      </p>
      <Snippet
        title="Terminal / create your identity once"
        code="xpscapes init --key ./device-handle --recovery ./recovery.pub"
      />
      <p>
        Run <code>xpscapes init --show</code> to see your ID. The automated tests simulate a security key. We have yet
        to test the full setup with a physical key. Never enter a PIN or upload a private key on this website. The{' '}
        <a href="/identity">Identity page</a> can also check a log signed with an Ed25519 software key. The client
        accepts this type of device key with <code>--software</code>. A program can use it without a touch or a PIN.
      </p>
      <details>
        <summary>What happens if Jane loses her device?</summary>
        <p>
          Each original device signs the first record. The program writes the record in a fixed format and hashes it
          with a label for the record type. The resulting ID starts with <code>keylog1:</code>.
        </p>
        <p>
          The first record includes a SHA-384 hash of a future public key. To replace a device, Jane can reveal that key
          and sign a new record with its private key. The verifier checks the hash, the signature and the link to the
          previous record. This change is called <strong>key rotation</strong>.
        </p>
        <p>
          Ben needs the updated log to learn that Jane removed a device. Suppose Jane keeps release 5. She also keeps
          release 3 if the proofs show that release 5 follows release 4 and release 4 follows release 3. A different
          release 3 on another path gets no approval from this decision.
        </p>
        <p>
          Explorer checks one proof at a time. If you need a later release to confirm an earlier one, keep the{' '}
          <code>*.proof.json</code> files together in one folder. Run <code>xpscapes verify</code> with the proof for
          the earlier release. The client reads the other proofs in that folder.
        </p>
        <p>
          Jane runs <code>xpscapes rotate --help</code>. She uses <code>--with</code> for the current recovery key. She
          lists <strong>every device she wants to keep</strong> and gives the public key for the next recovery with{' '}
          <code>--recovery</code>. She must choose a key she has never used as a device key. Her person ID stays the
          same.
        </p>
        <p>
          A device she leaves out loses its authority. Jane can keep approvals from a release folder with{' '}
          <code>--keep-proofs</code>, or name a release by ID with <code>--keep</code>. If she wants to reject all
          approvals by the removed device, she uses <code>--keep-nothing</code>. She adds <code>--dry-run</code> to
          preview the change before she signs. Once she signs, she shares the new public log with Ben and the nodes that
          host her work.
        </p>
      </details>
      <details>
        <summary>Where the client and companion keep their records</summary>
        <p>
          By default both programs use <code>~/.xpscapes</code>. The <code>identity</code> folder holds the public log
          in <code>keylog.json</code> and the local settings in <code>config.json</code>. The settings tell the programs
          where to find your signing key. Share only the public log when someone needs to check a signature.
        </p>
        <p>
          If you change the data folder with <code>XPSCAPES_HOME</code>, use the same value for both programs.
          <a href="/tools#companion"> Check that both show your ID</a> before you sign.
        </p>
      </details>
    </>
  )
}

export function Releases() {
  return (
    <>
      <p>
        A <strong>release</strong> is a version that the owners chose to share. Suppose Jane sent Ben Iris last week.
        Today he finds another copy online. He wants to check the files, the signatures and the version.
      </p>
      <h3>Which files does Ben need?</h3>
      <dl>
        <dt>Package</dt>
        <dd>
          The <code>.scape</code> file contains the work. The viewer calculates a hash for each file. It compares each
          result with the list inside the package.
        </dd>
        <dt>Proof</dt>
        <dd>
          Jane sends a separate <code>.proof.json</code> file. It contains a release record and the owners’ signatures.
          The record identifies one project, one branch and the exact list of files the owners approved.
        </dd>
        <dt>Trust file</dt>
        <dd>
          Ben supplies the project, release branch, first set of approval rules and the key histories he trusts. The
          file also holds records of changes to the rules and any choices Ben made when those records disagreed.
        </dd>
      </dl>
      <p>
        Ben gets his first trust file from Jane through a channel he trusts. He confirms the project, branch, first
        policy ID and key histories with her. A host can send a file that names itself as owner or leaves out a lost
        key. Ben keeps his own copy and checks any new choices before using them.
      </p>
      <p className={s.compare}>
        <strong>Think of branch protection in a code review.</strong> A team can require two reviewers before a merge.
        Jane and Ben can require two owners before a release. The reader checks this rule from the signed record and the
        trust file, even offline. Two devices owned by Jane still count as one owner.
      </p>
      <h3 id="handover">What happens when the owners change?</h3>
      <p>
        Suppose Jane hands a Scape to Ben after release 12. Ben signs a request to take over. Jane records her approval
        in her key history. Their agreement names the last release Jane controls and the first one Ben can approve.
        Think of changing who can merge into a protected Git branch. Earlier commits keep their signatures.
      </p>
      <p>
        Try the same request with two copies of Jane’s key history. Select <strong>Updated key history</strong>. The
        request ID stays the same. One new entry supplies Jane’s approval. This example uses test keys to check who can
        sign. It does not check a particular download.
      </p>
      <HandoverLab
        earlier={JSON.stringify(ownershipExample('a missing anchor'))}
        updated={JSON.stringify(ownershipExample('replace an owner'))}
      />
      <p>
        In <a href="/explore">Explorer</a>, open a Scape, expand <strong>Check owner approval</strong>, choose your
        trust file and select <strong>Review ownership</strong>. Compare the first policy and each change. Explorer
        shows where each record came from. A server can supply a signed record missing from your file. If two changes
        compete for the same version, ask the owners to confirm the record ID. You can download a new trust file with
        your choice. Load that file to use it. A server’s choice has no effect on your file.
      </p>
      <h3>Who approved the tools?</h3>
      <p>
        A program can travel with a signed description too. Think of a package manager that checks a signed list of
        files before installing an update. The list names the program, version, file size and SHA-256 checksum. The
        owner signatures cover the list. A separate check compares the download with that list.
      </p>
      <p>
        The current CLI download includes a checksum. To check it offline, save the{' '}
        <a href="/tools#cli">archive and checker</a> on a device you trust. Open the checker without a connection.
        Choose the archive and enter the checksum. If you got both from the same site, this can detect a damaged
        download. Someone who can replace both files can also make them match.
      </p>
      <p>
        The checker also accepts a signed description, its proof and your trust file. Confirm the first owner policy ID
        through a separate channel first. The project has yet to publish these signatures for the CLI. When a signed
        release includes a source tree ID, the offline checker can also{' '}
        <a href="#source-files">compare your copy of the source files</a>.
      </p>
      <h3>Try six checks on one signed copy</h3>
      <p>
        This example uses a test signing key and a fixed copy of Iris at 120 BPM. It leaves your edits alone. Select{' '}
        <strong>Change tempo</strong> to see what happens when one file changes after signing. Then try{' '}
        <strong>Wrong listing</strong>. The signature still works. Does it cover the release Ben chose?
      </p>
      <ProofLab />
      <p>
        After checking a release in Explorer, Ben can select <strong>Save your next trust file</strong>. The new file
        adds a <strong>checkpoint</strong>. It records the release ID, its number and the ownership change that set its
        rules. That last value is empty under the first policy. When Ben loads the file again, the viewer can spot an
        older copy or a conflicting release. It cannot tell him whether a newer release exists elsewhere.
      </p>
      <h3>Check the same copy on your computer</h3>
      <p>
        Download these three example files into one folder. The buttons always give you the original test version. Use
        its trust file only for this exercise. The editable Iris download in <a href="#reuse">Storage and reuse</a>{' '}
        comes without a proof.
      </p>
      <ExampleFiles />
      <p>
        In the <a href="/tools">offline viewer</a>, expand <strong>Verify owner approval</strong>. Select the trust file
        and the proof first. Then select the package. You can also use the client in that folder.
      </p>
      <Snippet
        title="Terminal / in the folder with all three example files"
        code="xpscapes verify example.scape --proof example.proof.json --trust example.trust.json"
      />
      <p>
        Expect <code>verified</code>. This means the signatures and files match the test records. On the first check,{' '}
        <code>Freshness: unknown</code> means the client has no earlier release to compare.
      </p>
      <p>
        If the client says it cannot verify a signature, Ben may have an old copy of Jane’s key log. He asks Jane for
        her latest public log, confirms her person ID and checks again. Until the check succeeds, he has no confirmation
        that Jane approved this release.
      </p>
      <details>
        <summary>Sign a release of your own project</summary>
        <p>
          Use the top folder of the project’s own Git repository. You need <code>xpscapes.json</code> and a{' '}
          <a href="#people">signing identity</a>. Review the files and commit the version you want to share. Run{' '}
          <code>xpscapes sign</code> in the project folder.
        </p>
        <p>
          The command prints two paths under <code>releases/</code>. One points to the package, the other to the proof.
          It does not create Ben’s trust file or upload the release.
        </p>
        <p>
          In your own trusted project folder, use the two paths with <code>xpscapes verify</code> and{' '}
          <code>--proof</code>. You can omit <code>--trust</code> when the client has the project’s owner rules and the
          necessary key logs.
        </p>
        <p>
          For joint approval, include the other owner’s ID with <code>--with</code> when signing. The other owner
          reviews those files and uses <code>xpscapes sign --proof … --package …</code> to sign the same release.
        </p>
      </details>
      <details>
        <summary>What does the reader check in a release record?</summary>
        <p>
          The record includes the project ID, branch ID and source commit. It names the hash algorithm for the commit
          and the hash of the package manifest. It also identifies the owner rules and the key log entry each signer
          used.
        </p>
        <p>
          Each release has a number and identifies the previous release, if one exists. With a saved checkpoint, a later
          check can accept the same release or the one immediately after it. If you find a gap or two different releases
          with the same number, keep your previous copy. Ask the owners for the missing history.
        </p>
        <p>
          Suppose Jane and Ben each received a different release 4. The owners can sign a release 5 that follows Jane’s
          copy and names both copies of release 4. With Ben’s checkpoint, Explorer can see that the owners included his
          copy in the decision. Without that reference, Explorer would reject release 5 for Ben.
        </p>
        <p>
          Explorer starts at the first policy in your trust file and goes through each change of owners in it. It checks
          which rules applied to the selected release, then checks the policy ID and signatures.
        </p>
        <p>
          The protocol also supports a Merkle tree. Like a Git tree, it groups many hashes under one hash. Independent
          witnesses can sign this value. Saving a checkpoint on your computer does not ask witnesses to compare their
          copies.
        </p>
      </details>
    </>
  )
}

export async function Hosting() {
  return (
    <>
      <p>
        Jane can send the files to Ben directly. She can also put them on an <strong>XP Scapes node</strong>. A node is
        a server that stores projects, releases, public key logs and encrypted files. This website can connect to a
        node. Running the website alone does not start one.
      </p>
      <h3 id="publish">Publish a Scape from Explorer</h3>
      <p>
        You can send a <code>.scape</code> file directly to another person. To put a signed version on a node, use the
        Vault companion. You need a <a href="#identity">signing identity</a>, your hardware key and a node where you can
        publish. The website cannot use your key. You choose the file in Vault.
      </p>
      <ol>
        <li>
          In <a href="/explore">Explorer</a>, keep your edits. Check <strong>Package ID and file list</strong>. The
          release makes every listed file public, including any media, ideas or screen programs in the package.
        </li>
        <li>
          Open <strong>Publish with Vault</strong>. Choose <strong>Download for Vault</strong>. The name starts with{' '}
          <code>scape-</code> and part of the ID. Keep the tab open.
        </li>
        <li>
          In Vault, open <strong>Scapes</strong>. Under <strong>Option A</strong>, choose the downloaded file and open{' '}
          <strong>Files to publish</strong>. Vault checks the package on this device.
        </li>
        <li>
          Copy the full ID starting with <code>sha256:</code> from Vault. Paste it into Explorer under{' '}
          <strong>Publish with Vault</strong>. If the IDs differ, choose the correct file in Vault. Two downloads can
          have the same filename and different contents.
        </li>
        <li>
          In Vault, enter the repository name and the node address. Use a new name for a separate project. Reusing an
          existing repository can add a release to its history. Check both fields, then choose{' '}
          <strong>Publish Scape</strong>. Follow the prompts on your hardware key.
        </li>
        <li>
          When Vault reports success, compare the manifest ID with the original package ID. Keep the release ID starting
          with <code>stmt1:</code>. Use it to find this release again.
        </li>
      </ol>
      <p>
        Think of the package as an archive. The package ID identifies its files. The release ID also covers the project,
        branch, sequence and other details the owners approved. The same package can appear in two different releases.
        The companion accepts files up to 256 MiB. A node can set a lower limit.
      </p>
      <h3>Find a release on a node</h3>
      <ol>
        <li>
          Ask Jane for the server address. In <a href="/explore#node">Explorer</a>, enter an address such as{' '}
          <code>https://node.example.org</code>. Replace the example with the address Jane gave you. Leave out any path
          after the host name.
        </li>
        <li>
          Select <strong>Connect</strong>. The server returns its catalog, a list of available projects and releases.
          The server can see your requests.
        </li>
        <li>
          Open a repository and choose a Git branch. Each branch holds one Scape. The node lists a project ID and a
          release branch ID for it. That pair identifies the Scape in signed releases, even when the Git branch has a
          different name.
        </li>
        <li>
          To see which approval rules the server uses today, select <strong>Read node’s ownership report</strong>. For
          example, Jane may have handed Iris to a new owner since your last visit. Compare the policy ID on the server
          with the one you saved. If the server lists competing changes, ask the owners which one they approved. Opening
          the report leaves your trust file unchanged.
        </li>
        <li>
          Select a release and choose <strong>Open in player</strong>. The viewer asks for{' '}
          <a href="#releases">your trust file</a> to check the owners’ signatures. If an owner removed a signing device
          and kept a later release, open <strong>Later Scape proofs</strong>. Include the proofs from the next release
          through the one they kept. You can choose the files in any order. Select <strong>Check and play</strong>.
        </li>
      </ol>
      <p>
        To keep a copy, select <strong>Inspect files</strong>. Open <strong>Check owner approval</strong> and choose
        your trust file. Select <strong>Check signature</strong>. You can download the original package and find its
        proof under <strong>Package ID and file list</strong>.
      </p>
      <p>
        After the check, open <strong>Signed release details</strong>. Look for the Git commit and the source tree ID. A
        policy change ID points to the record that changed the approval rules.
      </p>
      <h3 id="source-files">Do my source files match the release?</h3>
      <p>
        Imagine Jane changes a line of player code and leaves Iris’s music alone. She can publish the same Scape package
        with different player code. How can Ben check which files she approved?
      </p>
      <p>
        A Git commit identifies a snapshot and its history. A source tree ID works like a checksum of the files in the
        snapshot. It covers each path, the file contents and whether the entry is a regular file, an executable or a
        link. Two commits can have different histories and the same source tree ID.
      </p>
      <p>
        Try it with a small repository. Jane keeps her notes in <code>README.md</code> alongside Iris. She includes the
        music and the visuals in the Scape package and leaves her notes out. Pick one change to see which IDs change.
        This example compares files only.
      </p>
      <SourceLab examples={await sourceExamples()} />
      <h4>Check the source of a signed release</h4>
      <ol>
        <li>
          Check the owner signatures first. In Explorer, open <strong>Signed release details</strong>. If the owners
          included a <code>tree1:</code> ID, look for <strong>Compare source files</strong>. You can also use{' '}
          <strong>Compare the source files</strong> in the offline CLI checker after a successful signature check.
        </li>
        <li>
          In your local copy of the Git repository, run the command the checker shows. It asks Git to put the files from
          the signed commit in <code>source.tar</code>. Use a clone without a <code>.git/info/attributes</code> file.
          Pick a new output name if <code>source.tar</code> already exists. Git leaves any edits in your working folder
          out of this archive.
        </li>
        <li>
          Choose that uncompressed <code>.tar</code> file. The browser reads it on your device. It compares the ID it
          computes with the ID the owners signed. A match confirms the archive holds the approved source files. For a
          Scape, Explorer then compares each file in the package with that source. To check a compiled program, you
          would also need to reproduce the build.
        </li>
      </ol>
      <p>
        Look for <strong>Package files match</strong> or <strong>Package differences found</strong>. Explorer compares
        paths, sizes and a SHA-256 checksum of each file. It flags missing files, different contents and links. It also
        checks the other direction. If Jane leaves <code>content/tempo.pal</code> out of the package, Explorer lists it
        under <strong>Left out of the package</strong>. It ignores her notes because the packaging tool skips them.
      </p>
      <p>
        If the IDs differ, check the commit before using the files. Git export rules can omit files, change line endings
        or remove executable bits. An extra folder around the files also changes the ID. You can stop the comparison or
        choose another file. Neither action changes your trust file.
      </p>
      <details>
        <summary>How do I compare the original Git files?</summary>
        <p>
          Use Git 2.44 or later and a local clone that contains the signed commit. Suppose you saved the package, proof
          and trust file next to a folder called <code>iris-repo</code>. Replace the names with your own.
        </p>
        <Snippet
          title="Check a signed source tree"
          code="xpscapes verify iris.scape --proof iris.proof.json --trust trust.json --source iris-repo"
        />
        <p>
          The command checks the signed release, then reads the files stored in the commit. It ignores edits in your
          working directory. If you give it a folder without Git history, it compares the contents of that folder
          instead. Even an extra hidden file changes the result.
        </p>
        <p>
          A browser can check an uncompressed archive up to 5 GiB. The release can contain up to 100,000 files and
          folders, with at most 1 GiB in one file and 4 GiB in all files together. An older release without a source
          tree ID has no signed list to compare. You can still check the owner signatures on its package.
        </p>
      </details>
      <details>
        <summary>How do I check a release in the Vault companion?</summary>
        <ol>
          <li>
            Open <strong>Scapes</strong>. Under <strong>Browse a Node</strong>, enter the node address and choose{' '}
            <strong>Load Catalog</strong>.
          </li>
          <li>
            Check the project and owner records with the publisher before saving a first checkpoint. The companion gets
            those records from the node. A server can supply its own keys and sign its own copy.
          </li>
          <li>
            Select <strong>Verify &amp; Pin Checkpoint</strong>. Vault downloads the proof, owner records and package.
            It checks the signatures and compares the project, branch, release ID, release number and file list with
            your selection.
          </li>
        </ol>
        <p>
          Vault only saves a checkpoint if the checks pass. Think of choosing a Git tag and then checking which commit
          arrived. The file list has its own hash, called the manifest ID. A server cannot substitute another signed
          release during this check, even if both releases contain the same files.
        </p>
      </details>
      <h3>Recover a specific release from another server</h3>
      <p>
        Suppose Jane’s server stops responding. Ben saved the release ID and his trust file for Iris. A second server
        may have a copy. Ben needs to check two things. Did he reach a server on the approved list? Did it send the
        exact release Jane approved?
      </p>
      <ol>
        <li>
          Get a signed server list, called a <strong>registry</strong>. It comes as a <code>.scape</code> package and a
          proof. Get a trust file for the people who maintain the list through a channel you already trust. Check their
          key IDs with them. A stranger could send all three files with their own keys.
        </li>
        <li>
          Open <a href="/explore#recover">Recover a Scape from another server</a>. Select those three files. If a
          maintainer removed a signing device and kept a later version, open <strong>Later registry proofs</strong>. Add
          the proofs from the next version through the one they kept. Use proofs for the server list itself. Choose{' '}
          <strong>Check registry</strong>. The browser checks the signatures and dates on your device. If the list
          expired, get a newer signed list.
        </li>
        <li>
          Select up to four servers, in order. Enter the <code>stmt1:</code> release ID and choose your trust file for
          Iris. The registry and the Scape have separate trust files and checkpoints. Use
          <strong> Save your next registry trust file</strong> to keep the verified server list as your reference. If
          you need later proofs for Iris, put them under <strong>Later Scape proofs</strong>. Keep them separate from
          the registry proofs. The registry tells you which servers to try. The trust file for Iris tells you who can
          approve Iris.
        </li>
        <li>
          If the owners have changed, choose <strong>Review public ownership records</strong>. Explorer checks the first
          available set of records against your trust file. It stops even if two owners disagree. Compare the records.
          You can download a new file with your choice and load it as the Scape trust file. Explorer never adopts a
          server’s choice for you.
        </li>
        <li>
          Choose <strong>Find verified copy</strong>. If you reviewed public records, the button says
          <strong> Find verified copy with reviewed records</strong>. Explorer sends each selected server a fresh random
          number and checks its signed reply against the server key in the registry. It looks up the exact release and
          checks the package and proof. If a check fails, Explorer tries the next server you chose.
        </li>
        <li>
          Choose <strong>Inspect verified copy</strong> to review and save the files. You can keep your current draft if
          you have unsaved edits. Each server you contact can see your requests. Your trust files stay on your device.
        </li>
      </ol>
      <p className={s.compare}>
        <strong>Compare this with SSH.</strong> A saved host key helps you recognize a server. It cannot tell you who
        signed a software release on that server. Explorer checks both.
      </p>
      <h3>What if the server disappears?</h3>
      <p>
        After a push, the node tries to update a read-only copy of the Git history. We call this copy a{' '}
        <strong>mirror</strong>. A failed update can leave the mirror one or more commits behind.
      </p>
      <p>
        The mirror normally uses the same disk as the original. If that disk fails, both can disappear. Keep a separate
        copy of the history on another device. Save the packages, proofs, trusted key logs and checkpoints too. A Git
        clone alone does not include the host’s separate release files.
      </p>
      <p className={s.compare}>
        <strong>Compare this with DNS.</strong> A domain name helps Ben find a server. The server’s address can change.
        Ben can still use the same file hashes and public keys to check a copy from another server.
      </p>
      <details>
        <summary>Run a test node on your computer</summary>
        <p>
          This test starts an empty server. It does not publish anything. To see a release in the catalog, an owner must
          publish it to this node. Signing a release on your computer does not put it on the server.
        </p>
        <p>
          Use the <a href="#source">full source folder</a> with <code>apps/node</code>, Git and OpenSSH. The first
          command creates a temporary folder. Use permanent storage for a server you intend to keep.
        </p>
        <Snippet
          title="Terminal 1 / source folder"
          code={`store=$(mktemp -d)
XPS_NODE_DATA="$store" XPS_NODE_PORT=4180 node apps/node/src/server.ts`}
        />
        <Snippet
          title="Terminal 2 / check the server and read its catalog"
          code={`curl -fsS http://127.0.0.1:4180/api/v1/health
curl -fsS http://127.0.0.1:4180/api/v1/catalog`}
        />
        <p>
          Look for <code>xpscapes-node@1</code> in the first response. The second response should contain an empty
          catalog. Try <code>http://127.0.0.1:4180</code> in Explorer on the same computer. Press <kbd>Ctrl+C</kbd> in
          terminal 1 to stop the server.
        </p>
      </details>
      <details>
        <summary>Host a node on your network or in the cloud</summary>
        <p>
          In the <a href="#source">source folder</a>, open <code>apps/node/deploy/</code>. Read <code>README.md</code>{' '}
          and <code>HOSTING_POLICY.md</code>. Choose one Docker Compose template.
        </p>
        <ul>
          <li>
            <code>docker-compose.homelab.yml</code> uses Cloudflare Tunnel. The tunnel connects your hostname to the
            local node without opening a port on your router.
          </li>
          <li>
            <code>docker-compose.gcp.yml</code> runs on a Google Cloud Compute Engine virtual machine. Point your
            hostname at the machine. Caddy handles HTTPS.
          </li>
        </ul>
        <p>
          Set <code>XPS_NODE_ORIGIN</code> to the public HTTPS address and <code>XPS_NODE_OPERATOR</code> to the
          operator’s full person ID before the first start. Keep the node key separate from the data volume. Your
          personal signing keys stay on your device.
        </p>
        <p>
          After startup, replace the example address and <code>NODE_KEY_ID</code> below. Use the full{' '}
          <code>nodekey1:</code> ID you checked with the operator. This ID identifies the server. The operator’s{' '}
          <code>keylog1:</code> ID identifies the person.
        </p>
        <Snippet
          title="Terminal / source folder"
          code="node apps/node/deploy/verify-live-node.mjs https://node.example.org NODE_KEY_ID"
        />
        <p>
          The script checks that the node answers a fresh request with the expected key, address and time. It also
          reports whether the node has an operator record.
        </p>
      </details>
      <details>
        <summary>How do I check a node and its collections in Explorer?</summary>
        <p>
          Connect to the node in <a href="/explore#node">Explorer</a>. Open <strong>Check this node</strong>. Paste the
          node key you got from the operator and select <strong>Check signature</strong>. Without an expected key, a
          valid reply only tells you that the server holds the key it sent you.
        </p>
        <p>
          Open <strong>Curated venues</strong> and select <strong>Browse venues</strong>. Think of a venue as a playlist
          with a signed edit history. Explorer checks each signature against the curator’s public keys. Each update must
          point to the previous issue. A missing issue breaks the chain.
        </p>
        <p>
          Explorer asks the node for a short list. It then downloads each collection’s history from the first issue, up
          to 16 issues per request. If the curator publishes a new issue during the download, Explorer skips that
          collection. Return to the first page and select <strong>Refresh venues</strong> to check again.
        </p>
        <p>
          Each visit to a page checks up to 12 collections and 128 issues in total. Select{' '}
          <strong>Next collections</strong> to continue. A collection can have up to 128 issues. Explorer shows the
          latest issue from its publication time until it expires. An expired issue can still prove how a newer one
          follows it. The curator signs the selection. Open a release to check who signed the work itself.
        </p>
      </details>
      <details>
        <summary>What does the client send when I publish?</summary>
        <p>
          Use the XP Scapes client with Git 2.56.1 or later and OpenSSH 10.5 or later. The client and the node use the{' '}
          <code>xpscapes-node@1</code> protocol.
        </p>
        <p>
          First check which files you committed. A push sends Git history as well as the files in the release. Files you
          removed from the latest version can still appear in earlier commits.
        </p>
        <p>
          Run <code>xpscapes publish --help</code> in your project. To preview the upload, supply your package, proof
          and node address with <code>--dry-run</code>. The client asks the node about its address and limits. The
          preview does not upload your work.
        </p>
        <p>
          Without <code>--dry-run</code>, the client can register your public key log, create a repository and push the
          source. It also uploads the approved package and proof. It reads the release and proof back from the node to
          check them.
        </p>
      </details>
      <details>
        <summary>How a node checks a push and a release</summary>
        <ol>
          <li>
            The node checks the signed key log at <code>/api/v1/identities</code>. By default it requires support for a
            hardware security key in the current log entry.
          </li>
          <li>
            The owner signs a request to create a repository. It names the node, project, branch, approval rules and
            date. The node creates the Git repository and installs a program that checks incoming changes.
          </li>
          <li>
            The client asks Git to <a href="https://git-scm.com/docs/git-push">sign the push request</a> with an SSH
            key. The server uses <a href="https://git-scm.com/docs/git-http-backend">Git’s HTTP backend</a>. Before
            accepting a push, it checks the signature, a one-time challenge and the sender’s permission to change the
            branch.
          </li>
          <li>
            For a release, the node checks the owners’ signatures, the order of releases and the package contents. It
            checks that the source commit belongs to the branch history. This last check alone cannot prove that the
            package matches the source. The owners signed the list of files they chose.
          </li>
          <li>
            For a project called River, the Git address ends with <code>/git/river.git</code>. The mirror address ends
            with <code>/mirrors/river.git</code>. The node also lists reusable expressions by closure ID under{' '}
            <code>/api/v1/expressions</code>.
          </li>
          <li>
            In <a href="/explore#node">Explorer</a>, connect to the node. Select <strong>Browse expressions</strong> and
            search by name or paste the complete part ID. Choose <strong>Inspect part</strong>. Explorer downloads the
            source package and checks that the files produce that ID. Two people can publish the same part. Explorer
            shows each source with its Git branch, project and release number. Choose the source you want to credit.
          </li>
          <li>
            Compare the ID with one you received directly from the author. To check the release, open{' '}
            <strong>Check owner approval</strong> and supply your own trust file. Open <strong>Reuse</strong> under the
            editor to see the files the part needs.
          </li>
        </ol>
      </details>
      <details>
        <summary>Borrow a part from a node in the terminal</summary>
        <p>
          Open your project folder. Replace <code>PART_ID</code> with the whole ID starting with <code>closure2:</code>.
          Replace the example address with the node that lists the part.
        </p>
        <Snippet
          title="Terminal / check the part without adding files"
          code="xpscapes borrow PART_ID --node https://node.example.org --dry-run"
        />
        <p>
          The client gets the package and calculates the part ID again. This checks the expressions and the files they
          use. To check who approved the release, add <code>--trust</code> and the path to your own trust file. Review
          the list of files before you run the command without <code>--dry-run</code>.
        </p>
      </details>
    </>
  )
}

export function Security() {
  return (
    <>
      <p>
        Jane wants everyone to check that she approved Iris. She also wants only Ben to read a draft. She needs two
        different protections.
      </p>
      <dl>
        <dt>Signing</dt>
        <dd>
          Jane uses her signing key. Anyone with her public key can check her signature. The signature leaves the
          contents readable.
        </dd>
        <dt>Encryption</dt>
        <dd>
          Jane selects recipients in the companion app. It encrypts the data on her device. Ben needs his private
          decryption key to read his copy.
        </dd>
      </dl>
      <p className={s.compare}>
        <strong>Think of signed and encrypted email.</strong> You can sign a public announcement. You can encrypt a
        private message. The same distinction applies to a Scape. Signing a release does not encrypt the package or the
        Git history.
      </p>
      <h3>Open your private vault</h3>
      <p>
        In the <a href="/tools#companion">companion app</a>, open <strong>Private Vault</strong>. The first time, enter
        two different passphrases. One is for daily use. The other is for recovery. Select{' '}
        <strong>Create Encrypted Vault Keystore</strong>. When you restart the companion, the vault is locked. Enter
        either passphrase and select <strong>Unlock Vault</strong>.
      </p>
      <p>
        A vault passphrase unlocks the keys that decrypt your files. Your identity recovery key lets you replace a
        signing device.
      </p>
      <details>
        <summary>How does Jane encrypt a note for Ben?</summary>
        <ol>
          <li>
            Ben opens <strong>Identity</strong> in the companion. He selects{' '}
            <strong>Copy Public Identity &amp; Vault Card</strong>. He uses his security key to sign a record that links
            his person ID to his public encryption key. The card includes this record and his public key log.
          </li>
          <li>
            Jane checks the full person ID directly with Ben. A stranger could give her a valid card under Ben’s name.
            The name on its own cannot tell her who signed it.
          </li>
          <li>
            Under <strong>People &amp; Discovery</strong>, Jane pastes the card and selects{' '}
            <strong>Import Identity &amp; PQ Vault Card</strong>. The companion checks the signature and the link to the
            encryption key. If the key differs from the one she saved earlier, Jane checks the change with Ben before
            sharing a note.
          </li>
          <li>
            In <strong>Private Vault</strong>, Jane writes a note, selects Ben and chooses{' '}
            <strong>Encrypt &amp; Save Locally</strong>. She still needs to give him the encrypted data and its
            envelope.
          </li>
        </ol>
      </details>
      <h3>What does post-quantum mean?</h3>
      <p>
        A sufficiently powerful quantum computer could break some methods we use today to sign data or share secret
        keys. Post-quantum algorithms aim to resist that type of attack. XP Scapes can combine a conventional algorithm
        with a post-quantum algorithm. We call this a <strong>hybrid</strong> method.
      </p>
      <p>
        Check the settings for the specific release or private file. A hardware key can require a PIN and a touch. That
        tells you how the device approved a signature. It does not tell you whether the signature uses a post-quantum
        algorithm.
      </p>
      <h3>What to keep for a private file</h3>
      <ol>
        <li>
          Keep the encrypted data. Its ID starts with <code>cipher1:</code>.
        </li>
        <li>
          Keep the <strong>envelope</strong>. This separate file contains a protected copy of the data key for each
          recipient. Its ID starts with <code>env1:</code>.
        </li>
        <li>Protect your private decryption key. You need it to recover the data key from your envelope.</li>
      </ol>
      <p>
        When you set up a vault, the companion creates new keys. It encrypts the private keys and saves them in{' '}
        <code>vault/keystore.v1.json</code>. Keep a protected backup of the keys you used for earlier messages. New keys
        cannot open those messages.
      </p>
      <details>
        <summary>Which backup do I need?</summary>
        <dl>
          <dt>Keep editing in this browser</dt>
          <dd>
            In Explorer, <strong>Save on this device</strong> keeps a version in this browser profile. Clearing site
            data can erase it.
          </dd>
          <dt>Take a Scape to another computer</dt>
          <dd>
            Choose <strong>Download draft</strong> for a <code>.scape</code> file. A draft has no owner approval. To
            check a published release later, keep its original package, its proof and the trust file you checked with
            the owners. Keep the Git history separately.
          </dd>
          <dt>Recover the companion app</dt>
          <dd>
            A Vault snapshot copies local records such as your identity log, contacts, inbox, release checkpoints and
            encrypted keys. It leaves out browser drafts, earlier snapshots and keys on a separate signing device. Keep
            your Vault passphrases separately.
          </dd>
        </dl>
        <h3>Make and test a Vault snapshot</h3>
        <ol>
          <li>
            In the companion, open <strong>Private Vault</strong>. Under <strong>Local Verified Home Backups</strong>,
            choose <strong>Create Verified Backup</strong>. Select <strong>Verify SHA-256</strong> beside the new copy.
          </li>
          <li>
            The companion compares each file with the list of hashes in <code>manifest.json</code>. It checks the format
            of the encrypted key file if one exists. It does not try your passphrase. Anyone who can replace both the
            files and the list can make them match.
          </li>
          <li>
            Copy the whole snapshot folder, including <code>manifest.json</code> and <code>home</code>, to a second,
            protected device. The backup stays on the original disk until you copy it. Some records, including contacts,
            are readable without a passphrase.
          </li>
        </ol>
        <p>
          To test the copy, stop the companion. From the XP Scapes source folder on macOS or Linux, run each command in
          order. Replace <code>/media/drive/snapshot</code> with the path to your copy. Use a new, empty folder outside
          the project for the restored files. Stop if a check fails.
        </p>
        <Snippet
          title="Terminal / check and restore a copy"
          code={`node apps/vault/src/tools/backup.ts verify "/media/drive/snapshot"
node apps/vault/src/tools/backup.ts restore "/media/drive/snapshot" "../restored-vault"
XPSCAPES_HOME="$PWD/../restored-vault" node apps/vault/src/server.ts`}
        />
        <p>
          Open the local address printed in the terminal. Under <strong>Private Vault</strong>, unlock the copy and open
          a private file you recognize. This checks that the keys work. Stop the test app with Ctrl+C. The folder
          setting applies only to that run. Your original Vault stays in place.
        </p>
      </details>
      <details>
        <summary>What changes when Jane adds or removes a reader?</summary>
        <p>
          To share the same note with another reader, Jane checks both contacts and selects{' '}
          <strong>Add Checked Contacts (Re-wrap)</strong>. The companion makes a new envelope. The encrypted file keeps
          its ID.
        </p>
        <p>
          To remove Ben, Jane checks only the contacts who should keep access and selects{' '}
          <strong>Rekey for Checked Contacts Only</strong>. The companion encrypts the file again with a new key. Jane
          shares the new file and envelope with the remaining readers. Ben can still read any old copy for which he has
          the key.
        </p>
        <p>
          Anyone who knows the IDs can request the encrypted files from the host. The host can see file sizes and
          requests.
        </p>
      </details>
      <details>
        <summary>What if Jane changes her own encryption key?</summary>
        <p>
          <strong>Rotate PQ Keypair</strong> makes a new key pair. The companion keeps the previous private key
          encrypted so Jane can open older files. She signs a new vault card and gives it to her contacts so they can
          use her new key.
        </p>
      </details>
      <details>
        <summary>Which signatures can the software check?</summary>
        <p>
          The verifier checks SSH signatures from Ed25519 software keys and FIDO2 Ed25519 or P-256 security keys. For a
          hardware signature, it checks that the device reported user presence and verification. This cannot prove that
          a person read the files or that each ID belongs to a different human.
        </p>
        <p>
          The optional hybrid key combines Ed25519 with ML-DSA-44. Both signatures must pass.{' '}
          <a href="https://csrc.nist.gov/pubs/fips/204/final">NIST FIPS 204</a> defines ML-DSA. Use{' '}
          <code>xpscapes init --pq</code> with the hybrid key file and your other setup options.
        </p>
        <p>
          Each owner must meet the requirements of both the release rules and their key log. If all owners use the same
          hybrid key type, the first release can require it for everyone. If the software cannot check a required
          method, it can report <code>cannot-verify</code>. Use a reader that supports that method. Keep the original
          requirements.
        </p>
      </details>
      <details>
        <summary>How does the companion encrypt a private file?</summary>
        <p>
          The companion generates a random 32-byte data key. It uses ChaCha20-Poly1305 to encrypt the file in 64 KiB
          blocks and detect changes to those blocks.
        </p>
        <p>
          For each recipient, the protocol combines X25519 with ML-KEM-768 or ML-KEM-1024. The companion defaults to
          ML-KEM-1024. The two methods produce secrets. The software combines them with SHA3-256 to protect the data key
          for that recipient.
        </p>
        <p>
          <a href="https://www.nist.gov/publications/module-lattice-based-key-encapsulation-mechanism-standard">
            NIST FIPS 203
          </a>{' '}
          defines ML-KEM, a way to establish a shared secret. XP Scapes defines the combination of methods and the
          envelope format.
        </p>
      </details>
    </>
  )
}
