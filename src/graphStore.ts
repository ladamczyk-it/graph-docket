import { readFile, stat } from 'node:fs/promises';

export interface Node {
  id: string;
  label: string;
  source_file?: string;
  source_location?: string;
}

interface Edge {
  source: string;
  target: string;
  relation: string;
}

export interface Graph {
  nodes: Map<string, Node>;
  adjacency: Map<string, Edge[]>;
}

// shortcut: fixed LRU size, raise it if many branches are queried in turn and reloads get slow.
const CACHE_SIZE = 8;
const cache = new Map<string, { mtimeMs: number; graph: Graph }>();

export async function loadGraph(file: string): Promise<Graph> {
  const { mtimeMs } = await stat(file);
  let hit = cache.get(file);
  cache.delete(file);
  if (hit?.mtimeMs !== mtimeMs) {
    const raw = JSON.parse(await readFile(file, 'utf8')) as { nodes: Node[]; edges: Edge[] };
    const nodes = new Map(raw.nodes.map((n) => [n.id, n]));
    const adjacency = new Map<string, Edge[]>(raw.nodes.map((n) => [n.id, []]));
    for (const edge of raw.edges) {
      // Edges to external modules have no node; they are dropped.
      if (!nodes.has(edge.source) || !nodes.has(edge.target)) continue;
      adjacency.get(edge.source)!.push(edge);
      if (edge.target !== edge.source) adjacency.get(edge.target)!.push(edge);
    }
    hit = { mtimeMs, graph: { nodes, adjacency } };
  }
  cache.set(file, hit);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return hit.graph;
}

const describe = (node: Node) =>
  node.source_file ? `${node.label} (${node.source_file}:${node.source_location?.replace(/^L/, '') ?? '?'})` : node.label;

const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(e2e-)?(spec|test)\.[jt]sx?$/;

/** Lower comes first: app code, then JSON and YAML (data, rarely wanted), then tests and nodes with no source file. */
function rank({ source_file }: Node): number {
  if (!source_file || TEST_FILE.test(source_file)) return 2;
  return /\.(json|ya?ml)$/.test(source_file) ? 1 : 0;
}

/** `AuthController`, `auth.guard.ts` and `useAUTH_token` all contain the word `auth`; `author` does not. */
const words = (label: string) =>
  label.replace(/(\p{Ll}|\p{N})(\p{Lu})|(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1$3 $2$4').toLowerCase().split(/[^\p{L}\p{N}]+/u);

function score(node: Node, query: string, terms: string[]): number {
  const label = node.label.toLowerCase().replace(/^\.|\(\)$/g, '');
  const rest = `${node.id} ${node.source_file ?? ''}`.toLowerCase();
  const whole = words(node.label);
  let total = label === query ? 100 : 0;
  for (const term of terms) total += label === term ? 50 : whole.includes(term) ? 10 : label.includes(term) ? 3 : rest.includes(term) ? 1 : 0;
  return total;
}

/** Best matches first, then their neighbours breadth-first until depth or budget runs out. */
export function queryGraph(graph: Graph, query: string, tokenBudget = 2000, maxDepth = 2): string {
  const lower = query.toLowerCase().trim();
  const terms = lower.split(/[^\p{L}\p{N}_$]+/u).filter((t) => t.length > 1);
  const seeds = [...graph.nodes.values()]
    .map((node) => ({ node, value: score(node, lower, terms) }))
    .filter((s) => s.value > 0)
    // An exact label match beats JSON, but not app code when it sits in a test.
    .sort((a, b) =>
      Number(rank(a.node) === 2) - Number(rank(b.node) === 2) ||
      Number(b.value >= 100) - Number(a.value >= 100) ||
      rank(a.node) - rank(b.node) ||
      b.value - a.value,
    )
    .slice(0, 5);
  if (seeds.length === 0) return `No node matches "${query}".`;

  // ~4 characters per token.
  let room = tokenBudget * 4;
  const lines: string[] = [];
  const add = (line: string) => {
    if (line.length + 1 > room) return false;
    room -= line.length + 1;
    lines.push(line);
    return true;
  };
  const truncated = () => [...lines, '[truncated: token budget reached]'].join('\n');

  const seen = new Set<string>();
  const seenEdges = new Set<Edge>();
  let frontier: string[] = [];
  for (const { node } of seeds) {
    if (!add(`match: ${describe(node)}`)) return truncated();
    seen.add(node.id);
    frontier.push(node.id);
  }
  for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const edge of graph.adjacency.get(id)!) {
        if (seenEdges.has(edge)) continue;
        seenEdges.add(edge);
        const source = graph.nodes.get(edge.source)!;
        const target = graph.nodes.get(edge.target)!;
        if (!add(`${describe(source)} --${edge.relation}--> ${describe(target)}`)) return truncated();
        const other = edge.source === id ? edge.target : edge.source;
        if (!seen.has(other)) {
          seen.add(other);
          next.push(other);
        }
      }
    }
    frontier = next;
  }
  return lines.join('\n');
}

export function godNodes(graph: Graph, limit = 10): string {
  return [...graph.nodes.values()]
    .map((node) => ({ node, degree: graph.adjacency.get(node.id)!.length }))
    .sort((a, b) => rank(a.node) - rank(b.node) || b.degree - a.degree)
    .slice(0, limit)
    .map(({ node, degree }) => `${degree}\t${describe(node)}`)
    .join('\n');
}
