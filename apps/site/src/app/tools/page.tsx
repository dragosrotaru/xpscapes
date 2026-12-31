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
      <h1>Take XP Scapes with you.</h1>
      <p className="lead">
        Play any Scape offline, manage your identity and friends in the Companion App, or build from the terminal.
      </p>

      <section className="pick-grid" aria-label="Quick pick tools">
        <article className="pick-card pick-card-featured">
          <p className="eyebrow">01 / Play Offline</p>
          <h2>Offline Viewer</h2>
          <p>Download the standalone viewer and sample Mirage Scape. Double-click to open in Chrome — zero setup.</p>
          <div className="pick-actions">
            <a className="button green" href="/viewer.html" download="viewer.html">
              Download viewer.html <Icon name="download" size={17} />
            </a>
            <a className="text-link" href="/mirage.scape" download>
              Get Mirage .scape <Icon name="download" size={16} />
            </a>
          </div>
        </article>

        <article className="pick-card">
          <p className="eyebrow">02 / Companion App</p>
          <h2>Vault Companion</h2>
          <p>
            Your local identity, friends, encrypted backups, and automatic connection to the official nodes (
            <strong>Ulysses</strong> &amp; <strong>Odysseus</strong>).
          </p>
          <div className="pick-actions">
            {desktop ? (
              <a className="button glass" href={desktop.url} rel="noreferrer">
                Download Desktop App <Icon name="download" size={17} />
              </a>
            ) : (
              <a className="button glass" href="#companion">
                Companion setup <Icon name="down" size={16} />
              </a>
            )}
            <a className="text-link" href="/identity">
              Your identity <Icon name="next" size={16} />
            </a>
          </div>
        </article>

        <article className="pick-card">
          <p className="eyebrow">03 / Command Line</p>
          <h2>CLI &amp; Offline Checker</h2>
          <p>
            Create, preview, and package Scapes from your terminal, or verify signed downloads with the network off.
          </p>
          <div className="pick-actions">
            {cli ? (
              <a className="button glass" href={'/cli/' + cli.file} download>
                Download CLI {cli.version} <Icon name="download" size={17} />
              </a>
            ) : (
              <a className="button glass" href="#cli">
                CLI details <Icon name="down" size={16} />
              </a>
            )}
            <a className="text-link" href="/verify.html">
              Offline Checker <Icon name="next" size={16} />
            </a>
          </div>
        </article>
      </section>

      <section className="row">
        <p className="eyebrow">01 / Play Offline</p>
        <div>
          <h2>Standalone viewer</h2>
          <p>
            Save <code>viewer.html</code> and any <code>.scape</code> file to your device, then open the viewer in
            Chrome to play without an internet connection. Your original file stays untouched.
          </p>
          <div className="action-row">
            <a className="button green" href="/viewer.html" download="viewer.html">
              Download viewer <Icon name="download" size={18} />
            </a>
            <a className="text-link" href="/mirage.scape" download>
              Get Mirage <Icon name="download" size={18} />
            </a>
            <a className="text-link" href="/explore#recover">
              Recover a Scape from another server <Icon name="next" size={16} />
            </a>
          </div>
          <details>
            <summary>Verify who approved a .scape file</summary>
            <p>
              To play a file, you can skip verification. To confirm who signed a release, open{' '}
              <strong>Verify owner approval</strong> inside the viewer and select your trust file, the release proof,
              and the <code>.scape</code> file.{' '}
              <a className="text-link" href="/docs#releases">
                Try the three sample files
              </a>
              .
            </p>
          </details>
        </div>
      </section>

      <section className="row" id="companion">
        <p className="eyebrow">02 / Companion App</p>
        <div>
          <h2>Desktop companion (Vault)</h2>
          <p>
            Keep your identity keys and encrypted backups on your own device, add friends in person with a{' '}
            <a className="text-link" href="/identity#meet">
              Meet QR code
            </a>
            , and connect automatically to the official XP Scapes nodes (<strong>Ulysses</strong> &amp;{' '}
            <strong>Odysseus</strong>).
          </p>
          {desktop ? (
            <>
              <div className="action-row">
                <a className="button glass" href={desktop.url} rel="noreferrer">
                  Download desktop app <Icon name="download" size={18} />
                </a>
                <a className="text-link" href="/identity">
                  Set up your identity <Icon name="next" size={16} />
                </a>
              </div>
              <details>
                <summary>Check the installer SHA-256</summary>
                <code>SHA-256 {desktop.sha256}</code>
              </details>
            </>
          ) : (
            <>
              <p className="availability">No prebuilt desktop installer is bundled in this website build.</p>
              <div className="action-row">
                <a className="text-link" href="/identity">
                  Create your identity <Icon name="next" size={16} />
                </a>
                <a className="text-link" href="/docs#network">
                  How contacts work <Icon name="next" size={16} />
                </a>
              </div>
            </>
          )}
          <details>
            <summary>Start the companion from source (Developers)</summary>
            <p>
              Follow the{' '}
              <a className="text-link" href="/docs#source">
                source setup instructions
              </a>
              , then run this command from the repository folder and open the local address it prints:
            </p>
            <pre>node apps/vault/src/server.ts</pre>
          </details>
          <details>
            <summary>Share the same identity between the Companion App and CLI</summary>
            <p>
              Both apps use <code>~/.xpscapes</code> by default (or the folder in <code>XPSCAPES_HOME</code>). Run{' '}
              <code>xpscapes init --show</code> and confirm the full public ID matches what appears under{' '}
              <strong>Identity</strong> in the companion. To import an existing public log, select{' '}
              <code>identity/keylog.json</code> under <strong>Import Key Log JSON</strong>.
            </p>
          </details>
        </div>
      </section>

      <section className="row" id="cli">
        <p className="eyebrow">03 / Command Line</p>
        <div>
          <h2>CLI &amp; Offline Checker</h2>
          <p>
            Use <code>xpscapes-cli</code> to create, preview, test, and package Scapes from your terminal. Official XP
            Scapes releases are signed by the XP Scapes root and served on the official nodes (<strong>Ulysses</strong>{' '}
            &amp; <strong>Odysseus</strong>), and the offline checker (<code>verify.html</code>) has the official root
            built in.
          </p>
          <div className="action-row">
            {cli ? (
              <>
                <a className="button glass" href={'/cli/' + cli.file} download>
                  Download CLI {cli.version} <Icon name="download" size={18} />
                </a>
                <a className="text-link" download href={'/cli/' + cli.file + '.sha256'}>
                  Checksum <Icon name="download" size={18} />
                </a>
              </>
            ) : (
              <p className="availability">
                This build has no bundled CLI archive. You can{' '}
                <a className="text-link" href="/docs#source">
                  build the client from source
                </a>
                .
              </p>
            )}
            <a className="button glass" href="/verify.html" download="verify.html">
              Download offline checker <Icon name="download" size={18} />
            </a>
            <a className="text-link" href="/verify.html">
              Open checker <Icon name="next" size={16} />
            </a>
          </div>
          {cli && (
            <details>
              <summary>Install CLI with Node.js 24.7 or later</summary>
              <p>Save the archive and checksum in the same folder, verify the digest, then install globally:</p>
              <pre>{`shasum -a 256 -c ${cli.file}.sha256
npm install -g ./${cli.file}
xpscapes doctor`}</pre>
              <code>SHA-256 {cli.sha256}</code>
            </details>
          )}
          <details>
            <summary>How offline checksum, signature, and source verification work</summary>
            <p>
              Save <code>verify.html</code> on a trusted device and open it in Chrome with the network turned off. You
              can verify a <code>.tgz</code> archive against a SHA-256 checksum, or choose{' '}
              <strong>Owner signatures</strong> to verify the signed release description and proof against the built-in
              XP Scapes root policy.
            </p>
            <p>
              If records are missing while offline, run the command shown by the checker on a connected device
              (optionally passing <code>--node &lt;address&gt;</code>) and load the resulting <code>evidence.json</code>{' '}
              under <strong>Evidence</strong>. If an owner retired a signing device, open{' '}
              <strong>Checking an older release</strong> and supply the later proofs in any order.
            </p>
            <p>
              When a release includes a signed source tree ID, you can also{' '}
              <a className="text-link" href="/docs#source-files">
                compare the source files
              </a>{' '}
              against a separate uncompressed Git archive (<code>.tar</code>).
            </p>
          </details>
          <details id="live-mcp">
            <summary>Connect an AI app to a live Scape folder (xpscapes mcp)</summary>
            <p>
              Run <code>xpscapes dev</code> in a Scape folder to preview live edits, and add this stdio MCP server to
              your AI app (replacing the example path with your Scape folder):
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
              Edit history stays in <code>.scape-live/</code>. For review-before-apply suggestions on a packed{' '}
              <code>.scape</code> file, use the{' '}
              <a className="text-link" href="#package-mcp">
                package tools
              </a>{' '}
              below.
            </p>
          </details>
          <a className="text-link" href="/docs#local">
            Make your first Scape <Icon name="next" size={16} />
          </a>
        </div>
      </section>

      <section className="row" id="package-mcp">
        <p className="eyebrow">04 / Create with AI</p>
        <div>
          <h2>Collaborate with your own AI</h2>
          <p>
            Bring any chat app, a local model on your computer, or a desktop{' '}
            <a className="text-link" href="/docs#agents">
              MCP client
            </a>{' '}
            to draft melodies, visuals, and tweaks in{' '}
            <a className="text-link" href="/explore">
              Explorer
            </a>
            ,{' '}
            <a className="text-link" href="/sandbox">
              Sandbox
            </a>
            , or{' '}
            <a className="text-link" href="/">
              Mirage
            </a>
            . Nothing is applied until you preview and keep it.
          </p>

          <details>
            <summary>Edit parts or controls in Explorer using any chat or local model</summary>
            <p>
              In{' '}
              <a className="text-link" href="/explore">
                Explorer
              </a>
              , start a new Scape or open <strong>Try Iris</strong>. Choose{' '}
              <strong>Ask your AI for a new expression</strong> or select a numeric control (like <code>cutoff</code> in{' '}
              <code>synth/prism</code>) and choose <strong>Ask your AI about this control</strong>.
            </p>
            <p>
              Copy the prompt into any chat app and paste back the JSON reply to review and preview it — or select{' '}
              <strong>Model on this computer</strong> to send requests to a local OpenAI-compatible server on{' '}
              <code>127.0.0.1</code>.
            </p>
          </details>

          <details>
            <summary>Connect a desktop MCP client to a single .scape package</summary>
            <p>
              Install the{' '}
              <a href="/docs#source" className="text-link">
                source files
              </a>
              , then add this stdio MCP server in your AI app (using absolute paths on your computer):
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
              This server reads the selected package once so your AI can inspect controls and suggest edits with{' '}
              <code>scape_controls</code>, <code>scape_propose</code>, and <code>scape_suggest_expression</code> without
              writing to disk or publishing.
            </p>
          </details>

          <details id="mcp">
            <summary>Connect a desktop MCP client to Mirage</summary>
            <p>
              Start the site locally on port 3492, then register the Mirage MCP server in your AI app to draft scenes
              and return a preview link:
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
          </details>

          <details id="example">
            <summary>Try a Mirage AI tool call right here</summary>
            <p>
              Change the text or tempo and choose <strong>Run locally</strong> to see Mirage’s validator run right in
              your browser (try a tempo of 171 to see it reject an out-of-range value).
            </p>
            <MirageLab />
          </details>
        </div>
      </section>
    </main>
  )
}
