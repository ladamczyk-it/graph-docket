import { watchFile } from 'node:fs';
import { createApp } from './app.js';
import { loadRepos } from './config.js';
import { githubApp } from './github.js';
import { GraphifyIndexer } from './indexer.js';
import { Registry } from './registry.js';
import { Stats } from './stats.js';
import { Sync } from './sync.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const reposFile = process.env.REPOS_FILE ?? 'config/repos.json';
const dataDir = process.env.GRAPH_DOCKET_DATA_DIR ?? 'data';
const registry = await Registry.open(dataDir);
const indexer = new GraphifyIndexer(process.env.GRAPHIFY_BIN);
const sync = new Sync({
  reposFile,
  registry,
  indexer,
  openRepo: githubApp(required('GITHUB_APP_ID'), required('GITHUB_APP_PRIVATE_KEY').replaceAll('\\n', '\n')),
});

const reconcile = () => sync.reconcile().catch((error) => console.error(error.message));
// Polling, so it also works on a mounted volume.
watchFile(reposFile, { interval: 5000 }, () => void reconcile());

const app = createApp({
  registry,
  stats: await Stats.open(dataDir),
  sync,
  webhookSecret: required('GITHUB_WEBHOOK_SECRET'),
  allowedHosts: (process.env.ALLOWED_HOSTS ?? 'localhost,127.0.0.1').split(',').map((h) => h.trim()),
  indexerVersion: () => indexer.version(),
});

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));

// Load the list before listening, so early pushes are not mistaken for unlisted repos.
sync.repos = await loadRepos(reposFile);
await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? 8080) });
console.log(`graph-docket listening on ${process.env.PORT ?? 8080}`);
await reconcile();
