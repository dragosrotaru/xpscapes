import type { NextConfig } from 'next'

const config: NextConfig = {
  devIndicators: false,
  turbopack: { rules: { 'clock.worklet.js': { loaders: ['./tools/worklet.cjs'], as: '*.js' } } },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'self'; object-src 'none'; base-uri 'self'" },
        ],
      },
      {
        source: '/:filename(viewer.html|mirage.scape)',
        headers: [{ key: 'Content-Disposition', value: 'attachment' }],
      },
    ]
  },
}
export default config
