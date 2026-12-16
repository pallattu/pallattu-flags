# Node.js API Example (`@pallattu/flags-openfeature-server`)

Demonstrates local ruleset evaluation with `@openfeature/server-sdk` and optional live SSE sync against a self-hosted Pallattu Flags server.

## Run

From the repository root (after `npm run build`):

```sh
node examples/node-api/index.mjs
curl "http://localhost:3001/?userId=u1&plan=pro"
```

To connect to a live self-hosted server:

```sh
PALLATTU_SERVER_URL=http://localhost:8080 PALLATTU_SERVER_KEY=srv_... node examples/node-api/index.mjs
```
