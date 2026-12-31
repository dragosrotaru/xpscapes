/**
 * Verifies that the public contract guide (`docs/packages/protocol/scope.md`) matches every exported `ScopeCode`,
 * every exported refusal text constant and text builder function in `@xpscapes/protocol/scope`, and every limit key
 * in `SCOPE_LIMITS`. Keeps the guide from drifting out of sync with the code.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as scope from './scope.ts'
import type { ScopeCheckpoint, ScopeCode } from './scope.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const GUIDE_PATH = resolve(HERE, '../../../../../../docs/packages/protocol/scope.md')
const GUIDE = readFileSync(GUIDE_PATH, 'utf8')

const ALL_CODES: readonly ScopeCode[] = [
  'D-ROLE',
  'D-NO-ROOT',
  'D-LIMIT',
  'D-ROOT',
  'D-CARRY-NEED',
  'D-CONFLICT',
  'D-PLACE',
  'D-DROPPED',
  'D-ENDED',
  'D-STALE',
  'D-NONE',
  'D-NOT-COVERED',
  'D-OFF-CUT',
  'D-CUT-CHAIN',
  'D-CLOCK',
  'D-EXPIRED',
  'D-ANCHORED',
  'D-NO-HEAD',
  'D-HEAD-NEED',
  'D-CUT',
  'D-BOUNDS',
  'D-RELEASE',
  'D-JUMP',
  'D-FORK',
  'D-USABLE',
]

/** Replaces unique sentinel integers in a generated text with the guide's placeholder labels. */
function withPlaceholders(text: string, replacements: ReadonlyArray<[string, string]>): string {
  let out = text
  for (const [from, to] of replacements) out = out.replaceAll(from, to)
  return out
}

const CP_RESET: ScopeCheckpoint = { id: 'stmt1:0', sequence: 901, rotation: null, segment: 'stmt1:1' }

