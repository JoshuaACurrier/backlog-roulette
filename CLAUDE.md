# Backlog Roulette: notes for Claude

Public repo. Never commit `.env`, API keys, a real `cloud-storage-namespace-1.json`, or anything about the owner's homelab (IPs, tunnel IDs, hostnames). Test fixtures are synthetic.

- Stack: Node 24 (built-in `node:sqlite`, no native modules), TypeScript (ESM, NodeNext; imports use `.js` extensions), Fastify 5, React 19 + Vite 6.
- Layout: `server/src` (API, Steam clients, SQLite), `server/test` (node:test via tsx), `web/` (frontend, builds to `dist/web`, served by the server), `scripts/` (spike, PC sync script).
- Checks before committing: `npm run typecheck && npm test && npm run build`.
- Steam API errors must never include the request URL's query string (it holds the key).
- Design and data-source notes: `docs/DESIGN.md`. Roadmap: README.
