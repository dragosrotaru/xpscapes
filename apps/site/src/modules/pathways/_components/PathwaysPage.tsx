import Link from 'next/link'
import { Icon, Star } from '@/app/Icons'
import { desktopRelease } from '@/modules/downloads/_domain/downloads'
import { cliDownload } from '@/modules/downloads/_domain/manifest'
import { DEVELOPER_SNIPPETS } from '../_domain/matrix'
import { CopySnippet } from './CopySnippet'
import { DistributionMatrix } from './DistributionMatrix'
import styles from './Pathways.module.css'

const MCP_SNIPPET = JSON.stringify(
  {
    mcpServers: {
      scape: {
        command: 'xpscapes',
        args: ['mcp', '/path/to/your-scape', '--label', 'studio'],
      },
    },
  },
  null,
  2,
)

export function PathwaysPage() {
  const cli = cliDownload()
  const desktop = desktopRelease(process.env)

  return (
    <main id="main" className={`container inner ${styles.page}`}>
      <header className={styles.hero}>
        <p className={styles.heroEyebrow}>
          <Star />
          Get XP Scapes
        </p>
        <h1>Four surfaces, one open protocol.</h1>
        <p className={styles.heroLead}>
          Explore and play on the Website, bring your Vault, Studio, and embedded Node together in the XP Scapes App,
          run a Node independently, or build with the CLI and Code Packages.
        </p>
      </header>

      {/* Section 1 — Four Clear UX Surfaces */}
      <section className={`${styles.section} ${styles.sectionFirst}`} aria-label="XP Scapes surfaces">
        <div className={styles.pathwayGrid}>
          {/* Surface 1 — Website */}
          <article className={styles.pathwayCard} id="web">
            <div className={styles.pathwayCardTop}>
              <span className={styles.eyebrow}>01 / Website</span>
              <span className={styles.pathwayAudience}>TypeScript · Zero downloads</span>
            </div>
            <h2 className={styles.pathwayTitle}>xpscapes.com</h2>
            <p className={styles.pathwayBody}>
              Discover Scapes through Curated Venues, play verified works directly in your browser, and check creative
              identities — nothing to install.
            </p>
            <ul className={styles.featureList}>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>Browse Curated Venues hosted on Ulysses and Odysseus</span>
              </li>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>Automatic in-browser verification before any Scape plays</span>
              </li>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>Sketch and test live ideas right inside the browser Sandbox</span>
              </li>
            </ul>
            <div className={styles.actions}>
              <Link className={styles.btnPrimary} href="/explore">
                Explore Scapes <Icon name="next" size={16} />
              </Link>
              <Link className={styles.btnGlass} href="/identity">
                Create identity
              </Link>
            </div>
          </article>

          {/* Surface 2 — XP Scapes App */}
          <article className={styles.pathwayCard} id="app">
            <div className={styles.pathwayCardTop} id="companion">
              <span className={styles.eyebrow}>02 / Desktop</span>
              <span className={styles.pathwayAudience}>TypeScript &amp; Rust versions</span>
            </div>
            <h2 className={styles.pathwayTitle}>XP Scapes App</h2>
            <p className={styles.pathwayBody}>
              One desktop app combining your Vault, live Studio &amp; Rig Patchbay, and an optional embedded{' '}
              <strong>Node</strong> right on your machine.
            </p>
            <div className={styles.editionsGrid}>
              <div className={styles.editionBox}>
                <span className={styles.editionLabel}>TypeScript version</span>
                <span className={styles.editionHint}>Run from a checkout today</span>
                <code className={styles.editionCmd}>pnpm desktop</code>
              </div>
              <div className={styles.editionBox}>
                <span className={styles.editionLabel}>Rust version</span>
                <span className={styles.editionHint}>Native low-latency version</span>
                <code className={styles.editionCmd}>xpscapes-rs</code>
              </div>
            </div>
            {desktop ? (
              <div className={styles.digestLine}>
                <span className={styles.digestLabel}>SHA-256</span>
                <code>{desktop.sha256}</code>
              </div>
            ) : (
              <p className={styles.availabilityNote}>
                Prebuilt installers are not yet hosted on this build — run directly from source with{' '}
                <code>pnpm desktop</code> or <code>xpscapes app</code>.
              </p>
            )}
            <div className={styles.actions}>
              {desktop ? (
                <a className={styles.btnPrimary} href={desktop.url} rel="noreferrer">
                  Download XP Scapes App <Icon name="download" size={16} />
                </a>
              ) : (
                <Link className={styles.btnPrimary} href="/docs#local">
                  Run from source <Icon name="next" size={16} />
                </Link>
              )}
              <Link className={styles.btnGlass} href="/identity">
                Identity &amp; keys
              </Link>
            </div>
          </article>

          {/* Surface 3 — Node */}
          <article className={styles.pathwayCard} id="node">
            <div className={styles.pathwayCardTop}>
              <span className={styles.eyebrow}>03 / Network</span>
              <span className={styles.pathwayAudience}>Embedded or standalone</span>
            </div>
            <h2 className={styles.pathwayTitle}>Node</h2>
            <p className={styles.pathwayBody}>
              Self-hostable Git host, signed <code>.scape</code> release server, Curated Venue host, and encrypted vault
              store — embedded inside the XP Scapes App or run independently on your own server.
            </p>
            <ul className={styles.featureList}>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>Embedded inside the XP Scapes App with one toggle</span>
              </li>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>
                  Run independently via <code>xpscapes node start</code> or <code>xpscapes-rs node start</code>
                </span>
              </li>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>Connect to Ulysses &amp; Odysseus, a friend’s node, or self-host your own</span>
              </li>
            </ul>
            <div className={styles.actions}>
              <a className={styles.btnPrimary} href="#snippets">
                Run a Node <Icon name="down" size={16} />
              </a>
              <Link className={styles.btnGlass} href="/explore">
                Curated Venues
              </Link>
            </div>
          </article>

          {/* Surface 4 — CLI & Code Packages */}
          <article className={styles.pathwayCard} id="developers">
            <div className={styles.pathwayCardTop}>
              <span className={styles.eyebrow}>04 / Developers</span>
              <span className={styles.pathwayAudience}>CLI · npm · Cargo</span>
            </div>
            <h2 className={styles.pathwayTitle}>CLI &amp; Code Packages</h2>
            <p className={styles.pathwayBody}>
              Terminal tools (<code>xpscapes</code> / <code>xpscapes-rs</code>) and reusable TypeScript (
              <code>@xpscapes/*</code>) and Rust (<code>xpscapes-*</code>) packages to embed verified Scapes, verify
              archives offline, or build plugins.
            </p>
            <ul className={styles.featureList}>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>Dual TypeScript (@xpscapes/*) and Rust (xpscapes-*) pillars</span>
              </li>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>Hardware-key signing, publishing, and standalone node commands</span>
              </li>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>Live MCP server for collaborating with your own AI tools</span>
              </li>
            </ul>
            <div className={styles.actions}>
              {cli ? (
                <a className={styles.btnPrimary} href={`/cli/${cli.file}`} download>
                  Download CLI {cli.version} <Icon name="download" size={16} />
                </a>
              ) : (
                <a className={styles.btnPrimary} href="#snippets">
                  Copy quick-start <Icon name="down" size={16} />
                </a>
              )}
              <a className={styles.btnGlass} href="#matrix">
                Package matrix
              </a>
            </div>
          </article>
        </div>
      </section>

      {/* Developer Quick-Start Snippets */}
      <section className={styles.section} id="snippets" aria-labelledby="snippets-heading">
        <div className={styles.sectionHead}>
          <div className={styles.sectionHeadText}>
            <p className={styles.eyebrow}>Quick Start · Copy &amp; Run</p>
            <h2 className={styles.sectionTitle} id="snippets-heading">
              Embed, verify, or host in seconds.
            </h2>
            <p className={styles.sectionCopy}>
              Every surface runs on the same open wire format across TypeScript and Rust. Copy any snippet to start.
            </p>
          </div>
          <Link className={styles.inlineLink} href="/docs#architecture">
            Read the architecture guide <Icon name="next" size={15} />
          </Link>
        </div>

        <div className={styles.snippetsGrid}>
          {DEVELOPER_SNIPPETS.map((snippet) => (
            <article key={snippet.id} className={styles.snippetCard}>
              <p className={styles.eyebrow}>{snippet.eyebrow}</p>
              <h3 className={styles.snippetCardTitle}>{snippet.title}</h3>
              <p className={styles.snippetCardSummary}>{snippet.summary}</p>
              <CopySnippet label={snippet.label} code={snippet.code} />
            </article>
          ))}
        </div>
      </section>

      {/* Section 2 — Interactive Distribution × Functionality Matrix */}
      <section className={styles.section} id="matrix" aria-labelledby="matrix-heading">
        <div className={styles.sectionHead}>
          <div className={styles.sectionHeadText}>
            <p className={styles.eyebrow}>Distribution × Functionality Matrix</p>
            <h2 className={styles.sectionTitle} id="matrix-heading">
              Five pillars across every channel.
            </h2>
            <p className={styles.sectionCopy}>
              Nothing is locked inside one app. Pick a channel or runtime below to see the exact TypeScript and Rust
              packages behind each pillar.
            </p>
          </div>
        </div>
        <DistributionMatrix />
      </section>

      {/* Section 3 — Verified Offline Tools & CLI Release Downloads */}
      <section className={styles.section} id="cli" aria-labelledby="offline-heading">
        <div className={styles.sectionHead} id="offline-tools">
          <div className={styles.sectionHeadText}>
            <p className={styles.eyebrow}>Verified Releases &amp; Offline Tools</p>
            <h2 className={styles.sectionTitle} id="offline-heading">
              Downloads you can check yourself.
            </h2>
            <p className={styles.sectionCopy}>
              Every bundled CLI archive ships with a matching SHA-256 digest, and every live Scape can be inspected
              directly in your browser or verified offline with the network turned off.
            </p>
          </div>
        </div>

        <div className={styles.toolsGrid}>
          {/* CLI Release Archive */}
          <article className={styles.toolCard}>
            <p className={styles.eyebrow}>CLI Release Archive</p>
            <h3 className={styles.toolTitle}>
              {cli ? `xpscapes-cli ${cli.version}` : 'Build xpscapes-cli from source'}
            </h3>
            <p className={styles.toolCopy}>
              Create, preview, sign, verify, and publish Scapes from your terminal, or start a local node. Requires
              Node.js 24.7 or later.
            </p>
            {cli ? (
              <>
                <div className={styles.digestLine}>
                  <span className={styles.digestLabel}>SHA-256</span>
                  <code>{cli.sha256}</code>
                </div>
                <CopySnippet
                  label="Verify & install globally"
                  code={`shasum -a 256 -c ${cli.file}.sha256\nnpm install -g ./${cli.file}\nxpscapes doctor`}
                />
                <div className={styles.actions}>
                  <a className={styles.btnPrimary} href={`/cli/${cli.file}`} download>
                    Download {cli.file} <Icon name="download" size={16} />
                  </a>
                  <a className={styles.btnGlass} href={`/cli/${cli.file}.sha256`} download>
                    SHA-256 Checksum <Icon name="download" size={15} />
                  </a>
                </div>
              </>
            ) : (
              <>
                <p className={styles.availabilityNote}>
                  This build does not bundle a prepackaged CLI tarball. Build a reproducible archive from the repository
                  checkout:
                </p>
                <CopySnippet label="Build CLI from source" code="node tooling/cli/build.ts" />
                <div className={styles.actions}>
                  <Link className={styles.btnGlass} href="/docs#local">
                    Local setup guide <Icon name="next" size={15} />
                  </Link>
                </div>
              </>
            )}
          </article>

          {/* Inspect & Offline Verification */}
          <article className={styles.toolCard}>
            <p className={styles.eyebrow}>Inspection &amp; Air-Gapped Files</p>
            <h3 className={styles.toolTitle}>Inspect any Scape or play offline</h3>
            <p className={styles.toolCopy}>
              Inspect signatures, ownership, and source files directly on the web with <code>/s/[slug]/inspect</code>,
              or save standalone HTML files to check and play with the internet turned off.
            </p>
            <ul className={styles.featureList}>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>
                  <code>verify.html</code> — offline signature, checksum, and source-tree checker with the official root
                  built in
                </span>
              </li>
              <li>
                <span className={styles.featureDot} aria-hidden="true" />
                <span>
                  <code>viewer.html</code> — double-click in Chrome to play any <code>.scape</code> file without a
                  network
                </span>
              </li>
            </ul>
            <div className={styles.actions}>
              <Link className={styles.btnPrimary} href="/s/first-light/inspect">
                Inspect First Light <Icon name="next" size={16} />
              </Link>
              <a className={styles.btnGlass} href="/verify.html" download="verify.html">
                verify.html <Icon name="download" size={15} />
              </a>
              <a className={styles.btnGlass} href="/viewer.html" download="viewer.html">
                viewer.html <Icon name="download" size={15} />
              </a>
              <a className={styles.inlineLink} href="/mirage.scape" download>
                Sample Mirage .scape <Icon name="download" size={15} />
              </a>
            </div>
          </article>

          {/* Live MCP Collaboration (keeps #mcp, #live-mcp, and #package-mcp anchors alive cleanly, zero accordions!) */}
          <article className={`${styles.toolCard} ${styles.toolCardWide}`} id="mcp">
            <div id="live-mcp">
              <div id="package-mcp">
                <p className={styles.eyebrow}>AI Collaboration · MCP</p>
                <h3 className={styles.toolTitle}>Connect your own AI tool to a live Scape folder</h3>
              </div>
            </div>
            <p className={styles.toolCopy}>
              Run <code>xpscapes dev</code> while editing a Scape and register <code>xpscapes mcp</code> in any desktop
              AI client. Changes stay local in <code>.scape-live/</code> and nothing is published without your approval.
            </p>
            <CopySnippet label="MCP stdio server config" code={MCP_SNIPPET} />
            <div className={styles.actions}>
              <Link className={styles.btnGlass} href="/sandbox">
                Open browser Sandbox <Icon name="next" size={15} />
              </Link>
              <Link className={styles.inlineLink} href="/docs#agents">
                Read the AI &amp; MCP guide <Icon name="next" size={15} />
              </Link>
            </div>
          </article>
        </div>
      </section>
    </main>
  )
}
