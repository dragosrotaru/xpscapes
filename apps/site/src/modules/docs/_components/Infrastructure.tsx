import { Snippet } from './Tools'
import { ProofLab } from './Labs'

export function Hosting() {
  return (
    <>
      <p>
        XP Scapes includes its own host. The server in <code>apps/node</code> speaks <code>xpscapes-node@1</code>. It
        serves Git repositories, identity records, releases, expression indexes and encrypted objects. The public site
        can connect to a node you choose. Running the site alone does not start the host.
      </p>
      <h3>Run a node on this machine</h3>
      <p>
        Use a full checkout that includes <code>apps/node</code>, with workspace dependencies installed, Git and OpenSSH
        on the path. This example creates an empty temporary store. Keep a persistent data directory for work you want
        to retain.
      </p>
      <Snippet
        title="Terminal 1 / repository root"
        code={`store=$(mktemp -d)
XPS_NODE_DATA="$store" XPS_NODE_PORT=4180 node apps/node/src/server.ts`}
      />
      <Snippet
        title="Terminal 2 / inspect the same host"
        code={`curl -fsS http://127.0.0.1:4180/health
curl -fsS http://127.0.0.1:4180/api/v1/catalog`}
      />
      <p>
        Enter <code>http://127.0.0.1:4180</code> in <a href="/explore">Explorer</a> on the same machine. An empty
        catalog is expected. A populated catalog lists repositories and release locations. Use an HTTPS origin for a
        remote node. The node can observe requests. Stop the local process with Ctrl+C.
      </p>
      <h3>What the host checks</h3>
      <ol>
        <li>
          <strong>Register an identity.</strong> The host checks a signed key log at <code>/api/v1/identities</code>. By
          default it requires a hardware key suite. There is no site password to create.
        </li>
        <li>
          <strong>Create a repository.</strong> A signed request names the target node, the project, a branch, the
          ownership policy and when the request was issued. The service creates a bare Git repository and installs its
          hooks.
        </li>
        <li>
          <strong>Push source.</strong> The client uses an SSH-signed{' '}
          <a href="https://git-scm.com/docs/git-push">Git push</a>. At <code>/git/river.git</code> the node uses{' '}
          <a href="https://git-scm.com/docs/git-http-backend">Git’s HTTP backend</a>. Before updating a reference, the
          hook checks the push certificate, the server’s one-time challenge and who may write that reference. This
          signature covers the push request.
        </li>
        <li>
          <strong>Accept a release.</strong> The node checks owner approvals, release continuity and package integrity.
          It checks that the source commit can be reached from the configured branch. That last check alone cannot
          establish that the selected files reproduce the commit. The signed manifest identifies the selection.
        </li>
        <li>
          <strong>Serve a copy.</strong> A reader can fetch the package, the proof and preview trust records. The node
          also indexes resolved Pal entries by closure ID under <code>/api/v1/expressions</code>. In Explorer, select a
          release and choose <strong>Open in player</strong>. Supply the trust file you already accept to check owner
          approval.
        </li>
      </ol>
      <p>
        <strong>Version note.</strong> In the build checked at <code>ecd14d4</code>, the client’s <code>publish</code>{' '}
        command expects <code>gitBaseUrl</code> from <code>/health</code>. The node omits it. The registration and
        repository requests also differ. Local packaging, signing and verification work independently. A successful
        local check does not mean a release reached a host.
      </p>
      <h3>If the original host goes away</h3>
      <p>
        After a push, the node updates a read-only Git mirror under <code>/mirrors/river.git</code>. That copy can lag
        if the update fails. It shares the host’s storage by default. A separate operator needs an independent copy to
        survive loss of the host.
      </p>
      <p>
        A clone preserves available source history. Keep release files and proofs separately, together with your trusted
        key logs, policies and checkpoints. Private objects also need their envelopes and decryption keys. DNS helps
        locate a new server. The identifiers and signatures let you check what it serves.
      </p>
    </>
  )
}

