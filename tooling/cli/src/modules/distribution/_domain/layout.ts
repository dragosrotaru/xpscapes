/**
 * What the download holds and how its files are named. Another team reads these names and fields to offer the
 * download on the website: change them only with that team.
 */

export const PACKAGE = 'xpscapes-cli'
/** Node 24.7 is the first Node 24 that checks an ML-DSA signature. The README states the same version. */
export const NODE = '>=24.7'
export const INDEX_FILE = 'xpscapes-cli.json'
/** The pages of the player that `xpscapes dev` serves. A build without one of them is not complete. */
export const PLAYER_PAGES = ['index.html', 'output.html', 'remote.html'] as const

/** A built asset of the player: one name with letters, digits, "_" or "-", and one of these extensions. */
const ASSET = /^assets\/[A-Za-z0-9_][A-Za-z0-9_-]*\.(?:js|css|wasm|wgsl|svg|png|woff2)$/

/**
 * True for a file that the download of the player can carry: one of the pages or a built asset. Every other
 * file, a hidden name included, is not something that the build makes from tracked source.
 */
export function isPlayerFile(path: string): boolean {
  return (PLAYER_PAGES as readonly string[]).includes(path) || ASSET.test(path)
}

export const archiveName = (version: string) => `${PACKAGE}-${version}.tgz`

/** `package.json` of the download. It names no dependency and no script, so npm installs one file and runs nothing. */
export function packageJson(version: string) {
  return {
    name: PACKAGE,
    version,
    description: 'Make, sign and publish XP Scapes.',
    type: 'module',
    bin: { xpscapes: 'bin/xpscapes.mjs' },
    engines: { node: NODE },
  }
}

/** One line in the form that `shasum -a 256 -c` reads. */
export const digestLine = (sha256: string, file: string) => `${sha256}  ${file}\n`

/** The description of the download for the website. */
export function downloadIndex(version: string, sha256: string, bytes: number) {
  const file = archiveName(version)
  return { name: PACKAGE, version, file, sha256, bytes, node: NODE, install: `npm install -g ./${file}` }
}
