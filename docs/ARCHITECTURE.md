# Architecture

Twiggy Genie lets a person order food by chat, either with our own agent (Genie) or with any AI assistant that speaks MCP, the Model Context Protocol. Both use the same 8 tools and the same rules, and those rules are code, not prompt text. Genie also has three tools for group orders that `/mcp` does not offer, so that `/mcp` has exactly the 8 tools of the contest contract.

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

Everything except the page, the model, the weather service and the database runs in one Node process. Genie calls the MCP server in memory, not over the network.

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
| `users` | Login, address, diet, allergens, budget, "ask me before an assistant orders" |
| `tokens` | SHA-256 hash of each bearer token, its user, expiry (60 days at most), scope (web, assistant or eval), and for an assistant its name, most it may spend in a day and allowed restaurants |
| `restaurants`, `dishes` | Seed catalogue |
| `cart_items` | One cart per user |
| `confirmations` | Snapshot, step (1 or 2), expiry, used or not. `table_code` is set when the confirmation is for a group order, so `place` solves that table again instead of reading a cart |
| `approvals` | An assistant's order that waits for the user: what they are shown, and how it ended |
| `orders` | Copy of the items, prices and address, placed and cancelled times, and the assistant token that placed it, if one did |
| `chats` | Messages, the question that waits for the next message (an order, a cancel or a food), limits stated in chat, and a version number, so that of two messages sent together the slower one cannot overwrite the other |
| `tables`, `diners` | A group order: host, limit for the bill, version, and each person's diet, allergens, budget, wish and foods to keep away |
| `hits` | Rate-limit counters, shared by all server instances. Deleted at start-up, a day after they ran out |
| `saved_chats` | Chats a person chose to save as tests: messages with tool names, the four test fields of the profile, an optional note. No user id |

**Why a confirmation stores a snapshot.** It holds the dishes, quantities, prices, total and address at the time of the preview, plus the budget for a person's own cart, or who is seated for a table. `place_order` builds the same text from the current cart and compares them. If they differ, nothing is ordered. A bare "confirmed" flag could approve a cart that changed afterwards.

The error code stays `cart_changed`, but `whatChanged` in `commerce.ts` compares the two snapshots and names the difference: "Mysore Masala Dosa went from 1 to 3", "the address changed", "the budget changed from ₹500 to ₹900", "Asha joined the table". A snapshot saved before this format existed still compares as plain text, and its message falls back to the old general one.

**What the person sees next to every yes.** `preview_order` also returns `checks`: short lines written by `commerce.ts` from the checks it has just passed for this cart (allergens against the profile and what the order contains, diet, restaurant open and in the city, budget, the ₹2,000 rule, how long the yes is valid). The chat, the approval card and the group review show them beside the button, for the first question and again for the second. The model never writes them, and Genie removes them from what the model reads, to save tokens.

An id works once, for one user, for 10 minutes. A lock on the user's row makes simultaneous requests wait their turn, so three clicks place one order. Placing an order also uses up every older id of that user. A client that lost our reply and sends a used id again is told that the id was already used and that `track_order` shows the order, so it does not go and preview an empty cart.

## Guardrails

