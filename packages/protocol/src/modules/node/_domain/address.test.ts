import { describe, expect, it } from 'vitest'
import { MAX_NODE_ADDRESS, nodeOrigin, sameNodeOrigin } from './address.ts'

describe('the origin of a node address', () => {
  it('is the scheme, the host and the port with no trailing slash', () => {
    expect(nodeOrigin('https://node.example.org')).toBe('https://node.example.org')
    expect(nodeOrigin('https://node.example.org/')).toBe('https://node.example.org')
    expect(nodeOrigin('https://node.example.org:8443')).toBe('https://node.example.org:8443')
    expect(nodeOrigin('https://node.example.org:8443/')).toBe('https://node.example.org:8443')
  })

  it('leaves out the default port', () => {
    expect(nodeOrigin('https://node.example.org:443')).toBe('https://node.example.org')
    expect(nodeOrigin('http://localhost:80')).toBe('http://localhost')
  })

  it('puts the scheme and the host in lower case', () => {
    expect(nodeOrigin('HTTPS://Node.Example.ORG/')).toBe('https://node.example.org')
    expect(nodeOrigin('HTTP://LOCALHOST:4180')).toBe('http://localhost:4180')
  })

  it('gives the ASCII form of an international host', () => {
    expect(nodeOrigin('https://bücher.example')).toBe('https://xn--bcher-kva.example')
  })

  it('takes IPv6 hosts', () => {
    expect(nodeOrigin('https://[2001:db8::1]:8443/')).toBe('https://[2001:db8::1]:8443')
    expect(nodeOrigin('https://[2001:DB8:0:0::1]')).toBe('https://[2001:db8::1]')
    expect(nodeOrigin('http://[::1]:4180')).toBe('http://[::1]:4180')
  })

  it('takes plain http only for this computer', () => {
    expect(nodeOrigin('http://localhost:4180')).toBe('http://localhost:4180')
    expect(nodeOrigin('http://127.0.0.1:4180/')).toBe('http://127.0.0.1:4180')
    expect(() => nodeOrigin('http://example.org')).toThrow(/https/)
    expect(() => nodeOrigin('http://192.168.1.2:4180')).toThrow(/https/)
    expect(() => nodeOrigin('http://localhost.example.org')).toThrow(/https/)
  })

  it('refuses other schemes', () => {
    expect(() => nodeOrigin('ftp://node.example.org')).toThrow(/https/)
    expect(() => nodeOrigin('file:///etc/passwd')).toThrow(/https/)
    expect(() => nodeOrigin('wss://node.example.org')).toThrow(/https/)
  })

  it('refuses a user name or a password', () => {
    expect(() => nodeOrigin('https://user@example.org')).toThrow(/user name/)
    expect(() => nodeOrigin('https://user:secret@example.org')).toThrow(/user name/)
    expect(() => nodeOrigin('https://:secret@example.org')).toThrow(/user name/)
    expect(() => nodeOrigin('https://@example.org')).toThrow(/user name/)
  })

  it('refuses a query or a fragment, also an empty one', () => {
    expect(() => nodeOrigin('https://example.org/?a=1')).toThrow(/query/)
    expect(() => nodeOrigin('https://example.org?')).toThrow(/query/)
    expect(() => nodeOrigin('https://example.org#top')).toThrow(/fragment/)
    expect(() => nodeOrigin('https://example.org/#')).toThrow(/fragment/)
  })

  it('refuses a path and tells the person to give the address with no path', () => {
    expect(() => nodeOrigin('https://example.org/node')).toThrow(
      'The node address must not have a path. Give the address with no path: https://example.org.',
    )
    expect(() => nodeOrigin('https://example.org/node/')).toThrow(/no path/)
    expect(() => nodeOrigin('https://example.org//')).toThrow(/no path/)
    expect(() => nodeOrigin('http://localhost:4180/api/v1')).toThrow(/no path: http:\/\/localhost:4180\./)
  })

  it('refuses an empty text', () => {
    expect(() => nodeOrigin('')).toThrow(/empty/)
  })

  it('refuses a text that is too long', () => {
    const long = 'https://' + 'a'.repeat(MAX_NODE_ADDRESS) + '.org'
    expect(() => nodeOrigin(long)).toThrow(/2048/)
  })

  it('refuses a space, a backslash, a line break or another control character', () => {
    expect(() => nodeOrigin(' https://example.org')).toThrow(/space/)
    expect(() => nodeOrigin('https://example.org ')).toThrow(/space/)
    expect(() => nodeOrigin('https://example.org\n')).toThrow(/control/)
    expect(() => nodeOrigin('https://exa\r\nmple.org')).toThrow(/control/)
    expect(() => nodeOrigin('https://example.org\t')).toThrow(/control/)
    expect(() => nodeOrigin('https://exa\u0000mple.org')).toThrow(/control/)
    expect(() => nodeOrigin('https://exa​mple.org')).toThrow(/control/)
    expect(() => nodeOrigin('https://example.org\\')).toThrow(/backslash/)
  })

  it('refuses a text that is not an address', () => {
    expect(() => nodeOrigin('example.org')).toThrow(/not a full address/)
    expect(() => nodeOrigin('https://')).toThrow(/not a full address/)
    expect(() => nodeOrigin('https://example.org:99999')).toThrow(/not a full address/)
  })

  it('refuses a value that is not a text', () => {
    expect(() => nodeOrigin(undefined as unknown as string)).toThrow(/empty/)
  })

  it('refuses port 0: no node can listen on it', () => {
    expect(() => nodeOrigin('https://example.org:0')).toThrow(/port 0/)
    expect(() => nodeOrigin('http://localhost:0')).toThrow(/port 0/)
    expect(nodeOrigin('https://example.org:65535')).toBe('https://example.org:65535')
  })

  it('refuses a host that ends with a dot, because it gives a second origin for the same host', () => {
    expect(() => nodeOrigin('https://node.example.org.')).toThrow(
      'The host of the node address must not end with a dot. Give the address: https://node.example.org.',
    )
    expect(() => nodeOrigin('https://node.example.org.:8443/')).toThrow(
      /Give the address: https:\/\/node\.example\.org:8443\./,
    )
    expect(() => nodeOrigin('http://localhost.')).toThrow(/dot/)
    expect(() => nodeOrigin('http://127.0.0.1.')).toThrow(/127\.0\.0\.1/)
  })

  it('refuses a text that the URL parser repairs: two slashes must follow the scheme', () => {
    for (const input of ['https:example.org', 'https:/example.org', 'https:///example.org', 'https:////example.org'])
      expect(() => nodeOrigin(input), input).toThrow('The node address must have "//" and a host after the scheme')
  })

  it('refuses a path that the URL parser removes', () => {
    for (const input of [
      'https://example.org/.',
      'https://example.org/./',
      'https://example.org/..',
      'https://example.org/%2e',
      'https://example.org/%2E%2E',
    ])
      expect(() => nodeOrigin(input), input).toThrow('Give the address with no path: https://example.org.')
  })

  it('refuses a "%" in the host', () => {
    expect(() => nodeOrigin('https://example%2Eorg')).toThrow(/"%"/)
  })

  it('refuses an IPv4 host that is not four decimal numbers', () => {
    for (const input of [
      'http://2130706433',
      'http://0x7f.1',
      'http://127.1',
      'http://0177.0.0.1',
      'http://127.0.0.01',
      'http://１２７.０.０.１',
    ])
      expect(() => nodeOrigin(input), input).toThrow(
        'The IPv4 host of the node address must be four decimal numbers with no leading zero. ' +
          'The URL parser reads this text as http://127.0.0.1.',
      )
    // A leading zero is octal for the URL parser: 010 is 8, not 10.
    expect(() => nodeOrigin('https://010.1.1.1:8443')).toThrow('reads this text as https://8.1.1.1:8443.')
    expect(nodeOrigin('https://10.1.1.1')).toBe('https://10.1.1.1')
    expect(nodeOrigin('http://127.0.0.1:4180')).toBe('http://127.0.0.1:4180')
  })

  it('refuses plain http to an address that only maps to this computer', () => {
    expect(() => nodeOrigin('http://[::ffff:127.0.0.1]')).toThrow(/https/)
    expect(() => nodeOrigin('http://0.0.0.0')).toThrow(/https/)
    expect(() => nodeOrigin('http://127.0.0.1.evil.example')).toThrow(/https/)
    expect(nodeOrigin('http://[0:0:0:0:0:0:0:1]')).toBe('http://[::1]')
  })

  it('takes the forms that each operator gives: a trailing slash, an upper-case host, the default port', () => {
    expect(nodeOrigin('https://Node.Example.ORG/')).toBe('https://node.example.org')
    expect(nodeOrigin('https://node.example.org:443/')).toBe('https://node.example.org')
    expect(nodeOrigin('https://node.example.org:/')).toBe('https://node.example.org')
  })
})

