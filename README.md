# graph-docket

Self-hosted code graph MCP server. A GitHub push clones the branch, builds its graph with
[graphify](https://pypi.org/project/graphifyy/) (tree-sitter only, no LLM, no API key), saves it and
deletes the clone. MCP is read-only.

Tools: `list_projects`, `query_graph`, `get_god_nodes`.

## Install on the Pi

### 1. Create the GitHub App

GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**.

| Field | Value |
|---|---|
| Name, homepage URL | `graph-docket`, this repo's URL |
| Webhook URL | `https://graph-docket.adamczyk.ovh/webhooks/github` |
| Webhook secret | output of `openssl rand -hex 32` |
| Repository permissions | **Contents: Read-only** (Metadata is added automatically) |
| Subscribe to events | **Push** |
| Where can it be installed | **Any account** |

Create it, note the **App ID**, **Generate a private key** (downloads a `.pem`), then **Install App**
on your account (and on any org, such as `saashub-it`) and pick the repositories.

Anyone can install a public App. Pushes from repos missing from `repos.json` are answered
`200 ignored` and nothing is cloned or stored.

### 2. DNS and certificate

1. Public DNS: `graph-docket.adamczyk.ovh` → the same address as `pr-app.adamczyk.ovh`.
2. Local DNS: `graph-docket.mcp.lan` → the Pi.
3. Add the public name to the certificate. List the current names first, because certbot replaces
   the whole list:

   ```bash
   sudo certbot certificates --cert-name adamczyk.ovh
   sudo certbot certonly --cert-name adamczyk.ovh --expand --webroot -w /var/www/certbot \
     -d <every current name, comma separated>,graph-docket.adamczyk.ovh
   ```

4. In the `nginx` repo, commit and push `sites-enabled/graph-docket.conf`.

### 3. Publish the image

From a clean tree, with `graphify` on PATH or in `GRAPHIFY_BIN` (the script runs the tests):

```bash
./scripts/release.sh 0.1.0     # bumps versions and tags; never pushes
git push --follow-tags
```

The `Release` workflow tests, builds `linux/arm64` and `linux/amd64`, and pushes to GHCR.
If the GHCR package is private, run `docker login ghcr.io` on the Pi once, with a token that has
`read:packages`.

### 4. Run it

Copy `docker-compose.yml`, `.env.example` and `config/repos.example.json` to a new folder on the Pi:

```bash
mkdir -p ~/graph-docket/config && cd ~/graph-docket   # copy the three files here
cp .env.example .env && chmod 600 .env                # fill in
cp repos.example.json config/repos.json               # list your repos
awk '{printf "%s\\n", $0}' app.private-key.pem        # value for GITHUB_APP_PRIVATE_KEY
docker compose up -d
curl -s http://127.0.0.1:8100/health                # or your GRAPH_DOCKET_PORT
docker compose logs -f
```

### 5. Connect Claude Code

```bash
claude mcp add --transport http --scope user graph-docket https://graph-docket.mcp.lan/mcp
```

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
