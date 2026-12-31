import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface Entry {
  project: string;
  branch: string;
  defaultBranch: string;
  lastCommit: string;
  updatedAt: string;
  nodeCount: number;
  format?: number;
}

export async function writeAtomic(file: string, data: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, data);
  await rename(`${file}.tmp`, file);
}

const key = (project: string, branch: string) => `${project}@${branch}`;

/** Writers must run one at a time: every mutation goes through the job queue. */
export class Registry {
  private constructor(private readonly dataDir: string, private readonly entries: Map<string, Entry>) {}

  static async open(dataDir: string): Promise<Registry> {
    const raw = await readFile(join(dataDir, 'registry.json'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '{}';
      throw error;
    });
    return new Registry(dataDir, new Map(Object.entries(JSON.parse(raw) as Record<string, Entry>)));
  }

  list(project?: string): Entry[] {
    return [...this.entries.values()].filter((e) => !project || e.project === project);
  }

  get(project: string, branch: string): Entry | undefined {
    return this.entries.get(key(project, branch));
  }

  graphPath(project: string, branch: string): string {
    // encodeURIComponent turns "/" into %2F and the key always holds "@", so it cannot escape graphs/.
    return join(this.dataDir, 'graphs', encodeURIComponent(key(project, branch)), 'graph.json');
  }

  async save(entry: Entry, graph: string): Promise<void> {
    await writeAtomic(this.graphPath(entry.project, entry.branch), graph);
    this.entries.set(key(entry.project, entry.branch), entry);
    await this.flush();
  }

  async remove(project: string, branch: string): Promise<void> {
    if (!this.entries.delete(key(project, branch))) return;
    await this.flush();
    await rm(dirname(this.graphPath(project, branch)), { recursive: true, force: true });
  }

  private flush(): Promise<void> {
    return writeAtomic(join(this.dataDir, 'registry.json'), JSON.stringify(Object.fromEntries(this.entries), null, 2));
  }
}
