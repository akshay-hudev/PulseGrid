import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The Docker image needs a standalone server; Vercel builds without it.
  output: process.env.NEXT_OUTPUT === 'standalone' ? 'standalone' : undefined,
  turbopack: { root: __dirname },
  poweredByHeader: false,
  images: {
    remotePatterns: [{ protocol: 'https', hostname: '*.googleusercontent.com' }],
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
};

export default nextConfig;
