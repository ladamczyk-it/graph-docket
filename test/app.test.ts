import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { branchMatches, parseRepo } from '../src/config.js';
import { findCallers, godNodes, loadGraph, queryGraph } from '../src/graphStore.js';
import { GraphifyIndexer, snippet } from '../src/indexer.js';
import { Registry } from '../src/registry.js';
import { Stats } from '../src/stats.js';
import { Sync } from '../src/sync.js';

test('repo forms and branch patterns', () => {
  for (const form of ['Me/App', 'https://github.com/me/app', 'git@github.com:me/app.git', 'github.com/me/app/']) {
    assert.equal(parseRepo(form), 'me/app', form);
  }
  assert.equal(parseRepo('https://gitlab.com/me/app'), undefined);
  const only = (branches: string[]) => ({ repo: 'me/app', branches });
  assert.ok(branchMatches(only([]), 'master', 'master'));
  assert.ok(!branchMatches(only([]), 'dev', 'master'));
  assert.ok(branchMatches(only(['*']), 'feature/a/b', 'main'));
  assert.ok(branchMatches(only(['release/*']), 'release/1.0', 'main'));
  assert.ok(!branchMatches(only(['release.1']), 'release-1', 'main'));
});

test('query respects the token budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gd-graph-'));
  after(() => rm(dir, { recursive: true, force: true }));
  const nodes = Array.from({ length: 200 }, (_, i) => ({ id: `n${i}`, label: `handler${i}()` }));
  const edges = nodes.slice(1).map((n) => ({ source: 'n0', target: n.id, relation: 'calls' }));
  await writeFile(join(dir, 'graph.json'), JSON.stringify({ nodes, edges }));
  const out = queryGraph(await loadGraph(join(dir, 'graph.json')), 'handler0', 100, 2);
  assert.ok(out.length < 450, `${out.length}`);
  assert.match(out, /truncated/);
});

