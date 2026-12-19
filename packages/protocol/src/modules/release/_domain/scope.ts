/**
 * Scopes: the places whose project has a role.
 *
 * A role project is `software:<name>` or `registry:<name>`. The name has 1 to 64 characters: the first is a-z or
 * 0-9, the others are a-z, 0-9, '.', '_' or '-'. The prefix is the role and nothing else decides it.
 *
 * A change of owners of a root place names, in `carryDelegations`, the scope chains that go on. The form of each
 * item uses `roleOf` here, and the reader of scopes uses the same function.
 *
 * All functions here are pure: no clock, no I/O.
 */

export type Role = 'software' | 'registry'

const ROLE = /^(software|registry):[a-z0-9][a-z0-9._-]{0,63}$/

/** The role of a project: `software` or `registry` for a valid role project, else null. */
export function roleOf(project: string): Role | null {
  if (typeof project !== 'string' || !ROLE.test(project)) return null
  return project.startsWith('software:') ? 'software' : 'registry'
}
