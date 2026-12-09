// Runs the built /api/mcp on this machine, for the end-to-end test.
// Reads its settings from the environment only (see ../README.md). Give it ONLY the
// test token, so a local run can never reach real student data.
import http from 'node:http';
import { createRequire } from 'node:module';

const handler = createRequire(import.meta.url)('../../api/mcp.js');
const port = Number(process.env.PORT ?? 8787);

http
  .createServer((req, res) => {
    if (!req.url?.startsWith('/api/mcp')) {
      res.statusCode = 404;
      res.end();
      return;
    }
    handler(req, res);
  })
  .listen(port, '127.0.0.1', () => console.log(`mcp listening on http://127.0.0.1:${port}/api/mcp`));
