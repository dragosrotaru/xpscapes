import { Writing } from './Writing'
import { Journey } from './Labs'
import { Snippet } from './Tools'
import s from './Guide.module.css'

export function Overview() {
  return (
    <>
      <p className={s.lead}>
        A <strong>Scape</strong> is anything you want it to be. It’s a narrative, a living piece of software, an
        experience and a medium for sharing ideas, stories, music, art, writing, code or anything else you make.
      </p>
      <p>
        XP stands for experience. We’re building a new foundation for the internet where people can keep the work, study
        how it works and share their own versions. Anyone in the audience can become an author.
      </p>
      <Journey />
      <p>
        Start with <a href="#local">a folder on your computer</a>, <a href="#writing">write a page</a> or{' '}
        <a href="#language">play Iris in this browser</a>. To understand the network first, follow the{' '}
        <a href="#hosting">host</a>, <a href="#releases">release proof</a> and <a href="#network">social graph</a>.
      </p>
    </>
  )
}

export function Architecture() {
  return (
    <>
      <p>
        Suppose Jane’s website disappears. Ben can still play a copy if he has the files and a compatible player. To
        examine its history he needs the source. To check Jane’s approval he needs evidence he can verify independently.
        Each part has a separate job.
      </p>
      <dl>
        <dt>Work</dt>
        <dd>
          A branch holds the evolving Scape. A commit records a version. A portable <code>.scape</code> contains the
          files someone selected. A live session can change without anybody saving a version.
        </dd>
        <dt>Meaning</dt>
        <dd>
          The language tells a reader what the expressions mean. A capability names a feature the work uses. The harness
          is the program that interprets the work and connects inputs, controls and outputs on this device.
        </dd>
        <dt>People</dt>
        <dd>
          Each person has a history of keys. Owners sign approvals. A reader decides which people and records to trust,
          what names to use and whose introductions to accept.
        </dd>
        <dt>Location</dt>
        <dd>
          A domain tells you where to ask for a copy. An identifier lets you check what came back. Several hosts can
          serve the same work. You can also carry it on a drive.
        </dd>
      </dl>
      <h3 id="writing">Make a work with just words</h3>
      <p>
        Jane shares a thought. You reply with your own and turn it into a poem. Edit the page below. The package
        fingerprint changes, while the reply keeps its ID. Edit the reply and both change.
      </p>
      <p>
        This creates three files locally. They contain the page and two linked public ideas. Nothing is published.
        Anyone you give the file to can read all three. Choose <strong>Read your page</strong> and expand{' '}
        <strong>Public ideas</strong> to see the trail.
      </p>
      <Writing />
      <p>
        This uses the package reader’s <code>book.txt</code> format. It needs no music, visual layer or running clock.{' '}
        <a href="#agents">See how the idea files work</a> or <a href="#language">try a work made of live expressions</a>
        .
      </p>
      <h3>Three layers in the code</h3>
      <ol>
        <li>
          <strong>Records and objects.</strong> <code>packages/protocol</code> defines how to encode and check signed
          statements, key histories, permissions and encrypted objects. It can do this without knowing how to play a
          note. The same rules can secure a release of a book or a live instrument.
        </li>
        <li>
          <strong>Language and packages.</strong> <code>packages/scape-core</code> parses expressions, resolves names,
          traces dependencies, checks capabilities and packs selected files. <code>packages/plugins</code> supplies
          operations for this implementation.
        </li>
        <li>
          <strong>Programs people use.</strong> <code>apps/player</code> runs the studio and viewer.{' '}
          <code>tooling/cli</code> is the creator client. <code>apps/node</code> hosts work. <code>apps/vault</code>{' '}
          keeps local contacts and private objects. <code>apps/site</code> is the website you are reading.
        </li>
      </ol>
      <p>
        The <a href="/">homepage</a> is one Scape called Mirage. Its custom editor and renderer belong to that work.
        Iris below uses six files. Another branch can replace the whole program. To run a particular copy, you need a
        program that understands what its author built.
      </p>
    </>
  )
}

