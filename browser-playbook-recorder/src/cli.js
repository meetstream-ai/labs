#!/usr/bin/env node
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { mapRecording } from './core/convert.js';
import { miaClient, restoreBackup, savePlaybook } from './save.js';

const usage = [
  'playbook convert <recording.json> --name <n> --description <d> [--login <name>] [--out <file>]',
  'playbook check <playbook.json> [--headed]',
  'playbook save <playbook.json> --agent <agent_config_id> [--yes]',
  'playbook restore <backup.json> [--yes]'
].join('\n');

const options = {
  convert: { name: { type: 'string' }, description: { type: 'string' }, login: { type: 'string' },
    out: { type: 'string', default: 'playbook.json' } },
  check: { headed: { type: 'boolean' } },
  save: { agent: { type: 'string' }, yes: { type: 'boolean' } },
  restore: { yes: { type: 'boolean' } }
};

async function readJson(path) {
  let data;
  try {
    data = await readFile(path, 'utf8');
  } catch {
    throw new Error('Could not read the input file.');
  }
  try {
    return JSON.parse(data.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('The input file is not valid JSON.');
  }
}

async function confirm() {
  if (!process.stdin.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await prompt.question('Proceed? [y/N] ')).trim());
  } finally {
    prompt.close();
  }
}

async function loadEnvironment() {
  try {
    if (process.loadEnvFile) {
      process.loadEnvFile();
      return;
    }
    // Early Node 20 releases do not have loadEnvFile.
    const data = await readFile('.env', 'utf8');
    for (const [, key, value] of data.matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)[ \t]*=[ \t]*(.*)$/gm)) {
      if (process.env[key] !== undefined) continue;
      const parsed = /^\s*(?:"([^"]*)"|'([^']*)'|([^#]*))\s*(?:#.*)?$/.exec(value);
      if (parsed) process.env[key] = parsed[1] ?? parsed[2] ?? parsed[3].trim();
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Could not load .env.');
  }
}

async function convert(recording, flags) {
  if (flags.name === undefined || flags.description === undefined) {
    throw new Error('Convert requires --name and --description.');
  }
  const { playbook, report } = mapRecording(recording, flags);
  const reportText = report.join('\n') + '\n';
  const reportPath = flags.out.replace(/\.json$/i, '') + '.report.txt';
  let outputCreated = false;
  try {
    await writeFile(flags.out, JSON.stringify(playbook, null, 2) + '\n', { flag: 'wx' });
    outputCreated = true;
    await writeFile(reportPath, reportText, { flag: 'wx' });
  } catch {
    if (outputCreated) await unlink(flags.out).catch(() => {});
    throw new Error('Could not create the playbook and report. Choose a writable output path for two new files.');
  }
  process.stdout.write(reportText);
}

async function main([command, ...args]) {
  if (command === '--help' || command === '-h' || args.includes('--help')) {
    console.log(usage);
    return;
  }
  if (!Object.hasOwn(options, command)) throw new Error(usage);
  let parsed;
  try {
    parsed = parseArgs({ args, options: options[command], allowPositionals: true });
  } catch {
    throw new Error(usage);
  }
  const { values: flags, positionals } = parsed;
  if (positionals.length !== 1) throw new Error(usage);
  if (command === 'save' && !flags.agent) throw new Error('Save requires --agent <agent_config_id>.');
  const input = await readJson(positionals[0]);
  if (command === 'convert') return convert(input, flags);

  await loadEnvironment();
  if (command === 'check') {
    const { checkPlaybook } = await import('./check.js');
    if (!await checkPlaybook(input, flags)) process.exitCode = 1;
    return;
  }

  const api = miaClient(process.env.MEETSTREAM_API_KEY);
  if (command === 'save') return savePlaybook(input, { api, id: flags.agent, yes: flags.yes, confirm });
  return restoreBackup(input, { api, yes: flags.yes, confirm });
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
