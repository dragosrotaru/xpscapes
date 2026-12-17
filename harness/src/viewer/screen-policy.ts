/**
 * The host reviews each offline module before adding its digest. A package
 * signature verifies the bytes. It does not grant permission to run them.
 * In particular, sandbox and CSP alone cannot prevent a script from navigating
 * its own frame. Reject modules that navigate, import, send messages, request
 * outside resources or forward input to third parties.
 */
export const reviewedScreenScripts: ReadonlySet<string> = new Set([
  // b3f2d6b public/screens/last-broadcast/app.js
  'sha256:984db0a063f727d3d312cda725f5d07c567835dc58457754e99abb94fb5ce545',
])
