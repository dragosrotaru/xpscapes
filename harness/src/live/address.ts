/** One address of a network interface, as `os.networkInterfaces()` gives it. */
export type NetworkAddress = { address: string; family: string | number; internal: boolean }

/**
 * The addresses of the remote page for the other devices of the network.
 * Each IPv4 address of this computer that is not the loopback gives one. A computer with no network gives none.
 */
export function remoteAddresses(
  interfaces: Readonly<Record<string, readonly NetworkAddress[] | undefined>>,
  port: number,
): string[] {
  return Object.values(interfaces)
    .flatMap((list) => list ?? [])
    .filter((item) => !item.internal && (item.family === 'IPv4' || item.family === 4))
    .map((item) => `http://${item.address}:${port}/remote.html`)
    .toSorted()
}
