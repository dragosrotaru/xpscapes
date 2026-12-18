import { cliDownload } from '@/modules/downloads/_domain/manifest'
import { Writing } from './Writing'
import { Journey } from './Labs'
import { Snippet } from './Tools'
import s from './Guide.module.css'

export function Overview() {
  return (
    <>
      <p className={s.lead}>
        A <strong>Scape</strong> can be anything you want it to be. It can be a story, an experience or a living piece
        of software that changes as you use it.
      </p>
      <p>
        XP stands for experience. XP Scapes is a medium for sharing ideas, stories, music, art, writing and code. You
        decide what to make and how it works.
      </p>
      <p>
        We’re building a new foundation for the internet. People can keep a copy of a work, see how it works and make
        their own versions. Anyone in the audience can become an author.
      </p>
      <Journey />
      <p>
        You can <a href="#language">try Iris</a> or <a href="#writing">write a page</a> in this browser. You need no
        account. To work with files on your computer, <a href="#local">install the creator tools</a>.
      </p>
      <details>
        <summary>Build a Scape from a blank package</summary>
        <p>
          Open{' '}
          <a href="/explore" target="_blank" rel="noreferrer">
            Explorer ↗
          </a>
          . Choose <strong>New Scape</strong>. You can start with a page of text. To try the language, choose{' '}
          <strong>Pal expressions</strong>, give your work a title and select <strong>Create in this tab</strong>.
        </p>
        <p>
          Add these three entries in order. Enter each name without a file extension. Paste its expression in the box
          below it. Select <strong>Review expression</strong>, then <strong>Keep change</strong>. Open{' '}
          <strong>Add an expression</strong> for the next one.
        </p>
        <Snippet title="control/glow" code="0.35" />
        <Snippet title="picture" code="(stack (rings :glow control/glow))" />
        <Snippet title="band/melody" code="(pluck :notes (0 . 4 . 7 . 2 .) :level control/glow)" />
        <p>
          Select <code>control/glow</code>. The list under <strong>Used by</strong> now includes the melody and the
          picture. Change the value to <code>0.55</code>. Select <strong>Review change</strong>, then{' '}
          <strong>Preview copy</strong>. Start playback at a low volume. The number controls both the brightness of the
          rings and the level of the instrument.
        </p>
        <p>
          Close the preview and choose <strong>Keep change</strong>. To come back later, open{' '}
          <strong>Save on this device</strong>. Name this version and choose <strong>Save version</strong>. Open{' '}
          <strong>Saved drafts</strong> in the same browser to find it. If you change the files and save again, both
          versions stay available.
        </p>
        <p>
          Try changing <code>control/glow</code> from <code>0.55</code> to <code>0.75</code>. Keep the edit and save
          another version. In <strong>Saved drafts</strong>, open <strong>Compare two saved drafts</strong>. Choose the
          first version under <strong>Before</strong> and the next under <strong>After</strong>. Select{' '}
          <strong>Compare files</strong>. Only <code>content/control/glow.pal</code> changed. The two values use the
          same number of bytes, but the file contents changed, so the packages have different IDs.
        </p>
        <p>
          Anyone who uses this browser profile can read those drafts. Clearing site data removes them. Use{' '}
          <strong>Download draft</strong> to keep a portable backup. Creating a Git branch and publishing a release are
          separate steps.
        </p>
      </details>
    </>
  )
}