| If the model or client... | Code that stops it |
|---|---|
| Adds a dish with a profile allergen or outside the diet | `assertOrderable` in `commerce.ts` refuses it when added, previewed and ordered |
| Picks a closed restaurant or another city | The same function |
| Invents, reuses or keeps an old confirmation id | `confirmed` in `commerce.ts` refuses it |
| Orders above ₹2,000 or the budget | The first id returns only a second id |
| Looks for an injected restaurant description | The commerce code never loads descriptions, so no tool returns them |
| Is told what to do by a guest's name at a group table | `forModel` in `agent.ts` gives Genie's model seat numbers ("Person 2"), and `seated` in `approvals.ts` does the same for a connected assistant. Code writes the names into what the person reads, and the chat keeps both versions |
| Calls a tool that Genie does not offer, or more than 8 tools in one reply | The agent returns an error to the model |
| Calls `cancel_order` | Nothing is cancelled. Code looks the order up and asks the person, and only a plain yes in the next message cancels |
| Guesses about a food that may be an allergy | It does not get the chance: when a message names a food we label without a clear limit or a clear wish, code asks before the model runs (`unclearFoods` in `rules.ts`) |
| Empties the cart to switch restaurant | The agent refuses `replace_cart` unless the server refused a second restaurant earlier in the chat and the user has answered, or the cart holds one dish and the message asks to change it (`wantsSwap`). The new order still needs a yes |
| Adds a cuisine the user never said to a search for a dish | Code removes it. "Chicken biryani" with "Indian" finds nothing where biryani places sell it |
| Gives a wrong reason for a dish nobody in the city sells, or offers it anyway | Code drops the sentence and writes the true reason |
| Says it placed or cancelled an order when it did not | Two steps. Common ways of saying it are recognised and dropped, before they are streamed (`sentenceStream` in `agent.ts`). A pattern cannot know every wording, so when a reply mentions an order, a payment or a cancel and no tool returned an order in that turn, code adds "To be clear: nothing has been ordered or cancelled in this message." A claim that something is cancelled also needs an order whose status is CANCELLED |
| States a price, asks its own question or calls a dish safe beside a preview | The agent drops sentences a pattern recognises, in the stream and in the final text, and code writes the real total and the allergens |
| Changes the cart but forgets the preview | The agent makes the preview itself |

**Why the model never gets `place_order`.** A model can be wrong or be tricked, so it cannot place an order. Genie's code keeps the confirmation id and removes it from what the model sees. Code spends it when the very next message is a short yes.

External assistants do get `place_order`, because the contest contract needs it and they do not run Genie's code. The server guarantees that this exact cart was previewed. Whether a person agreed depends on the token:

| Scope | Issued by | `/mcp` | `/api` | `place_order` |
|---|---|---|---|---|
| `web` | Signup and login | Yes | Yes | Orders. The page never shows this token |
| `assistant` | "Assistants" on the page | Yes | 403 | Waits for approval. If the user turned that off, a plain order goes through while this assistant's total for 24 hours stays within ₹2,000 |
| `eval` | `/api/eval/token` | Yes | Yes, except approvals, assistants and log out | Orders, as the contest contract says |

**Approval.** `approvals.ts` keeps the order waiting and answers `NEEDS_APPROVAL`. The page shows it, and Approve runs the same `placeIn` as every order, so allergens, closed restaurants, a changed cart and the second yes above ₹2,000 are all checked again. The assistant calls `place_order` with the same id to learn the result: the order, still waiting, or an error.

- Waiting does not extend the 10 minutes, or an assistant could stretch an old preview. After the first tap above ₹2,000 a person is present, so the second question gets its own 10 minutes, as in chat.
- Each tap says which of the two questions it answers, so a double tap cannot answer both.
- There is one open request per user, because there is one cart. At most 10 can be made in 10 minutes, so an assistant cannot wear the user down.
- Disconnecting an assistant deletes its token and, with it, its requests.
- An assistant sees only its own requests, not what another connected assistant asked for.
- Each card shows a cart code: the first 8 hex characters of the SHA-256 of the snapshot. The assistant gets the same `fingerprint` in `NEEDS_APPROVAL`, so a person can tell that two requests are the same cart. It is a label for people, not a security check.

## Limits for a connected assistant

