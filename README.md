# Twiggy Genie

Order food from any AI assistant, over MCP. Built for the India AI Open, Round 2 (AI Engineer, Build).

## Status

| Part | State |
|---|---|
| M1 Auth and profile | API done, no screens yet |
| M2 Commerce API and order simulator | Done |
| M3 MCP server | Done, tested with the official MCP client |
| M4 Genie agent and web app | Not started |
| M5 Guardrails in code | Done for the API and MCP tools |
| M6 Evals | Not started |
| Deployment | Not started |

## Run it

Needs Node 24 or newer.

```sh
npm install
npm start      # http://localhost:3000, in-memory Postgres unless DATABASE_URL is set
npm test
npm run typecheck
```

To use a real Postgres, copy `.env.example` to `.env` and set `DATABASE_URL`. Tables and seed data are created on first start.

## Get a test token

```sh
curl -X POST http://localhost:3000/api/eval/token -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Use the token as `Authorization: Bearer <token>` on `/mcp` (Streamable HTTP). To try it in MCP Inspector, run
`npx @modelcontextprotocol/inspector`, choose Streamable HTTP, and enter the URL and the header.

## Rules the code enforces

- A dish with the user's allergen, or outside their diet, cannot enter the cart. It is checked again at preview and at order time.
- `place_order` needs a confirmation id that is unused, under 10 minutes old, and made for this user and this exact cart.
- Above ₹2,000, or above the user's budget, the first yes only returns a second confirmation id. Nothing is ordered until that one is used.
- Restaurant descriptions are never sent to a client or a model, because some contain prompt injections.
- `is_open: false` restaurants cannot take orders. `open_hours` is shown but not enforced.
- ETA is prep time plus travel: straight-line distance x 1.3, at 25 km/h. Addresses without coordinates use the city centre.

The server cannot see whether a third-party assistant really asked its user before calling `place_order`. It can only make sure a preview of that exact cart came first.

## AI usage log

| Date | Tool | Used for |
|---|---|---|
| 21 Dec 2026 | Claude Code | Wrote the backend, MCP server, tests and this README from the contest brief |
