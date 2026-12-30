import { readFileSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const composePath = 'docker-compose.yml';
const pattern = /(\$\{GRAPH_DOCKET_VERSION:-)[^}]+(\})/g;

const content = readFileSync(composePath, 'utf8');
const matches = content.match(pattern);

if (!matches || matches.length !== 1) {
  throw new Error(
    `Expected exactly 1 GRAPH_DOCKET_VERSION default in ${composePath}, found ${matches?.length ?? 0}`
  );
}

const updated = content.replace(pattern, `$1${version}$2`);

if (updated !== content) {
  writeFileSync(composePath, updated, 'utf8');
}
