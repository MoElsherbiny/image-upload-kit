import { copyFile, readFile } from 'node:fs/promises';

const root = new URL('../../',import.meta.url);
const { name, version } = JSON.parse(await readFile(new URL('package.json',root),'utf8'));
await copyFile(new URL(name + '-' + version + '.tgz',root), new URL('kit.tgz',import.meta.url));