export function Start() {
  return (
    <>
      <p>
        For a first experiment you need no account, signing key or server. Use Node.js 24 or later. Get the command line
        archive and checksum from <a href="/tools#cli">Tools</a> in a build that includes the client. These commands use
        a POSIX shell and the 0.1.0 archive.
      </p>
      <Snippet
        title="Terminal / in the download folder"
        code={`shasum -a 256 -c xpscapes-cli-0.1.0.tgz.sha256
npm install -g ./xpscapes-cli-0.1.0.tgz
xpscapes new river --language 2
cd river
xpscapes doctor
xpscapes dev`}
      />
      <p>
        Check that the checksum reports <code>OK</code>. A checksum from the same site catches a damaged download.
        Decide whether you trust the software source before installing. In a full checkout you can also run{' '}
        <code>pnpm xpscapes --help</code> after installing the workspace dependencies.
      </p>
      <h3>Change the sound</h3>
      <p>
        Open the address the client prints. In <code>content/band/keys.pal</code> change <code>:level 0.45</code> to{' '}
        <code>:level 0.2</code> and save. The keys get quieter. The picture stays the same. Now open{' '}
        <code>content/control/glow.pal</code> and replace <code>(swell)</code> with <code>0.8</code>. The picture and a
        second oscillator now read a fixed value.
      </p>
      <p>
        The server listens locally by default. The studio can write to the folder. Keep that access local unless you
        mean to share editing. Use <code>/output.html</code> for a separate display or <code>/remote.html</code> for the
        controller.
      </p>
      <Snippet
        title="Terminal / stop the studio with Ctrl+C first"
        code={`xpscapes pack --out ../river.scape
xpscapes verify ../river.scape`}
      />
      <p>
        This checks the package for damage. Open it in the <a href="/tools">offline viewer</a>. Changes there last for
        the session. The original folder is still yours to edit. A package alone carries no owner approval.
      </p>
    </>
  )
}

export function Branches() {
  return (
    <>
      <p>
        A Scape has a continuing line of work. A <strong>branch</strong> names its current tip. A{' '}
        <strong>commit</strong> records a snapshot and its parents. Starting a branch from a commit gives two people the
        same past and lets them choose different futures.
      </p>
      <h3>Inside the shared project</h3>
      <p>
        In the XP Scapes source repository, <code>main</code> carries the common architecture and a small starter called
        First Light. Each <code>scape/&lt;name&gt;</code> branch carries a whole experience. Its commit fixes the
        harness, plugins, expressions and checked-in media together. It can even change how the language runs.
      </p>
      <Snippet
        title="Terminal / from the shared repository, with pnpm 10.29.3"
        code={`pnpm install --frozen-lockfile
pnpm work:scape river --from HEAD
cd "$(pnpm --silent work:path river)"
pnpm work:open`}
      />
      <p>
        Choose a fresh branch name. This creates a separate working folder from the selected commit. Uncommitted changes
        stay in the first folder. Start on an existing Scape to fork that version. <code>pnpm work:*</code> and{' '}
        <code>git xp</code> are workspace tools for contributors.
      </p>
      <h3>In a standalone project</h3>
      <p>
        The <code>xpscapes</code> client adds project identity, packaging, owner approvals and publication to Git. It
        calls the installed Git executable for history and transport. The server at the other end can be an{' '}
        <a href="#hosting">XP Scapes node</a>. A GitHub account has no role in the node’s protocol.
      </p>
      <p>
        The earlier <code>new</code> command creates a content folder, uses the installed player and initializes a
        separate Git repository on <code>main</code> when Git is available. It makes no first commit. Its{' '}
        <code>xpscapes.json</code> pairs a new project ID with <code>branch1:main</code> and a repository name. Two
        projects can both call a branch “main” and have distinct release histories.
      </p>
      <p>
        The <strong>working tip</strong> can move ahead of the <strong>approved release</strong>. A push changes a Git
        reference. A release records which files the owners chose to share under their names. Ben can follow the
        approved releases while Jane experiments on the branch.
      </p>
    </>
  )
}
