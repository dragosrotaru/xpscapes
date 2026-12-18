import { Icon } from '@/app/Icons'
import { SocialLab } from './Labs'
import { Snippet } from './Tools'
import s from './Guide.module.css'

export function People() {
  return (
    <>
      <p>
        You know Ben from a workshop. Ben knows Jane. You want to see Jane’s work because you trust Ben’s judgment.
        Which connections can your computer check?
      </p>
      <p>
        The <strong>social graph</strong> is a map of people and their connections. The companion app builds your view
        of that map from records on your computer. You decide whom to save as a contact.
      </p>
      <p className={s.compare}>
        <strong>Think of the contacts on your phone.</strong> You save Ben as “Ben from the print shop”. Jane saves him
        as “Dad”. You can both use the same person ID and give it different local names. A name you choose for someone
        is also called a <strong>petname</strong>.
      </p>
      <h3>Save Ben as a contact</h3>
      <ol>
        <li>Ask Ben for his full person ID and the address of a node that has his public key log.</li>
        <li>
          In the <a href="/tools#companion">companion</a>, open <strong>People &amp; Discovery</strong>. Enter the node
          address, Ben’s ID and the name you want to use.
        </li>
        <li>
          Select <strong>Fetch &amp; Verify Contact</strong>. Compare the full ID on the saved contact with the ID Ben
          gave you. If they differ, do not rely on this contact. Ask Ben to check the ID with you.
        </li>
      </ol>
      <p>The node can see which ID you request. The name you give Ben stays on your computer.</p>
      <details>
        <summary>Use a Meet link instead of typing Ben’s ID</summary>
        <p>
          Ask Ben to <a href="/identity#meet">show his Meet QR code</a>. Use a QR reader to get the text or ask him to
          copy the link. In <strong>People &amp; Discovery</strong>, paste the link and select{' '}
          <strong>Inspect Meet URI / Receipt</strong>. This preview stays on your computer.
        </p>
        <p>
          Compare the person ID and node address with Ben. Only select <strong>Confirm &amp; Fetch from Node</strong> if
          you want to contact that node. It can see your IP address and the ID you request. The companion checks the
          signed key log against the hash from Ben’s link. If Ben has changed keys, ask for a fresh code.
        </p>
      </details>
      <details>
        <summary>Save a contact from a public key log</summary>
        <p>
          With client 0.2 or later, save Ben’s public log as <code>ben-keylog.json</code>. In the command below, replace{' '}
          <code>PERSON_ID</code> with the full ID you checked with Ben. It starts with <code>keylog1:</code>.
        </p>
        <Snippet
          title="Terminal / in the folder with Ben’s public log"
          code={'xpscapes contact add ben-keylog.json --person PERSON_ID --name Ben\nxpscapes contact list'}
        />
        <p>
          The client and companion can read contacts in the same data folder. After Ben changes his keys, add his
          updated log again. The client checks that it continues the log you already have. You still need Ben’s{' '}
          <a href="#security">vault card</a> to encrypt a note for him.
        </p>
      </details>
      <h3>Check who agreed to an introduction</h3>
      <p>
        Ben and Jane must agree to let other people find them through this connection. They also need a record that they
        met in person. Jane can exclude you from this introduction.
      </p>
      <p>
        Change one setting at a time below. The example uses fictional contacts. It assumes their signatures and dates
        are valid. It checks the same permission rule as the software. It never reads your address book or sends a
        message.
      </p>
      <SocialLab />
      <p>
        An introduction gives you a reason to look at Jane’s work. You still need to{' '}
        <a href="#releases">check her signature</a> if you want to know which version she approved.
      </p>
      <details>
        <summary>What the companion can check today</summary>
        <p>
          A signed meeting record says who met whom, and how. An in-person record can last up to 90 days. An online
          record can last up to 30 days. A signature tells you who made the claim. You decide whether to believe it.
        </p>
        <p>
          Set up a <a href="#people">signing identity in the companion</a>. After you meet Ben, select{' '}
          <strong>Record In-Person Meeting</strong> on his contact. If you want introductions, choose Ben under{' '}
          <strong>Shared Contact</strong> and select <strong>Preview Audience</strong>. Select{' '}
          <strong>Enable Mutual Discovery</strong> to sign your side of the agreement. Ben must sign separately.
        </p>
        <p>
          To exchange signed records, use the offline steps below. If you have a JSON receipt, paste it under{' '}
          <strong>Import Friend’s Signed Receipt</strong> and select <strong>Verify &amp; Import Receipt</strong>.
        </p>
        <p>
          <strong>Preview Audience</strong> ignores meetings that have expired or that the issuer has withdrawn in your
          copy of the records. It can still list saved contacts. It does not check every permission again for
          expiration. A name in the preview does not guarantee a current agreement.
        </p>
      </details>
      <details>
        <summary>Exchange a signed receipt without a network connection</summary>
        <p>
          First, save each other as contacts. A receipt can record a meeting, permission for introductions or a
          withdrawal. The QR code carries the signed record itself.
        </p>
        <ol>
          <li>
            In <strong>People &amp; Discovery</strong>, select <strong>Show Offline QR</strong> on a signed record. The
            companion encodes the receipt as Base32 text and draws one SVG QR code locally. No external QR service
            receives the record.
          </li>
          <li>
            The other person can read the code or use the text from <strong>Copy Compact URI</strong>. It starts with{' '}
            <code>XPSCAPES://R/1/</code>.
          </li>
          <li>
            Paste that text into the Meet field and select <strong>Inspect Meet URI / Receipt</strong>. Check the sender
            and the kind of record. Select <strong>Confirm &amp; Verify Offline Receipt</strong> to check the signature
            with the saved keys and import the record.
          </li>
        </ol>
      </details>
      <h3>Read the inbox</h3>
      <p>
        Open <strong>Inbox</strong> and select <strong>Pull Updates</strong>. The companion reads the node’s catalog.
        When the owner ID matches a contact, the work appears in <strong>Following</strong>. Other work can appear in{' '}
        <strong>Open Showcase</strong>.
      </p>
      <p>
        A contact match only tells you which name the node used. The inbox labels that name as unconfirmed.{' '}
        <a href="#hosting">Check the release</a> before relying on it. Reading the catalog again keeps the first receipt
        time, even if a second node lists the same release. Select <strong>Mute Locally</strong> to hide an author’s
        work on your device.
      </p>
      <p>
        Use <strong>Pull Signed Venues</strong> for collections. The companion checks the curator’s signatures before it
        saves a collection. Choose <strong>Pull next venues</strong> to continue. Changing the node address starts a new
        list.
      </p>
      <details>
        <summary>How the software chooses which introductions to show</summary>
        <p>
          Another program can supply introductions through the companion’s programming interface. The software removes
          duplicates. If you already follow the author, the work takes no space in the list of introductions.
        </p>
        <p>
          The software takes turns among people who offer introductions. It limits how many suggestions each can make.
          If an author sends 1,000 drafts through several assistants, that author can still take only one place in the
          current list.
        </p>
        <p>
          A program can also mute suggestions from one person or filter a topic for that person. These rules reduce
          repetition. They cannot prove that every account belongs to a different human.
        </p>
      </details>
    </>
  )
}

