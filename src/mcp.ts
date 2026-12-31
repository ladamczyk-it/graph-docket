import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { parseRepo, projectId } from './config.js';
import { findCallers, godNodes, loadGraph, type Graph } from './graphStore.js';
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

const INSTRUCTIONS =
  'Indexed call graphs of the configured repositories. For "who calls X, directly or indirectly", "what breaks if X changes" ' +
  'or "which files must change with X", call find_callers first: one call returns every caller the parser found, with file, line ' +
  'and the calling code, instead of a grep-and-read loop. Use text search for string literals, config keys, comments and ' +
  'uncommitted changes. Results name the indexed commit: compare it with your checkout.';

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });

export function createMcpServer(registry: Registry, query: (graph: Graph, q: string, budget?: number, depth?: number) => string) {
  const server = new McpServer({ name: 'graph-docket', version }, { instructions: INSTRUCTIONS });
  const annotations = { readOnlyHint: true };
  const target = {
    project: z.string().describe('e.g. github.com/owner/repo, owner/repo or the repo name'),
    branch: z.string().optional().describe('Defaults to the default branch'),
  };
  const answer = async (project: string, branch: string | undefined, run: (graph: Graph) => string) => {
    const entry = resolve(registry, project, branch);
    const graph = await loadGraph(registry.graphPath(entry.project, entry.branch));
    return text(`Indexed ${entry.project}@${entry.branch} at commit ${entry.lastCommit}\n${run(graph)}`);
  };

  server.registerTool(
    'list_projects',
    { description: 'List indexed repositories and branches', annotations },
    async () => text(JSON.stringify(registry.list(), null, 2)),
  );
  server.registerTool(
    'find_callers',
    {
      description:
        'Who calls a function, method, class or component, directly and indirectly, and so what breaks if it changes: one call ' +
        'returns each caller with file, line and the calling code, grouped by file with tests last, plus its signature, replacing ' +
        'repeated grep and file reads. direction "callees" lists what it calls. Needs the exact symbol name. ' +
        'For string literals, config keys or comments, use text search.',
      inputSchema: {
        ...target,
        symbol: z.string().min(1).describe('Exact name, e.g. getUser; no class prefix or parentheses'),
        direction: z.enum(['callers', 'callees']).optional(),
        file: z.string().optional().describe('Path suffix, when several symbols share the name'),
        token_budget: z.number().int().min(100).max(20_000).optional(),
      },
      annotations,
    },
    async ({ project, branch, symbol, direction, file, token_budget }) =>
      answer(project, branch, (graph) => findCallers(graph, symbol, { direction, file, tokenBudget: token_budget })),
  );
  server.registerTool(
    'query_graph',
    {
      description:
        'Explore a feature when you do not know the exact symbol names: matches words against the code graph and returns ' +
        'matching symbols with signatures and their connections in both directions. Not a complete caller list: use find_callers for that.',
      inputSchema: {
        ...target,
        query: z.string().min(1),
        token_budget: z.number().int().min(100).max(20_000).optional(),
        max_depth: z.number().int().min(0).max(6).optional(),
      },
      annotations,
    },
    async ({ project, branch, query: q, token_budget, max_depth }) =>
      answer(project, branch, (graph) => query(graph, q, token_budget, max_depth)),
  );
  server.registerTool(
    'get_god_nodes',
    {
      description: 'Most connected nodes, to get oriented in a repo',
      inputSchema: { ...target, limit: z.number().int().min(1).max(100).optional() },
      annotations,
    },
    async ({ project, branch, limit }) => answer(project, branch, (graph) => godNodes(graph, limit)),
  );
  return server;
}
