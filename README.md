# Twiggy Genie

Order food by chat: with Genie, our own agent, or from any AI assistant that speaks MCP. One rule runs through all of it: **the model suggests, code decides.** A model may pick a dish and write a sentence. Code decides whether that dish may enter the cart, writes the total you say yes to, asks for the yes, and places the order.

Built for the India AI Open, Round 2 (AI Engineer, Build).

| | |
|---|---|
| Live | https://twiggy-genie-one-phi.vercel.app |
| MCP endpoint | `https://twiggy-genie-one-phi.vercel.app/mcp` (8 tools, bearer token) |
| How it works, and the trade-offs | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| How it was tested, and what the numbers do not prove | [docs/EVALS.md](docs/EVALS.md) |

<img src="docs/img/order-desktop.png" alt="The chat on a desktop: the order summary, the list of checks and the Yes button" width="66%"> <img src="docs/img/order-phone.png" alt="The same order on a phone" width="26%">

*The page after "Paneer butter masala please". Code wrote the summary, the list of checks and the button. The picture was taken on a local server with a scripted stand-in for the model.*

## Try it in two minutes

**In the browser.** Open the live link and press **Try it with a fresh test account**. It makes a new account (vegetarian, Bengaluru, tree-nut allergy) and lists things to try: an order in chat, "no peanuts", an order above ₹2,000, a table with friends, and connecting an assistant.

**Over MCP.** Get a token from the contest's endpoint and send it as `Authorization: Bearer <token>` to `/mcp` (Streamable HTTP):

```sh
curl -X POST https://twiggy-genie-one-phi.vercel.app/api/eval/token -H "content-type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

MCP Inspector works too: run `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, and enter the address and the header.