export function Ideas() {
  return (
    <>
      <p>
        The file history shows that Jane changed glow from <code>0.55</code> to <code>0.8</code>. Why did she do it?
        Jane can write down her idea and share it with the work. Ben can then reply to the idea even if he uses none of
        Jane’s code.
      </p>
      <p className={s.compare}>
        <strong>Think of the parents of a Git commit.</strong> A commit can point back to earlier commits. An idea can
        point back to one or more earlier ideas. The same idea can appear in two projects with unrelated code.
      </p>
      <h3>Choose what to share</h3>
      <p>
        In the <a href="#writing">writing example</a>, you choose the words in your reply. The example puts those words
        and the ID of Jane’s idea in a separate file. The viewer can follow that ID to show Jane’s idea first.
      </p>
      <p>
        Keep private chats and journals outside <code>statements/</code>. The client includes supported records from
        that folder when it creates a package. A file name like <code>private.json</code> cannot make a file private.
      </p>
      <details>
        <summary>Read two linked ideas in code</summary>
        <p>
          The function <code>publicIdea</code> returns the file contents and a path such as{' '}
          <code>statements/idea-&lt;hash&gt;.json</code>. The file name uses the hash of the contents. An optional{' '}
          <code>work</code> field can identify another public package.
        </p>
        <Snippet
          title="Source folder / try this example in memory"
          code={`node --input-type=module <<'JS'
import { publicIdea, readIdeas } from './packages/scape-core/src/modules/package/_domain/ideas.ts'
const a = await publicIdea({ text: 'Open the eye when the room goes quiet.' })
const b = await publicIdea({ text: 'What if it opens a page of a book?', parents: [a.id] })
const files = new Map([[b.path, b.bytes], [a.path, a.bytes]])
console.log(await readIdeas(files))
JS`}
        />
        <p>
          The code gives the reader the reply first. The output still shows Jane’s idea first because the reply names it
          as a parent. Remove the parent from the list of files and the check fails. This example writes nothing to
          disk.
        </p>
        <p>
          A signature on a release covers the set of ideas the owners included. It cannot tell you who wrote each line.
        </p>
      </details>
      <h3>Start a Scape with your AI</h3>
      <p>
        In <a href="/explore">Explorer</a>, select <strong>New Scape</strong>. Choose <strong>Pal expressions</strong>,
        give the Scape a title and select <strong>Create in this tab</strong>. Open{' '}
        <strong>Ask your AI for a new expression</strong>. Try “Add a picture of glowing rings.” The prompt includes
        your request, the package ID and the Pal version.
      </p>
      <p>
        Read the prompt. Copy it to your AI, or choose a model on your computer. With a chat app, paste the JSON reply
        and select <strong>Review suggestion</strong>. The editor checks the expression and its references. It refuses
        to replace an existing entry. Choose <strong>Preview copy</strong> to see how the picture looks.
      </p>
      <p>
        If you like the result, select <strong>Keep change</strong>. The controls come from the expression you kept. You
        can add another part or change a control. Before closing the tab, save the version in this browser or choose{' '}
        <strong>Download draft</strong> for a separate file.
      </p>
      <h3>Use your own AI to propose an edit</h3>
      <p>
        Open <a href="/explore">Explorer</a> and select <strong>Try Iris</strong>. Select <code>synth/prism</code> and
        its cutoff. Choose <strong>Ask your AI about this control</strong>. Ask “Set the cutoff to 1740 Hz and leave the
        picture alone.”
      </p>
      <p>
        Copy the prompt to a chat and paste the JSON reply into Explorer. Select <strong>Review suggestion</strong>. A
        local edit should change <code>content/synth/prism.pal</code>. If the suggestion changes{' '}
        <code>control/glow</code>, the eye will change too. You decide whether to keep it. Your request stays out of the
        package.
      </p>
      <p>
        To edit a folder directly, <a href="/tools#live-mcp">connect your AI to the player</a> with{' '}
        <code>xpscapes mcp</code>. For example, <code>scape_history</code> lists edits and <code>scape_undo</code>{' '}
        records a new edit that reverses an earlier one.
      </p>
      <p>
        The <a href="/tools#package-mcp">package tools</a> let a desktop AI client work with a file you choose.{' '}
        <code>scape_controls</code> lists the numeric controls. <code>scape_propose</code> returns a suggested change to
        a control. <code>scape_suggest_expression</code> proposes a new Pal entry. Paste the result into Explorer. The
        package ID works like a version number on a database row. If the version changed, the editor stops you from
        using an old reply.
      </p>
      <p>
        On the <a href="/">homepage</a>, select <strong>Create with AI</strong>. Copy the prompt into a chat and paste
        the reply back for review. You can also use a supported browser model or connect a local model. Check which text
        your AI service receives before you send it.
      </p>
      <p>
        The <strong>Model Context Protocol (MCP)</strong> lets an AI program request actions from another program. The
        receiving program lists the actions it supports and the input each one needs.
      </p>
      <p className={s.compare}>
        <strong>Think of an API call.</strong> A client sends a method name and arguments. The server checks them before
        it performs the action. In the <a href="/tools#mcp">Mirage example</a>, <code>scape_edit</code> can change a
        draft. It has no permission to publish a release.
      </p>
      <p>
        Mirage defines the format of its drafts. Another Scape can use different tools. Review the result before you
        apply it. Anyone who gets a Mirage preview link can read the draft text.
      </p>
      <details>
        <summary>Check an AI reply without running a model</summary>
        <p>
          The grammar tool describes the inputs the player accepts. It can check a number, a picture or a synth. The
          first command prints the rules for a picture. The second supplies a sample reply.
        </p>
        <Snippet
          title="Source folder / check the picture instructions"
          code={`node apps/player/tools/grammar.ts --target picture --schema
printf '%s\\n' '[{"layer":"mist","amount":"kick"}]' | node apps/player/tools/grammar.ts --target picture --check`}
        />
        <p>
          Look for <code>(stack (mist kick))</code>. The tool converts the picture to graphics code without drawing a
          frame. This tells you that the player understands the proposal. You still decide if you want the result.
        </p>
      </details>
      <h3>Give an assistant limited permission</h3>
      <p>
        Suppose Jane wants an assistant to sign up to five draft proposals in three days. Jane can sign a{' '}
        <strong>delegation</strong>, a record that gives the assistant’s key that permission.
      </p>
      <p>
        Use <code>xpscapes delegate grant --help</code> to see the options. Each proposal has a number. The reader
        checks the signature, the type of work, the number and the date. With <code>--accept</code>, the reader can
        detect another proposal that reuses a number.
      </p>
      <p>
        This permission cannot approve a release, record a meeting, change contact permissions or replace Jane’s keys. A
        separate branch keeps edits apart. It cannot stop a program from reading files that its operating system account
        can access.
      </p>
    </>
  )
}

