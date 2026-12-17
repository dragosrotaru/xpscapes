import { MirageLab } from '@/modules/docs/_components/MirageLab'
import { readFileSync, existsSync } from 'node:fs'
import { desktopRelease } from '@/modules/downloads/_domain/downloads'
import { Icon, Star } from '../Icons'
export const metadata = { title: 'Tools' }
export default function Tools() {
  const manifest = 'public/cli/xpscapes-cli.json'
  const cli = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : null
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
              Before opening the Scape, select “Verify owner approval”. Choose the author’s release proof and a trust
              file you obtained independently. An unsigned copy can still play. The viewer will show that the author is
              unverified.
            </p>
          </details>
        </div>
      </section>
      <section className="row" id="cli">
        <p className="eyebrow">02 / Make</p>
        <div>
          <h2>Command line</h2>
          <p>
            Build a Scape from a folder. Borrow an expression and its dependencies, then play your version before
            sharing it.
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
                <summary>Install with Node.js 24 or later</summary>
                <pre>
                  npm install -g ./{cli.file}
                  {'\n'}xpscapes doctor
                </pre>
                <code>SHA-256 {cli.sha256}</code>
              </details>
            </>
          ) : (
            <p className="availability">No command line package is available in this build.</p>
          )}
        </div>
      </section>
      <section className="row" id="companion">
        <p className="eyebrow">03 / Contacts</p>
        <div>
          <h2>Desktop companion</h2>
          <p>
            Import a public key log, keep a private address book, read a node catalog and manage encrypted files. Create
            a signing identity separately with the command line client.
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
            <summary>Run from a project checkout</summary>
            <p>
              With Node.js 24 or later and the project dependencies installed, run this from a checkout that includes
              the companion.
            </p>
            <pre>node apps/vault/src/server.ts</pre>
            <p>
              Open{' '}
              <a href="http://127.0.0.1:4190/" target="_blank" rel="noreferrer">
                127.0.0.1:4190
              </a>{' '}
              on the same computer.
            </p>
          </details>
        </div>
      </section>
      <section className="row" id="mcp">
        <p className="eyebrow">04 / Create</p>
        <div>
          <h2>Try AI with Mirage</h2>
          <p>
            The homepage Scape has its own editor. Its tools work on a Mirage draft. Other Scapes can define their own
            data and tools.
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
              From a checkout with Node.js 24, run the preview on port 3492. Give your AI app the full path to the
              server below. It uses standard input and output.
            </p>
            <pre>pnpm --dir apps/site dev -H 127.0.0.1 -p 3492</pre>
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
              Try “Use scape_create to build a pirate radio station in a drowned city. Give me three scenes with
              different rhythms. Return a scape_link so I can play it.”
            </p>
            <p>
              The server keeps one draft in memory. A preview link contains the complete Mirage draft. Open it on the
              same computer and save the Scape before closing your session.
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
