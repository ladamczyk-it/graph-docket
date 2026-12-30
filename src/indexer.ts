import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    return readFile(join(dir, 'graphify-out', 'graph.json'), 'utf8');
  }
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
