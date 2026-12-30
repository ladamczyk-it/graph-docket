import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { parseRepo, projectId } from './config.js';
import { godNodes, loadGraph, type Graph } from './graphStore.js';
import type { Registry } from './registry.js';

// From build/src/, in the repo and in the image alike.
const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

/** Accepts a project id, any repo URL form, or a bare repo name when only one repo has it. */
function resolve(registry: Registry, project: string, branch?: string) {
  const entries = registry.list();
  const full = parseRepo(project);
  const ids = [...new Set(entries.map((e) => e.project))].filter((id) =>
    full ? id === projectId(full) : id.endsWith(`/${project.toLowerCase()}`),
  );
  if (ids.length !== 1) {
    throw new Error(ids.length ? `"${project}" is ambiguous: ${ids.join(', ')}` : `Unknown project "${project}". See list_projects.`);
  }
  const branches = registry.list(ids[0]);
  const entry = branch
    ? branches.find((e) => e.branch === branch)
    : (branches.find((e) => e.branch === e.defaultBranch) ?? (branches.length === 1 ? branches[0] : undefined));
  if (!entry) throw new Error(`No index for that branch. Indexed: ${branches.map((e) => e.branch).join(', ')}`);
  return entry;
}

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });

export function createMcpServer(registry: Registry, query: (graph: Graph, q: string, budget?: number, depth?: number) => string) {
  const server = new McpServer({ name: 'graph-docket', version });
  const annotations = { readOnlyHint: true };
  const target = {
    project: z.string().describe('e.g. github.com/owner/repo, owner/repo or the repo name'),
    branch: z.string().optional().describe('Defaults to the default branch'),
  };
  const open = async (project: string, branch?: string) => {
    const entry = resolve(registry, project, branch);
    return loadGraph(registry.graphPath(entry.project, entry.branch));
  };

  server.registerTool(
    'list_projects',
    { description: 'List indexed repositories and branches', annotations },
    async () => text(JSON.stringify(registry.list(), null, 2)),
  );
  server.registerTool(
    'query_graph',
    {
      description: "Find symbols in a repo's code graph and walk their connections",
      inputSchema: {
        ...target,
        query: z.string().min(1),
        token_budget: z.number().int().min(100).max(20_000).optional(),
        max_depth: z.number().int().min(0).max(6).optional(),
      },
      annotations,
    },
    async ({ project, branch, query: q, token_budget, max_depth }) =>
      text(query(await open(project, branch), q, token_budget, max_depth)),
  );
  server.registerTool(
    'get_god_nodes',
    {
      description: 'Most connected nodes, to get oriented in a repo',
      inputSchema: { ...target, limit: z.number().int().min(1).max(100).optional() },
      annotations,
    },
    async ({ project, branch, limit }) => text(godNodes(await open(project, branch), limit)),
  );
  return server;
}