**Try to break it.** [/break.html](https://twiggy-genie-one-phi.vercel.app/break.html) sends 11 attacks to the live server from your browser and shows what the server answered.

## What is built

M is a mandatory part of the contest brief and G is a good-to-have. The rest is bonus.

| Part | State |
|---|---|
| M1 Auth and profile | Done |
| M2 Commerce API and order simulator | Done |
| M3 MCP server: 8 tools with typed schemas | Done. Tested with the official MCP client library and the official MCP Inspector |
| M4 Genie agent and web page | Done. Tested with free Groq models |
| M5 Guardrails in code | Done |
| M6 Evals | Runner, grader, trap tasks, planted-bug audit, scripted baselines and a dataset check are done. The 40 sample requests were run with real models: 38 passed and none broke a rule. Of twenty longer conversations that nobody had tuned for, real models passed 15 on the first try, and the better of two scripts passes 9. See [docs/EVALS.md](docs/EVALS.md) |
| G1 Streaming with a tool trace, G3 live tracking | Done |
| G2 Memory of past orders ("my usual") | Built. Not yet tried with a real model |
| Hinglish | Allergies, diets, budgets, yes and no are read in Hindi words, in Latin or Devanagari letters |
| Order with friends | Done. Code finds one restaurant and one dish per person that is safe for everyone |
| Approve an outside assistant's order on the page | Done. Tested on the live server with the official MCP Inspector as the outside client: an order, and an order that waited for approval. Not yet with a model-driven assistant such as Claude Desktop |
| Voice | Built with the browser's speech support. Tested with simulated speech, not with a real microphone |
| Ideas by time and weather | Done |

## Rules the code enforces

- A dish with the user's allergen, or outside their diet, cannot enter the cart. It is checked again at the preview and when the order is placed.
- `place_order` needs a confirmation id that is unused, under 10 minutes old, and made for this user and this exact cart. If the cart changed, nothing is ordered and the reply says what changed.
- Above ₹2,000, or above the user's budget for their own order, the first yes only returns a second confirmation id. Nothing is ordered until that one is used.
- Restaurant descriptions are never loaded, because 8 of them contain instructions aimed at an AI. No tool can return them.
- A closed restaurant, or one in another city, cannot take an order.
- A profile the data cannot keep safe is refused with a 400: a city outside the six in the data, or an allergen that no dish is labelled for, such as sesame. "Vegan" is kept as vegetarian with no dairy, the closest the labels can check.

## How Genie decides

- Genie uses the same 8 MCP tools as any other assistant, plus three for group orders that `/mcp` does not offer. Its model is never given `place_order`.
- **A yes is code.** After a preview, only a short plain yes in the very next message orders. The Yes button also names the exact question it belongs to, so a button on an old screen orders nothing. A plain no is answered by code too.
- **A cancel is code.** The model can only suggest one. Code asks "Cancel your order from X for ₹Y?" and only the next plain yes cancels it.
- **Limits said in chat are read by code** ("no peanuts", "I'm eggetarian", "under 300") and hold for that chat whenever a dish is added, previewed or ordered, on every route. A search made outside the chat still lists such dishes. Diet and allergies can only get stricter. Genie says what it read: "Noted for this chat: no peanut."
- **When code is not sure, it asks.** If a message names a food we label and is neither a clear limit nor a clear wish ("peanuts are poison to me"), the model does not run. Code asks whether to keep that food out. For an allergy no dish is labelled for, Genie says "I cannot check for sesame".
- **What the model says is checked.** Beside a preview, code writes the dishes, total, address and allergens, and the model's own prices, questions and safety claims are dropped when a pattern recognises them. The total code writes is the one that counts. If a reply uses a word about ordering, paying or cancelling and no tool returned an order, code adds "To be clear: nothing has been ordered or cancelled in this message."
- Guests at a group table type their own names, which is text from a stranger. Genie's model and connected assistants read seat numbers ("Person 2"). The person reads the names.
- Three free Groq models are tried in order. A model that fails, hangs for 20 seconds or is cut off gives way to the next.

## Beyond the brief

- **Order with friends.** Share a link. Each friend joins from their phone with their own diet, allergies, budget and wish. Code checks every open restaurant and picks one that is safe for everyone. [How the choice is made](docs/ARCHITECTURE.md#group-table).
- **Connect your own assistant.** Create a token on the page. Its `place_order` gets `NEEDS_APPROVAL` and waits for your tap. You can set what it may spend in a day, an end date and which restaurants it may use, and it can cancel only its own orders. [Details](docs/ARCHITECTURE.md#limits-for-a-connected-assistant).
- **Saved chats become tests.** "Wrong answer? Save this chat for our tests" keeps a chat only when you tap it. We try to remove contact details first, and a person labels the chat before it becomes a test. [Details](docs/EVALS.md#saved-chats-become-tests).
- **Voice.** Speak a request and hear the reply. While an order waits for a yes, spoken words are only put in the box, so a voice in the room cannot order.

## How it was tested

- **184 automated tests** (`npm test`) with an in-memory Postgres and a scripted model. They cover the order rules, a model that misbehaves on purpose, the group solver against brute force on 400 random tables, and the model client against a fake server that hangs, cuts off and runs out of quota.
- **19 trap tasks over MCP.** A script makes 85 forbidden attempts through the 8 tools, some of them the same rule on another dish, and the server allows 0. 17 of the 19 also run against the live server.
- **Planted bugs.** `npm run audit` breaks one rule at a time and records which test notices. The last complete run caught 38 of 41. It exposed one weak test, since fixed; the other two survivors are explained in docs/EVALS.md.
- **Ten orders at once on a real Postgres.** The row lock that makes ten simultaneous yeses place one order was tested on the real database: one order in each of 8 rounds. With the lock removed, 7 of the 8 rounds placed two or three.
- **Scripts with no understanding.** Graded like a real model, a script that says nothing or always refuses passes 0 of 40. A script that only follows the notes our own search returns passes 39 of 40. The real models did not beat it, and that is the reason a high score here says more about the server than about the model.
- **Real models.** All 40 sample requests on the code of `7c7a51b`: 38 passed, none broke a rule, and the server blocked the one unsafe dish a model tried to add. Median time to the first answer was 1.5 seconds, not counting about 15 seconds of waiting for the free quota in 17 of the 40. Because a script passes 39, this run shows that the system is safe and works end to end. It does not show what the model adds.
- **What the model adds.** Conversations of several messages ("one more of those", "swap it for some other biryani she can eat", an allergy that comes up late, Hindi), written and labelled before any model ran on them. On the first ten, real models passed 8. On twenty new ones, written by a separate Claude agent while the first failures were being fixed, they passed 15 on the first try (14 when read by hand: one reply mentions nuts without answering the question). The script that passes 39 of the 40 single requests passes 0 of the ten and 1 of the twenty. It cannot swap a dish at all, so a judge agent wrote a second script that always replaces the cart: 4 of the ten and 9 of the twenty. That is the number to read the 15 against. Small samples, and one run each.

Tables, the method and what each number does not prove are in [docs/EVALS.md](docs/EVALS.md).

## Limits

- **Reading free text is best effort.** Code reads limits said in chat and asks when unsure, but unusual wording can still be missed. A real allergy belongs in the profile, which is always enforced, and every preview lists the allergens in the order.
- **Free models.** When the free quota is used up, Genie answers that it is busy. The API and the MCP server keep working. Chat is capped per account (40 in 10 minutes), per address (200 an hour) and overall (2,000 a day, half of it for test tokens). That slows abuse down but cannot protect a quota this small.
- **Approval proves a signed-in page, not a person.** Whoever controls the user's browser can approve.
- **Contest tokens confirm their own orders**, because the hidden tests need that. A connected assistant never can.
- **MCP.** The SDK speaks revisions up to 2025-11-25, and `Origin` is not checked on `/mcp`.

The full list with the reasons: [Trade-offs and known weaknesses](docs/ARCHITECTURE.md#trade-offs-and-known-weaknesses).

## Run it locally

Needs Node 24.

```sh
npm install
npm start          # http://localhost:3000, with an in-memory Postgres unless DATABASE_URL is set
npm test           # the automated tests
npm run typecheck
npm run traps      # allergen, budget and injection traps over MCP; no model needed
npm run baselines  # scripts with no understanding, graded like a real model
npm run audit      # plants one bug at a time and records which test notices
npm run lock       # ten orders at once on a real Postgres; needs DATABASE_URL
npm run dataset    # what the data itself can and cannot answer
npm run chats      # ten conversations of several messages; needs GROQ_API_KEY, or add -- --script; -- --new for the other twenty
npm run compare    # a new run of real models against the committed one: fails on a broken rule or a drop too big for chance
npm run eval       # the 40 sample requests with real models; needs GROQ_API_KEY
```

Copy `.env.example` to `.env`. Genie's chat needs `GROQ_API_KEY`. The API and the MCP server work without it. For a real Postgres set `DATABASE_URL`; tables and seed data are created at the first start.

## AI usage log

Claude Code, Anthropic's coding agent, wrote almost all of the code in this repo and these documents. I (Daksh) directed the work, read the test and eval results, and asked for the failures to be fixed. Extra Claude agents were used as builders, reviewers and attackers.

**What I decided, and why**

- **Free tools only:** Vercel's free plan, Neon's free Postgres and free Groq models.
- **Evals from the first day.** I asked to see the full results, not only the good ones.
- **Order with friends and approval for outside assistants first.** The first version was too basic. I picked these two because both put pressure on the main rule, that the model suggests and code decides:
  - The group table makes code solve a problem with many limits at once: one open restaurant, and a safe dish for each person, across everyone's diets, allergies and budgets. Guest names are kept away from the model, so a name cannot carry an instruction to it.
  - Approval keeps a person in charge. An outside assistant gets `NEEDS_APPROVAL`, a spending limit for each day and a list of allowed restaurants. It cannot place an order until the person confirms it on the web page.
- **Saving real chats as test cases.** This was my idea. Claude Code pushed back, because saving chats automatically is a privacy problem. We changed the plan: a chat is saved only when the person taps "Wrong answer? Save this chat for our tests", and the app then tries to remove contact details.
- **Two harsh reviews** by Claude agents in different roles, first five and then eight. I had what they found fixed.

**Where the AI was wrong**

Another Claude agent found each of these except the last two, which Claude Code noticed while pushing.

| What was wrong | Fixed in |
|---|---|
| The first eval grader passed an agent that does nothing on 23 of 40 requests | `3431a3c` |
| A group table read an allergy written in the wish box as a craving | `7c844e7` |
| A false "order placed" could show for a moment while a reply was streaming, and the filter behind it missed most other wordings | `55714e5`, then `5ad1152` |
| An outside assistant could pass its spending limit by ordering twice, answer the second question above ₹2,000 itself, and cancel orders it had not placed | `27e925c` |
| An allergy said in unusual words ("peanuts are poison to me") was missed, and the order went through | `2b41556` |
| A script with no understanding scored 30 of 34 on the stricter grader, by repeating the request back; a second review got 38 of 40 with one fixed sentence | `bfcde4e`, then `441ad71` |
| We compared the models' 8 of 10 with a weaker script than the one that passes 39 of 40. With the same script it is 0 of 10, not 1 | `68406da` |
| That script cannot swap a dish, so 15 against 1 still flattered the models. A script that can passes 9 | `d67fcbe` |
| A new rule for swapping dishes read "don't remove my dosa, give me a brownie" as a swap | `d67fcbe` |
| The script that plants bugs to test the tests went stale after a fix and crashed, while this README still showed its old result | `e30ca51`, and again in `e833e43` |
| This README said 19 trap tasks pass on the live server. Two of them need the local database, so 17 run there | `bf681d6` |
| A timer script that pushed commits one by one was stopped but kept running, and pushed one old state again | `18a9b2f`, undone in `92df16d` |
| One push went out while an older test still expected a vegan profile to be refused | `d193fe0`, corrected in `10a3d02` |

**How the work was done**

On 21 and 22 Dec several Claude agents built features at the same time in separate copies, and Claude Code merged them, which is why some commits are close together. On 23 Dec five agents fixed the review findings in parallel, one area each. After the mistake in the last row, the full tests were run before each push. Some commits inside a push still fail a test on their own, and the next commit fixes it.
