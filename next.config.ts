import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The Docker image runs the self-contained server from .next/standalone.
  output: 'standalone',
  // The image is built without tests/ (see .dockerignore); `pnpm typecheck` checks the whole project.
  typescript: { ignoreBuildErrors: process.env.SKIP_BUILD_TYPECHECK === '1' },
  // The e2e server gets its own build folder, so it can run next to a normal dev server (one per folder).
  distDir: process.env.NEXT_DIST_DIR || '.next',
  // Development only: bottom left is where the account menu is.
  devIndicators: { position: 'bottom-right' },
  // Receipts and photos go through a server action (max 20 MB, see MAX_UPLOAD_BYTES).
  experimental: { serverActions: { bodySizeLimit: '21mb' } },
  serverExternalPackages: ['pg', 'playwright', 'playwright-core', 'sharp', 'heic-convert'],
};

export default nextConfig;
