import { noRootText, ROOT_BOOTSTRAP } from '../../../../../../packages/protocol/src/modules/release/_domain/scope.ts'
import {
  EVIDENCE_FORM,
  openScoped,
  readEvidence,
  trustFromRoot,
} from '../../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import type { OpenCli } from './verify.ts'

export const CLI_PROJECT = 'software:xpscapes-cli'
export const CLI_BRANCH = 'main'

/** Built-in root pin of the offline checker, imported directly from the protocol package. */
export const CLI_BOOTSTRAP: string | null = ROOT_BOOTSTRAP

function checkEvidenceForm(evidence: string | undefined) {
  if (evidence === undefined) return undefined
  let refused: string | null = null
  try {
    readEvidence(evidence)
  } catch (error) {
    refused = error instanceof Error ? error.message : EVIDENCE_FORM
  }
  return { refused }
}

/**
 * Creates a CLI release opener pinned to one root bootstrap hex string.
 * Production code always calls `checkCli`, which uses `ROOT_BOOTSTRAP`.
 */
export function createCliOpener(bootstrap: string | null = CLI_BOOTSTRAP): OpenCli {
  return async (data, proof, options) => {
    if (bootstrap === null) {
      const evidence = checkEvidenceForm(options.evidence)
      return {
        check: {
          status: 'cannot-verify',
          code: 'D-NO-ROOT',
          reason: noRootText(CLI_PROJECT),
          need: [],
        },
        ...(evidence === undefined ? {} : { evidence }),
      }
    }
    let trust: string
    try {
      trust = await trustFromRoot(bootstrap, CLI_PROJECT, CLI_BRANCH)
    } catch (error) {
      const evidence = checkEvidenceForm(options.evidence)
      return {
        check: {
          status: 'invalid',
          code: 'D-ROOT',
          reason: error instanceof Error ? error.message : String(error),
        },
        ...(evidence === undefined ? {} : { evidence }),
      }
    }
    return openScoped(data, proof, trust, {
      now: options.now,
      ...(options.later === undefined ? {} : { later: options.later }),
      ...(options.evidence === undefined ? {} : { evidence: options.evidence }),
      bootstrap,
      expected: { project: CLI_PROJECT, branch: CLI_BRANCH },
    })
  }
}

export const checkCli: OpenCli = createCliOpener(CLI_BOOTSTRAP)
