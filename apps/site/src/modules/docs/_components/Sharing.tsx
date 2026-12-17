import { Icon } from '@/app/Icons'
import { SocialLab } from './Labs'
import { Snippet } from './Tools'
import s from './Guide.module.css'

export function People() {
  return (
    <>
      <p>
        You know Ben from a workshop. In your address book you call him “Ben from the print shop”. Jane calls the same
        person “Dad”. These private names, sometimes called <strong>petnames</strong>, can point to the same person ID.
        Neither of you needs to win a global username.
      </p>
      <p>
        The social graph is the set of connections you can establish from the records you hold. A server can help you
        find a file. People you recognize give you a reason to look for it. Your decision to trust somebody for an
        introduction gives them no right to approve your work or read a private draft.
      </p>
      <h3>How an introduction works</h3>
      <ol>
        <li>
          <strong>Save a contact.</strong> Compare Ben’s full ID and save his public key log in the{' '}
          <a href="/tools#companion">companion</a>. Your note and local name stay on your device.
        </li>
        <li>
          <strong>Check a meeting.</strong> A signed <code>met</code> record states who met whom and how. The protocol
          allows at most 90 days for an in-person meeting record and 30 days for an online one. Only an in-person record
          qualifies for the shared-friend rule. A signature establishes who made the claim. You decide how much weight
          it deserves.
        </li>
        <li>
          <strong>Check permission.</strong> To find Jane through Ben, their link needs signed discovery permission in
          both directions, an in-person meeting and no exclusion of you by Jane. Each author can choose the links they
          allow.
        </li>
      </ol>
      <p>
        Try the two-hop rule below. The example passes fictional facts to the protocol’s <code>isPath</code> function.
        It assumes the signatures and dates have already been checked. It reads no contacts.
      </p>
      <SocialLab />
      <p>
        The protocol can check expiry and signed withdrawals. A withdrawal lists salted hashes that a holder can compare
        with the record. The current companion checks dates on import. It computes paths between contacts already stored
        locally without rechecking all expiry and withdrawal data. Treat that result as a local preview.
      </p>
      <h3>How work reaches an inbox</h3>
      <p>
        When the companion pulls a node catalog, a matching owner ID puts work from a saved contact in Following. Other
        work can appear in Open Showcase. The pull does not automatically fetch friends of friends or check an owner’s
        proof. An introduction needs a separate offer.
      </p>
      <p>
        The local selection function groups repeat offers by author, gives direct follows priority over duplicate
        introductions and takes turns across introducers. Each has a limit. A thousand proposals attributed to one
        person compete for one author place in that period. You can mute a person, a route or a topic on a route. These
        rules limit who gets your attention. They cannot guarantee a network free of bots.
      </p>
    </>
  )
}

export function Ideas() {
  return (
    <>
      <p>
        A diff might say that a number changed from 0.55 to 0.8. It cannot tell you that Jane wanted the eye to open
        when the room went quiet. Ben may want to carry that idea into his own work without taking a single line of
        Jane’s code.
      </p>
      <h3>Give an idea its own history</h3>
      <p>
        Choose the wording you want to share. <code>publicIdea</code> makes a file named{' '}
        <code>statements/idea-&lt;digest&gt;.json</code>. Each reply can link to earlier ideas by their hashes. An
        optional <code>work</code> field names a public manifest. Two works can carry the same idea.
      </p>
      <Snippet
        title="Terminal / from the full repository"
        code={`node --input-type=module <<'JS'
import { publicIdea, readIdeas } from './packages/scape-core/src/modules/package/_domain/ideas.ts'
const a = await publicIdea({ text: 'Open the eye when the room goes quiet.' })
const b = await publicIdea({ text: 'What if it opens a page of a book?', parents: [a.id] })
const files = new Map([[b.path, b.bytes], [a.path, a.bytes]])
console.log(await readIdeas(files))
JS`}
      />
      <p>
        The reader reconstructs the trail in parent order. Omit the parent file and the check fails. An approved package
        binds the selected trail. That approval alone cannot tell you who wrote each line. Leave private journals,
        conversations and private file IDs out of the selection.
      </p>
      <h3>Let an AI propose a change</h3>
      <p>
        An assistant with access to your working files can inspect dependencies, suggest a Pal expression or help
        implement a plugin. Keep it in a separate working folder with only the files and permissions you mean to share.
        A separate branch protects history. It cannot prevent a process from reading other files on the same computer.
      </p>
      <p>
        The Model Context Protocol (MCP) lets an AI client call tools an application offers. Each application defines
        its own operations. The <a href="/tools#mcp">Mirage adapter and interactive example</a> edit a draft for the
        homepage. The draft format belongs to Mirage. The adapter has no operation to sign a release or push a branch.
      </p>
      <p>
        In the browser, <strong>Create with AI</strong> lets you bring a reply from another chat, choose an available
        browser model or connect a local service. Check which text and files your provider receives. Review the proposed
        change before applying it. Draft text can become readable in exported files and preview links.
      </p>
      <h3>Check a model’s output against the language</h3>
      <p>
        The player’s grammar tool exports a schema for a number, a picture or a synth. A model can use that schema to
        constrain its answers. You can check a reply locally with no model connected.
      </p>
      <Snippet
        title="Terminal / from the full repository"
        code={`node apps/player/tools/grammar.ts --target picture --schema
printf '%s\\n' '[{"layer":"mist","amount":"kick"}]' | node apps/player/tools/grammar.ts --target picture --check`}
      />
      <p>
        The second command produces <code>(stack (mist kick))</code> and reports the required vocabulary. It compiles
        the picture without rendering a frame. The check tells you whether this player understands the proposal. You
        still choose whether it belongs in the work.
      </p>
      <h3>Delegate a specific task</h3>
      <p>
        Separately, the client’s <code>delegate</code> commands can grant a software key a limited number of draft
        statements for a limited time. A verifier checks the authorized kinds, number and expiry. Accepting a numbered
        statement locally can detect a different draft presented later in the same slot.
      </p>
      <p>
        The grant gives the agent no authority to issue meeting records, change discovery consent, rotate keys or
        approve a release. An editor tool call and a signed delegation are separate actions. The person decides what to
        publish.
      </p>
    </>
  )
}

export function Trouble() {
  return (
    <>
      <details>
        <summary>I see the picture but hear nothing.</summary>
        <p>
          Start sound from a button or keyboard gesture. Check the master volume, the instrument level and the output
          device. In Mirage, the opening recording plays before the beat starts.
        </p>
      </details>
      <details>
        <summary>The studio and the site look different.</summary>
        <p>
          <code>pnpm player</code> runs the Scape in the current branch. <code>pnpm site</code> runs the website with
          the bundled Mirage example. For pictures in the full player, check WebGPU support and the required
          capabilities.
        </p>
      </details>
      <details>
        <summary>A borrowed expression sounds different.</summary>
        <p>
          Inspect the entry with <code>--entry</code>. Check its signals, missing files, ambient key and scale, tempo
          and the language of the receiving Scape. A preview requires matching language versions.
        </p>
      </details>
      <details>
        <summary>Which file should I send?</summary>
        <p>
          Send a package for playback. Include a detached proof for an approved release. Agree on trust records
          separately. Share a source branch if someone needs the custom harness or wants to study its history. A saved
          HTML page contains executable code. Only open one from a source you trust.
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
    </>
  )
}