describe('docs/packages/protocol/scope.md matches exported scope constants and refusal texts', () => {
  it('lists every ScopeCode in the answer table', () => {
    const start = GUIDE.indexOf('## Answer codes and exact texts')
    expect(start).toBeGreaterThan(0)
    const section = GUIDE.slice(start)
    for (const code of ALL_CODES) {
      expect(section, `missing code ${code} in answer table`).toContain(`| \`${code}\` |`)
    }
  })

  it('matches every exported record form refusal text verbatim', () => {
    const formConstants: ReadonlyArray<[string, string]> = [
      ['GRANT_FORM', scope.GRANT_FORM],
      ['REVOKE_FORM', scope.REVOKE_FORM],
      ['SCOPE_ROLE', scope.SCOPE_ROLE],
      ['SCOPE_PREVIOUS', scope.SCOPE_PREVIOUS],
      ['SCOPE_THROUGH', scope.SCOPE_THROUGH],
      ['SCOPE_DELEGATE', scope.SCOPE_DELEGATE],
      ['SCOPE_BOUNDS', scope.SCOPE_BOUNDS],
      ['SCOPE_END_DATE', scope.SCOPE_END_DATE],
      ['HEAD_FORM', scope.HEAD_FORM],
      ['HEAD_SCOPES', scope.HEAD_SCOPES],
      ['ROOT_FILE_FORM', scope.ROOT_FILE_FORM],
      ['ROOT_HEAD_SIGNERS', scope.ROOT_HEAD_SIGNERS],
      ['ROOT_FILE_LOGS', scope.ROOT_FILE_LOGS],
      ['ROOT_BOOTSTRAP_HEX', scope.ROOT_BOOTSTRAP_HEX],
    ]
    for (const [name, text] of formConstants) {
      expect(GUIDE, `missing form constant ${name}`).toContain(`\`${text}\``)
    }
  })

  it('matches every exported checkpoint guard, helper and head-offer refusal text verbatim', () => {
    const helperTexts: ReadonlyArray<[string, string]> = [
      ['UNDER_ROOT', scope.UNDER_ROOT],
      ['CHECKPOINT_GRANT', scope.CHECKPOINT_GRANT],
      [
        'checkpointOlder',
        withPlaceholders(scope.checkpointOlder(701, 702), [
          ['701', '<stored>'],
          ['702', '<next>'],
        ]),
      ],
      ['checkpointConflict', withPlaceholders(scope.checkpointConflict(701), [['701', '<stored>']])],
      ['CHECKPOINT_ROTATION', scope.CHECKPOINT_ROTATION],
      ['FOLDER_ID_FORM', scope.FOLDER_ID_FORM],
      ['SCOPE_TIME_FORM', scope.SCOPE_TIME_FORM],
      ['offerLimitText', scope.offerLimitText('<source>')],
    ]
    for (const [name, text] of helperTexts) {
      expect(GUIDE, `missing helper text ${name}`).toContain(`\`${text}\``)
    }
  })

  it('matches every exported walk and check refusal text template verbatim', () => {
    const rootRef = { project: '<rootProject>', branch: '<rootBranch>', chain: '<rootChain>' }
    const texts: ReadonlyArray<[string, string]> = [
      // scope-walk.ts
      ['noRoleText', scope.noRoleText('<project>')],
      ['roleNameText', scope.roleNameText('<project>')],
      ['ROOT_ROLE_TEXT', scope.ROOT_ROLE_TEXT],
      ['noRootText', scope.noRootText('<project>')],
      ['LIMIT_RECORDS_TEXT', scope.LIMIT_RECORDS_TEXT],
      ['LIMIT_HEADS_TEXT', scope.LIMIT_HEADS_TEXT],
      ['limitTopText', scope.limitTopText('<project>', '<branch>')],
      ['rootWalkText', scope.rootWalkText('<root walk reason>')],
      ['carryRecordText', scope.carryRecordText('<change>', '<tip>', '<id>')],
      [
        'carryKeylogText',
        withPlaceholders(scope.carryKeylogText(701, 702, '<id>', ['<persons>']), [
          ['701', '<count>'],
          ['702', '<threshold>'],
        ]),
      ],
      [
        'scopeConflictText',
        withPlaceholders(scope.scopeConflictText(['<ids>'], '<project>', '<branch>'), [['1 records', '<n> records']]),
      ],
      // scope-check.ts
      ['placeText', scope.placeText('<releaseProject>', '<releaseBranch>', '<project>', '<branch>')],
      [
        'droppedOmitText',
        withPlaceholders(scope.droppedOmitText('<change>', '<project>', '<branch>', 701), [['701', '<sequence>']]),
      ],
      [
        'droppedCheckpointText (reset)',
        withPlaceholders(scope.droppedCheckpointText('<grant>', CP_RESET), [['901', '<n>']]),
      ],
      ['droppedCheckpointText (null)', scope.droppedCheckpointText('<grant>', null)],
      ['droppedEndedText', scope.droppedEndedText('<change>', '<project>', '<branch>')],
      ['endedText', withPlaceholders(scope.endedText('<grant>', '<project>', '<branch>', 701), [['701', '<end>']])],
      [
        'staleRootText (reset)',
        withPlaceholders(scope.staleRootText('<grant>', 701, '<cut>', 702, '<checkpoint>', CP_RESET), [
          ['701', '<end>'],
          ['702', '<accepted>'],
          ['901', '<n>'],
        ]),
      ],
      [
        'staleRootText (null)',
        withPlaceholders(scope.staleRootText('<grant>', 701, '<cut>', 702, '<checkpoint>', null), [
          ['701', '<end>'],
          ['702', '<accepted>'],
        ]),
      ],
      [
        'staleNoneKeptText (reset)',
        withPlaceholders(scope.staleNoneKeptText('<grant>', 702, '<checkpoint>', CP_RESET), [
          ['702', '<accepted>'],
          ['901', '<n>'],
        ]),
      ],
      [
        'staleNoneKeptText (null)',
        withPlaceholders(scope.staleNoneKeptText('<grant>', 702, '<checkpoint>', null), [['702', '<accepted>']]),
      ],
      [
        'staleDelegateText (reset)',
        withPlaceholders(scope.staleDelegateText(701, 702, '<checkpoint>', CP_RESET), [
          ['701', '<from>'],
          ['702', '<accepted>'],
          ['901', '<n>'],
        ]),
      ],
      [
        'staleDelegateText (null)',
        withPlaceholders(scope.staleDelegateText(701, 702, '<checkpoint>', null), [
          ['701', '<from>'],
          ['702', '<accepted>'],
        ]),
      ],
      ['noGrantText', scope.noGrantText('<project>', '<branch>', rootRef)],
      ['checkpointGrantMissingText', scope.checkpointGrantMissingText('<grant>')],
      ['checkpointGrantKeylogText', scope.checkpointGrantKeylogText('<grant>', ['<persons>'])],
      ['checkpointGrantAboveText', scope.checkpointGrantAboveText('<grant>')],
      [
        'notCoveredEndedText',
        withPlaceholders(scope.notCoveredEndedText('<project>', '<branch>', 701, '<cut>'), [['701', '<end>']]),
      ],
      ['notCoveredText', withPlaceholders(scope.notCoveredText(701, '<project>', '<branch>'), [['701', '<sequence>']])],
      ['offCutRootText', withPlaceholders(scope.offCutRootText(701, '<cut>', '<grant>'), [['701', '<sequence>']])],
      ['offCutDelegateText', withPlaceholders(scope.offCutDelegateText(701, '<cut>'), [['701', '<sequence>']])],
      [
        'cutChainReleaseText',
        withPlaceholders(scope.cutChainReleaseText(701, 705, '<project>', '<branch>', '<cut>'), [
          ['702', '<sequence+1>'],
          ['705', '<cutNumber>'],
        ]),
      ],
      [
        'cutChainCheckpointText',
        withPlaceholders(scope.cutChainCheckpointText(701, 705, '<project>', '<branch>', '<cut>'), [
          ['702', '<accepted+1>'],
          ['705', '<cutNumber>'],
        ]),
      ],
      [
        'farReleaseText (root)',
        withPlaceholders(scope.farReleaseText(701, '<cut>', '<grant>', '<project>', '<branch>'), [
          ['701', '<sequence>'],
        ]),
      ],
      [
        'farReleaseText (delegate)',
        withPlaceholders(scope.farReleaseText(701, '<cut>', null, '<project>', '<branch>'), [['701', '<sequence>']]),
      ],
      [
        'farCheckpointText (root)',
        withPlaceholders(scope.farCheckpointText(701, '<cut>', '<grant>', '<project>', '<branch>'), [
          ['701', '<accepted>'],
        ]),
      ],
      [
        'farCheckpointText (delegate)',
        withPlaceholders(scope.farCheckpointText(701, '<cut>', null, '<project>', '<branch>'), [['701', '<accepted>']]),
      ],
      [
        'resetChainText',
        withPlaceholders(scope.resetChainText(701, 705, '<project>', '<branch>'), [
          ['702', '<cutNumber+1>'],
          ['705', '<accepted>'],
        ]),
      ],
      [
        'forkReleaseText',
        withPlaceholders(scope.forkReleaseText(701, '<id>', '<project>', '<branch>'), [['701', '<accepted>']]),
      ],
      ['clockText', scope.clockText('<grant>', '<now>')],
      ['expiredText', scope.expiredText('<project>', '<branch>', '<end>')],
      ['anchoredRootText', scope.anchoredRootText('<id>')],
      ['anchoredScopeText', scope.anchoredScopeText('<project>', '<branch>', '<id>')],
      ['noHeadText', scope.noHeadText('<project>', '<branch>')],
      ['endedHeadText', scope.endedHeadText('<project>', '<branch>', '<end>')],
      ['futureHeadText', scope.futureHeadText('<now>')],
      ['noHeadSignersText', scope.noHeadSignersText('<change>')],
      ['headLogsText', scope.headLogsText('<project>', '<branch>', ['<persons>'])],
      ['delegateHeadText', scope.delegateHeadText('<project>', '<branch>')],
      ['headMissingText (root)', scope.headMissingText('root', '<id>')],
      ['headMissingText (record)', scope.headMissingText('record', '<id>')],
      ['headMissingText (delegate)', scope.headMissingText('delegate', '<id>')],
      ['headKeylogText (record)', scope.headKeylogText('record', '<id>', ['<persons>'])],
      ['headKeylogText (delegate)', scope.headKeylogText('delegate', '<id>', ['<persons>'])],
      ['headNoFetchText (root)', scope.headNoFetchText('root', '<id>')],
      ['headNoFetchText (record)', scope.headNoFetchText('record', '<id>')],
      ['headNoFetchText (delegate)', scope.headNoFetchText('delegate', '<id>')],
      ['headRootConflictText', scope.headRootConflictText('<theirs>', '<yours>')],
      ['cutFollowText', scope.cutFollowText('<grant>', '<after>')],
      [
        'cutNumberText',
        withPlaceholders(scope.cutNumberText('<project>', '<branch>', '<id>', 701, 702), [
          ['701', '<stated>'],
          ['702', '<real>'],
        ]),
      ],
      [
        'wrongLinkText',
        withPlaceholders(scope.wrongLinkText('<record>', '<link>', 701, '<project>', '<branch>'), [
          ['701', '<sequence>'],
        ]),
      ],
      ['boundsText', scope.boundsText('<change>', '<grant>')],
      ['delegateWalkText', scope.delegateWalkText('<delegate walk reason>')],
      ['CHECKPOINT_INVALID_TEXT', scope.CHECKPOINT_INVALID_TEXT],
      ['RELEASE_FORM_TEXT', scope.RELEASE_FORM_TEXT],
      ['RELEASE_SIGNER_TWICE_TEXT', scope.RELEASE_SIGNER_TWICE_TEXT],
      ['RELEASE_SIZE_TEXT', scope.RELEASE_SIZE_TEXT],
      [
        'jumpMissingText',
        withPlaceholders(scope.jumpMissingText(701, 702), [
          ['701', '<accepted>'],
          ['702', '<sequence>'],
        ]),
      ],
      [
        'jumpFarText',
        withPlaceholders(scope.jumpFarText(702, 701), [
          ['701', '<accepted>'],
          ['702', '<sequence>'],
        ]),
      ],
      ['forkText', scope.forkText('<checkpoint>')],
      ['FORK_OLDER_TEXT', scope.FORK_OLDER_TEXT],
      ['forkSameText', withPlaceholders(scope.forkSameText(701), [['701', '<sequence>']])],
      ['usableText', scope.usableText('<end>')],
    ]
    for (const [name, text] of texts) {
      expect(GUIDE, `missing refusal text ${name}: ${text}`).toContain(`\`${text}\``)
    }
  })

  it('covers every exported text constant and *Text builder in @xpscapes/protocol/scope', () => {
    const accounted = new Set([
      // Non-refusal string constants
      'HEAD_NAMESPACE',
      // Form constants
      'GRANT_FORM',
      'REVOKE_FORM',
      'SCOPE_ROLE',
      'SCOPE_PREVIOUS',
      'SCOPE_THROUGH',
      'SCOPE_DELEGATE',
      'SCOPE_BOUNDS',
      'SCOPE_END_DATE',
      'HEAD_FORM',
      'HEAD_SCOPES',
      'ROOT_FILE_FORM',
      'ROOT_HEAD_SIGNERS',
      'ROOT_FILE_LOGS',
      'ROOT_BOOTSTRAP_HEX',
      // Guard & helper constants / builders
      'UNDER_ROOT',
      'CHECKPOINT_GRANT',
      'CHECKPOINT_ROTATION',
      'FOLDER_ID_FORM',
      'SCOPE_TIME_FORM',
      'offerLimitText',
      // Walk constants & builders
      'ROOT_ROLE_TEXT',
      'LIMIT_RECORDS_TEXT',
      'LIMIT_HEADS_TEXT',
      'noRoleText',
      'roleNameText',
      'noRootText',
      'limitTopText',
      'rootWalkText',
      'carryRecordText',
      'carryKeylogText',
      'scopeConflictText',
      // Check constants & builders
      'CHECKPOINT_INVALID_TEXT',
      'RELEASE_FORM_TEXT',
      'RELEASE_SIGNER_TWICE_TEXT',
      'RELEASE_SIZE_TEXT',
      'FORK_OLDER_TEXT',
      'placeText',
      'droppedOmitText',
      'droppedCheckpointText',
      'droppedEndedText',
      'endedText',
      'staleRootText',
      'staleNoneKeptText',
      'staleDelegateText',
      'noGrantText',
      'checkpointGrantMissingText',
      'checkpointGrantKeylogText',
      'checkpointGrantAboveText',
      'notCoveredEndedText',
      'notCoveredText',
      'offCutRootText',
      'offCutDelegateText',
      'cutChainReleaseText',
      'cutChainCheckpointText',
      'farReleaseText',
      'farCheckpointText',
      'resetChainText',
      'forkReleaseText',
      'clockText',
      'expiredText',
      'anchoredRootText',
      'anchoredScopeText',
      'noHeadText',
      'endedHeadText',
      'futureHeadText',
      'noHeadSignersText',
      'headLogsText',
      'delegateHeadText',
      'headMissingText',
      'headKeylogText',
      'headNoFetchText',
      'headRootConflictText',
      'cutFollowText',
      'cutNumberText',
      'wrongLinkText',
      'boundsText',
      'delegateWalkText',
      'jumpMissingText',
      'jumpFarText',
      'forkText',
      'forkSameText',
      'usableText',
    ])
    const unaccounted = Object.entries(scope)
      .filter(([name, value]) => {
        if (name === 'ROOT_BOOTSTRAP') return false
        if (accounted.has(name)) return false
        if (typeof value === 'string') return true
        if (typeof value === 'function' && name.endsWith('Text')) return true
        return false
      })
      .map(([name]) => name)
    expect(unaccounted).toEqual([])
  })

  it('names every key of SCOPE_LIMITS in the Limits section', () => {
    const start = GUIDE.indexOf('## Limits')
    expect(start).toBeGreaterThan(0)
    const nextHeading = GUIDE.indexOf('\n## ', start + 1)
    const section = nextHeading > 0 ? GUIDE.slice(start, nextHeading) : GUIDE.slice(start)
    for (const key of Object.keys(scope.SCOPE_LIMITS)) {
      expect(section, `missing SCOPE_LIMITS.${key} in Limits section`).toContain(`\`${key}\``)
    }
  })
})