describe('the origin of a node on a network that its operator trusts', () => {
  const lan = { allowPlainHttp: true }

  it('takes plain http for each host only when the caller asks for it', () => {
    expect(nodeOrigin('http://192.168.1.20:4180', lan)).toBe('http://192.168.1.20:4180')
    expect(nodeOrigin('http://node.lan:4180/', lan)).toBe('http://node.lan:4180')
    expect(nodeOrigin('https://node.example.org', lan)).toBe('https://node.example.org')
    // The default stays strict, also with an empty options object or a value that is not true.
    expect(() => nodeOrigin('http://192.168.1.20:4180')).toThrow(/must use https/)
    expect(() => nodeOrigin('http://192.168.1.20:4180', {})).toThrow(/must use https/)
    expect(() => nodeOrigin('http://192.168.1.20:4180', null as unknown as object)).toThrow(/must use https/)
    // An inherited value does not count, also when each object inherits it.
    expect(() => nodeOrigin('http://192.168.1.20:4180', Object.create({ allowPlainHttp: true }))).toThrow(
      /must use https/,
    )
    const all = Object.prototype as { allowPlainHttp?: boolean }
    all.allowPlainHttp = true
    try {
      expect(() => nodeOrigin('http://192.168.1.20:4180')).toThrow(/must use https/)
      expect(() => nodeOrigin('http://192.168.1.20:4180', {})).toThrow(/must use https/)
      expect(sameNodeOrigin('http://node.lan', 'http://node.lan')).toBe(false)
    } finally {
      delete all.allowPlainHttp
    }
    // A list method gives the index as the second argument: it must not turn the option on.
    expect(() => ['http://192.168.1.20:4180'].map(nodeOrigin as (text: string) => string)).toThrow(/must use https/)
    expect(() => nodeOrigin('http://192.168.1.20:4180', { allowPlainHttp: 'yes' as unknown as boolean })).toThrow(
      /must use https/,
    )
  })

  it('keeps each other rule', () => {
    expect(() => nodeOrigin('ftp://node.lan', lan)).toThrow(/must use https/)
    expect(() => nodeOrigin('http://node.lan/api', lan)).toThrow(/must not have a path/)
    expect(() => nodeOrigin('http://user@node.lan', lan)).toThrow(/user name/)
    expect(() => nodeOrigin('http://node.lan?x=1', lan)).toThrow(/query/)
    expect(() => nodeOrigin('http://node.lan:0', lan)).toThrow(/port 0/)
    expect(() => nodeOrigin('http://010.1.1.1', lan)).toThrow(/four decimal numbers/)
    expect(() => nodeOrigin('http://node.lan.', lan)).toThrow(/dot/)
  })

  it('compares two addresses with the same choice', () => {
    expect(sameNodeOrigin('http://node.lan:4180/', 'HTTP://NODE.LAN:4180', lan)).toBe(true)
    expect(sameNodeOrigin('http://node.lan:4180/', 'HTTP://NODE.LAN:4180')).toBe(false)
  })
})

describe('the comparison of two node addresses', () => {
  it('is true when both give the same origin', () => {
    expect(sameNodeOrigin('https://Node.Example.org/', 'https://node.example.org:443')).toBe(true)
    expect(sameNodeOrigin('http://localhost:4180', 'http://LOCALHOST:4180/')).toBe(true)
  })

  it('is false when the origins differ', () => {
    expect(sameNodeOrigin('https://node.example.org', 'https://node.example.org:8443')).toBe(false)
    expect(sameNodeOrigin('https://a.example.org', 'https://b.example.org')).toBe(false)
  })

  it('is false, with no throw, when an address is not valid', () => {
    expect(sameNodeOrigin('https://example.org/node', 'https://example.org/node')).toBe(false)
    expect(sameNodeOrigin('http://example.org', 'http://example.org')).toBe(false)
    expect(sameNodeOrigin('', '')).toBe(false)
    expect(sameNodeOrigin('https://example.org', 'not an address')).toBe(false)
  })
})
