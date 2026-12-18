import { describe, expect, it } from 'vitest'
import { remoteAddresses } from './address.ts'

describe('remoteAddresses', () => {
  it('gives one address for each IPv4 address that is not the loopback', () => {
    const interfaces = {
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      en0: [
        { address: 'fe80::1', family: 'IPv6', internal: false },
        { address: '192.168.2.21', family: 'IPv4', internal: false },
      ],
      utun4: [{ address: '100.64.0.7', family: 'IPv4', internal: false }],
      down: undefined,
    }
    expect(remoteAddresses(interfaces, 5181)).toEqual([
      'http://100.64.0.7:5181/remote.html',
      'http://192.168.2.21:5181/remote.html',
    ])
  })

  it('gives no address on a computer with no network', () => {
    expect(remoteAddresses({ lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] }, 5181)).toEqual([])
  })
})
