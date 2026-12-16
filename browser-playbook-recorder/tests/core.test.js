import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

async function checkImports(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await checkImports(path);
      continue;
    }
    const source = await readFile(path, 'utf8');
    const imports = source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)(['"])([^'"\r\n]+)\1/g);
    for (const [, , specifier] of imports) {
      assert.doesNotMatch(specifier, /^(?:node:|(?:fs|path|puppeteer)(?:\/|$))/,
        path + ' imports ' + specifier);
    }
  }
}

test('the browser core has no Node-only imports', async () => {
  await checkImports(fileURLToPath(new URL('../src/core/', import.meta.url)));
});
