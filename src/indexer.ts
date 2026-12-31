import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Swap in another parser (e.g. tree-sitter) by implementing this. */
export interface Indexer {
  /** Returns `{ nodes, edges }` JSON for the source tree in `dir`. */
  index(dir: string): Promise<string>;
}

export class GraphifyIndexer implements Indexer {
  constructor(private readonly bin = 'graphify') {}

  async version(): Promise<string | undefined> {
    return run(this.bin, ['--version']).then((r) => r.stdout.trim(), () => undefined);
  }

  async index(dir: string): Promise<string> {
    // A bare environment: the parser gets no App key, webhook secret or clone token.
    await run(this.bin, ['extract', '.', '--code-only', '--no-cluster'], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir },
      timeout: 15 * 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return addEvidence(dir, await readFile(join(dir, 'graphify-out', 'graph.json'), 'utf8'));
  }
}

/** Bump when the stored graph changes shape: older indexes are rebuilt at startup. */
export const GRAPH_FORMAT = 2;

/** Relations whose source line is worth showing: calls, type use, inheritance. */
const EVIDENCE = /^(calls|indirect_call|references|inherits|implements|extends|re_exports|dynamic_import)$/;
const DATA_FILE = /\.(json|ya?ml|md)$/;
const MAX_LINE = 200;

/** The statement starting at line `at` (1-based): until brackets close or a body opens, at most `max` lines. */
export function snippet(lines: string[], at: number, max: number): string | undefined {
  const out: string[] = [];
  let depth = 0;
  for (const raw of lines.slice(at - 1, at - 1 + max)) {
    const line = raw.trim();
    out.push(line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line);
    depth += (line.match(/[([]/g)?.length ?? 0) - (line.match(/[)\]]/g)?.length ?? 0);
    if (depth <= 0 && !/(=|&&|\|\||\+|\.)$/.test(line)) break;
  }
  return out.join(' ').trim() || undefined;
}

interface Located {
  source_file?: string;
  source_location?: string;
}

/** The checkout is deleted after indexing, so declaration and call lines are copied into the graph now. */
export async function addEvidence(dir: string, json: string): Promise<string> {
  const graph = JSON.parse(json) as {
    nodes: (Located & { signature?: string })[];
    edges: (Located & { relation: string; context?: string; also_seen?: Located[]; lines?: { at: number; text: string }[] })[];
  };
  const files = new Map<string, string[]>();
  const read = async ({ source_file, source_location }: Located, max: number) => {
    const at = Number(source_location?.slice(1));
    if (!source_file || !at || DATA_FILE.test(source_file) || normalize(source_file).startsWith('..')) return undefined;
    let lines = files.get(source_file);
    if (!lines) {
      lines = await readFile(join(dir, source_file), 'utf8').then((s) => s.split('\n'), () => []);
      files.set(source_file, lines);
    }
    const text = snippet(lines, at, max);
    return text ? { at, text } : undefined;
  };
  for (const node of graph.nodes) {
    // Line 1 is the file node itself, or an import rather than a declaration.
    if (node.source_location !== 'L1') node.signature = (await read(node, 6))?.text;
  }
  for (const edge of graph.edges) {
    if (!EVIDENCE.test(edge.relation) || edge.context === 'decorator') continue;
    const found: { at: number; text: string }[] = [];
    for (const place of [edge, ...(edge.also_seen ?? []).map((p) => ({ ...p, source_file: edge.source_file }))]) {
      const line = await read(place, 4);
      if (line && !found.some((f) => f.at === line.at)) found.push(line);
    }
    edge.lines = found;
  }
  return JSON.stringify(graph);
}

export interface Checkout {
  dir: string;
  commit: string;
  dispose(): Promise<void>;
}

/** Shallow clone of one branch. Resolves to `undefined` when the branch is gone. */
export async function checkout(url: string, branch: string, token: string): Promise<Checkout | undefined> {
  const root = await mkdtemp(join(tmpdir(), 'graph-docket-'));
  const dir = join(root, 'repo');
  const dispose = () => rm(root, { recursive: true, force: true });
  const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
  // The token travels in the environment, so it never shows in argv or .git/config.
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
    // Symlinks become plain files, so a repo cannot point the parser outside its checkout.
    GIT_CONFIG_KEY_1: 'core.symlinks',
    GIT_CONFIG_VALUE_1: 'false',
  };
  const git = (...args: string[]) => run('git', args, { cwd: dir, env, timeout: 5 * 60_000 });
  try {
    await mkdir(dir);
    await git('init', '-q');
    await git('fetch', '-q', '--depth', '1', '--no-tags', url, `refs/heads/${branch}`);
    await git('checkout', '-q', 'FETCH_HEAD');
    const commit = (await git('rev-parse', 'HEAD')).stdout.trim();
    return { dir, commit, dispose };
  } catch (error) {
    await dispose();
    if (/couldn't find remote ref/.test((error as { stderr?: string }).stderr ?? '')) return undefined;
    throw error;
  }
}