export function Architecture() {
  return (
    <>
      <p>
        Jane sends Ben a file called <code>iris.scape</code>. We call this file a <strong>package</strong>. It contains
        the six files Jane chose for Iris.
      </p>
      <h3>To play Iris</h3>
      <p>
        Ben opens the package in the <a href="/tools">offline viewer</a>. The viewer reads the files, plays the notes
        and draws the eye. Once Ben has both the viewer and the package, he can play Iris without Jane’s website.
      </p>
      <h3>To change Iris</h3>
      <p>
        Ben can move a slider in the viewer. When he closes the viewer, the change disappears. To keep an edit, Ben
        opens the package in <a href="/explore">Explorer</a>. He can try a change, see which files it affects and
        download his own copy. His copy has no signature from Jane.
      </p>
      <p>
        The <strong>harness</strong> is the software that runs a Scape. It reads the files and connects them to
        controls, sound and images. If Jane changes the harness itself, Ben also needs software that supports her
        changes.
      </p>
      <h3>To check who approved this copy</h3>
      <p>
        Suppose Ben downloads <code>iris.scape</code> from someone else. Anyone can give a file that name. How can Ben
        tell if this is the version Jane chose to share?
      </p>
      <p>
        Jane keeps one key secret. She uses this <strong>private key</strong> to sign a record that identifies the exact
        files she approved. This creates a <strong>digital signature</strong>. Ben can check that signature with Jane’s
        public key. His viewer also checks that each file matches Jane’s record.
      </p>
      <p>
        Ben needs a way to know that the public key belongs to Jane. For example, they can{' '}
        <a href="#people">compare their copies of Jane’s ID</a> in person. Otherwise, a dishonest site could give Ben
        its own key and pass off a different file as Jane’s.
      </p>
      <p className={s.compare}>
        <strong>Think of a signed software download.</strong> A ZIP file can contain the files you need. A separate
        signature lets you check who approved them. A <code>.scape</code> package has its own file format. The viewer
        can open it even when it cannot check the author.
      </p>
      <h3 id="writing">Try a package that contains only text</h3>
      <p>
        Jane shares an idea. You write a reply and a page. The example puts all three texts in one file on your device.
        It sends nothing to a server.
      </p>
      <ol>
        <li>
          Edit <strong>Your page</strong>. The package ID changes. The reply ID stays the same.
        </li>
        <li>
          Edit <strong>Your reply</strong>. Both IDs change because the package includes the reply.
        </li>
        <li>
          Select <strong>Read your page</strong>. Open <strong>Public ideas</strong> to see Jane’s idea and your reply.
        </li>
      </ol>
      <Writing />
      <p>
        Select <strong>Download page.scape</strong> to keep a copy. Anyone who gets this file can read all three texts.
        The viewer shows the page from <code>book.txt</code>. It reads the ideas from two{' '}
        <a href="#agents">separate files</a>.
      </p>
      <details>
        <summary>Where to find each part in the source code</summary>
        <p>
          Open the folder that contains the XP Scapes source code. The folders below belong to the project. You will not
          find them inside a downloaded Scape. Open <code>docs/architecture.md</code> for diagrams that trace how the
          apps publish a release, check the owners and restore a server.
        </p>
        <dl>
          <dt>
            <code>apps/player</code>
          </dt>
          <dd>The studio edits files. The viewer opens a package.</dd>
          <dt>
            <code>apps/site</code>
          </dt>
          <dd>This website includes the guide and the homepage Scape, Mirage. Mirage has its own editor.</dd>
          <dt>
            <code>tooling/cli</code>
          </dt>
          <dd>
            The <code>xpscapes</code> command creates projects, packages files and checks signatures.
          </dd>
          <dt>
            <code>apps/node</code>
          </dt>
          <dd>The server stores and shares files and their history.</dd>
          <dt>
            <code>apps/vault</code>
          </dt>
          <dd>The companion app manages contacts and private files on your device.</dd>
          <dt>
            <code>packages/scape-core</code>
          </dt>
          <dd>The core reads the language, finds the files each expression uses and creates packages.</dd>
          <dt>
            <code>packages/plugins</code>
          </dt>
          <dd>These modules add operations to the player. They include instruments and visual effects.</dd>
          <dt>
            <code>packages/protocol</code>
          </dt>
          <dd>
            These rules tell programs how to write and check records. They cover keys, signatures, permissions and
            encryption.
          </dd>
        </dl>
      </details>
    </>
  )
}

