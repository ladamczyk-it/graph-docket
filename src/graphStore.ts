import { readFile, stat } from 'node:fs/promises';

export interface Node {
  id: string;
  label: string;
  source_file?: string;
  source_location?: string;
  signature?: string;
}

interface Edge {
  source: string;
  target: string;
  relation: string;
  context?: string;
  source_location?: string;
  lines?: { at: number; text: string }[];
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
    // graphify gives external modules and library decorators an empty source_file: they only add noise.
    const own = raw.nodes.filter((n) => n.source_file !== '');
    const nodes = new Map(own.map((n) => [n.id, n]));
    const adjacency = new Map<string, Edge[]>(own.map((n) => [n.id, []]));
    for (const edge of raw.edges) {
      // Edges to dropped nodes go with them.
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
  const seenPairs = new Set<string>();
  let frontier: string[] = [];
  for (const { node } of seeds) {
    if (!add(`match: ${describe(node)}${node.signature ? `\n    ${node.signature}` : ''}`)) return truncated();
    seen.add(node.id);
    frontier.push(node.id);
  }
  for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const edge of graph.adjacency.get(id)!) {
        // One line per pair: a file that imports and calls a symbol is one connection.
        const pair = `${edge.source}\n${edge.target}`;
        if (seenPairs.has(pair)) continue;
        seenPairs.add(pair);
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

/** Followed transitively. */
const FOLLOW = new Set(['calls', 'indirect_call', 're_exports', 'inherits', 'implements', 'extends', 'dynamic_import']);
/** Listed but not expanded: walking on from a whole file drifts into everything that imports it. */
const ONCE = new Set(['imports', 'references']);
const MAX_DEPTH = 10;
const BLIND_SPOTS =
  'Static parsing only. It can miss calls through interfaces or dependency injection, dynamic dispatch, ' +
  'string keys and HTTP calls between repos, so check those by text search.';

const bare = (label: string) => label.replace(/^\.|\(\)$/g, '');

export interface CallerOptions {
  direction?: 'callers' | 'callees';
  file?: string;
  tokenBudget?: number;
}

/** Every caller (or callee) of the symbols with exactly this name, grouped by file, app code before tests. */
export function findCallers(graph: Graph, symbol: string, { direction = 'callers', file, tokenBudget = 4000 }: CallerOptions = {}): string {
  const wanted = bare(symbol.trim());
  const candidates = [...graph.nodes.values()].filter((n) => !file || n.source_file?.endsWith(file));
  let seeds = candidates.filter((n) => bare(n.label) === wanted);
  if (!seeds.length) seeds = candidates.filter((n) => bare(n.label).toLowerCase() === wanted.toLowerCase());
  if (!seeds.length) return `No symbol is named "${symbol}"${file ? ` in ${file}` : ''}. Find the exact name with query_graph.`;

  const up = direction === 'callers';
  const seen = new Set(seeds.map((n) => n.id));
  // A class is used through its methods.
  for (const seed of seeds) {
    for (const edge of graph.adjacency.get(seed.id)!) {
      if (edge.relation === 'method' && edge.source === seed.id) seen.add(edge.target);
    }
  }

  interface Hit { node: Node; via: Node; edge: Edge; depth: number }
  const hits = new Map<string, Hit>();
  let frontier = [...seen];
  for (let depth = 1; depth <= MAX_DEPTH && frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const edge of graph.adjacency.get(id)!) {
        if ((up ? edge.target : edge.source) !== id || edge.context === 'decorator') continue;
        const follow = FOLLOW.has(edge.relation);
        if (!follow && !(up && depth === 1 && ONCE.has(edge.relation))) continue;
        const other = up ? edge.source : edge.target;
        if (seen.has(other)) continue;
        const found = { node: graph.nodes.get(other)!, via: graph.nodes.get(id)!, edge, depth };
        // A call replaces a plain import or type reference of the same node.
        if (follow) {
          hits.set(other, found);
          seen.add(other);
          next.push(other);
        } else if (!hits.has(other)) hits.set(other, found);
      }
    }
    frontier = next;
  }

  // A file that already has a call needs no separate line for its import.
  const called = new Set([...hits.values()].filter((h) => FOLLOW.has(h.edge.relation)).map((h) => h.node.source_file));
  const list = [...hits.values()].filter((h) => FOLLOW.has(h.edge.relation) || !called.has(h.node.source_file));
  const isTest = (h: Hit) => TEST_FILE.test(h.node.source_file ?? '');
  list.sort((a, b) =>
    Number(isTest(a)) - Number(isTest(b)) ||
    (a.node.source_file ?? '').localeCompare(b.node.source_file ?? '') ||
    a.depth - b.depth,
  );

  const files = new Set(list.map((h) => h.node.source_file));
  const tests = new Set(list.filter(isTest).map((h) => h.node.source_file));
  const head = [
    ...seeds.map((n) => `${describe(n)}${n.signature ? `\n    ${n.signature}` : ''}`),
    `${list.length} ${direction} in ${files.size} files (${tests.size} of them tests).`,
  ];
  const deeper = frontier.some((id) =>
    graph.adjacency.get(id)!.some((e) => FOLLOW.has(e.relation) && (up ? e.target : e.source) === id && !seen.has(up ? e.source : e.target)),
  );
  const foot = [...(deeper ? [`More exist beyond depth ${MAX_DEPTH}.`] : []), BLIND_SPOTS];

  // depth 1 is a direct caller; the line shown is where the source of the edge uses its target.
  const blocks = list.map((h, i) => {
    const source = up ? h.node : h.via;
    const lines = h.edge.lines?.length
      ? h.edge.lines.map((l) => `      ${l.at}: ${l.text}`)
      : [`      ${h.edge.source_location?.replace(/^L/, '') ?? '?'}: (${h.edge.relation})`];
    const title = `  [${h.depth}] ${describe(h.node)} ${up ? `${h.edge.relation} ${h.via.label}` : `← ${h.edge.relation} from ${h.via.label}`}`;
    const group = i && list[i - 1].node.source_file === h.node.source_file ? '' : `${h.node.source_file}\n`;
    return `${group}${title}${up || !source.source_file ? '' : ` in ${source.source_file}`}\n${lines.join('\n')}`;
  });

  // ~4 characters per token.
  const size = (parts: string[]) => parts.reduce((n, p) => n + p.length + 1, 0);
  let room = tokenBudget * 4 - size(head) - size(foot);
  let shown = 0;
  while (shown < blocks.length && blocks[shown].length + 1 <= room) room -= blocks[shown++].length + 1;
  const omitted = blocks.length - shown;
  if (omitted) {
    const needed = Math.ceil(size([...head, ...blocks, ...foot]) / 4) + 100;
    foot.unshift(
      `${omitted} of ${blocks.length} omitted (token budget). ` +
        (needed <= 20_000 ? `Call again with token_budget=${needed} for all of them.` : 'Too many for one call: narrow with "file" or search by text.'),
    );
  }
  return [...head, ...blocks.slice(0, shown), ...foot].join('\n');
}

export function godNodes(graph: Graph, limit = 10): string {
  return [...graph.nodes.values()]
    .map((node) => ({ node, degree: graph.adjacency.get(node.id)!.length }))
    .sort((a, b) => rank(a.node) - rank(b.node) || b.degree - a.degree)
    .slice(0, limit)
    .map(({ node, degree }) => `${degree}\t${describe(node)}`)
    .join('\n');
}
