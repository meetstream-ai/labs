import { copyFile, mkdir, readdir } from 'node:fs/promises';

const source = new URL('../src/core/', import.meta.url);
const target = new URL('./core/', import.meta.url);
const modules = (await readdir(source)).filter(file => file.endsWith('.js'));
await mkdir(target, { recursive: true });
await Promise.all(modules.map(file => copyFile(new URL(file, source), new URL(file, target))));
console.log(`Built extension/ with ${modules.length} shared modules.`);
