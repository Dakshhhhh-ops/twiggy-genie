# Architecture

Twiggy Genie takes food orders from two kinds of client: Genie, our own chat agent, and any assistant that speaks MCP (Model Context Protocol, a standard way for AI models to call tools). A model may suggest a dish. Code decides what may enter the cart, what it costs and whether it is ordered.

**Contents:** [Diagram](#diagram) · [One order](#one-order-from-message-to-placed) · [Data model](#data-model) · [Design decisions](#design-decisions-and-trade-offs) · [Guardrails](#guardrails) · [Connected assistants](#limits-for-a-connected-assistant) · [Group table](#group-table) · [Hosting](#hosting-and-failures) · [Weaknesses](#trade-offs-and-known-weaknesses)

## Diagram

```mermaid
flowchart LR
  web["Web page"] -->|"REST and chat stream"| app["Express app<br/>app.ts"]
  ext["Outside AI assistant"] -->|"/mcp with a token"| app
  app --> agent["Genie agent<br/>agent.ts"]
  app --> mcp["MCP server, 8 tools<br/>mcp.ts"]
  agent -->|"in-memory MCP client"| mcp
  agent <-->|"never offered place_order"| llm["Groq models"]
  mcp --> shop["Order rules<br/>commerce.ts, rules.ts"]
  app -->|"REST"| shop
  shop --> db[("Postgres")]
```

Each server instance is one Node process that runs everything except the web page, the models, the weather service and the database. Genie calls the MCP server inside that process, so it passes through the same order rules as an outside assistant. The files that matter most:

| File in `src/` | Responsibility |
|---|---|
| `commerce.ts` | Search, cart, preview, order, tracking and cancelling |
| `rules.ts` | Diet and allergen checks, and limits read from chat |
| `mcp.ts` | The 8 MCP tools, plus 3 group tools that only Genie receives |
| `agent.ts`, `llm.ts` | Genie's conversation, and calls to the models |
| `approvals.ts` | Orders from outside assistants that wait for a person |
| `table.ts`, `solve.ts` | Group orders, and the search for the best shared meal |
| `app.ts`, `auth.ts`, `db.ts` | Routes and rate limits; accounts and tokens; schema and transactions |

## One order, from message to PLACED

This order is above ₹2,000, so it needs two confirmations.

```mermaid
sequenceDiagram
  actor U as Person
  participant G as Genie code
  participant M as Model
  participant T as MCP tools and rules
  participant D as Postgres
  U->>G: Ten masala dosas
  G->>M: Message and tools, without place_order
  M-->>G: Call add_to_cart
  G->>T: add_to_cart, then preview_order
  T->>D: Check rules, save snapshot and id 1
  G-->>U: Total written by code, asks for a yes
  U->>G: yes
  Note over G,M: The model is not called for a yes
  G->>T: place_order with id 1
  T->>D: Lock user, compare snapshot, spend id 1
  T-->>G: Second confirmation needed, id 2
  G-->>U: Above 2,000 rupees, asks again
  U->>G: yes
  G->>T: place_order with id 2
  T->>D: Lock, compare, spend id 2, save order
  G-->>U: PLACED
```

1. **Preview.** `preview_order` saves a snapshot (a copy of the dishes, quantities, prices, total, address and budget) and returns its id.
2. **Yes.** `isYes` in `agent.ts` accepts only a short, plain yes in the very next message. Genie's code holds the id and never shows it to the model.
3. **Order.** `place_order` locks the user's database row, so requests for one user take turns. It then builds the snapshot again and compares the two. Any difference means that nothing is ordered.

An id works once, for one user, for 10 minutes.

## Data model

| Table in `db.ts` | Contents |
|---|---|
| `users` | Login, address, diet, allergens, budget and the "ask me first" setting |
| `tokens` | One-way hash (SHA-256) of each token, its scope, its expiry (60 days at most) and an assistant's limits |
| `restaurants`, `dishes` | The contest catalogue: 120 restaurants and 3,000 dishes |
| `cart_items` | One cart per user |
| `confirmations` | Snapshot, step (1 or 2), expiry, and whether it was used |
| `approvals` | An assistant's order that waits for the user, and how it ended |
| `orders` | Copy of the items, prices and address, the times, and the assistant that ordered, if any |
| `chats` | Messages, limits stated in chat, the open question, and a version number so that two messages cannot overwrite each other |
| `tables`, `diners` | A group order, and each person's diet, allergens, budget and wish |
| `hits` | Rate-limit counters, shared by all server instances |
| `saved_chats` | [Chats a person chose to save as tests](docs/EVALS.md#saved-chats-become-tests), without a user id |

`confirmations`, `approvals` and `orders` each keep their own copy of what was agreed, so a later change to the cart or the menu cannot alter it.

## Design decisions and trade-offs

| Decision | Alternative rejected | Why | Cost |
|---|---|---|---|
| Genie's model is never offered `place_order`; code reads the yes | Tell the model in the prompt to wait | A model can be wrong or tricked | An unusual yes is asked again |
| A confirmation stores the exact cart | A "confirmed" flag | A flag could approve a cart that changed afterwards | Any change needs a new preview |
| Row lock and single-use ids | No lock. In our test, 7 of 8 rounds then placed 2 or 3 orders | Simultaneous clicks place one order | Tested by hand on real Postgres (`npm run lock`) |
| An outside assistant's order waits for approval on our page | Trust the assistant when it says the user agreed | It does not run Genie's code, so the server cannot know | One more step for the user |
| Limits count an assistant's last 24 hours | A limit per order | Several small orders would pass a limit per order | A database query for each order |
| Code asks when a food we label is named unclearly | Let the model guess | "Peanuts are poison to me" was once missed | Some questions are unnecessary |
| Exact group solver | Each person's favourite in turn | An expensive early choice can leave the last person with nothing | One restaurant and one dish each |
| State lives in Postgres | Memory in the server | On Vercel, any instance may answer the next request | Several database round trips per order |

## Guardrails

**Enforced by the server, whatever a model says**

| Attempt | Result | Where |
|---|---|---|
| A dish that breaks the diet or allergens, or a restaurant that is closed or in another city | Refused when added, previewed and ordered | `assertOrderable`, `commerce.ts` |
| An invented, used or expired confirmation id | Refused | `confirmed`, `commerce.ts` |
| An order above ₹2,000 or the user's budget | The first id returns only a second id | `placeIn`, `commerce.ts` |
| Instructions hidden in a restaurant description | Descriptions are never loaded | `commerce.ts` |

**Added by Genie's code around the model**

| Situation | Result | Where |
|---|---|---|
| A guest's typed name could carry an instruction | Genie's model and connected assistants read "Person 2" | `forModel`, `agent.ts`; `seated`, `approvals.ts` |
| A message names a labelled food without a clear meaning | Code asks before the model runs | `unclearFoods`, `rules.ts` |
| The model calls `replace_cart` | Refused unless the server has just refused a second restaurant and the user did not say no, or the user asked to change the only dish. "Don't remove my dosa" is not such a request | `wantsSwap`, `agent.ts` |
| Genie's model asks to cancel an order | Code asks the person and reads the yes | `askToCancel`, `agent.ts` |
| A reply claims an order that does not exist | Known wordings are removed before they are shown. If a reply still mentions an order and no tool backs it, code adds that nothing was ordered | `sentenceStream`, `agent.ts` |

The first table holds for every client. The second includes text patterns, which can miss unusual wording, so it never replaces the first.

**Limits stated in chat.** `statedLimits` reads phrases such as "no peanuts" or "under 300", in English and common Hindi, and Genie repeats what it understood. A stated diet or allergen can only make the profile stricter, and no later phrase loosens it. A stated budget replaces the profile budget for that chat, so it can be higher. These limits also bind the cart buttons and connected assistants. Dishes are labelled for seven allergens; for any other, such as sesame, Genie says it cannot check.

## Limits for a connected assistant

What `place_order` does depends on the token:

| Scope | Issued by | Works on | `place_order` |
|---|---|---|---|
| `web` | Signup and login | `/mcp` and `/api` | Orders |
| `assistant` | "Assistants" on the page | `/mcp` only | Waits for the user's approval |
| `eval` | `/api/eval/token` | `/mcp` and most of `/api` | Orders, as the contest requires |

- **Approval.** The server answers `NEEDS_APPROVAL` and the page shows the order. When the user taps Approve, every rule is checked again. The assistant calls `place_order` with the same id to learn the result.
- **Optional limits.** The user may set an amount per 24 hours, an end date and a list of restaurants. `assertWithin` checks them before the user is asked and again at approval.
- **With "ask me first" turned off,** an order goes through without a tap only if it is within the user's budget and the assistant's 24-hour total stays within ₹2,000. Anything else still waits for a person.
- **What it can do without a tap.** It can read the user's orders, change the cart, and cancel an order that it placed itself.

These limits protect against a careless or tricked assistant. They do not protect against someone who controls our server.

## Group table

The host shares a link. Up to 10 people each enter a diet, allergies, a budget and a wish, and `solve.ts` picks one open restaurant and one dish per person. No model takes part.

1. Unsafe dishes are removed first.
2. Each remaining dish scores 0 to 100: half for matching the wish, half for its rating.
3. The best plan makes the least happy person as happy as possible, then has the highest total, then the lowest bill. If restaurants still tie, the faster one wins.

The solver is exact: it drops a combination only when another costs no more and pleases at least as much. A test compares it with trying every meal on 400 random tables.

- **A wish never decides safety.** If it names a food we can check, the page asks "I want it" or "Keep it away".
- **Only the host can order,** and the snapshot includes who is seated.
- **Privacy is limited.** Diets, allergies and budgets are sent only to their owner, but a guest who keeps changing a wish can infer some of another person's needs.

## Hosting and failures

| Topic | How it works |
|---|---|
| Hosting | Vercel functions in Singapore, beside the Neon database. `/mcp` keeps no session |
| Models | Three free Groq models, tried in order: `gpt-oss-120b`, `qwen3.8-27b`, `gpt-oss-20b`. The next is tried after an error, an exhausted quota, 20 seconds or a cut-off answer |
| No model left | Genie says it is busy. The API and the MCP server keep working |
| Database | Every query has a time limit, a broken connection is discarded, and `/api/health` fails when the database is down |
| Order status | Calculated from the seconds since the order: ACCEPTED at 15, PREPARING at 45, OUT_FOR_DELIVERY at 120, DELIVERED at 240 |
| Rate limits | On login, chat, search, group tables and `/mcp`, per account or address. `/mcp` allows 300 calls a minute for each user |
| Evals | The grader shares no code with `src/`, and `npm run compare` fails when a new run breaks a rule or drops by more than chance explains. See [EVALS.md](docs/EVALS.md) |

**MCP support.** The SDK supports revisions up to 2025-11-25, and all 8 tools have typed outputs and typed inputs where they take any. Missing from the [newest revision](https://modelcontextprotocol.io/specification/versioning): `server/discover`, OAuth (we use fixed bearer tokens) and the `Origin` check.

## Trade-offs and known weaknesses

| Weakness | Why we accept it now | Change it when |
|---|---|---|
| Unusual allergy wording in chat can be missed. Profile allergens always hold | Patterns are fast, testable and independent of the model | Before real users: a form filled by a model and confirmed by the user |
| Approval proves a signed-in page, not a person | No extra device or login step | Real money: a passkey for each approval |
| Contest tokens skip approval, and anyone can create one | The contest requires it | After judging: remove them |
| An assistant can change the cart, and cancel its own order, without approval | Neither spends money, and the approval shows the final cart | Real orders, where cancelling can cost money |
| Prices in ordinary replies are not checked | Only a preview can lead to an order | Users rely on prices quoted in chat |
| One visitor can use up the free model quota | Lower caps would stop people trying the chat | A paid model, or a quota per account |
| 50 login tries in 10 minutes block an account until the 10 minutes end, so anyone can lock out a known email | It stops guessing from many addresses | Real users: slow the tries down |
| Address limits trust one proxy | Vercel sets the address itself | Any other hosting: keep exactly one proxy in front |
| The row lock has no automated test | It needs a real Postgres server | A test database in continuous integration |
| Live pages query Postgres every 2 seconds | It works with any number of instances | Many users: database notifications |
| The catalogue stays in memory, and `is_open` alone decides opening | The contest data is fixed | Restaurants edit menus and hours |
| Old tokens, orders and tables are never deleted, and the schema runs at each start | Less code | Real traffic: scheduled cleanup and migrations |
