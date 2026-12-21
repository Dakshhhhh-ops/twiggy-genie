# Architecture

Twiggy Genie lets a person order food by chat, either with our own agent (Genie) or with any AI assistant that speaks MCP, the Model Context Protocol. Both use the same tools and the same rules, and those rules are code, not prompt text.

## The parts

```mermaid
flowchart LR
  web["Web page"] -->|"REST and chat stream"| app["Express app"]
  ext["External MCP clients"] -->|"POST /mcp with bearer token"| app
  app --> agent["Genie agent"]
  app --> mcp["MCP server, 8 tools"]
  agent -->|"in-memory MCP client"| mcp
  agent -->|"prompt and tools, never place_order"| llm["Model API, Groq"]
  mcp --> shop["Commerce rules"]
  app -->|"REST"| shop
  shop --> db[("Postgres")]
  agent -->|"saved chat"| db
```

Everything except the page, the model and the database runs in one Node process. Genie calls the MCP server in memory, not over the network.

## One order, from message to PLACED

```mermaid
sequenceDiagram
  actor U as User
  participant G as Genie code
  participant M as Model
  participant T as MCP tools and rules
  participant D as Postgres
  U->>G: Ten masala dosas
  G->>M: Message, profile, cart, tools
  M->>G: Call add_to_cart
  G->>T: add_to_cart
  T->>D: Check rules, save cart
  G->>T: preview_order
  T->>D: Save confirmation, step 1
  T-->>G: Total and confirmation id
  G-->>U: Real total, asks for a yes
  U->>G: yes
  Note over G,M: The model is not called for a yes
  G->>T: place_order with id 1
  T->>D: Use id 1, compare cart, save step 2
  T-->>G: NEEDS_SECOND_CONFIRMATION and id 2
  G-->>U: Above 2,000 rupees, asks again
  U->>G: yes
  G->>T: place_order with id 2
  T->>D: Use id 2, check again, save order
  G-->>U: PLACED
```

The model usually searches first; that step is left out here. The second yes is needed only above ₹2,000 or above the budget.

## Data model

| Table | Purpose |
|---|---|
| `users` | Login, address, diet, allergens, budget |
| `tokens` | SHA-256 hash of each bearer token, its user and 60-day expiry |
| `restaurants`, `dishes` | Seed catalogue |
| `cart_items` | One cart per user |
| `confirmations` | Snapshot, step (1 or 2), expiry, used or not |
| `orders` | Copy of the items, prices and address, plus placed and cancelled times |
| `chats` | Messages, the waiting confirmation id, limits stated in chat |
| `hits` | Rate-limit counters, shared by all server instances |

**Why a confirmation stores a snapshot.** It holds the dishes, quantities, prices, total, address and budget at the time of the preview. `place_order` builds the same text from the current cart and compares them. If they differ, nothing is ordered. A bare "confirmed" flag could approve a cart that changed afterwards.

An id works once, for one user, for 10 minutes. A lock on the user's row makes simultaneous requests wait their turn, so three clicks place one order. Placing an order also uses up every older id of that user.

## Guardrails

| If the model or client... | Code that stops it |
|---|---|
| Adds a dish with a profile allergen or outside the diet | `assertOrderable` in `commerce.ts` refuses it when added, previewed and ordered |
| Picks a closed restaurant or another city | The same function |
| Invents, reuses or keeps an old confirmation id | `place` in `commerce.ts` refuses it |
| Orders above ₹2,000 or the budget | The first id returns only a second id |
| Looks for an injected restaurant description | The commerce code never loads descriptions, so no tool returns them |
| Calls a tool that Genie does not offer, including an unasked `cancel_order` | The agent returns an error to the model |
| Says it placed or cancelled an order when it did not | The agent drops the claim |
| States a price beside a preview | The agent drops it and shows the real total |
| Changes the cart but forgets the preview | The agent makes the preview itself |

**Why the model never gets `place_order`.** A model can be wrong or be tricked, so it cannot place an order. Genie's code keeps the confirmation id and removes it from what the model sees. Code spends it when the very next message is a short yes.

External assistants do get `place_order`, because the contest contract needs it and they do not run Genie's code. The server guarantees that this exact cart was previewed. It cannot see whether the assistant asked its user.

## Ask or act

