# Twiggy Genie

Order food from any AI assistant, over MCP. Built for the India AI Open, Round 2 (AI Engineer, Build).

How it works, the data model and the trade-offs: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Status

| Part | State |
|---|---|
| M1 Auth and profile | Done |
| M2 Commerce API and order simulator | Done |
| M3 MCP server | Done, tested with the official MCP client |
| M4 Genie agent and web app | Done, tested with free Groq models |
| M5 Guardrails in code | Done |
| M6 Evals | Runner, grader and 19 trap tasks done; full results are being collected |
| G1 Streaming with tool trace, G3 live tracking | Done |
| G2 Memory of past orders | Built, not yet tested with a real model |
| Bonus: Hinglish | Allergies, diets, budgets, yes and cancel are understood in Hindi words, in Latin or Devanagari letters |
| Bonus: group orders | Done. Tested with four browsers at one table |
| Approve orders from other assistants on the page | Done. Tested with our own MCP calls, not yet with a third-party assistant |
| Bonus: voice | Built with the browser's own speech support. Tested with simulated speech, not yet with a real microphone |
| Bonus: ideas by time and weather | Done. Uses Open-Meteo, and works by time alone when the weather is not available |
| "Try to break Genie" page | `/break.html`: 11 attacks on the live server, free text for Genie, and the eval results |
| Deployment | Set up for Vercel with Postgres, not live yet |

## Try it quickly

On the welcome page, **Try it with a fresh test account** makes a new account with a sample profile (vegetarian, Bengaluru, tree-nut allergy)
and lists things to try: an order in chat, "no peanuts", an order above ₹2,000, a group table, connecting an assistant and `/break.html`.
Every tap makes a new account, so nobody shares a cart. It uses the normal signup, with its limit of 20 an hour for each address.

## Run it

Needs Node 24 or newer.

```sh
npm install
npm start      # http://localhost:3000, in-memory Postgres unless DATABASE_URL is set
npm test
npm run typecheck
npm run traps  # allergen, budget and injection traps over MCP, no model needed
npm run eval   # the 40 sample intents with real models, needs GROQ_API_KEY
```

Copy `.env.example` to `.env`. Genie's chat needs `GROQ_API_KEY`; the API and MCP server work without it. To use a real Postgres, set `DATABASE_URL`. Tables and seed data are created on first start.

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
- Above ₹2,000, or above the user's budget, the first yes only returns a second confirmation id. Nothing is ordered until that one is used. A group order asks twice above ₹2,000; its bill limit is a hard limit instead.
- Restaurant descriptions are never sent to a client or a model, because some contain prompt injections.
- `is_open: false` restaurants cannot take orders. `open_hours` is shown but not enforced.
- ETA is prep time plus travel: straight-line distance x 1.3, at 25 km/h. Addresses without coordinates use the city centre.

## Connect your own assistant

Sign up on the page, open **Assistants** and create a token. That token works only on `/mcp`. When the assistant calls `place_order`, nothing is ordered:
it gets `NEEDS_APPROVAL`, and you approve or decline on the page. "Ask me before an assistant orders" is on until you turn it off there.
Test tokens from `/api/eval/token` are never held for approval.
You can also give it limits: the most for one order, an end date, and which restaurants it may use. The server refuses anything outside them before you are asked,
and checks again when you tap Approve. Each request shows a short cart code; the assistant gets the same code.

## How Genie decides

- Genie uses the same MCP tools as any other assistant, but the model is never given `place_order`.
- After a preview, only a short plain "yes" in the very next message orders, and code handles that yes. "Yes, but make it two" goes back to the model.
- Limits said in chat ("no peanuts", "I'm vegetarian", "under 300") are read by code and added to the profile for that chat. Diet and allergies can only get stricter; a budget said in chat replaces the usual one.
- It asks one question when the request has no usable clue, and otherwise picks a dish and shows a preview.
- Free models have small quotas, so Genie moves to the next model when one is used up.

## Order with friends

Press "Order with friends" and share the link. Each friend joins from their phone, without an account, with their own diet, allergies, budget and wish.
Code checks every open restaurant and picks one that is safe for everyone, with a dish and a price per person. Everyone's page updates when someone saves a change.
If nothing works, the person whose budget is too low is told the smallest amount that would help. The others do not see the amount.
How the choice is made: [Group table](docs/ARCHITECTURE.md#group-table).

## Voice

Tap the mic, choose the language and speak. Replies to spoken messages are read aloud; a tick box does this for every reply.
While an order may be waiting for a yes, spoken words are only put in the box and never sent without a tap, so a voice in the room cannot order.
The browser turns speech into text and may use its own online service for it. Our server only gets the text.

## AI usage log

| Date | Tool | Used for |
|---|---|---|
| 21 Dec 2026 | Claude Code | Wrote the backend, MCP server, tests and this README from the contest brief |
| 21 Dec 2026 | Claude Code | Wrote the Genie agent and web page, and tested them in a browser and with real models |
| 21 Dec 2026 | Claude Code | Wrote the evals, trap tasks, Hinglish and voice. A separate Claude agent attacked the finished app; its findings, such as an allergy lost beside an unknown word, were fixed |
| 22 Dec 2026 | Claude Code | Wrote the group table: solver, page and tests |
| 22 Dec 2026 | Claude Code | A Claude agent wrote approval for outside assistants, with scoped tokens and tests; Claude Code reviewed and merged it |
| 22 Dec 2026 | Claude Code | A second Claude agent wrote the "Try to break Genie" page and the time and weather ideas; Claude Code reviewed and merged them |
| 22 Dec 2026 | Claude Code | A Claude agent attacked the group table. It found that an allergy written only in the wish box could be missed, and that the host's seat did not follow their profile. Claude Code fixed both, and added tests for each attack |
| 22 Dec 2026 | Claude Code | A Claude agent wrote assistant limits, the messages that say what changed, the test-account button and the check list next to every yes; Claude Code reviewed and merged them |
