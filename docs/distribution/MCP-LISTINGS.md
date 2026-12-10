# MCP directory listings (GT-D.6)

Status: submission-ready up to the publish credential. **Nothing here may be submitted until the npm release (GT-F.33) puts `@gatetest/mcp-server` at the version in `server.json` on the public registry.** Publishing to a public registry is a Boss Rule 2 step; this page holds the exact commands so it is one paste when Craig authorizes it.

One definition: `server.json` (repository root) is the registry manifest, and `packages/mcp-server/server.json` is a byte-identical copy. `tests/mcp-registry-listing.test.js` fails if they drift, if the version differs from `packages/mcp-server/package.json`, or if the install links below stop decoding to the real package.

- Package: `@gatetest/mcp-server` (npm, stdio, run with `npx -y @gatetest/mcp-server`)
- Registry name: `ai.gatetest.www/gatetest` (equals `mcpName` in `packages/mcp-server/package.json`)
- Hosted endpoint: `https://gatetest.io/api/mcp` (streamable HTTP; the key is optional, free tools work without it)
- Environment: every variable is optional, including `GATETEST_API_KEY`.

## Official MCP Registry

Run from `packages/mcp-server/` after the npm release, with the publisher token from the owner:

```
mcp-publisher login dns --domain gatetest.io --private-key <hex-from-owner>
mcp-publisher publish
```

The domain proof is served at `website/public/.well-known/mcp-registry-auth`. Docs: https://modelcontextprotocol.io/registry/quickstart

## GitHub MCP Registry

It ingests the official registry. Once the entry above is live, no separate submission is needed; it appears under https://github.com/mcp.

## VS Code one-click install

```
vscode:mcp/install?%7B%22name%22%3A%22gatetest%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40gatetest%2Fmcp-server%22%5D%7D
```

Web redirect form (works from a browser):

```
https://insiders.vscode.dev/redirect/mcp/install?name=gatetest&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40gatetest%2Fmcp-server%22%5D%7D
```

## Cursor deeplink

```
cursor://anysphere.cursor-deeplink/mcp/install?name=gatetest&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBnYXRldGVzdC9tY3Atc2VydmVyIl19
```

The `config` value is base64 of `{"command":"npx","args":["-y","@gatetest/mcp-server"]}`.

## Smithery

Reads `smithery.yaml` (repository root; a copy sits in `packages/mcp-server/`). Submit at https://smithery.ai/new by connecting the repository, or with `npx -y @smithery/cli@latest` after the npm release.

## Glama

Reads `glama.json` (repository root). Claim the listing at https://glama.ai/mcp/servers by adding the server, then confirm the maintainer shown in `glama.json`.

## Not done here

No credential was used and nothing was published. Each step above is a manual, owner-authorized action after GT-F.33.
