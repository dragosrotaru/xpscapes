import vectors from '../../../../../packages/protocol/test-vectors/policy-rotation-v1.json' with { type: 'json' }
import { jsonFile } from './statement.mjs'
export { vectors }

export const base64 = (hex) => Buffer.from(hex, 'hex').toString('base64')

export function fixture(name) {
  const { input } = vectors.cases.find((item) => item.name === name)
  return jsonFile({
    project: vectors.project,
    branch: vectors.branch,
    policy: vectors.policies[input.policy],
    logs: input.trusted.map((k) =>
      vectors.logs[k].entries.map(({ bytes, signatures }) => ({ bytes: base64(bytes), signatures })),
    ),
    changes: input.records.map((k) => base64(vectors.records[k].bytes)),
    follow: input.follow,
    ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
  })
}
