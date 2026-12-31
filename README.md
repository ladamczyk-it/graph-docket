# graph-docket

Self-hosted code graph MCP server. A GitHub push clones the branch, builds its graph with
[graphify](https://pypi.org/project/graphifyy/) (tree-sitter only, no LLM, no API key), saves it and
deletes the clone. MCP is read-only.

Tools: `list_projects`, `find_callers`, `query_graph`, `get_god_nodes`.

The server keeps, and `/mcp` serves, parts of your source: the declaration of each symbol and the lines
that call or reference it. A secret hardcoded on one of those lines is readable by anyone who can reach
`/mcp`.

## Install

Needs a host with Docker Compose (`linux/amd64` or `linux/arm64`), a public HTTPS name for the GitHub
webhook, and a reverse proxy in front of the container.

### 1. Create and install the GitHub App

The server authenticates only as a GitHub App; personal access tokens are not supported.

1. Go to **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**. For an App owned
   by an organization, start from the organization's settings instead.
2. **GitHub App name**: any free name, such as `graph-docket-<your-name>`. **Homepage URL**: any URL,
   such as this repo's.
3. Under **Webhook**, keep **Active** checked and set the **Webhook URL** to
   `https://<webhook-domain>/webhooks/github`. You can change it once your proxy is running.
4. Set the **Webhook secret** to the output of `openssl rand -hex 32` and save it for `.env`.
5. Under **Repository permissions**, set **Contents** to **Read-only**. GitHub adds **Metadata**
   itself. Grant nothing else.
6. Under **Subscribe to events**, check **Push**.
7. Under **Where can this GitHub App be installed?**, pick **Only on this account**, or **Any
   account** to index repos of other accounts or organizations too.
8. Click **Create GitHub App**, note the **App ID**, then **Generate a private key** (downloads a
   `.pem`).
9. Open **Install App**, install it on your account or organization and pick the repositories to
   index. No Installation ID is needed: the server looks it up per repo.

| From GitHub | In `.env` |
|---|---|
| App ID | `GITHUB_APP_ID` |
| Private key `.pem`, on one line (see "Run it" below) | `GITHUB_APP_PRIVATE_KEY` |
| Webhook secret | `GITHUB_WEBHOOK_SECRET` |

An App installable on any account can be installed by anyone. Pushes from repos missing from
`repos.json` are answered `200 ignored` and nothing is cloned or stored.

### 2. Reverse proxy

The container listens on `127.0.0.1:8100` only. Put a TLS reverse proxy in front of it:

- **Public** (`<webhook-domain>`): forward `/webhooks/github` and nothing else. Allow request bodies of
  at least 5 MB.
- **Private** (`<mcp-host>`, LAN or VPN): forward `/mcp` and `/stats`. **Neither has a login, so never expose them to the
  internet.** Add `<mcp-host>` to `ALLOWED_HOSTS`.

### 3. Run it

Download `docker-compose.yml`, `default.env.example` and `repos.example.json` from the
[latest release](https://github.com/ladamczyk-it/graph-docket/releases/latest) into a new folder:

```bash
mkdir -p ~/graph-docket/config && cd ~/graph-docket   # put the three files here
cp default.env.example .env && chmod 600 .env        # fill in
cp repos.example.json config/repos.json               # list your repos
awk '{printf "%s\\n", $0}' app.private-key.pem        # value for GITHUB_APP_PRIVATE_KEY
docker compose up -d
curl -s http://127.0.0.1:8100/health    # or your GRAPH_DOCKET_PORT
docker compose logs -f
```

### 4. Connect Claude Code

```bash
claude mcp add --transport http --scope user graph-docket https://<mcp-host>/mcp
```

## Is anyone calling it?

`https://<mcp-host>/stats` returns MCP calls per day for the last 90 days, keyed by tool and the
caller's user agent. `initialize` counts connections, so a client that connects and never calls a tool
shows up too. Each call is also a line in `docker compose logs`.

```bash
curl -s https://<mcp-host>/stats
```

Keep `/stats` on the private proxy, like `/mcp`.

## repos.json

```json
[
  { "repo": "owner/name" },
  { "repo": "owner/name", "branches": ["main", "release/*"] },
  { "repo": "owner/name", "branches": ["*"] }
]
```

Without `branches`, only the default branch is indexed. `*` matches anything, `/` included.
Edits are picked up within a few seconds: new entries are indexed, removed ones are deleted.

## When it goes stale

At startup and on every `repos.json` change, branch heads are compared with the indexed commits and
anything behind is reindexed. A job that fails is logged and not retried until the next push,
config change or restart (`docker compose restart`).

## Local development

```bash
npm install
npm test                      # needs git and graphify on PATH, or GRAPHIFY_BIN=...
cp .env.example .env          # fill in
cp config/repos.example.json config/repos.json
npm run build && node --env-file=.env build/src/server.js
```

Env: `PORT` (8080), `GRAPH_DOCKET_DATA_DIR` (`./data`), `REPOS_FILE` (`config/repos.json`),
`GRAPHIFY_BIN` (`graphify`), `ALLOWED_HOSTS` (`localhost,127.0.0.1`).

## Releasing

From a clean tree, with `graphify` on PATH or in `GRAPHIFY_BIN` (the script runs the tests):

```bash
./scripts/release.sh <version> # bumps versions and tags; never pushes
git push --follow-tags
```

The `Release` workflow tests, builds `linux/arm64` and `linux/amd64`, and pushes to GHCR.
If the GHCR package is private, run `docker login ghcr.io` on the host once, with a token that has
`read:packages`.
