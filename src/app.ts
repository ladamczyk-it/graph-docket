import { createHmac, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import Fastify from 'fastify';
import { queryGraph } from './graphStore.js';
import { createMcpServer } from './mcp.js';
import type { Registry } from './registry.js';
import type { Stats } from './stats.js';
import type { Sync } from './sync.js';

export interface AppOptions {
  registry: Registry;
  stats: Stats;
  sync: Sync;
  webhookSecret: string;
  allowedHosts: string[];
  indexerVersion: () => Promise<string | undefined>;
}

interface PushPayload {
  ref?: string;
  deleted?: boolean;
  repository?: { full_name?: string; default_branch?: string };
}

function signedBy(secret: string, body: Buffer, header: unknown): boolean {
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
  const given = Buffer.from(typeof header === 'string' ? header : '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function createApp({ registry, stats, sync, webhookSecret, allowedHosts, indexerVersion }: AppOptions) {
  const app = Fastify({ bodyLimit: 5 * 1024 * 1024 });

  app.get('/health', async (_request, reply) => {
    const graphify = await indexerVersion();
    return reply.code(graphify ? 200 : 503).send({ ok: !!graphify, graphify: graphify ?? null, queued: sync.queued });
  });

  // Blocks DNS rebinding: these routes have no login.
  const allowed = (hostname: string) => allowedHosts.includes(hostname);

  app.get('/stats', async (request, reply) =>
    allowed(request.hostname) ? stats.days : reply.code(403).send({ error: 'host not allowed' }),
  );

  app.post('/mcp', async (request, reply) => {
    if (!allowed(request.hostname)) return reply.code(403).send({ error: 'host not allowed' });
    for (const message of [request.body].flat() as { method?: string; params?: { name?: unknown } }[]) {
      const name = message?.method === 'tools/call' ? String(message.params?.name) : message?.method;
      if (message?.method === 'tools/call' || name === 'initialize') void stats.record(name!, request.headers['user-agent']);
    }
    const server = createMcpServer(registry, queryGraph);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });
  app.route({ method: ['GET', 'DELETE'], url: '/mcp', handler: async (_request, reply) => reply.code(405).send() });

  app.register(async (webhooks) => {
    // The signature covers the raw bytes, so this scope skips JSON parsing.
    webhooks.removeAllContentTypeParsers();
    webhooks.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

    webhooks.post('/webhooks/github', async (request, reply) => {
      const body = request.body as Buffer | undefined;
      if (!body || !signedBy(webhookSecret, body, request.headers['x-hub-signature-256'])) {
        return reply.code(401).send({ error: 'bad signature' });
      }
      if (request.headers['x-github-event'] !== 'push') return { status: 'ignored', reason: 'not a push' };

      let payload: PushPayload | null;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        return reply.code(400).send({ error: 'send the webhook as application/json' });
      }
      const { full_name: repo, default_branch: defaultBranch } = payload?.repository ?? {};
      if (!repo || !defaultBranch || !payload?.ref) return reply.code(400).send({ error: 'not a push payload' });

      // The App is public: anyone can install it, only repos.json gets indexed.
      const config = sync.find(repo);
      if (!config) {
        console.log(`ignored push from unlisted repo ${repo}`);
        return { status: 'ignored', reason: 'repo not listed' };
      }
      const branch = /^refs\/heads\/(.+)$/.exec(payload.ref)?.[1];
      if (!branch || !sync.push(config, branch, defaultBranch, !!payload.deleted)) {
        return { status: 'ignored', reason: 'ref not indexed' };
      }
      return reply.code(202).send({ status: 'queued' });
    });
  });

  return app;
}
