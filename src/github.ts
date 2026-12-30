import { createSign } from 'node:crypto';

export interface GitHubRepo {
  defaultBranch: string;
  /** Scoped to this one repo, contents read only. */
  token: string;
  branches(): Promise<Map<string, string>>;
}

export type OpenRepo = (repo: string) => Promise<GitHubRepo>;

function appJwt(appId: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: appId })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey, 'base64url')}`;
}

async function api<T>(path: string, token: string, body?: object): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'graph-docket' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub ${response.status} on ${path}`);
  return (await response.json()) as T;
}

export function githubApp(appId: string, privateKey: string): OpenRepo {
  return async (repo) => {
    const jwt = appJwt(appId, privateKey);
    // 404 here means the App is not installed on this repo.
    const installation = await api<{ id: number }>(`/repos/${repo}/installation`, jwt);
    const { token } = await api<{ token: string }>(`/app/installations/${installation.id}/access_tokens`, jwt, {
      repositories: [repo.split('/')[1]],
      permissions: { contents: 'read' },
    });
    const { default_branch } = await api<{ default_branch: string }>(`/repos/${repo}`, token);
    return {
      defaultBranch: default_branch,
      token,
      async branches() {
        const heads = new Map<string, string>();
        for (let page = 1; ; page++) {
          const batch = await api<{ name: string; commit: { sha: string } }[]>(`/repos/${repo}/branches?per_page=100&page=${page}`, token);
          for (const { name, commit } of batch) heads.set(name, commit.sha);
          if (batch.length < 100) return heads;
        }
      },
    };
  };
}
