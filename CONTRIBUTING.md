# Contributing

Thanks for helping improve Stranger Agents.

## Development

```bash
npm install
npm run dev
```

Run focused checks before opening a pull request:

```bash
npx tsc --noEmit
npm run lint
npm test
```

`npm test` runs the root `test/*.test.ts` and `test/*.test.mjs` with Node's
built-in runner (`plugins/gateway` has its own suite). Native modules are built
for the system Node, so on a box with nvm use `/usr/bin/npm test`. The video
plugin's Python tests: `python3 -m unittest discover -s plugins/video/tests`
(see `docs/jobs.md`).

## Pull Requests

- Keep changes scoped to one behavior or cleanup.
- Include tests or manual verification notes when behavior changes.
- Do not commit secrets, local `.env` files, production hostnames, or private
  deployment runbooks.
- Preserve compatibility migrations unless the pull request explicitly removes
  the old data path.

## Security

Please do not open public issues for vulnerabilities. Use the process in
`SECURITY.md`.