test('JSON nodes rank after code unless named exactly', () => {
  const node = (id: string, label: string, source_file: string) => ({ id, label, source_file });
  const nodes = [node('p', 'auth', 'package.json'), node('a', 'author', 'package.json'), node('c', 'AuthController', 'auth.ts')];
  const edge = { source: 'p', target: 'a', relation: 'contains' };
  const graph = { nodes: new Map(nodes.map((n) => [n.id, n])), adjacency: new Map([['p', [edge]], ['a', [edge]], ['c', []]]) };
  assert.match(godNodes(graph, 1), /AuthController/);
  const matches = queryGraph(graph, 'auth').split('\n');
  assert.match(matches[0], /^match: auth \(package/);
  assert.match(matches[1], /AuthController/);
});

test('YAML ranks with JSON, after code', () => {
  const nodes = ['refData.yml', 'ci.yaml', 'auth.ts'].map((source_file) => ({ id: source_file, label: `auth-${source_file}`, source_file }));
  const graph = { nodes: new Map(nodes.map((n) => [n.id, n])), adjacency: new Map(nodes.map((n) => [n.id, []])) };
  assert.match(queryGraph(graph, 'auth'), /^match: auth-auth\.ts/);
});

test('a whole word beats a fragment of a longer one', () => {
  const labels = ['apiUnauthorizedResponse', 'eventAuthoring.ts', 'AuthController', 'auth.guard.ts', 'useAUTHToken'];
  const nodes = labels.map((label) => ({ id: label, label, source_file: 'src/a.ts' }));
  const graph = { nodes: new Map(nodes.map((n) => [n.id, n])), adjacency: new Map(nodes.map((n) => [n.id, []])) };
  const matches = queryGraph(graph, 'auth').split('\n').map((line) => line.split(' ')[1]);
  assert.deepEqual(matches, ['AuthController', 'auth.guard.ts', 'useAUTHToken', 'apiUnauthorizedResponse', 'eventAuthoring.ts']);
});

test('tests and sourceless nodes rank last, even on an exact name', () => {
  const files = ['test/helpers/factory.ts', 'src/a.spec.js', 'src/b.test.tsx', 'src/c.e2e-spec.jsx', 'src/__tests__/d.ts', ''];
  const nodes = [
    ...files.map((source_file, i) => ({ id: `t${i}`, label: 'auth()', source_file })),
    { id: 'app', label: 'AuthGuard', source_file: 'src/latest/openapi-spec.ts' },
  ];
  const graph = { nodes: new Map(nodes.map((n) => [n.id, n])), adjacency: new Map(nodes.map((n) => [n.id, []])) };
  assert.match(godNodes(graph, 1), /AuthGuard/);
  assert.match(queryGraph(graph, 'auth'), /^match: AuthGuard/);
});

test('find_callers follows one direction, drops noise and counts what it omits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gd-callers-'));
  after(() => rm(dir, { recursive: true, force: true }));
  const node = (id: string, source_file: string) => ({ id, label: `${id}()`, source_file, source_location: 'L2' });
  const call = (source: string, target: string, relation = 'calls') => ({ source, target, relation });
  const nodes = [
    node('target', 'src/t.ts'), node('callee', 'src/c.ts'), node('direct', 'src/a.ts'), node('indirect', 'src/b.ts'),
    node('spec', 'src/a.spec.ts'), node('sibling', 'src/s.ts'), { id: 'ext', label: 'ext', source_file: '' },
  ];
  const edges = [
    call('target', 'callee'), call('direct', 'target'), call('direct', 'target', 'imports'), call('indirect', 'direct'),
    call('spec', 'target'), call('sibling', 'callee'), call('target', 'ext'), call('sibling', 'ext'),
  ];
  await writeFile(join(dir, 'graph.json'), JSON.stringify({ nodes, edges }));
  const graph = await loadGraph(join(dir, 'graph.json'));

  const callers = findCallers(graph, 'target');
  assert.match(callers, /3 callers in 3 files \(1 of them tests\)/);
  assert.match(callers, /\[2\] indirect\(\)/);
  assert.doesNotMatch(callers, /callee|sibling/);
  assert.ok(callers.indexOf('src/b.ts') < callers.indexOf('src/a.spec.ts'), 'tests last');
  assert.equal(callers.match(/\[1\] direct\(\)/g)?.length, 1);
  const callees = findCallers(graph, 'target', { direction: 'callees' });
  assert.match(callees, /1 callees/);
  assert.doesNotMatch(callees, /direct|ext\(/);
  assert.match(findCallers(graph, 'target', { tokenBudget: 100 }), /\d of 3 omitted .*token_budget=\d+/);
  assert.match(findCallers(graph, 'nothing'), /No symbol/);

  // The depth note appears only when something really lies deeper.
  const chain = (length: number) => {
    const ids = Array.from({ length }, (_, i) => `n${i}`);
    const links = ids.slice(1).map((id, i) => ({ source: id, target: ids[i], relation: 'calls' }));
    const map = new Map(ids.map((id) => [id, { id, label: id }]));
    return { nodes: map, adjacency: new Map(ids.map((id) => [id, links.filter((e) => e.source === id || e.target === id)])) };
  };
  assert.doesNotMatch(findCallers(chain(11), 'n0'), /beyond depth/);
  assert.match(findCallers(chain(12), 'n0'), /beyond depth/);
});

test('snippet keeps a multi-line call or signature together', () => {
  assert.equal(snippet(['const a = f(', '  x,', ');', 'next();'], 1, 6), 'const a = f( x, );');
  assert.equal(snippet(['export const f = (e: E): number =>', '  e.a;'], 1, 6), 'export const f = (e: E): number =>');
});

