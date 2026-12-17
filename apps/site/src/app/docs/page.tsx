import { Icon, Star } from '../Icons'
import { Contents, Snippet, ToolLab } from '@/modules/docs/_components/Tools'
import { LessonProvider, Demo, Files, PackageLab } from '@/modules/docs/_components/Iris'
import s from '@/modules/docs/_components/Guide.module.css'

export const metadata = {
  title: 'Docs',
  description: 'Play a Scape, inspect its expressions, edit a synth, run a story tool and verify a portable package.',
}

const topics = [
  ['overview', 'What is XP Scapes?'],
  ['local', 'Run a Scape'],
  ['language', 'Read the language'],
  ['controls', 'Trace a control'],
  ['performance', 'Sound and picture'],
  ['extensions', 'Extend the harness'],
  ['reuse', 'Package and reuse'],
  ['people', 'Identity and trust'],
  ['agents', 'Your AI and MCP'],
  ['reference', 'Troubleshooting'],
] as const

function Chapter({ index, title, children }: { index: number; title?: string; children: React.ReactNode }) {
  const [id, label] = topics[index]!
  return (
    <section id={id} tabIndex={-1} aria-labelledby={id + '-heading'}>
      <a className={s.kicker} href={'#' + id}>
        <Star />
        {String(index + 1).padStart(2, '0')} / {index === 0 ? 'Documentation' : label}
      </a>
      {index === 0 ? (
        <h1 id={id + '-heading'}>
          What is XP Scapes<span>?</span>
        </h1>
      ) : (
        <h2 id={id + '-heading'}>{title}</h2>
      )}
      {children}
    </section>
  )
}

