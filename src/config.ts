import { readFile } from 'node:fs/promises';

export interface RepoConfig {
  /** `owner/name`, lowercase. */
  repo: string;
  /** Branch patterns; empty means the default branch only. */
  branches: string[];
}

/** Accepts `owner/name`, a GitHub URL or an SSH remote. */
export function parseRepo(input: string): string | undefined {
  const match = /^(?:(?:https?:\/\/|ssh:\/\/git@|git@)?github\.com[/:])?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(input.trim());
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}

export const projectId = (repo: string) => `github.com/${repo}`;

export async function loadRepos(file: string): Promise<RepoConfig[]> {
  const entries: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(entries)) throw new Error(`${file}: expected a JSON array`);
  return entries.map((entry, i) => {
    const repo = typeof entry?.repo === 'string' ? parseRepo(entry.repo) : undefined;
    const branches: unknown = entry?.branches ?? [];
    if (!repo || !Array.isArray(branches) || !branches.every((b) => typeof b === 'string')) {
      throw new Error(`${file}: entry ${i} needs "repo" (owner/name) and optional "branches" (strings)`);
    }
    return { repo, branches };
  });
}

/** `*` matches anything, `/` included. */
export function branchMatches(config: RepoConfig, branch: string, defaultBranch: string): boolean {
  if (config.branches.length === 0) return branch === defaultBranch;
  return config.branches.some((pattern) => {
    const source = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp(`^${source}$`).test(branch);
  });
}
