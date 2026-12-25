import { defineConfig, devices } from '@playwright/test';

// Whole installations in Docker (pnpm test:docker): updates of released versions, and HTTPS through Caddy.
// Each test has its own Compose project, folder and ports. Needs the image of this code:
//   docker build -t ghcr.io/jelmerijff/daelder:docker-test .
export default defineConfig({
  testDir: 'tests/docker',
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  forbidOnly: !!process.env.CI,
  timeout: 150_000,
  reporter: process.env.CI ? 'github' : 'list',
  projects: [{ name: 'docker', use: { ...devices['Desktop Chrome'] } }],
});
