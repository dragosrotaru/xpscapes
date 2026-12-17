/**
 * The bundle of the tool holds this file in place of [[vite.ts]]. An installed tool has no Vite, and the bundle
 * must hold no import with a computed name and no CommonJS loader. So it never tries to load Vite.
 */
export async function loadVite(_folder: string): Promise<undefined> {
  return undefined
}
