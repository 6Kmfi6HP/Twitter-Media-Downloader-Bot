/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  images: { unoptimized: true },
  // mtcute is a Node-only MTProto client with native bindings
  // (better-sqlite3). Tell Next.js to leave it as an external `require` in
  // the server bundle instead of trying to bundle it.
  serverExternalPackages: ['@mtcute/node', '@mtcute/core', '@mtcute/html-parser', 'better-sqlite3'],
};

module.exports = nextConfig;
