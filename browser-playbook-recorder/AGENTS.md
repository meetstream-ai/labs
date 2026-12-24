# Browser Playbook Recorder development guide

## Setup, build, test

Run these commands from `browser-playbook-recorder/`.

```sh
npm ci                       # npm.cmd ci in PowerShell
node extension/build.mjs     # copies src/core/ into extension/core/
npm test                     # offline; prints "# fail 0" when green
```

Node.js 22.12 or newer.

## Where things live

- `src/core/` shared converter and playbook validation. Runs in Node and the browser.
- `src/` CLI (`cli.js`), Chrome replay (`check.js`), API client and save (`save.js`).
- `extension/` the browser extension. `extension/lib/` holds its helpers, `extension/tests/` its tests.
- `tests/`, `fixtures/`, `examples/` offline tests and sample recordings.

## Rules

- Never record or log passwords. They must not appear in steps, reports, descriptions, logs or API requests.
- Step types: `open`, `click`, `type`, `scroll`, `key`, `wait_for`, `wait` (`seconds`: whole number 1–10), `say`, `login`.
- Limits: 1–50 steps per playbook, up to 20 playbooks per agent, names match `^[a-z0-9][a-z0-9_-]{0,39}$`.
- `extension/core/` is a built copy of `src/core/` (git-ignored). After changing `src/core/`, run `node extension/build.mjs`.
- Keep real keys out of code and commits. Keys go in `.env`.
