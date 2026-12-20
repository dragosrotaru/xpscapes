import { afterAll, describe, expect, it } from 'vitest'
import { answersOf, SCOPE_CASES } from './scope.cases.ts'
import {
  CHECKPOINT_INVALID_TEXT,
  FORK_OLDER_TEXT,
  LIMIT_HEADS_TEXT,
  LIMIT_RECORDS_TEXT,
  RELEASE_FORM_TEXT,
  ROOT_ROLE_TEXT,
  usableText,
  type ScopeCheck,
  type ScopeCode,
} from './scope.ts'

const SLOW = { timeout: 300_000 }

/**
 * Every ScopeCode and exact refusal text producible through `followScope` + `verifyScoped` with a valid
 * `RootBootstrap` pin (or null pin). Two texts sit outside `scope-walk-v1.json`: `ROOT_ROLE_TEXT` (because
 * `loadBootstrap` refuses a role-prefixed root before `followScope` runs) and `usableText` (`D-USABLE`, checked by
 * callers via `mayKeep` / `acceptedTrust` after `verifyScoped`). Both are verified directly below.
 */
const ANSWER_PATTERNS: readonly { label: string; code: ScopeCode; match: RegExp }[] = [
  {
    label: 'D-ROLE no prefix',
    code: 'D-ROLE',
    match: /^The project .+ has no role\. Only software:<name> and registry:<name> have grants\.$/,
  },
  {
    label: 'D-ROLE bad name',
    code: 'D-ROLE',
    match:
      /^The project .+ has a role prefix but not a valid name\. A name has 1 to 64 of a-z, 0-9, '\.', '_' and '-'\.$/,
  },
  {
    label: 'D-NO-ROOT',
    code: 'D-NO-ROOT',
    match: /^This program holds no root for .+\. Use a build of the program that holds the root\.$/,
  },
  {
    label: 'D-LIMIT records',
    code: 'D-LIMIT',
    match: new RegExp(`^${LIMIT_RECORDS_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
  },
  {
    label: 'D-LIMIT heads',
    code: 'D-LIMIT',
    match: new RegExp(`^${LIMIT_HEADS_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
  },
  {
    label: 'D-LIMIT top version',
    code: 'D-LIMIT',
    match: /^The root owners approved more than 64 records of .+ in one version of the root\./,
  },
  { label: 'D-ROOT walk', code: 'D-ROOT', match: /^The root: / },
  {
    label: 'D-ROOT head conflict',
    code: 'D-ROOT',
    match: /^The head signer of the root follows the change of owners stmt1:[0-9a-f]{64}\. You follow /,
  },
  {
    label: 'D-CARRY-NEED record',
    code: 'D-CARRY-NEED',
    match:
      /^The change stmt1:[0-9a-f]{64} of the root carries stmt1:[0-9a-f]{64}\. This reader does not hold stmt1:[0-9a-f]{64}\.$/,
  },
  {
    label: 'D-CARRY-NEED keylog',
    code: 'D-CARRY-NEED',
    match: /^\d+ of \d+ owners of the root approved stmt1:[0-9a-f]{64}\. This reader needs a newer key log of /,
  },
  {
    label: 'D-CONFLICT',
    code: 'D-CONFLICT',
    match:
      /^\d+ records of the root take the same position of .+ Choose the one you accept: xpscapes owners follow <id>\./,
  },
  { label: 'D-PLACE', code: 'D-PLACE', match: /^The release is for .+, not for .+\.$/ },
  {
    label: 'D-DROPPED omission',
    code: 'D-DROPPED',
    match: /^The root owners changed the owners of the root in stmt1:[0-9a-f]{64} and did not keep the grants of /,
  },
  {
    label: 'D-DROPPED checkpoint',
    code: 'D-DROPPED',
    match: /^The grant stmt1:[0-9a-f]{64} of your last accepted release is not on the chain of the root any more\./,
  },
  {
    label: 'D-DROPPED ended chain',
    code: 'D-DROPPED',
    match: /^The change of owners stmt1:[0-9a-f]{64} of the root carries grants of .+ that do not follow the chain\./,
  },
  {
    label: 'D-ENDED',
    code: 'D-ENDED',
    match: /^The grant stmt1:[0-9a-f]{64} of .+ ended at release \d+\. A registry counts only under the live grant\./,
  },
  {
    label: 'D-STALE root kept',
    code: 'D-STALE',
    match:
      /^The root owners ended grant stmt1:[0-9a-f]{64} at release \d+ \(stmt1:[0-9a-f]{64}\)\. You accepted release \d+/,
  },
  {
    label: 'D-STALE root none kept',
    code: 'D-STALE',
    match: /^The root owners ended grant stmt1:[0-9a-f]{64} and kept none of its releases\. You accepted release \d+/,
  },
  {
    label: 'D-STALE delegate',
    code: 'D-STALE',
    match: /^The owners of the delegate changed the policy at release \d+\. You accepted release \d+/,
  },
  { label: 'D-NONE no grant', code: 'D-NONE', match: /^This reader holds no grant of .+ under the root / },
  {
    label: 'D-NONE checkpoint missing',
    code: 'D-NONE',
    match: /^The grant stmt1:[0-9a-f]{64} of your last accepted release is not on the chain that you hold\./,
  },
  {
    label: 'D-NONE checkpoint keylog',
    code: 'D-NONE',
    match:
      /^The grant stmt1:[0-9a-f]{64} of your last accepted release is not approved in the key logs that this reader holds\./,
  },
  {
    label: 'D-NONE checkpoint above top',
    code: 'D-NONE',
    match:
      /^The grant stmt1:[0-9a-f]{64} of your last accepted release is under a change of owners of the root that this reader does not hold\./,
  },
  {
    label: 'D-NOT-COVERED after revoke',
    code: 'D-NOT-COVERED',
    match:
      /^The root owners ended the grant for .+ at release \d+ \(.+\)\. No release after it is valid until they make a new grant\.$/,
  },
  {
    label: 'D-NOT-COVERED uncovered',
    code: 'D-NOT-COVERED',
    match: /^No grant of the root covers release \d+ of .+\. Ask the root owners for a grant\.$/,
  },
  {
    label: 'D-OFF-CUT root',
    code: 'D-OFF-CUT',
    match:
      /^Release \d+ is not on the chain that ends in stmt1:[0-9a-f]{64}, the last valid release of grant stmt1:[0-9a-f]{64}\.$/,
  },
  {
    label: 'D-OFF-CUT delegate',
    code: 'D-OFF-CUT',
    match:
      /^Release \d+ is not on the chain that ends in stmt1:[0-9a-f]{64}, where the owners of the delegate changed\.$/,
  },
  {
    label: 'D-CUT-CHAIN missing release',
    code: 'D-CUT-CHAIN',
    match: /^Get the releases from \d+ to \d+ of .+\. They show if this release comes before stmt1:[0-9a-f]{64}\.$/,
  },
  {
    label: 'D-CUT-CHAIN missing checkpoint',
    code: 'D-CUT-CHAIN',
    match:
      /^Get the releases from \d+ to \d+ of .+\. They show if your last accepted release comes before stmt1:[0-9a-f]{64}\.$/,
  },
  {
    label: 'D-CUT-CHAIN far release root',
    code: 'D-CUT-CHAIN',
    match:
      /^Release \d+ is more than 1,024 releases before stmt1:[0-9a-f]{64}, the last valid release of grant stmt1:[0-9a-f]{64}\./,
  },
  {
    label: 'D-CUT-CHAIN far release delegate',
    code: 'D-CUT-CHAIN',
    match:
      /^Release \d+ is more than 1,024 releases before stmt1:[0-9a-f]{64}, where the owners of the delegate changed\./,
  },
  {
    label: 'D-CUT-CHAIN far checkpoint root',
    code: 'D-CUT-CHAIN',
    match:
      /^Your last accepted release \d+ is more than 1,024 releases before stmt1:[0-9a-f]{64}, the last valid release of grant stmt1:[0-9a-f]{64}\./,
  },
  {
    label: 'D-CUT-CHAIN far checkpoint delegate',
    code: 'D-CUT-CHAIN',
    match:
      /^Your last accepted release \d+ is more than 1,024 releases before stmt1:[0-9a-f]{64}, where the owners of the delegate changed\./,
  },
  {
    label: 'D-CUT-CHAIN reset walk missing',
    code: 'D-CUT-CHAIN',
    match: /^Get the releases from \d+ to \d+ of [^.]+\.$/,
  },
  {
    label: 'D-CUT-CHAIN fork reset missing',
    code: 'D-CUT-CHAIN',
    match: /^Get release \d+ \(stmt1:[0-9a-f]{64}\) of .+\. It shows the release to go back to\.$/,
  },
  {
    label: 'D-CLOCK',
    code: 'D-CLOCK',
    match: /^The grant stmt1:[0-9a-f]{64} ends more than 400 days after the time of this computer /,
  },
  { label: 'D-EXPIRED', code: 'D-EXPIRED', match: /^The grant for .+ ended on \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\./ },
  {
    label: 'D-ANCHORED root',
    code: 'D-ANCHORED',
    match:
      /^The root owners approved a change of owners of the root stmt1:[0-9a-f]{64} that this reader does not hold\./,
  },
  {
    label: 'D-ANCHORED scope',
    code: 'D-ANCHORED',
    match: /^The root owners approved a record for .+ stmt1:[0-9a-f]{64} that this reader does not hold\./,
  },
  {
    label: 'D-NO-HEAD none',
    code: 'D-NO-HEAD',
    match: /^This reader has no head for .+\. Get one: xpscapes verify --fetch\.$/,
  },
  {
    label: 'D-NO-HEAD ended',
    code: 'D-NO-HEAD',
    match: /^There is no fresh head for .+\. The newest head that you hold ended on /,
  },
  {
    label: 'D-NO-HEAD future',
    code: 'D-NO-HEAD',
    match: /^A head of the root ends more than 30 days after the time of this computer /,
  },
  {
    label: 'D-NO-HEAD no signers',
    code: 'D-NO-HEAD',
    match: /^The change of owners .+ of the root names no head signers\. No head can count\./,
  },
  {
    label: 'D-NO-HEAD missing logs',
    code: 'D-NO-HEAD',
    match: /^A head for .+ names head signers whose key logs this reader does not have: /,
  },
  {
    label: 'D-NO-HEAD delegate only',
    code: 'D-NO-HEAD',
    match: /^The head for .+ is signed only by an owner of its delegate\. It does not count\.$/,
  },
  {
    label: 'D-HEAD-NEED missing root',
    code: 'D-HEAD-NEED',
    match:
      /^A head names the change of owners of the root stmt1:[0-9a-f]{64}\. This reader does not have it on its walk\./,
  },
  {
    label: 'D-HEAD-NEED missing record',
    code: 'D-HEAD-NEED',
    match: /^A head names the record of the grants stmt1:[0-9a-f]{64}\. This reader does not have it on its chain\./,
  },
  {
    label: 'D-HEAD-NEED missing delegate',
    code: 'D-HEAD-NEED',
    match:
      /^A head names the change of owners of the delegate stmt1:[0-9a-f]{64}\. This reader does not have it on its walk\./,
  },
  {
    label: 'D-HEAD-NEED keylog record',
    code: 'D-HEAD-NEED',
    match: /^A head names the record of the grants stmt1:[0-9a-f]{64}\. This reader needs a newer key log of /,
  },
  {
    label: 'D-HEAD-NEED keylog delegate',
    code: 'D-HEAD-NEED',
    match:
      /^A head names the change of owners of the delegate stmt1:[0-9a-f]{64}\. This reader needs a newer key log of /,
  },
  {
    label: 'D-HEAD-NEED no fetch walk',
    code: 'D-HEAD-NEED',
    match: /^A head names stmt1:[0-9a-f]{64}, which no fetch can put on the walk of this reader\. Get a newer head:/,
  },
  {
    label: 'D-HEAD-NEED no fetch chain',
    code: 'D-HEAD-NEED',
    match: /^A head names stmt1:[0-9a-f]{64}, which no fetch can put on the chain of this reader\. Get a newer head:/,
  },
  {
    label: 'D-CUT first follow',
    code: 'D-CUT',
    match: /^The first release under grant stmt1:[0-9a-f]{64} must follow release /,
  },
  {
    label: 'D-CUT wrong number',
    code: 'D-CUT',
    match: /^The grants of .+ name release stmt1:[0-9a-f]{64} as number \d+, but that release has number \d+\./,
  },
  {
    label: 'D-CUT wrong link',
    code: 'D-CUT',
    match:
      /^The record stmt1:[0-9a-f]{64} names stmt1:[0-9a-f]{64} as release \d+ of .+, but stmt1:[0-9a-f]{64} is not that release\. Tell the root owners\.$/,
  },
  {
    label: 'D-BOUNDS',
    code: 'D-BOUNDS',
    match:
      /^The release is under the change of owners stmt1:[0-9a-f]{64} of the delegate, which grant stmt1:[0-9a-f]{64} does not allow\.$/,
  },
  {
    label: 'D-RELEASE plain form',
    code: 'D-RELEASE',
    match: new RegExp(`^${RELEASE_FORM_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
  },
  { label: 'D-RELEASE delegate', code: 'D-RELEASE', match: /^The delegate: / },
  {
    label: 'D-RELEASE invalid checkpoint',
    code: 'D-RELEASE',
    match: new RegExp(`^${CHECKPOINT_INVALID_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
  },
  { label: 'D-JUMP missing', code: 'D-JUMP', match: /^Get the releases between \d+ and \d+\.$/ },
  {
    label: 'D-JUMP far',
    code: 'D-JUMP',
    match: /^Release \d+ is more than 1,024 releases after release \d+, the last release that you accepted\./,
  },
  {
    label: 'D-FORK does not follow',
    code: 'D-FORK',
    match: /^This release does not follow the release stmt1:[0-9a-f]{64} that you accepted\. Tell the root owners\.$/,
  },
  {
    label: 'D-FORK older',
    code: 'D-FORK',
    match: new RegExp(`^${FORK_OLDER_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
  },
  { label: 'D-FORK same number', code: 'D-FORK', match: /^Two releases have number \d+\. Tell the root owners\.$/ },
  {
    label: 'D-FORK wrong link',
    code: 'D-FORK',
    match:
      /^The record stmt1:[0-9a-f]{64} names stmt1:[0-9a-f]{64} as release \d+ of .+, but stmt1:[0-9a-f]{64} is not that release\. Tell the root owners\.$/,
  },
]

describe('the shared cases of the walk and the check', SLOW, () => {
  const hit = new Set<string>()
  const recordCheck = (check: ScopeCheck) => {
    if (check.status === 'verified') return
    for (const p of ANSWER_PATTERNS) if (p.code === check.code && p.match.test(check.reason)) hit.add(p.label)
  }

  it('names each case one time, with a sentence and the rule that it checks', () => {
    const names = SCOPE_CASES.map((c) => c.name)
    expect(new Set(names).size).toBe(names.length)
    for (const c of SCOPE_CASES) {
      // One line that starts with a capital letter and has no full stop at its end.
      expect(c.name).toMatch(/^[A-Z][^\n]*[^.\s]$/)
      expect(c.about.length).toBeGreaterThan(0)
    }
    // The two refusal texts outside scope-walk-v1.json keep their exact public wording.
    expect(ROOT_ROLE_TEXT).toBe('The root cannot be a project with a role.')
    expect(usableText('2027-03-02T00:00:00Z')).toBe(
      'This result rests on a grant or a head that ended at 2027-03-02T00:00:00Z. Verify again before you keep it.',
    )
  })

  // Each case: build the world, run the real functions on what the reader gets, then assert the rule.
  for (const c of SCOPE_CASES)
    it(c.name, async () => {
      const world = await c.build()
      const answers = await answersOf(world)
      await c.expect(answers, world)
      recordCheck(answers.check)
    })

  afterAll(() => {
    const missing = ANSWER_PATTERNS.map((p) => p.label).filter((label) => !hit.has(label))
    if (missing.length) throw new Error(`No shared case produced these answer texts: ${missing.join(', ')}`)
  })
})