export function Identity() {
  return (
    <>
      <p>
        Jane changes laptops, websites and signing keys. Ben still wants to recognize her. XP Scapes uses a{' '}
        <strong>person ID</strong> derived from the first signed entry in a key log. The ID stays stable as later
        entries change the active keys.
      </p>
      <ol>
        <li>
          <strong>Start the log.</strong> Each initial device signs the first entry. The protocol encodes its fields in
          a fixed way and hashes the entry with SHA-256 and a label for this record type. The result starts with{' '}
          <code>keylog1:</code>. The log includes commitments to future keys.
        </li>
        <li>
          <strong>Make contact.</strong> Ben checks the public log and compares the complete ID with Jane through a
          channel he already trusts. He saves his own name for her. A server can deliver her log, but a display name
          alone cannot establish who she is.
        </li>
        <li>
          <strong>Check a change of keys.</strong> A rotation links to the previous entry. It reveals a key that matches
          an earlier SHA-384 commitment and supplies its signature. Ben checks the chain from the ID he kept. The newest
          entry he has verified is his log head.
        </li>
        <li>
          <strong>Handle a retired key.</strong> The protocol can retain specific older statements when a device
          disappears from the log. A reader with an old log may miss a revocation. Recheck the latest head through a
          trusted channel if a device is lost.
        </li>
      </ol>
      <h3>Which tool holds what?</h3>
      <p>
        Run <code>xpscapes doctor</code> and <code>xpscapes init --help</code>. For enrollment the client takes an
        existing signing key handle and an offline recovery <em>public</em> key. Keep the recovery private key offline.
        The default uses a security key. A software-only option exists for local experiments.
      </p>
      <Snippet
        title="Terminal / replace the paths with your own"
        code="xpscapes init --key ./device-handle --recovery ./recovery.pub"
      />
      <p>
        Open <a href="/identity">Identity</a> to check a public log locally. This checker requires a FIDO2 key in the
        first entry. A software-only log can pass protocol checks and still fail here. The protocol implements rotation
        checks. The current client has no rotation wizard.
      </p>
      <p>
        The client uses <code>~/.xpscapes/identity/keylog.json</code>. The local companion uses{' '}
        <code>~/.xpscapes/keylog.json</code>. Both respect <code>XPSCAPES_HOME</code>. Their configuration and contact
        formats differ. Enrollment in the client does not automatically enroll the companion. Exchange public records
        explicitly and compare IDs.
      </p>
    </>
  )
}

export function Releases() {
  return (
    <>
      <p>
        Ben gets a file named Iris from a mirror. He has three questions. Is this the right file? Did the owners approve
        it? Is it older than one he has already seen?
      </p>
      <dl>
        <dt>Integrity</dt>
        <dd>
          A separately obtained manifest pin identifies the expected files. A sender who can replace both the file and
          the pin can give you a consistent pair.
        </dd>
        <dt>Authority</dt>
        <dd>
          A detached proof contains a release record and signatures. The reader supplies the expected project, branch,
          owner policy and signed key logs. A host’s preview trust file is a starting point for inspection. Trusting its
          choices would let it choose the owners for you.
        </dd>
        <dt>Continuity</dt>
        <dd>
          Each release names its predecessor and a sequence number. A saved checkpoint lets the reader detect an older
          release, a competing release or a gap. With only one file, the reader cannot know whether anything newer
          exists.
        </dd>
      </dl>
      <p>
        Keep your trust file under your control. Check its owners, threshold and key logs directly. In the viewer
        checked at <code>ecd14d4</code>, the reader takes the policy ID from that file without computing it again from
        the owner list. A matching label alone gives no assurance that the list is correct.
      </p>
      <h3>Try changing the evidence</h3>
      <p>
        This runs <code>openRelease</code> in your browser against a fixed copy of Iris at 120 BPM. A disposable Ed25519
        key signed the sample. The project, source commit and reader history are examples. This exercise leaves your
        edits above alone.
      </p>
      <ProofLab />
      <p>
        Changing one beat per minute makes a valid package with a different manifest. The old signature still describes
        the original. In the replay example even the original bytes fail, because the reader remembers a later approval.
      </p>
      <h3>Approve a version</h3>
      <p>
        First inspect the changes and commit the source you want in your project. <code>xpscapes sign</code> makes a
        package and a detached proof in <code>releases/</code>. The record binds the project and branch IDs, the Git
        commit and its hash algorithm, the selected manifest, the previous release, the sequence, the policy and the
        signers’ key log heads.
      </p>
      <p>
        A policy can require two owners. Jane can push a draft on her own. If publication needs both Jane and Ben,
        Jane’s second device still counts as Jane. The other owner inspects the package and adds an approval to the same
        record with <code>xpscapes sign --proof … --package …</code>.
      </p>
      <Snippet
        title="Terminal / as a reader, with your own trusted records"
        code="xpscapes verify iris.scape --proof iris.proof.json --trust my-trust.json"
      />
      <p>
        Add <code>--accept</code> only when you choose to remember the release. With that checkpoint, a later check
        expects the same release or a direct successor. If different records claim the same position, keep the evidence
        and the last accepted release. Ask the owners for the missing history before advancing.
      </p>
      <p>
        The protocol also supports signed checkpoints for a Merkle tree. This tree groups the hashes of many records
        under one digest. Independent witnesses can sign the checkpoint they saw. Saving a local release ID does not
        contact witnesses or prove that every reader saw the same history.
      </p>
    </>
  )
}

