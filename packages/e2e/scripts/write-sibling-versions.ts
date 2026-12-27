import { readFileSync, writeFileSync } from 'node:fs';

type Manifest = { version: string };

const read = (dir: string) => JSON.parse(readFileSync(`../${dir}/package.json`, 'utf8')) as Manifest;

const versions = {
  '@e2e-dev/core': read('core').version,
  '@e2e-dev/web': read('web').version,
  '@e2e-dev/mobile': read('mobile').version,
  '@e2e-dev/mobile-experimental': read('mobile-experimental').version,
  '@e2e-dev/electron': read('electron').version,
  '@e2e-dev/desktop': read('desktop').version,
  '@e2e-dev/acp': read('acp').version,
};
writeFileSync('dist/cli/init/sibling-versions.json', `${JSON.stringify(versions)}\n`);
