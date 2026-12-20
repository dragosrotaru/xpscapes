import {
  anchorAll,
  bootstrap,
  grant,
  head,
  headScope,
  person,
  revoke,
  rootPolicy,
  rootRef,
  time,
} from '../../../../../packages/protocol/src/modules/release/_domain/scope.testing.ts'
import { trustToJson } from '../../../../../packages/scape-core/src/modules/package/_domain/proof.ts'
import { directoryFiles, jsonFile } from './statement.mjs'

const day = 86_400_000
const utc = (ms) => time(Math.floor(ms / 1000) * 1000)

// Give the owner of a signed statement permission to publish under a separate test root.
// The test controls the clock. Neither a selected file nor a network service supplies the pin.
export async function scopedFiles(
  files,
  {
    now = Date.now(),
    grantEnd = now + 100 * day,
    listEnd = now + 14 * day,
    withdrawn = false,
    issuer = 'Test owner',
    rotation = null,
    delegateTop = null,
  } = {},
) {
  const plain = JSON.parse(await files.trust.text())
  const { project, branch } = plain
  const owner = await person(issuer)
  const reporter = await person('List signer', 'ed25519')
  const policy = await rootPolicy([owner], 1, [reporter])
  const root = rootRef(policy, 'xpscapes', 'root')
  const { bytes } = await bootstrap(policy, [owner, reporter], root.project, root.branch)
  const bootstrapHex = Buffer.from(bytes).toString('hex')
  const initial = {
    project,
    branch,
    policy,
    root,
    logs: [owner.snap(), reporter.snap()],
    changes: [],
    heads: [],
    follow: [],
  }
  const first = await grant({
    root,
    project,
    branch,
    delegate: plain.policy,
    previous: null,
    expires: utc(grantEnd),
    rotation: rotation ? { ...rotation, allowedOwners: [...rotation.allowedOwners].toSorted() } : null,
  })
  const records = [first]
  if (withdrawn) {
    const through =
      typeof withdrawn === 'object' && withdrawn !== null
        ? { project, branch, sequence: withdrawn.sequence, id: withdrawn.id }
        : null
    records.push(await revoke({ root, project, branch, previous: first, through }))
  }
  await anchorAll(owner, records)
  const notice = await head({
    root,
    scopes: [headScope(records.at(-1), delegateTop)],
    expires: utc(listEnd),
    by: [reporter],
  })
  const signed = JSON.parse(
    trustToJson({
      ...initial,
      logs: [owner.snap(), reporter.snap()],
      changes: records.map((r) => r.bytes),
      heads: [notice.file],
    }),
  )
  signed.logs.push(...plain.logs)
  signed.changes.push(...plain.changes)
  const evidence = {
    v: 1,
    kind: 'xpscapes-scope-evidence',
    root,
    project,
    branch,
    records: signed.changes,
    heads: signed.heads,
    logs: signed.logs,
    later: [],
  }
  return {
    ...files,
    root,
    first: policy.id,
    delegatePolicy: plain.policy.id,
    bootstrap: bytes,
    bootstrapHex,
    initial: trustToJson(initial),
    trust: jsonFile(signed),
    evidence: jsonFile(evidence),
    grant: first.id,
    expires: utc(Math.min(grantEnd, listEnd)),
  }
}

export async function scopedDirectoryFiles(entries, overrides = {}, options = {}) {
  const { project = 'registry:xpscapes', retire = false, ...scope } = options
  const plain = await directoryFiles(entries, overrides, project, retire)
  return scopedFiles(plain, scope)
}