export function Security() {
  return (
    <>
      <p>
        Signing lets someone check an approval. Encryption limits who can read a payload. The two mechanisms use
        different keys and have different post-quantum support. Git history, public packages and ordinary signatures do
        not gain both protections by default.
      </p>
      <h3>Signing a release</h3>
      <p>
        The verifier handles SSH signatures from Ed25519 software keys and FIDO2 Ed25519 or P-256 devices. For hardware
        signatures it checks flags for presence and user verification. Those checks concern the device action. They
        cannot establish a unique human identity or tell you whether someone understood the work.
      </p>
      <p>
        There is also a hybrid signature combining Ed25519 with ML-DSA-44, a digital signature algorithm specified in{' '}
        <a href="https://csrc.nist.gov/pubs/fips/204/final">NIST FIPS 204</a>. Both halves must verify. Each approver
        must satisfy the algorithms in their signed key history and the release policy. A reader without support for a
        required algorithm can report <code>cannot-verify</code>. Keep the requirement and use a capable reader.
      </p>
      <p>
        The client accepts an optional hybrid key through <code>init --pq</code>. Its first-release defaults can require
        a common hybrid suite when all owners have one. Check the actual policy and key heads before making any claim
        about a particular release.
      </p>
      <h3>Sharing a private object</h3>
      <ol>
        <li>
          The companion encrypts a payload in 64 KiB chunks with ChaCha20-Poly1305 and a random 32-byte key. The
          encrypted bytes have a <code>cipher1:</code> ID.
        </li>
        <li>
          For each recipient, the protocol combines X25519 and ML-KEM-768 or ML-KEM-1024. ML-KEM establishes a shared
          secret as described in{' '}
          <a href="https://www.nist.gov/publications/module-lattice-based-key-encapsulation-mechanism-standard">
            NIST FIPS 203
          </a>
          . The companion defaults to ML-KEM-1024. The project combines the secrets using SHA3-256. The standard covers
          ML-KEM itself. The combination and file format are project designs.
        </li>
        <li>
          A separate <code>env1:</code> envelope holds the wrapped key material. Adding recipients can change the
          envelope while keeping the same encrypted bytes. Anyone who kept an earlier envelope and the right key may
          still read the old copy.
        </li>
      </ol>
      <p>
        The host checks a signed upload request and the object digests. Anyone with the IDs can request the encrypted
        blobs. Encryption leaves storage size and requests visible. Preserve both objects and a recipient key. The
        companion stores private decryption keys in <code>vault/keypair.json</code> under file permissions. Base64
        encoding gives that key file no encryption.
      </p>
      <p>
        Even a verified release can contain unsafe software. Inspect a checkout before running its code. The static
        viewer uses its own installed operations. Changing the trust policy cannot add a missing plugin or make another
        program safe to run.
      </p>
    </>
  )
}