export function Start() {
  const cli = cliDownload()
  return (
    <>
      <p>
        Use the <strong>XP Scapes client</strong> to make a project on your computer. You run it by typing{' '}
        <code>xpscapes</code> in a terminal. The client includes a player and a studio for editing files.
      </p>
      <h3>1. Check the download</h3>
      <p>
        Install Node.js 24.7 or later. Node.js runs the client on your computer. These commands use a Mac or Linux
        shell. On <a href="/tools#cli">Tools</a>, download the client and its checksum file. Save both in the same
        folder.
      </p>
      {cli ? (
        <Snippet title="Terminal / open the download folder first" code={'shasum -a 256 -c ' + cli.file + '.sha256'} />
      ) : (
        <p>
          This build has no client download. You can <a href="#language">edit Iris in this browser</a>. If you have the
          full source code, see <a href="#source">how to build the client</a>.
        </p>
      )}
      {cli && (
        <p>
          Continue only if the result says <code>OK</code> and you trust the download site. The checksum detects damage.
          Anyone who replaces both files can also replace the checksum.
        </p>
      )}
      <h3>2. Install the client and create River</h3>
      <p>
        Choose a folder where you can create a new folder called <code>river</code>. The example uses the download
        folder.
      </p>
      <Snippet
        title={cli ? 'Terminal / install and create the project' : 'Terminal / with the client installed'}
        code={
          (cli ? 'npm install -g ./' + cli.file + '\n' : '') +
          `xpscapes new river
cd river
xpscapes doctor`
        }
      />
      <p>
        <code>doctor</code> checks the tools on your computer and the files in your project. A warning about a missing
        identity is normal on first use. You can edit and play River without a signing key.
      </p>
      <h3>3. Change one instrument</h3>
      <Snippet title="Terminal / in the river folder" code="xpscapes dev" />
      <ol>
        <li>
          Open the address the client prints. Select <strong>Play</strong>.
        </li>
        <li>
          Open <code>content/band/keys.pal</code> in a text editor. Change <code>:level 0.45</code> to{' '}
          <code>:level 0.2</code>. Save the file. The keys get quieter. The picture stays the same.
        </li>
        <li>
          Open <code>content/control/glow.pal</code>. Replace <code>(swell)</code> with <code>0.8</code> and save. This
          fixes the glow at one value. The picture and one part of the sound stop changing with the beat.
        </li>
      </ol>
      <p>
        While the studio runs, any program on this computer can read and change the Scape without a key or password. For
        example, your AI can edit the melody while you adjust the volume. The studio blocks edits from pages on other
        websites.
      </p>
      <p>
        Choose <strong>Open TV window</strong> in the studio for another display. Keep the default local setting unless
        you trust the other devices on your network. With <code>--lan</code>, anyone who can reach the studio can change
        its files. On that network you can open the remote address from the studio on your phone.
      </p>
      <details>
        <summary>Where does the player keep a live edit?</summary>
        <p>
          An edit to the synth changes a file in <code>content/</code>. A temporary choice such as the current palette
          goes in <code>.scape-live/session/</code>. The player records entry edits in{' '}
          <code>.scape-live/history.ndjson</code>, one record per line. Undo adds another edit. The package leaves out
          the entire <code>.scape-live/</code> folder.
        </p>
        <p>
          With client 0.3.0 or later, an AI app can edit these same entries through{' '}
          <a href="/tools#live-mcp">a local MCP server</a>. Try asking it to read <code>band/keys</code> and show you
          the level before making a change. The tool <code>scape_entry_edit</code> checks that the original text still
          matches. If someone else edited the file, read it again before you retry.
        </p>
      </details>
      <h3>4. Make a copy for playback</h3>
      <p>
        In the terminal, press <kbd>Ctrl+C</kbd> to stop the studio. Check your files before you share them. The client
        includes <code>scape.pal</code>, content and media, and public records in <code>statements/</code>.
      </p>
      <Snippet
        title="Terminal / in the river folder"
        code={`xpscapes pack --out ../river.scape
xpscapes verify ../river.scape`}
      />
      <p>
        Look for <code>river.scape</code> one folder above <code>river</code>. Open it in the{' '}
        <a href="/tools">offline viewer</a>. The check above detects damaged files. To let others check your approval,
        you can <a href="#releases">sign a release</a>.
      </p>
    </>
  )
}