export function Trouble() {
  return (
    <>
      <details>
        <summary>I see the picture but hear no sound.</summary>
        <p>
          Select <strong>Play</strong> in the studio or <strong>Play one bar</strong> in this guide. Check whether the
          browser tab is muted. Check the output device, master volume and instrument level.
        </p>
      </details>
      <details>
        <summary>The studio looks different from the homepage.</summary>
        <p>
          On <code>main</code>, <code>pnpm player</code> opens First Light unless you choose another Scape with{' '}
          <code>XPSCAPES_SCAPE</code>. The command <code>pnpm site</code> starts the website. Its homepage runs Mirage
          with a custom editor and WebGL 2 graphics. The full player uses WebGPU. If it cannot draw the picture, check
          whether your browser supports WebGPU and the player supports the required effects.
        </p>
      </details>
      <details>
        <summary>The terminal cannot find a file under apps/.</summary>
        <p>
          Open the <a href="#source">full source folder</a>. Check that it contains <code>apps/player</code>. A
          standalone project like River uses the installed client. It has no copy of the player tools.
        </p>
      </details>
      <details>
        <summary>A part sounds different after I copy it.</summary>
        <p>
          Compare the tempo, musical key and scale in the two Scapes. Check the files the part reads. Preview the part
          in the receiving Scape before you keep it. See <a href="#reuse">Storage and reuse</a>.
        </p>
      </details>
      <details>
        <summary>Which files should I send?</summary>
        <p>
          For playback, send the <code>.scape</code> package. For a signed release, include the proof. Help the other
          person check your public ID separately. To share a custom player or the history of changes, share the source
          branch. Review any executable code before running it.
        </p>
      </details>
      <details>
        <summary>The signature check failed.</summary>
        <p>
          Check that the package and proof came from the same release. Compare the branch, owner IDs and approval rules
          with the ones you saved. Keep your last accepted copy. Contact the owners before replacing any trusted
          records. <a href="#releases">Try the five example checks</a> to see why a check can fail.
        </p>
      </details>
      <div className={s.next}>
        <a href="/">
          Play Mirage <Icon name="next" />
        </a>
        <a href="/explore">
          Explore Scapes <Icon name="next" />
        </a>
        <a href="/tools">
          Get the tools <Icon name="next" />
        </a>
      </div>
    </>
  )
}
