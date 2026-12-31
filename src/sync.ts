import { branchMatches, loadRepos, projectId, type RepoConfig } from './config.js';
import type { OpenRepo } from './github.js';
import { checkout, GRAPH_FORMAT, type Indexer } from './indexer.js';
import type { Registry } from './registry.js';

export interface SyncOptions {
  reposFile: string;
  registry: Registry;
  indexer: Indexer;
  openRepo: OpenRepo;
  cloneUrl?: (repo: string) => string;
  log?: (message: string) => void;
}

/** Turns pushes and config changes into index jobs, run one at a time to keep memory flat on a small host. */
export class Sync {
  repos: RepoConfig[] = [];
  private readonly pending = new Map<string, () => Promise<void>>();
  private draining?: Promise<void>;

  constructor(private readonly options: SyncOptions) {}

  get queued(): number {
    return this.pending.size;
  }

  /** Resolves once the queue is empty. */
  async idle(): Promise<void> {
    await this.draining;
  }

  /** A job replaces a waiting one with the same key, so rapid pushes index once. */
  private enqueue(key: string, job: () => Promise<void>): void {
    this.pending.set(key, job);
    this.draining ??= this.drain();
  }

  private async drain(): Promise<void> {
    await null;
    for (const [key, job] of this.pending) {
      this.pending.delete(key);
      await job().catch((error) => this.log(`${key}: ${error.message}${error.stderr ? `\n${error.stderr}` : ''}`));
    }
    this.draining = undefined;
  }

  private log(message: string): void {
    (this.options.log ?? console.log)(message);
  }

  find(repo: string): RepoConfig | undefined {
    return this.repos.find((r) => r.repo === repo.toLowerCase());
  }

  push(config: RepoConfig, branch: string, defaultBranch: string, deleted: boolean): boolean {
    const project = projectId(config.repo);
    const wanted = branchMatches(config, branch, defaultBranch);
    if (!wanted && !this.options.registry.get(project, branch)) return false;
    this.enqueue(`${project}@${branch}`, () =>
      deleted || !wanted ? this.options.registry.remove(project, branch) : this.index(config, branch),
    );
    return true;
  }

  private async index(config: RepoConfig, branch: string): Promise<void> {
    const { registry, indexer, openRepo, cloneUrl = (repo) => `https://github.com/${repo}.git` } = this.options;
    const project = projectId(config.repo);
    const { token, defaultBranch } = await openRepo(config.repo);
    const source = await checkout(cloneUrl(config.repo), branch, token);
    if (!source) return registry.remove(project, branch);
    try {
      const graph = await indexer.index(source.dir);
      const nodeCount = (JSON.parse(graph) as { nodes: unknown[] }).nodes.length;
      await registry.save({ project, branch, defaultBranch, lastCommit: source.commit, updatedAt: new Date().toISOString(), nodeCount, format: GRAPH_FORMAT }, graph);
      this.log(`${project}@${branch}: indexed ${source.commit.slice(0, 7)}, ${nodeCount} nodes`);
    } finally {
      await source.dispose();
    }
  }

  /** Brings the index in line with repos.json and GitHub: at startup and when the file changes. */
  async reconcile(): Promise<void> {
    // A broken file throws here and leaves the current list and indexes alone.
    this.repos = await loadRepos(this.options.reposFile);
    const { registry, openRepo } = this.options;

    for (const entry of registry.list()) {
      if (!this.repos.some((r) => projectId(r.repo) === entry.project)) {
        this.enqueue(`${entry.project}@${entry.branch}`, () => registry.remove(entry.project, entry.branch));
      }
    }

    for (const config of this.repos) {
      const project = projectId(config.repo);
      try {
        const remote = await openRepo(config.repo);
        const heads = await remote.branches();
        const wanted = [...heads].filter(([branch]) => branchMatches(config, branch, remote.defaultBranch));
        for (const [branch, head] of wanted) {
          const known = registry.get(project, branch);
          if (known?.lastCommit !== head || known.defaultBranch !== remote.defaultBranch || known.format !== GRAPH_FORMAT) {
            this.enqueue(`${project}@${branch}`, () => this.index(config, branch));
          }
        }
        for (const { branch } of registry.list(project)) {
          if (!wanted.some(([name]) => name === branch)) {
            this.enqueue(`${project}@${branch}`, () => registry.remove(project, branch));
          }
        }
      } catch (error) {
        this.log(`${project}: ${(error as Error).message}`);
      }
    }
  }
}
