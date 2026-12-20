import { MirageLab } from '@/modules/docs/_components/MirageLab'
import { cliDownload } from '@/modules/downloads/_domain/manifest'
import { desktopRelease } from '@/modules/downloads/_domain/downloads'
import { Icon, Star } from '../Icons'
export const metadata = { title: 'Tools' }
export default function Tools() {
  const cli = cliDownload()
  const desktop = desktopRelease(process.env)
  return (
    <main id="main" className="container inner">
      <p className="eyebrow">
        <Star />
        Tools
      </p>
      <h1>Take it with you.</h1>
      <p className="lead">
        A Scape can travel as a single file. Play it offline, take a sound apart or make your own version.
      </p>
      <section className="row">
        <p className="eyebrow">01 / Play</p>
        <div>
          <h2>Offline viewer</h2>
          <p>
            Save the viewer and a Scape. Open <code>viewer.html</code> in Chrome, then choose the Scape. The controls
            change the session. Your original stays intact.
          </p>
          <a className="button green" href="/viewer.html" download="viewer.html">
            Download viewer <Icon name="download" size={18} />
          </a>
          <a className="text-link" href="/mirage.scape" download>
            Get Mirage <Icon name="download" size={18} />
          </a>
          <details>
            <summary>How to check a release</summary>
            <p>
              If you only want to play the file, you can skip this check. To check who approved a release, get the
              owner’s proof file. You also need a trust file. It lists the owners and approval rules you expect.
            </p>
            <p>
              Confirm those owners with someone you know. If a stranger supplies both files, they could name themselves
              as the owner.
            </p>
            <p>
              Open <strong>Verify owner approval</strong>. Select <strong>Your trust file</strong> and{' '}
              <strong>Release proof</strong> first. Then select the <code>.scape</code> file.{' '}
              <a className="text-link" href="/docs#releases">
                Try the three sample files
              </a>
              .
            </p>
          </details>
          <p>
            Server offline? With a signed server list and the release ID, you can{' '}
            <a className="text-link" href="/explore#recover">
              look for a verified copy
            </a>{' '}
            on another server.
          </p>
        </div>
      </section>
      <section className="row" id="cli">
        <p className="eyebrow">02 / Make</p>
        <div>
          <h2>Command line</h2>
          <p>
            The command line client runs in your terminal. Use it to make a project, test changes and put the files into
            a package.
          </p>
          {cli ? (
            <>
              <a className="button glass" href={'/cli/' + cli.file} download>
                Download CLI {cli.version} <Icon name="download" size={18} />
              </a>
              <a className="text-link" download href={'/cli/' + cli.file + '.sha256'}>
                Checksum <Icon name="download" size={18} />
              </a>
              <details>
                <summary>Install with Node.js 24.7 or later</summary>
                <p>
                  Save both files in the same folder. On macOS or Linux, open that folder in a terminal. Check that the
                  download matches the checksum.
                </p>
                <pre>shasum -a 256 -c {cli.file}.sha256</pre>
                <p>
                  Continue only if you see <code>OK</code> and trust the download site. A checksum can detect a damaged
                  file. Anyone who can change both files can also change the checksum.
                </p>
                <pre>
                  npm install -g ./{cli.file}
                  {'\n'}xpscapes doctor
                </pre>
                <code>SHA-256 {cli.sha256}</code>
              </details>
            </>
          ) : (
            <p className="availability">
              This build has no client download. You can{' '}
              <a className="text-link" href="/docs#source">
                build the client from source
              </a>{' '}
              if you have the project files.
            </p>
          )}
          <h3>Check a CLI archive offline</h3>
          <p>
            Save the checker on a device you trust. Open the file in Chrome with the network off. Choose your{' '}
            <code>.tgz</code> file and enter a SHA-256 checksum you got separately. The checker compares the bytes
            without running the program.
          </p>
          <a className="button glass" href="/verify.html" download="verify.html">
            Download offline checker <Icon name="download" size={18} />
          </a>
          <a className="text-link" href="/verify.html">
            Open checker
          </a>
          <details>
            <summary>What do owner signatures prove?</summary>
            <p>
              A checksum can tell you if a file changed. A signed release also tells you whether the owners you trust
              approved those bytes. The current website build comes with a checksum. It has no published owner
              signatures yet.
            </p>
            <p>
              For a signed CLI release, choose <strong>Owner signatures</strong>. Add the description and proof. The
              checker starts with the project’s first policy and follows any changes of owners. It checks whether those
              owners gave the signing team permission to publish this release.
            </p>
            <p>
              If records are missing, run the command shown by the checker on a connected device. If you have no node
              configured, add <code>--node &lt;address&gt;</code> with the address of a node you trust.
            </p>
            <p>
              Bring <code>evidence.json</code> back to this device and choose it under <strong>Evidence</strong>. The
              file can supply records. It cannot change the first policy. If the checker has no first policy, you need a
              new copy of the checker that includes it.
            </p>
            <p>
              The checker saves nothing between checks. A valid signature can belong to an older release. Use the CLI to
              compare a download with the last release you accepted.
            </p>
            <p>
              If an owner retired a signing device, you may need proof that the owner kept a later release in the same
              history. In the checker, open <strong>Checking an older release</strong> and choose the proofs from the
              next release through the one the owner kept. You can choose the files in any order.
            </p>
            <p>
              If the signed description includes a source tree ID, you can also{' '}
              <a className="text-link" href="/docs#source-files">
                compare the source files
              </a>
              . Use a separate uncompressed Git archive (<code>.tar</code>) for this step. The CLI download ends in{' '}
              <code>.tgz</code>.
            </p>
          </details>
          <details id="live-mcp">
            <summary>Edit a live Scape with your AI</summary>
            <p>
              Client 0.3.0 introduced <code>xpscapes mcp</code>. It lets an AI app read, change and delete entries in
              one Scape folder. For suggestions you can review before applying, use the{' '}
              <a className="text-link" href="#package-mcp">
                package tools
              </a>{' '}
              instead.
            </p>
            <p>
              Add a local Model Context Protocol (MCP) server in your AI app. Choose standard input and output (stdio).
              If the app accepts JSON, use this example. Replace the example path with the full path to your Scape
              folder.
            </p>
            <pre>
              {JSON.stringify(
                {
                  mcpServers: { river: { command: 'xpscapes', args: ['mcp', '/path/to/river', '--label', 'studio'] } },
                },
                null,
                2,
              )}
            </pre>
            <p>
              Run <code>xpscapes dev</code> in that folder to see edits as they happen. The player keeps the edit
              history in <code>.scape-live/</code>. The label helps you find changes. Any program can use that label.
              These tools cannot sign a release.
            </p>
          </details>
          <a className="text-link" href="/docs#local">
            Make your first Scape <Icon name="next" />
          </a>
        </div>
      </section>
      <section className="row" id="companion">
        <p className="eyebrow">03 / Contacts</p>
        <div>
          <h2>Desktop companion</h2>
          <p>
            Exchange contact details with a{' '}
            <a className="text-link" href="/identity#meet">
              Meet QR code
            </a>
            , find your contacts’ work on a server and keep encrypted files on your computer.{' '}
            <a className="text-link" href="/docs#network">
              See how to add a contact
            </a>
            .
          </p>
          {desktop ? (
            <>
              <a className="button glass" href={desktop.url} rel="noreferrer">
                Download desktop app <Icon name="download" size={18} />
              </a>
              <details>
                <summary>Check the download</summary>
                <code>SHA-256 {desktop.sha256}</code>
              </details>
            </>
          ) : (
            <p className="availability">No desktop installer is available in this build.</p>
          )}
          <a className="text-link" href="/identity">
            Create your identity <Icon name="next" />
          </a>
          <details>
            <summary>Start the companion from source</summary>
            <p>
              Follow the{' '}
              <a className="text-link" href="/docs#source">
                source setup instructions
              </a>
              . If your copy includes <code>apps/vault</code>, run this command from the project folder.
            </p>
            <pre>node apps/vault/src/server.ts</pre>
            <p>Open the local address that the companion prints in your terminal. Use the same computer.</p>
          </details>
          <details>
            <summary>Can I sign with the same identity as the client?</summary>
            <p>
              Yes. Start both programs with the same data folder. By default they use <code>~/.xpscapes</code>. If you
              set <code>XPSCAPES_HOME</code>, set it to the same folder for both. Run <code>xpscapes init --show</code>.
              Compare the full person ID with the one under <strong>Identity</strong> in the companion.
            </p>
            <p>
              If the companion has no identity, check the folder first. To bring a log from another folder, select only
              the public <code>identity/keylog.json</code> file under <strong>Import Key Log JSON</strong>. Choose{' '}
              <strong>Import &amp; Verify Key Log</strong>. Check the ID again. Stop if the IDs differ.
            </p>
            <p>
              To sign, connect your security key. Check the full path under <strong>Primary Security Key Handle</strong>
              . The matching public <code>.pub</code> file must sit beside the handle. If you change this path and
              select <strong>Save Local Settings</strong>, the client uses the new setting too.
            </p>
          </details>
        </div>
      </section>
      <section className="row" id="package-mcp">
        <p className="eyebrow">04 / Edit</p>
        <div>
          <h2>Build a Scape with your AI</h2>
          <p>
            In{' '}
            <a className="text-link" href="/explore">
              Explorer
            </a>
            , select <strong>New Scape</strong> and
            <strong> Pal expressions</strong>. Give it a title. Choose <strong>Create in this tab</strong> and then
            <strong> Ask your AI for a new expression</strong>.
          </p>
          <p>
            Try “Write a quiet plucked melody with a pause after every third note.” Copy the prompt into your chat.
            Paste the JSON reply into Explorer. Choose <strong>Review suggestion</strong> to see the file your AI
            proposed. Select <strong>Preview copy</strong> to listen. Choose <strong>Keep change</strong> to add the
            melody.
          </p>
          <p>
            Try another request to add a picture. Each request uses the current package ID. The prompt leaves out your
            title, other entries and files. Select <strong>Download draft</strong> to keep your work.
          </p>
          <h3>Ask for a change to one control</h3>
          <p>
            In{' '}
            <a className="text-link" href="/explore">
              Explorer
            </a>
            , open a package or select <strong>Try Iris</strong>. Select a part, then a numeric control. In Iris, try{' '}
            <code>synth/prism</code> and <code>cutoff</code>.
          </p>
          <p>
            Open <strong>Ask your AI about this control</strong>. Try “Set the cutoff to 1740 Hz. Use the shared input
            so the eye opens too.” Copy the prompt into your chat and paste its JSON reply. Select{' '}
            <strong>Review suggestion</strong>.
          </p>
          <p>
            Check which files the edit affects. Select <strong>Preview copy</strong> to try it, then{' '}
            <strong>Keep change</strong> and <strong>Download copy</strong>. You can discard the suggestion at any time
            before you keep it.
          </p>
          <details>
            <summary>Use a model on this computer</summary>
            <p>
              Choose an installed browser model if your browser offers one. Or start a local model that supports OpenAI
              chat completions and tool calls. Choose <strong>Model on this computer</strong>. Enter the port and model
              name.
            </p>
            <p>
              The browser sends the prompt and the tool description to <code>127.0.0.1</code> on that port when you
              press <strong>Send to local model</strong>. The server must accept requests from this site. Check whether
              the model forwards requests to another service.
            </p>
          </details>
          <details>
            <summary>Give a desktop MCP client access to one package</summary>
            <p>
              Install the{' '}
              <a href="/docs#source" className="text-link">
                source files
              </a>
              . In your AI app, add a local MCP server. Replace both paths with full paths on your computer.
            </p>
            <pre>
              {JSON.stringify(
                {
                  mcpServers: {
                    'xp-controls': {
                      command: 'node',
                      args: [
                        '/absolute/path/to/xpscapes/apps/site/tools/mcp.mjs',
                        '--package',
                        '/absolute/path/to/iris.scape',
                      ],
                    },
                  },
                },
                null,
                2,
              )}
            </pre>
            <p>
              This server reads the file once. Your AI can see the package ID, Pal version, control names, values and
              limits across that package. It cannot use these tools to open other files, write to disk or publish your
              work. For a single control, use the copy and paste method above.
            </p>
            <p>
              To start from an empty package, use <strong>Download draft</strong> and give the server the path to it.
              Ask “Get the package ID with scape_controls. Call scape_suggest_expression to propose a plucked melody.
              Give me the JSON result.” Paste it under <strong>Ask your AI for a new expression</strong>.
            </p>
            <p>
              Try “Use scape_controls to find cutoff. Use scape_propose to suggest 1740 Hz in shared mode. Show me the
              JSON result.” Paste that result under the same control in Explorer. A different package ID means the file
              changed. Restart the server with the new file before asking again.
            </p>
          </details>
        </div>
      </section>
      <section className="row" id="mcp">
        <p className="eyebrow">05 / Create</p>
        <div>
          <h2>Try AI with Mirage</h2>
          <p>
            Mirage is the Scape on the homepage. Its editor can ask an AI to change a draft. The tools below belong to
            Mirage. Each Scape can define its own tools.
          </p>
          <p>
            Choose{' '}
            <a className="text-link" href="/">
              Create with AI
            </a>{' '}
            on the home page. Copy a prompt into any chat, then paste the reply for review. You decide whether to
            include the current draft.
          </p>
          <p>
            You can also choose an installed browser model when available. For a local model, run an OpenAI-compatible
            server with tool support. Enter the model name and port. The browser sends the prompt to 127.0.0.1 on your
            device. The server must allow requests from this site.
          </p>
          <details open>
            <summary>Connect an MCP client</summary>
            <p>
              The{' '}
              <a className="text-link" href="/docs#agents">
                Model Context Protocol (MCP)
              </a>{' '}
              lets your AI app call Mirage’s editing tools. Follow the{' '}
              <a className="text-link" href="/docs#source">
                source setup instructions
              </a>
              . Start the website on port 3492.
            </p>
            <pre>pnpm --dir apps/site dev -H 127.0.0.1 -p 3492</pre>
            <p>
              Leave the site running. In your AI app, add a local MCP server. Replace the example path below with the
              full path to <code>mcp.mjs</code> on your computer. This example uses standard input and output.
            </p>
            <pre>
              {JSON.stringify(
                {
                  mcpServers: {
                    'xp-scapes': { command: 'node', args: ['/absolute/path/to/xpscapes/apps/site/tools/mcp.mjs'] },
                  },
                },
                null,
                2,
              )}
            </pre>
            <p>
              Try “Use scape_create to build a pirate radio station in a drowned city. Change the rhythm as the water
              rises. Return a scape_link so I can play it.”
            </p>
            <p>
              The server keeps one draft in memory. Anyone with the preview link can read the complete draft. Open the
              link on the same computer. Save your work before you close the session.
            </p>
          </details>
          <details id="example">
            <summary>Try a Mirage tool call here</summary>
            <p>
              Change the text or tempo and choose <strong>Run locally</strong>. This example starts from the same draft
              each time. It uses the homepage validator without contacting an AI. Try a tempo of 171 to see Mirage
              reject a value outside its range.
            </p>
            <MirageLab />
          </details>
        </div>
      </section>
    </main>
  )
}