export default function Docs() {
  return (
    <main id="main" className={s.guide}>
      <Contents topics={topics} />
      <div className={s.reader}>
        <LessonProvider>
          <Chapter index={0}>
            <p className={s.lead}>
              A <strong>Scape</strong> is a story you can play, change and pass on. XP Scapes gives you a language to
              connect sound, images and interaction, and a program to run them together.
            </p>
            <p>
              Try Iris. Move the slider to open the eye and raise the synth’s filter cutoff. Play a bar, turn the glow
              down and play it again.
            </p>
            <Demo />
            <p>
              The diagram shows the size of the eye. The sound comes from the Scape’s synth. Both read the same number.
              You can <a href="#language">inspect its files</a> or <a href="#reuse">download your version</a> below.
            </p>
            <h3>Who makes a Scape?</h3>
            <p>
              Imagine two people in a room. One writes a melody. The other moves a light and hears the melody change.
              The person at the light is now composing. XP stands for experience.
            </p>
            <dl>
              <dt>Player</dt>
              <dd>The person who changes a Scape with a gesture, a control, a line of code or a request to an AI.</dd>
              <dt>Content</dt>
              <dd>Named expressions and media. They define the instruments, pictures and how they respond.</dd>
              <dt>Harness</dt>
              <dd>
                The program that reads content, keeps time, draws frames, schedules notes and builds controls. It runs
                the operations supplied by plugins.
              </dd>
              <dt>Branch</dt>
              <dd>
                The complete working Scape in Git. A commit fixes a version of its content, harness and plugins
                together.
              </dd>
            </dl>
            <p>
              The <a href="/">home page</a> plays a different Scape, Mirage. Choose <strong>Take the red pill</strong>{' '}
              to start it. In the last scene choose <strong>Write the ending</strong>, change one line and apply it. Use{' '}
              <strong>Remix → Share</strong> to keep a copy.
            </p>
          </Chapter>

          <Chapter index={1} title="Start with a working branch">
            <p>
              Use a checkout of the XP Scapes repository, Node.js 24 and pnpm 10.29.3. Run the shell examples from the
              repository root. They assume a POSIX shell.
            </p>
            <Snippet
              title="Terminal / start the studio"
              code={`pnpm install --frozen-lockfile
pnpm player`}
            />
            <p>
              Open the URL the server prints. The main checkout normally uses <code>localhost:5181</code>. You will see{' '}
              <strong>First Light</strong>, the starter Scape on <code>main</code>. Open <code>/output.html</code> for a
              separate picture or <code>/remote.html</code> for the controller. Stop the server with Ctrl+C.
            </p>
            <h3>Make a version you can keep</h3>
            <p>
              Each Scape has a long-lived branch named <code>scape/&lt;name&gt;</code>. A worktree gives you a folder
              with that branch checked out. Pick a new name for your piece. This example uses <code>river</code>.
            </p>
            <Snippet
              title="Terminal / create a Scape"
              code={`pnpm work:scape river --from HEAD
cd "$(pnpm --silent work:path river)"
pnpm work:open`}
            />
            <p>
              <code>--from HEAD</code> starts from the current commit. Uncommitted work stays in the old folder. Run it
              from an existing Scape to fork that version. In the new folder change the title in <code>scape.pal</code>{' '}
              to <code>(scape "River")</code> if you started from First Light. Preserve the language and capability
              fields of other Scapes.
            </p>
            <p>
              Edit a content file while the studio runs. Inspect <code>git diff</code>, then commit the files you want
              to keep on the Scape branch. The shared version changes when you push that branch. A browser download
              leaves Git untouched.
            </p>
          </Chapter>

          <Chapter index={2} title="Read one file at a time">
            <p>
              Pal uses Lisp syntax. A <code>.pal</code> file contains one expression. The path below{' '}
              <code>content/</code>, without the extension, is its name. <code>content/control/glow.pal</code> becomes{' '}
              <code>control/glow</code>. A media file such as <code>content/assets/apollo.glb</code> has the name{' '}
              <code>assets/apollo</code>.
            </p>
            <p>
              These six files form the Iris example. Select <code>control/glow</code> to see what reads it. Select{' '}
              <code>band/keys</code> to see what it needs. The inspector follows dependencies through intermediate
              files.
            </p>
            <Files />
            <h3>Read a filter from the inside out</h3>
            <ol>
              <li>
                Numbers such as <code>300</code> are literal values. A quoted string such as <code>"Iris"</code> is
                text. A bare name can refer to a file, a signal or a word in scope.
              </li>
              <li>
                In a calculation the operator comes first. <code>(* 1800 control/glow)</code> multiplies the value in
                the file by 1,800.
              </li>
              <li>
                The outer <code>+</code> adds 300. With glow at 0.55, the result is 1,290 Hz.
              </li>
              <li>
                In <code>(filter lowpass :cutoff …)</code>, <code>lowpass</code> selects the filter type. The name{' '}
                <code>:cutoff</code> gives the result a job. Higher frequencies become quieter above that point.
              </li>
            </ol>
            <p>
              The header <code>scape.pal</code> sits outside content. It selects language 1 by default. Iris selects 2.
              The reader knows both versions. Changing the Git branch can change the harness itself. Changing a header
              selects a language that the installed harness already understands.
            </p>
          </Chapter>

          <Chapter index={3} title="Follow an edit through the graph">
            <p>
              The studio inspects an expression and the operations it calls. It can show level, pitch and envelope
              controls for a synth, or panels and glow for a picture. The ranges and units come from the operation
              definitions. The homepage exposes a smaller set for its story.
            </p>
            <p>
              In First Light, <code>control/glow</code> contains <code>(swell)</code>. Its definition in{' '}
              <code>content/words/swell.pal</code> reads the clock signal <code>bars</code>. This gives the light a
              rhythm. See which other entries will change before you edit it.
            </p>
            <Snippet
              title="Terminal / First Light"
              code={`node apps/player/tools/scape.ts --entry control/glow --bars 2
node apps/player/tools/scape.ts --control 'control/glow#@swell:length' --value 8 --bars 2`}
            />
            <p>
              The second command previews <code>(swell :length 8)</code> in memory. At bar 2 the result changes from
              0.85 to 0.5. Each reader of glow receives the new value. To change only the synth, edit its own oscillator
              level instead.
            </p>
            <p>
              In the live studio an ordinary slider writes to the file. Use <strong>Audition</strong> to preview a
              change and <strong>Keep edit</strong> to save it. If a replacement expression cannot be read, the live
              environment reports a fault and keeps the previous valid form. Fix the source and save again.
            </p>
          </Chapter>

          <Chapter index={4} title="From one note to one frame">
            <p>
              Open <code>band/keys</code> in the <a href="#language">Iris inspector</a>. The first name points to{' '}
              <code>synth/prism</code>, a patch with two oscillators, a filter and an envelope.
            </p>
            <ol>
              <li>
                The clock divides a bar into 16 steps. At 120 BPM a sixteenth note takes 125 ms. A zero plays the root
                of the scale. A dot is a rest.
              </li>
              <li>
                At a hit the player reads the scale degree, evaluates the patch and schedules a note.{' '}
                <code>:gate 3</code> holds it for three steps. <code>:level 0.45</code> sets the instrument level. The
                envelope controls its attack, decay, sustain and release.
              </li>
              <li>
                Visual layers can read the same entries, along with signals such as <code>bars</code> and{' '}
                <code>kick</code>. The expression <code>(+ 0.1 (* 0.2 control/glow))</code> sets the eye size.{' '}
                <code>stack</code> combines the layers.
              </li>
              <li>
                The full player compiles the picture for WebGPU. Mirage has a dedicated WebGL 2 renderer for its model
                and story. The guide’s eye is a diagram. Open Iris in the full player below to see its complete picture.
              </li>
            </ol>
            <p>
              Look in <code>apps/player/src/modules/audio</code> for the audio clock and mixer. The studio’s live
              environment is in <code>apps/player/src/modules/studio/live</code>. The language reader and picture
              compiler live in <code>packages/scape-core/src/modules/lisp</code>.
            </p>
          </Chapter>

          <Chapter index={5} title="Decide where a new idea belongs">
            <dl>
              <dt>Content</dt>
              <dd>
                Start here. Combine existing operations, define a reusable word in <code>content/words/</code>, or add a
                sound, model or image. A new combination of oscillators is a patch.
              </dd>
              <dt>Plugin</dt>
              <dd>
                Add an operation when the language lacks it. A new oscillator algorithm belongs in the synthesis plugin.
                A new voice or picture layer needs an implementation and parameter descriptions. Register it in{' '}
                <code>packages/plugins/index.ts</code> and rebuild the player.
              </dd>
              <dt>Harness</dt>
              <dd>
                Change the reader, clock or control generator when the same rule must apply across operations. A branch
                can carry its own implementation. Compare it with the common ancestor before sharing a capability with
                other Scapes.
              </dd>
            </dl>
            <p>
              A name such as <code>voice/synth@1</code> identifies a versioned capability. The header can list
              operations under <code>:used</code> and mark a subset as essential under <code>:requires</code>. The
              player checks these against its profile. A missing requirement blocks that playback path. Opening a
              package cannot install TypeScript plugins.
            </p>
          </Chapter>

          <Chapter index={6} title="Keep a Scape or borrow a part">
            <p>
              A <code>.scape</code> file contains a selection of files. Its <strong>manifest</strong> lists each path,
              SHA-256 digest and size in sorted order. Identical bodies travel once. A <strong>pin</strong> is the
              digest you expect for that manifest.
            </p>
            <p>
              Move tempo and watch the first digest change. The second identifies the synth and everything it reads. The
              synth has no tempo input, so its digest stays fixed. Change glow and both digests change. The controls
              also update the <a href="#overview">opening example</a>.
            </p>
            <PackageLab />
            <p>
              A <strong>closure</strong> includes an entry’s dependencies and the context needed to interpret them. A
              band can depend on the host’s key, scale and tempo by convention. Auditioning a borrowed part keeps the
              receiving Scape’s settings. Check the result in that context.
            </p>
            <dl>
              <dt>
                <code>form1:</code>
              </dt>
              <dd>
                Identifies a parsed expression on request. A name in a Pal file still resolves through the Scape’s
                scope.
              </dd>
              <dt>
                <code>closure1:</code>
              </dt>
              <dd>
                Identifies the resolved selection, including its language, normalized expressions, context, media
                identities and signals.
              </dd>
              <dt>
                <code>sha256:</code>
              </dt>
              <dd>
                Identifies exact bytes. A manifest pin covers the selected paths and files. It does not say who created
                them or who may reuse them.
              </dd>
            </dl>
            <h3>Make a package from a reviewed list</h3>
            <p>
              This example uses Mirage’s local file list. Inspect it before packing. Include every asset your entries
              need. The output goes to a new temporary folder.
            </p>
            <Snippet
              title="Terminal / pack, check and select"
              code={`out=$(mktemp -d)
src=apps/site/examples/mirage
cat "$src/selection.json"
pin=$(node apps/player/tools/package.ts pack "$out/mirage.scape" "$src" "$src/selection.json")
node apps/player/tools/package.ts check "$out/mirage.scape" "$pin"
node apps/player/tools/reuse.ts "$out/mirage.scape" words/tide --pin "$pin" --save "$out/tide.json"`}
            />
            <p>
              Expect <code>pinMatched</code> to be true. The final command saves reference metadata. A static reference
              pins a selection. A dynamic reference uses a signed release and your trust records to check a candidate
              update. With a saved reference, it accepts the same release or its direct successor. Playback never
              fetches a new version on its own.
            </p>
            <p>
              For an editable copy of a local expression, run{' '}
              <code>node apps/player/tools/scape.ts --entry control/glow --export "$out/glow"</code> from First Light.
              The new folder contains the control and its word definition.
            </p>
          </Chapter>

          <Chapter index={7} title="Check the work and the person separately">
            <p>
              You can play without an account. If someone sends you a Scape, decide what you need to establish before
              you trust the copy.
            </p>
            <ol>
              <li>
                <strong>Integrity.</strong> Check the package with a pin you obtained independently. An internal
                checksum detects corruption. Anyone who replaces the content can calculate a new checksum.
              </li>
              <li>
                <strong>Authorship.</strong> A signed release binds the manifest to a project, branch and source
                revision. You supply a detached proof and your own trust file with the expected project, branch, owner
                policy and key logs.
              </li>
              <li>
                <strong>Freshness.</strong> Without a trusted checkpoint a valid signature can describe an old version.
                A checkpoint lets the reader check continuity with a release you have already seen.
              </li>
            </ol>
            <Snippet
              title="Terminal / with your own release files"
              code="node apps/player/tools/package.ts verify work.scape work.proof.json trust.json"
            />
            <h3>Read a release from a node</h3>
            <p>
              A node serves repositories, mirrors and releases. In <a href="/explore">Explorer</a>, enter its HTTPS
              origin without a path. A local server can use HTTP on localhost. Choose <strong>Connect</strong> to read{' '}
              <code>/api/v1/catalog</code>. The node sees the requests you send.
            </p>
            <p>
              Choose a release and select <strong>Open in player</strong>. The player receives the Scape, its advertised
              digest and a detached proof. The node’s preview records come from the same source. Supply your own trusted
              records to check the signatures.
            </p>
            <h3>People and ideas</h3>
            <p>
              The <a href="/identity">identity page</a> explains public key records. The first key record gives a person
              a stable ID. Later signed records describe changes to their keys. A valid signature proves control of a
              key. It cannot prove that its holder is human.
            </p>
            <p>
              <code>packages/protocol</code> also defines records for meetings, withdrawals and limited delegation. The
              reader evaluates supplied evidence locally. This site does not run a global friendship directory. Keep
              private keys and recovery material off the site.
            </p>
            <p>
              To preserve an idea behind the work, an author can include a public idea statement with text and links to
              earlier ideas. Publishing such a statement is a separate choice. Private prompts stay out of that record
              unless someone explicitly includes them.
            </p>
          </Chapter>

          <Chapter index={8} title="Let your AI propose an edit">
            <p>
              The Model Context Protocol (MCP) lets an AI client call named tools. Here those tools edit a structured
              story draft. Try the request below without a model. Set <code>tempo</code> to 171 to test validation, then
              fix it and play the draft in a new tab.
            </p>
            <ToolLab />
            <p>
              This editor runs the same proposal validator as <strong>Create with AI</strong>. It starts from the
              example scene on every run. It sends no request to a model. A failed call leaves the original draft
              intact.
            </p>
            <h3>What can a tool change?</h3>
            <p>
              A story contains a title and one to eight scenes. Each scene has a title, a single line of text, a world (
              <code>stone</code>, <code>flood</code>, <code>ark</code>, <code>signal</code> or <code>bloom</code>), an
              integer tempo from 50 to 170, and light, pulse and space from 0 to 1. A melody has exactly 16 integers.
              Use −1 for a rest and 0 through 14 for scale degrees.
            </p>
            <dl>
              <dt>
                <code>scape_create</code>
              </dt>
              <dd>Start or replace the entire draft. Supply a complete story.</dd>
              <dt>
                <code>scape_read</code>
              </dt>
              <dd>Read the draft before choosing a scene. The first index is zero.</dd>
              <dt>
                <code>scape_edit</code>
              </dt>
              <dd>Send the index and changed fields. Supply all 16 steps if you edit the melody.</dd>
              <dt>
                <code>scape_append</code>
              </dt>
              <dd>Add one complete scene.</dd>
              <dt>
                <code>scape_move</code>
              </dt>
              <dd>
                Move a scene from <code>index</code> to the final position <code>to</code>.
              </dd>
              <dt>
                <code>scape_remove</code>
              </dt>
              <dd>Remove one scene by index. Keep at least one scene.</dd>
            </dl>
            <h3>Connect a client</h3>
            <p>
              On the home page choose <strong>Create with AI</strong>. Copy a prompt into a chat app and paste its JSON
              reply, use an installed browser model when available, or choose a local service. Check where the service
              sends the story. A compatible browser agent can access the draft tools after you enable them. Review the
              result before applying it.
            </p>
            <p>
              For a desktop MCP client, set the command to <code>node</code>. Pass the absolute path to the script below
              as the first argument. The optional <code>--output</code> argument selects a new story file. Use a new
              path for each session.
            </p>
            <Snippet
              title="Terminal / desktop MCP server"
              code={`node "$PWD/apps/site/tools/mcp.mjs" --output "$PWD/new-story.json"`}
            />
            <p>
              The process waits for JSON-RPC on standard input. Start with <code>scape_create</code>. Open the output
              with <strong>Open file</strong> on the homepage. The desktop server also supports <code>scape_link</code>{' '}
              when you run the website locally on port 3492. See <a href="/tools#mcp">Tools</a> for setup.
            </p>
            <p>
              The tool can change a draft. It cannot execute model code, sign a release or push to Git. The website
              stores the resulting story inside the Scape as an <code>xp/story/1</code> expression.
            </p>
          </Chapter>

          <Chapter index={9} title="Check the boundary that failed">
            <details>
              <summary>I see the picture but hear nothing.</summary>
              <p>
                Start sound from a button or keyboard gesture. Check the master volume, the instrument level and the
                output device. The first scene of Mirage waits for the recording to finish before the beat starts.
              </p>
            </details>
            <details>
              <summary>The studio and the site look different.</summary>
              <p>
                <code>pnpm player</code> runs the Scape in the current branch. <code>pnpm site</code> runs the website
                with the bundled Mirage example. For pictures in the full player, check WebGPU support and the required
                capabilities.
              </p>
            </details>
            <details>
              <summary>A borrowed expression sounds different.</summary>
              <p>
                Inspect the entry with <code>--entry</code>. Check its signals, missing files, ambient key and scale,
                tempo and the language of the receiving Scape. A preview requires matching language versions.
              </p>
            </details>
            <details>
              <summary>Which file should I send?</summary>
              <p>
                A story link contains the text and scene data and uses the default mix. A saved Scape keeps the assets
                and mix. The offline HTML includes the story editor and renderer. Only open executable HTML from someone
                you trust. A local link works on your own computer.
              </p>
            </details>
            <details>
              <summary>A signature check fails.</summary>
              <p>
                Confirm the package, proof and expected branch match. Check the owner policy, logs and last accepted
                checkpoint independently. Keep your existing trust file until you can verify the discrepancy.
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
          </Chapter>
        </LessonProvider>
      </div>
    </main>
  )
}
