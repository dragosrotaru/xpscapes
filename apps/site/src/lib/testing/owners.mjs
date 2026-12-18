import { ownershipExample } from '../ownership-example.mjs'
import { jsonFile } from './statement.mjs'
export { vectors, base64 } from '../ownership-example.mjs'

export function fixture(name) {
  return jsonFile(ownershipExample(name))
}
