// Bundles src/handler.ts and everything it imports (the official MCP SDK, zod)
// into one file: ../api/mcp.js. The site has no build step and no root package.json,
// so Vercel deploys that file as-is and the static site's deploy does not change.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/handler.ts'],
  outfile: '../api/mcp.js',
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  legalComments: 'none',
  logLevel: 'warning',
  banner: {
    js: '// GENERATED FILE. Do not edit. Source: mcp-server/src. Rebuild: cd mcp-server && npm run build',
  },
  // Vercel accepts `module.exports = handler`; keep the named export for the tests.
  footer: { js: 'module.exports = Object.assign(module.exports.default, module.exports);' },
});
console.log('built ../api/mcp.js');