export function Branches() {
  return (
    <>
      <p>
        Jane wants to keep working on Iris. Ben wants to try a different sound. Each can make changes on a separate{' '}
        <strong>branch</strong>. They can later compare their work and decide which changes to share.
      </p>
      <p>
        XP Scapes uses its own client and host. The client calls Git on your computer to store and transfer the history
        of changes. The client also manages project IDs, packages and owner approvals. You can use an XP Scapes host
        without a GitHub account.
      </p>
      <h3>What Git keeps</h3>
      <dl>
        <dt>Repository</dt>
        <dd>A repository holds the project and its history. A local copy lets you work offline.</dd>
        <dt>Commit</dt>
        <dd>A commit saves a version of the files you select. It links that version to its earlier history.</dd>
        <dt>Branch</dt>
        <dd>
          A <a href="https://git-scm.com/book/en/v2/Git-Branching-Branches-in-a-Nutshell">Git branch</a> names a line of
          work. When Jane commits another change on her branch, Ben’s branch stays where it was.
        </dd>
        <dt>Push</dt>
        <dd>A push sends commits to a server and asks it to update a branch.</dd>
        <dt>Release</dt>
        <dd>
          The owners choose a version to share and sign a record of their decision. Jane can push new drafts while Ben
          keeps the last version she approved.
        </dd>
      </dl>
      <p className={s.compare}>
        <strong>
          If you use{' '}
          <a href="https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases">
            GitHub Releases
          </a>
          ,
        </strong>{' '}
        think of a package as a file you attach to a release. The XP Scapes proof identifies the exact files the owners
        approved. Ben can check it after he takes the files offline.
      </p>
      <h3>What the River example created</h3>
      <p>
        When Git is available, <code>xpscapes new river</code> starts a new repository on the branch <code>main</code>.
        You make the first commit yourself. The installed client provides the player.
      </p>
      <p>
        Open <code>xpscapes.json</code>. It contains a project ID, a release branch ID and a repository name. The client
        uses the project and branch IDs together. Two projects can both use <code>branch1:main</code> without mixing up
        their releases.
      </p>
      <h3>How the shared project works</h3>
      <p>
        The XP Scapes repository keeps the shared software on <code>main</code>. Each <code>scape/&lt;name&gt;</code>{' '}
        branch holds one Scape. A commit on that branch can include the harness, plugins, content and media together.
        Start a branch from another Scape to reuse the whole work. You can change the program itself.
      </p>
      <p>
        On <code>main</code>, the studio opens First Light in <code>examples/first-light/</code>. Use this example to
        try the player locally. A signed release names a commit of the entire repository. The client therefore requires{' '}
        <code>scape.pal</code> and <code>content/</code> at the top of the repository you sign. To publish a new Scape,
        start with <a href="#local">a project like River</a>.
      </p>
      <h3 id="source">Set up the full source folder</h3>
      <p>
        For commands that say <strong>Source folder</strong>, use a copy of the XP Scapes repository. If you have
        access, run <code>git clone</code> with the repository address from your host. Open the folder with{' '}
        <code>apps/</code>, <code>packages/</code> and <code>tooling/</code>. The River folder does not contain those
        tools.
      </p>
      <p>Use Node.js 24.7 or later and pnpm 10.29.3. Check that you trust the code before you install or run it.</p>
      <Snippet title="Source folder / install the project dependencies" code="pnpm install --frozen-lockfile" />
      <p>
        Run <code>pnpm player</code> to open the studio. To choose another Scape, set <code>XPSCAPES_SCAPE</code> to the
        folder containing its <code>scape.pal</code>. The player reads a relative path from the top of the repository.
        For example, on a Scape branch with <code>scape.pal</code> at the top, use{' '}
        <code>XPSCAPES_SCAPE=. pnpm player</code>.
      </p>
      <p>
        If the Tools page has no download, check for <code>tooling/cli/build.ts</code>. If you have it, run the
        following command. It puts the client and checksum in a <code>downloads</code> folder next to the source folder.
      </p>
      <Snippet title="Source folder / build the client" code="node tooling/cli/build.ts --out ../downloads" />
      <p>
        Open that folder in your terminal. Continue with <a href="#local">the download check</a>.
      </p>
      <details>
        <summary>Create a Scape branch in a separate folder</summary>
        <p>
          For this example, start on <code>main</code>. Choose an unused name. The commands create{' '}
          <code>scape/harbor</code> from the current commit (<code>HEAD</code>). Git calls the extra folder a worktree.
          Your unsaved and uncommitted changes stay in the original folder.
        </p>
        <Snippet
          title="Source folder / create and open Harbor"
          code={`pnpm work:scape harbor --from HEAD
cd "$(pnpm --silent work:path harbor)"
pnpm work:open`}
        />
        <p>
          The studio opens First Light. The name <code>harbor</code> identifies the branch. To change the title in the
          player, edit <code>examples/first-light/scape.pal</code> in the new folder.
        </p>
        <p>
          Branching keeps the original folder layout. If you start from a Scape with <code>scape.pal</code> at the top
          of its repository, edit that file instead. You need this layout to sign a release. Run{' '}
          <code>pnpm xpscapes --help</code> from the source folder to see the client commands.
        </p>
      </details>
    </>
  )
}