// Needs real git and graphify (GRAPHIFY_BIN or on PATH); only GitHub itself is faked.
test('push webhook indexes a branch and MCP serves it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gd-e2e-'));
  after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, 'remote');
  await mkdir(remote);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: remote }).toString().trim();
  git('init', '-q', '-b', 'main');
  const commit = async (source: string) => {
    await writeFile(join(remote, 'a.ts'), source);
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
    return git('rev-parse', 'HEAD');
  };
  const first = await commit('export function alpha() { return beta(); }\nexport function beta() { return 1; }\n');

  const reposFile = join(root, 'repos.json');
  await writeFile(reposFile, JSON.stringify([{ repo: 'me/app' }]));
  const registry = await Registry.open(join(root, 'data'));
  const indexer = new GraphifyIndexer(process.env.GRAPHIFY_BIN);
  const sync = new Sync({
    reposFile,
    registry,
    indexer,
    cloneUrl: () => `file://${remote}`,
    openRepo: async () => ({ defaultBranch: 'main', token: 't', branches: async () => new Map([['main', git('rev-parse', 'main')]]) }),
  });
  const app = createApp({ registry, stats: await Stats.open(join(root, 'data')), sync, webhookSecret: 's', allowedHosts: ['127.0.0.1'], indexerVersion: () => indexer.version() });
  await app.listen({ host: '127.0.0.1', port: 0 });
  after(() => app.close());
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  await sync.reconcile();
  await sync.idle();
  assert.equal(registry.get('github.com/me/app', 'main')?.lastCommit, first);

  const push = async (repo: string, ref: string, extra: object = {}, secret = 's') => {
    const body = JSON.stringify({ ref, repository: { full_name: repo, default_branch: 'main' }, ...extra });
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const response = await fetch(`${url}/webhooks/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': signature },
      body,
    });
    return response.status;
  };
  assert.equal(await push('me/app', 'refs/heads/main', {}, 'wrong'), 401);
  assert.equal(await push('stranger/repo', 'refs/heads/main'), 200);
  assert.equal(await push('me/app', 'refs/heads/dev'), 200);
  assert.equal(await push('me/app', 'refs/tags/v1'), 200);
  assert.equal(sync.queued, 0);

  const graph = await loadGraph(registry.graphPath('github.com/me/app', 'main'));
  assert.match(findCallers(graph, 'beta'), /1: export function alpha\(\) \{ return beta\(\); \}/);

  const second = await commit('export function gamma() { return 2; }\n');
  assert.equal(await push('me/app', 'refs/heads/main'), 202);
  await sync.idle();
  assert.equal(registry.get('github.com/me/app', 'main')?.lastCommit, second);

  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) =>
    ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text;
  assert.match(await call('list_projects', {}), /github\.com\/me\/app/);
  assert.match(await call('query_graph', { project: 'app', query: 'gamma' }), /match: gamma/);
  assert.doesNotMatch(await call('query_graph', { project: 'me/app', query: 'alpha' }), /match: alpha/);
  assert.match(await call('get_god_nodes', { project: 'https://github.com/me/app' }), /a\.ts/);
  assert.match(await call('query_graph', { project: 'app', query: 'gamma' }), new RegExp(`commit ${second}`));
  assert.match(await call('get_god_nodes', { project: 'nope' }), /Unknown project/);

  assert.equal((await fetch(`${url}/health`)).status, 200);
  const today = Object.values((await (await fetch(`${url}/stats`)).json()) as Record<string, Record<string, number>>)[0];
  const counted = (name: string) => Object.entries(today).find(([key]) => key.startsWith(`${name} `))?.[1];
  assert.equal(counted('initialize'), 1);
  assert.equal(counted('get_god_nodes'), 2);
  assert.deepEqual((await Stats.open(join(root, 'data'))).days, Object.fromEntries([[new Date().toISOString().slice(0, 10), today]]));
  assert.equal(await push('me/app', 'refs/heads/main', { deleted: true }), 202);
  await sync.idle();
  assert.equal(registry.list().length, 0);
  assert.deepEqual(await readdir(join(root, 'data', 'graphs')), []);
});