The prompt tells the model to act on any real clue (dish, cuisine, diet, limit) and to ask one question when there is none. One case is decided in code: if a message has a meal word such as "food" or "dinner" and also a diet, allergen or budget, `mustSearch` makes the model start with a tool call. The model still chooses which tool.

## Limits stated in chat

`statedLimits` in `rules.ts` reads phrases such as "no peanuts", "I'm vegetarian" and "under 300" with regular expressions. The result is saved with the chat.

- An allergy fails safe. Clear denials ("no nut allergy") are removed first; then every known allergen in a sentence about an allergy counts, even beside a word we do not know, such as "fish".
- Allergens and diet are added to the profile, never removed from it. A dish that breaks them is refused.
- A stated budget replaces the profile budget for that chat, so it can be higher. Going over it asks twice; it does not block.
- Common Hindi words, in Latin or Devanagari letters, are translated by a small table in `hinglish.ts` first, so both languages use the same patterns.
- These limits apply only to Genie's calls. External clients get the profile rules.

## Order status, models and hosting

**Status from time.** No worker moves orders along. Status is calculated from the seconds since the order was placed: ACCEPTED at 15, PREPARING at 45, OUT_FOR_DELIVERY at 120, DELIVERED at 240. It survives restarts. It is a simulator, so it does not follow the ETA shown to the user.

**Model fallback.** Three Groq models are tried in order when one fails, runs out of quota or does not answer in 20 seconds. If all fail and a quota refills within 20 seconds, the code waits and tries once more. If text has already reached the screen, it stops with an error instead of starting a second answer.

**Serverless.** The app is set up for Vercel, where any instance may serve any request. So carts, chats, confirmations and rate limits live in Postgres, and `/mcp` keeps no session. Live tracking streams for about 50 seconds, then the page reconnects.

## Voice

The browser turns speech into text and reads replies aloud, so the server only sees text and nothing else changes. While an order may be waiting for a yes, spoken words are put in the box and never sent without a tap: a recogniser can mishear, and anyone in the room can say yes.

## Compared with the MCP specification

The current revision is [2026-07-28](https://modelcontextprotocol.io/specification/versioning). Our SDK, 1.32.3, supports revisions up to 2025-11-25.

| Specification | This server |
|---|---|
| [Versions](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning): no handshake, `server/discover` required | Older handshake style. A request in the new revision gets a 400 |
| [Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) is optional; over HTTP it should be OAuth 2.1 with resource metadata | Fixed bearer tokens for 60 days. No OAuth, scopes or metadata. The contest needs a token endpoint |
| [Transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http): POST, JSON or a stream, must check `Origin` | POST with JSON replies only. **`Origin` is not checked** |
| [Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools): validate input, match output schemas, limit call rate | Typed input and output schemas on all 8 tools. 300 requests a minute for each user |

## Trade-offs and known weaknesses

| Choice | Why | Cost | Change it when |
|---|---|---|---|
| Trust external clients to ask the user | The server gets no proof of a human yes | A bad client can preview and confirm twice alone | Real money: approve on our own page |
| Regular expressions for stated limits | Fast, testable, not up to the model | Unusual wording can still be missed, so every preview also lists the allergens in the order. Profile allergens always hold | Before real users: structured extraction, confirmed by the user |
| A yes must be the whole message | The model cannot decide it, and "ok show me the menu" must not order | An unusual yes goes to the model, which can only ask again | Users complain about repeating themselves |
| `cancel_order` is offered only when the message contains "cancel" | Cancelling in chat is easy, and the model cannot do it unprompted | "Don't cancel" is recognised, but the word is a clue and not proof | Real money: confirm it like an order |
| `is_open` decides; `open_hours` is only shown | The dataset gives both | A restaurant can take orders outside its hours | Real restaurants |
| Catalogue in memory | 120 restaurants and 3,000 dishes; simple search | Edits need a restart | Restaurants edit menus |
| Prices in the model's ordinary replies are not checked | Only the preview can lead to an order, and code writes its total | A model could misquote a price in conversation | Users rely on prices quoted in chat |
| Free model quotas | No cost | Busy errors, and answers vary between models | Steady traffic: a paid model |
| Public eval-token endpoint | Contest contract | Anyone can create users, up to 500 an hour per IP address | After judging: remove it |
| Expired rows are kept | Less code | Tables grow | Add a scheduled cleanup |
