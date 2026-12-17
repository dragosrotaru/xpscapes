import { expect, it } from 'vitest'
import { viewerHtml } from '../../../tools/viewer.ts'

it('builds one offline player with no separate worklet, worker, stylesheet or live editor route', async () => {
  const html = await viewerHtml()
  expect(html.startsWith('<!doctype html>')).toBe(true)
  expect(html.includes('type="file"')).toBe(true)
  expect(html.includes('<style>')).toBe(true)
  expect(html.includes('<script>')).toBe(true)
  expect(html.includes('<script src=')).toBe(false)
  expect(html.includes('/assets/clock.')).toBe(false)
  expect(html.includes('/assets/mesh-worker')).toBe(false)
  expect(html.includes('/live/all')).toBe(false)
  expect(html.includes('/live/events')).toBe(false)
}, 20000)
