import type { ReactNode } from 'react'
import { Icon } from '@/app/Icons'
import { cliDownload } from '@/modules/downloads/_domain/manifest'
import { ownershipExample } from '../../../lib/ownership-example.mjs'
import { isIslandName, type IslandName } from '../_domain/islands'
import { sourceExamples } from '../_domain/source-examples'
import { Demo, Files, PackageLab } from './Iris'
import { ExampleFiles, HandoverLab, Journey, ProofLab, SocialLab } from './Labs'
import { SourceLab } from './SourceLab'
import { Snippet } from './Tools'
import { Writing } from './Writing'
import s from './Guide.module.css'

export type IslandComponent = (args: { props?: Record<string, string> }) => ReactNode | Promise<ReactNode>

function ManifestoCta() {
  return (
    <a className="button green" href="/">
      Enter the flood <Icon name="next" />
    </a>
  )
}

function DocsNextLinks() {
  return (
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
  )
}

function CliDownloadCheck() {
  const cli = cliDownload()
  if (!cli) {
    return (
      <p>
        This build has no client download. You can <a href="#language">edit Iris in this browser</a>. If you have the
        full source code, see <a href="#source">how to build the client</a>.
      </p>
    )
  }
  return (
    <>
      <Snippet title="Terminal / open the download folder first" code={'shasum -a 256 -c ' + cli.file + '.sha256'} />
      <p>
        Continue only if the result says <code>OK</code> and you trust the download site. The checksum detects damage.
        Anyone who replaces both files can also replace the checksum.
      </p>
    </>
  )
}

function CliInstallRiver() {
  const cli = cliDownload()
  return (
    <Snippet
      title={cli ? 'Terminal / install and create the project' : 'Terminal / with the client installed'}
      code={
        (cli ? 'npm install -g ./' + cli.file + '\n' : '') +
        `xpscapes new river
cd river
xpscapes doctor`
      }
    />
  )
}

function HandoverLabIsland() {
  return (
    <HandoverLab
      earlier={JSON.stringify(ownershipExample('a missing anchor'))}
      updated={JSON.stringify(ownershipExample('replace an owner'))}
    />
  )
}

async function SourceLabIsland() {
  return <SourceLab examples={await sourceExamples()} />
}

export const islands: Record<IslandName, IslandComponent> = {
  ManifestoCta,
  Journey,
  Writing,
  Demo,
  Files,
  CliDownloadCheck,
  CliInstallRiver,
  PackageLab,
  HandoverLab: HandoverLabIsland,
  ProofLab,
  ExampleFiles,
  SourceLab: SourceLabIsland,
  SocialLab,
  DocsNextLinks,
}

export function resolveIsland(name: string): IslandComponent {
  if (!isIslandName(name)) {
    throw new Error(`Unknown docs island: "${name}"`)
  }
  return islands[name]
}
