import { describe, expect, it } from 'vitest'
import { roleOf } from './scope.ts'

describe('the role of a project', () => {
  it('is the prefix software: or registry: with a valid name', () => {
    expect(roleOf('software:xpscapes-cli')).toBe('software')
    expect(roleOf('registry:xpscapes')).toBe('registry')
    expect(roleOf('software:0')).toBe('software')
    expect(roleOf('software:a.b_c-d')).toBe('software')
    expect(roleOf('registry:' + 'a'.repeat(64))).toBe('registry')
  })

  it('is null for a project with no role, another prefix or a bad name', () => {
    for (const project of [
      'project1:aurora',
      'xpscapes',
      '',
      'software',
      'software:',
      'registry:',
      'software:Cli',
      'software:-cli',
      'software:.cli',
      'software:_cli',
      'software:cli tool',
      'software:cli/2',
      'software:cli:2',
      'software:été',
      'software:cli\n',
      'registry:' + 'a'.repeat(65),
      'Software:cli',
      ' software:cli',
      'agent:cli',
      'softwares:cli',
    ])
      expect(roleOf(project), JSON.stringify(project)).toBeNull()
    expect(roleOf(7 as unknown as string)).toBeNull()
  })
})
