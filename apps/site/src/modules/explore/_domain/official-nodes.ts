export interface OfficialNode {
  readonly name: string
  readonly origin: string
  readonly nodeKey: string
  readonly region: string
  readonly description: string
}

export const OFFICIAL_NODES: readonly OfficialNode[] = [
  {
    name: 'Ulysses',
    origin: 'https://ulysses.xpscapes.net',
    nodeKey: 'nodekey1:2758ea382ac143b6e6a577a948e29b8f06aaa2e035be325220396dad28f18a75',
    region: 'ca-homelab',
    description: 'Primary XP Scapes seed node (.net)',
  },
  {
    name: 'Odysseus',
    origin: 'https://odysseus.xpscapes.org',
    nodeKey: 'nodekey1:295c3b8e4fde8e0c8c840bb138c68264e563a3f71e05e96acb9dafb482b8eb79',
    region: 'ca-homelab',
    description: 'Secondary XP Scapes seed node (.org)',
  },
] as const

export function findOfficialNode(origin: string): OfficialNode | undefined {
  const normalized = origin.trim().replace(/\/+$/, '').toLowerCase()
  return OFFICIAL_NODES.find((node) => node.origin.toLowerCase() === normalized)
}