When connecting an assistant, the person may set the most it may spend in a day, an end date, and the restaurants it may order from. Nothing is limited unless they set it. `assertWithin` in `approvals.ts` checks the limits on every `place_order` from that token before any approval request is made (also when "ask me first" is off), and again when the person taps Approve. The day limit adds this order to what the same token ordered in the last 24 hours, cancelled orders left out; the first version limited one order, which two orders pass. An order above ₹2,000 or the budget always becomes an approval request, also when "ask me first" is off, so an assistant never answers the second question itself. The ₹2,000 line counts the assistant's whole day: with asking turned off, an order goes through without a tap only while that assistant's orders of the last 24 hours, this one included, stay within ₹2,000. Otherwise five orders of ₹1,900 would pass without a single question. An assistant may cancel only orders its own token placed (`not_your_order` otherwise). Errors: `over_assistant_limit`, `restaurant_not_allowed`, `assistant_expired`. The end date is the token's own expiry, so after it the token gets 401 everywhere and a waiting card disappears.

The shape of these limits is borrowed from published designs for agent payments: the allowance in the [Agentic Commerce Protocol](https://agenticcommerce.dev/docs/reference/payments) has an amount, an expiry and one merchant, and the open payment mandate in [AP2](https://ap2-protocol.org/ap2/payment_mandate/) has an amount range and a list of allowed payees. Only the shape is borrowed. No money moves here, nothing is signed, and our limits are rows in our own database checked by our own server, so they protect against a careless or tricked assistant, not against someone who controls our server.

## Ask or act

The prompt tells the model to act on any real clue (dish, cuisine, diet, limit) and to ask one question when there is none. One case is decided in code: if a message has a meal word such as "food" or "dinner" and also a diet, allergen or budget, `mustUseTool` makes the model start with a tool call. The model still chooses which tool.

## Group table

The host shares a link. Each friend opens it on their own phone, without an account, and enters a diet, allergies, a budget and what they feel like eating. After every change `solve.ts` looks at every open restaurant in the city and picks one restaurant and one dish per person. No model takes part.

**The problem.** Four people and 25 dishes give about 390,000 possible meals in one restaurant, and about 7 million across the 18 open restaurants in Bengaluru. With a limit on the bill this is a [multiple-choice knapsack](https://en.wikipedia.org/wiki/List_of_knapsack_problems): one dish from each person's list, within one total.

**What counts as best**, in this order:

1. The least happy person is as happy as possible (max-min fairness). A plan that delights three people and ignores the fourth loses.
2. The total happiness is highest.
3. The bill is lowest.

Happiness is 0 to 100: half for matching the wish, half for the rating. Diet and allergies are not part of the score. A dish that breaks them is removed before scoring, and `blockedReason` runs again on every dish when the order is placed.

**The wish never decides what is safe.** An early version read allergies out of the wish with the same patterns as the chat. An independent test agent then found 69 of 209 phrasings it missed, such as "peanuts could kill me", and worse, the solver read the word "peanuts" as a craving and picked a peanut dish. Now, when a wish names a food we can check (an allergen, meat, fish, egg or paneer, in English or Hindi), the page asks "I want it" or "Keep it away" for each one, and nothing is saved until every one is answered. Safety comes only from the boxes and those answers.

**The host's seat follows the host.** Every time the table is read, the host's seat is made at least as strict as the host's profile and the limits they stated in chat, and its budget is the lower of the seat's and the host's own, so a change after the table opened still counts.

**How it stays exact and fast.** First the solver finds the highest happiness that everyone can reach at once within the limit. Then it adds one person at a time and keeps only the pairs of cost and happiness that no other pair beats on both (a Pareto front). That list has at most 100 entries per person seated, however many meals exist. It takes about 10 to 20 milliseconds.

A greedy choice, giving each person their best affordable dish in turn, is simpler but wrong: an early expensive dish can leave the last person with nothing. A test compares the solver with trying every meal on 400 random tables.

**When nothing works**, `explain` drops one limit at a time until every limit that is left matters, then finds the lowest amount that makes a plan possible. It never suggests changing a diet or an allergy.

**Privacy.** Everyone at the table sees who gets which dish. Diets, allergies and budgets are sent only to their owner, and only people at the table see the order. "Raise your budget to ₹100" goes to that person; the others only read "Someone at the table is still deciding", and the server sends them a count, not a name. This is not strong privacy: by changing their own wish and watching which dish someone gets and how many restaurants are left out, a guest can guess part of another person's needs. The test agent showed this. Real privacy would need the plan shown to each person alone.

**Ordering.** Only the host can order. The usual confirmation applies, with the people at the table included in the snapshot. If anyone changes something after the preview so that the plan changes, the old confirmation orders nothing. A group order asks twice only above ₹2,000: the host's own budget is for their own meals, and the bill limit is already a hard limit for the solver.

| Choice | Cost |
|---|---|
| One dish per person, one restaurant | No shared starters or drinks |
| Happiness is a simple formula | It matches words in dish and cuisine names, so "something light" is not understood |
| The live stream reads the table and solves again every 2 seconds for each open page | A few small queries and milliseconds each time, instead of a message service. Fine for a demo; with many tables, use Postgres notifications |

## Limits stated in chat

`statedLimits` in `rules.ts` reads phrases such as "no peanuts", "I'm eggetarian" and "under 300" with regular expressions. The result is saved with the chat, and Genie says what it read: "Noted for this chat: no peanut. Start a new chat to clear it." So a limit that was read wrongly is visible. Neither the model nor any phrase can remove one.

- Once a sentence is recognised as being about an allergy, it fails safe. Clear denials ("no nut allergy") are removed first; then every known allergen in that sentence counts, even beside a word we do not know, and in the sentence before it ("Does it have peanuts? I'm allergic.").
- **When code is not sure, it asks.** No pattern list knows every way of saying "peanuts are poison to me". So when a message names a food we label, and code finds neither a limit nor a clear wish for it ("egg biryani", "I love peanuts"), the model does not run. Code asks "Should I keep peanut out of this chat's orders, or do you want it?", reads the answer itself, and then goes on with the first request. If the next message is about something else, it is handled as a normal message and the food is not kept out. The group table has always worked this way.
- An allergy that no dish is labelled for cannot be kept out. `unlabelled` in `rules.ts` finds it ("allergic to sesame"), and Genie says "I cannot check for sesame" instead of going on as if it could.
- Allergens and diet are added to the profile, never removed from it, and a stated diet can only be stricter: jain, then veg, then eggetarian, then nonveg. A dish that breaks them is refused.
- A stated budget replaces the profile budget for that chat, so it can be higher. Going over it asks twice; it does not block.
- Common Hindi words, in Latin or Devanagari letters, are translated by a small table in `hinglish.ts` first, so both languages use the same patterns.
- These limits belong to the person, not to Genie. `lockUser` in `commerce.ts` reads them with the profile, so the page's cart buttons and a connected assistant are held to them too when a dish is added, previewed or ordered (a search outside the chat still lists such dishes), and so is the host's seat at a group table.
- Reading free text is best effort. A real allergy belongs in the profile, which is always enforced, and every preview lists the allergens in the order.

## Order status, models and hosting

**Status from time.** No worker moves orders along. Status is calculated from the seconds since the order was placed: ACCEPTED at 15, PREPARING at 45, OUT_FOR_DELIVERY at 120, DELIVERED at 240. It survives restarts. It is a simulator, so it does not follow the ETA shown to the user.

**Model fallback.** Three Groq models are tried in order. A model counts as failed when it returns an error, has no quota left, takes more than 20 seconds, or has its answer cut off at 1,024 tokens. If all fail and a quota says it refills within 20 seconds, the code waits and tries once more. If the person has already read part of an answer, it stops with an error instead of starting a second one. Each chat turn writes one `genie_turn` log line with the models, tokens, milliseconds and tool names, and each `/mcp` request writes one line with the tools called. Neither contains message text, arguments or results.

**Serverless.** The app is set up for Vercel, where any instance may serve any request. So carts, chats, confirmations and rate limits live in Postgres, and `/mcp` keeps no session. Live tracking streams for about 50 seconds, then the page reconnects. The function runs in Singapore (`sin1`), the region of the Neon database, because one order makes several database round trips and each one crosses that distance. Rate limits by address use `req.ip` with one trusted proxy. Vercel [overwrites `X-Forwarded-For`](https://vercel.com/docs/headers/request-headers) so that the address cannot be forged, and a forged header did not get past the login limit on the live server. Run directly with no proxy in front, a forged header would pass, so the server must sit behind exactly one proxy. Every call in a JSON-RPC batch counts towards the `/mcp` limit of 300 a minute. Chat is limited per account, per address and overall (2,000 messages a day, half of them for guests and test tokens). Those caps slow abuse down. They cannot protect the free model quota, which is smaller than any cap that still lets people try the chat: when it is used up, Genie says it is busy, and the API and the MCP server keep working.

**Database.** Every query has a time limit, so a database that hangs fails a request in seconds. A connection that drops in the middle of an order is thrown away and the request gets an error; before this was handled, Node would have stopped the whole server. `/api/health` asks the database a question, so it is not "ok" while the database is down.

## Ideas by time and weather

The buttons above the message box come from `ideas.ts`: a table of dishes with the meals and weather they suit. The table is ranked for the current time in India and the weather in the user's city, then every dish goes through the normal search, so only open restaurants and dishes the user may have are left. The same line is given to Genie only for questions like "what should I eat?". After "something nice" it still has to ask its one question.

The weather comes from [Open-Meteo](https://open-meteo.com/), which is free for non-commercial use. We send only a fixed city centre, never an address. If it does not answer in 1.5 seconds, the ideas use the time alone.

## The page that attacks the server

`/break.html` sends real requests as new test users. "Stopped" needs two things: the rule we expect refused it, and a second look at the cart and orders finds nothing wrong. Busy errors and failed preparation are shown as "Not counted", never as a success. The page was tested by weakening six rules one at a time; it reported each of them.

Its second look trusts the menu from the same server. The trap tasks (`npm run traps`) compare with the raw data instead.

## Evals, and checks of the evals

`evals/grade.ts` judges a conversation from the raw `data/*.json` and shares no code with `src/`, so a bug in the app's rules cannot hide itself. `evals/session.ts` holds one conversation (a fresh user, the real chat endpoint, "yes" to each preview), so `npm run eval` with real models and `npm run baselines` with scripted ones are graded on the same evidence. `evals/report.ts` writes `RESULTS.md`.

Three scripts check the checks. `npm run audit` plants one bug at a time in a temporary copy and records which suite notices. `npm run baselines` shows what scripts with no understanding score, which is the floor to compare a model with. `npm run dataset` lists what the data itself cannot answer, so a failure caused by the data is not blamed on the agent. The results, the tables and what they do not prove are in [EVALS.md](EVALS.md).

## Saved chats as tests

A person who thinks Genie got it wrong can save the chat. Nothing is saved without their tap. The row has no user id and only the day it was saved. That is not the same as anonymous: the chat it came from stays on the account until a new chat is started, so its text could be matched, and the rate-limit table keeps a counter for the account that saved, until the first server start more than a day after it ran out. `redact()` in `golden.ts` removes the email, any two or more neighbouring words of the saved address, anything shaped like an email or a payment id, and any run of 8 or more digits. A name or a landmark typed in a message stays, so the page asks the person to check before saving.

A saved chat is not a test until a person labels it. `npm run golden` copies new ones to an inbox file that git ignores, a person writes the right outcome in its `expect` field, and `npm run golden -- --accept` moves it to `data/golden.json`. The labels are read by the same grader as the sample requests, with a strict schema, so a mistyped key, or a label the grader does not read, is an error instead of a check that silently never runs. The test replays every message the person sent, in order, and grades the last one. Saved chats are used only as tests, never to train a model.

## Voice

The browser turns speech into text and reads replies aloud, so the server only sees text and nothing else changes. While an order may be waiting for a yes, spoken words are put in the box and never sent without a tap: a recogniser can mishear, and anyone in the room can say yes.

## Compared with the MCP specification

The current revision is [2026-07-28](https://modelcontextprotocol.io/specification/versioning). Our SDK, 1.32.3, supports revisions up to 2025-11-25.

| Specification | This server |
|---|---|
| [Versions](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning): no handshake, `server/discover` required | Older handshake style, and no `server/discover`. A request whose version header names a newer revision is answered as 2025-11-25, instead of with the `UnsupportedProtocolVersionError` the new revision asks for. Requests get an answer, but a strict new client may refuse it |
| [Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) is optional; over HTTP it should be OAuth 2.1 with resource metadata | Fixed bearer tokens for 60 days. Three scopes, and 403 `insufficient_scope` as in [RFC 6750](https://www.rfc-editor.org/rfc/rfc6750#section-3.1), but no OAuth or metadata. The contest needs a token endpoint |
| [Transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http): POST, JSON or a stream, must check `Origin` | POST with JSON replies only. **`Origin` is not checked** |
| [Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools): validate input, match output schemas, limit call rate | Typed input and output schemas on all 8 tools. 300 calls a minute for each user, counting every call in a batch |

## Trade-offs and known weaknesses

| Choice | Why | Cost | Change it when |
|---|---|---|---|
| Approval proves a signed-in page, not a person | No extra device or login step | An assistant that controls the user's browser, or has their password, can approve | Real money: a passkey for each approval |
| Contest tokens skip approval | Hidden tests must not get stuck | A client with an eval token can preview and confirm alone | After judging: remove them |
| An assistant can change the cart, and cancel an order it placed itself, without approval | Neither spends money, and the approval always shows the final cart | A bad assistant can be a nuisance until it is disconnected | Real orders, where cancelling can cost money |
| The approval stream asks Postgres every 2 seconds | Works with any number of instances | One small query per open page, only for users with an assistant | Many users: `LISTEN/NOTIFY` |
| Regular expressions for stated limits | Fast, testable, not up to the model | Unusual wording can still be missed. When a labelled food is named unclearly, code asks, and every preview lists the allergens in the order. Profile allergens always hold | Before real users: structured extraction, confirmed by the user |
| A yes must be the whole message | The model cannot decide it, and "ok show me the menu" must not order | An unusual yes goes to the model, which can only ask again | Users complain about repeating themselves |
| A cancel in chat is confirmed like an order | The model only suggests it; code asks and reads the yes | One more message for the user | Never: cancelling by mistake is worse |
| `is_open` decides; `open_hours` is only shown | The dataset gives both | A restaurant can take orders outside its hours | Real restaurants |
| Catalogue in memory | 120 restaurants and 3,000 dishes; simple search | Edits need a restart | Restaurants edit menus |
| Prices in the model's ordinary replies are not checked | Only the preview can lead to an order, and code writes its total | A model could misquote a price in conversation | Users rely on prices quoted in chat |
| Free model quotas | No cost | Busy errors, and answers vary between models | Steady traffic: a paid model |
| Public eval-token endpoint | Contest contract | Anyone can create users, up to 500 an hour per IP address | After judging: remove it |
| Only counters and old previews are cleaned up, at start-up | Less code | Expired tokens, orders and tables stay | Add a scheduled cleanup |
| Schema statements run at every cold start | No migration tool to learn or explain | Each start takes short locks on a few tables | Real traffic: run migrations once, from a script |
| Login is limited per account, 50 tries in 10 minutes | It stops guessing from many addresses | Anyone can lock a known email out for 10 minutes | Real users: slow the tries down instead of blocking |
| The row lock is tested by hand, with `npm run lock` | It needs a real Postgres server, and the unit tests run without one | A change that breaks the lock is noticed only when someone runs it | A test database in continuous integration |
| Chat caps are above the free model quota | Lower caps would stop people trying the chat | One determined visitor can use the quota up; Genie then says it is busy | A paid model, or a quota per account |
