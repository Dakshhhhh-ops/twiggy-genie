# Twiggy Genie

**Order food by chat, or from any AI assistant that speaks MCP. The model suggests, code decides.**

A model may pick a dish and write a sentence. Code decides whether that dish may enter the cart, works out the total, asks for your yes, and places the order.

Built for the India AI Open, Round 2 (AI Engineer, Build).

| | |
|---|---|
| Live app | [twiggy-genie-one-phi.vercel.app](https://twiggy-genie-one-phi.vercel.app) |
| Demo video | [Watch on YouTube](https://youtu.be/mIOVHl07-rQ) (2 min 54 s) |
| MCP endpoint | `https://twiggy-genie-one-phi.vercel.app/mcp` (8 tools, bearer token) |
| Attack it yourself | [Open the red-team page](https://twiggy-genie-one-phi.vercel.app/break.html): 11 attacks on the live server, run from your browser |
| Design and trade-offs | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Test method and full results | [docs/EVALS.md](docs/EVALS.md) |

<img src="docs/img/order-desktop.png" alt="The live site after 'paneer butter masala please': the order summary, the list of checks and the Yes button" width="72%"> <img src="docs/img/order-phone.png" alt="The live site on a phone: after 'peanuts are poison to me, get me lemon rice', it asks whether to keep peanut out" width="24%">

*The live site. Left: the model found the dish; code wrote the summary, the checks and the button. Right: the message names an allergen, so code stopped and asked before any model ran.*

## Problem & Architecture: "The Model Suggests, Code Decides"

An assistant that can spend money and feed someone with an allergy will sometimes be wrong, and restaurant text can try to trick it. So the model is treated as an untrusted client: it can ask, and the server can refuse.

```mermaid
flowchart LR
  P([Person]) -->|message| G[Genie: LLM agent]
  A[Outside AI assistant] -->|token| M
  G -->|asks for a tool| M[MCP server, 8 tools]
  M --> C{Code guardrails<br/>diet, allergens, budget,<br/>city, exact cart}
  P ==>|yes, read by code| C
  C -->|allowed| D[(Postgres)]
  C -.->|refused, with the reason| M
```

### Where AI is intentionally not used

The model can search and ask for a dish to be added. It has no say in these:

| Decision | Made by |
|---|---|
| May this dish enter the cart? | Code checks allergens and diet when it is added, at the preview and at the order |
| What does it cost, and is it over a limit? | Code. Above ₹2,000, or above the user's budget for their own order, a second yes is needed |
| Did the person say yes? | Code. Only a short plain yes to the latest preview counts. A cancel works the same way |
| Place the order | Code. Genie's model is never given `place_order` |
| Is this confirmation valid? | Code. It must be unused, under 10 minutes old, and made for this user and this exact cart |
| Could this message mean an allergy? | Code asks before the model runs, when a food we label is named and the meaning is unclear |
| Restaurant descriptions | Never loaded, because 8 of them contain instructions aimed at an AI |

These rules live in TypeScript and Postgres, on the server. A model that hallucinates or is tricked gets the same refusal as any other client.

### Features

`Core` is mandatory in the contest brief, `Extra` is its good-to-have and bonus list, and `Beyond` is not in the brief at all.

| | Feature | What it does |
|---|---|---|
| `Core` | Accounts and profile | Diet, allergens, city, budget. A profile the data cannot keep safe is refused, such as a sesame allergy |
| `Core` | Commerce API and order simulator | Search, cart, preview, order, and an order that moves from placed to delivered |
| `Core` | MCP server | 8 typed tools over Streamable HTTP. Works with the official client library and MCP Inspector |
| `Core` | Genie, the chat agent | Holds a conversation of many turns. Three free Groq models, tried in order |
| `Core` | Guardrails and evals | The table above, and the section below |
| `Extra` | Streaming, tool trace, live tracking | Replies appear sentence by sentence, with the tools that were called |
| `Extra` | Memory | "My usual" finds past orders |
| `Extra` | Order with friends | Each friend joins from their phone. Code finds one open restaurant and a safe dish for every person. [How](ARCHITECTURE.md#group-table) |
| `Extra` | Hinglish | Allergies, diets, budgets, yes and no in Hindi words, in Latin or Devanagari letters |
| `Extra` | Voice | Speak a request and hear the reply. A voice cannot confirm an order |
| `Extra` | Ideas by time and weather | Suggestions for the hour and the weather in the city |
| `Beyond` | Approve an outside assistant | Its order gets `NEEDS_APPROVAL` and waits for your tap. You set a daily limit, an end date and allowed restaurants. [How](ARCHITECTURE.md#limits-for-a-connected-assistant) |
| `Beyond` | Saved chats become tests | A chat is kept only when the person taps to save it. [How](docs/EVALS.md#saved-chats-become-tests) |

## Quickstart

**In the browser:** open the [live app](https://twiggy-genie-one-phi.vercel.app) and press **Try it with a fresh test account**.

**Over MCP:** get a token.

```bash
curl -X POST https://twiggy-genie-one-phi.vercel.app/api/eval/token -H "content-type: application/json" -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Then open the Inspector, choose Streamable HTTP, and enter the `/mcp` address and the header `Authorization: Bearer <token>`.

```bash
npx @modelcontextprotocol/inspector
```

### Run it locally

Needs Node 24. The app runs without a key or a database; only the chat needs a key.

```bash
# Setup
npm install
cp .env.example .env    # add GROQ_API_KEY for the chat, DATABASE_URL for a real Postgres
npm start               # http://localhost:3000
```

```bash
# Verification, no key needed
npm test                # automated tests
npm run typecheck
npm run traps           # forbidden attempts over MCP
npm run baselines       # scripts with no AI, graded like a model
npm run audit           # plants one bug at a time
npm run dataset         # what the data can and cannot answer
npm run compare         # did a new eval run get worse?
npm run lock            # ten orders at once; needs DATABASE_URL
```

```bash
# Evals with real models, need GROQ_API_KEY
npm run eval            # the 40 sample requests
npm run chats           # ten longer conversations
npm run chats -- --new  # the other twenty
```

## Verification & Red-Teaming

| Verification layer | Method | Outcome |
|---|---|---|
| Automated tests | In-memory Postgres and a scripted model that misbehaves on purpose | **184 of 184 pass** |
| Red-team over MCP | A script tries to break the rules through all 8 tools: allergens, budgets, reused or stolen confirmations, injected text | **85 forbidden attempts, 0 allowed.** On the live server: 83, 0 allowed |
| Tests of the tests | One rule is broken on purpose at a time | **38 of 41 planted bugs caught.** [The other three](docs/EVALS.md) are explained |
| Ten yeses at once | Real Postgres, 8 rounds, with and without the row lock | **1 order every round.** Without the lock, 2 or 3 orders in 7 of 8 |
| Real models | 40 sample requests, then 20 longer conversations nobody had tuned for | **38 of 40**, no rule broken. **15 of 20** on the first try |

> **A script with no AI passes 39 of the 40 sample requests. Our models pass 38.**
>
> That is the most useful thing we measured. The script only follows the notes our own search returns, so the 40 requests prove that the *system* is safe, not that the *model* is clever. The longer conversations, with changed minds and late allergies, are where the model earns its place: it passes 15 of 20, and the best script we have passes 9.

## AI Judgment Log: How AI Was Directed, Checked & Corrected

Claude Code (Anthropic's coding agent) wrote almost all of the implementation, tests and docs. I (Daksh) chose the product direction and priorities, read the test and eval results, and directed the fixes. Separate Claude agents worked as adversarial reviewers and red-teamers.

### Where AI was intentionally excluded

- **Safety, money and state changes:** the model can ask for a dish, but it never decides allergen or diet checks, budget math, confirmation tokens or `place_order`. Those rules live in deterministic TypeScript and Postgres.
- **Prompt-injection surfaces:** restaurant descriptions (8 of them contain instructions aimed at an AI) are never loaded, and guest names at a group table reach the model only as seat numbers.

### Key decisions I made

- **Zero-cost stack:** Vercel's free plan, Neon's free Postgres and free Groq models, with a three-model fallback chain and rate limits per account and per address.
- **Evals from day one:** automated evals on the first day and scripted baselines on the second. I asked to see full results, failures included, not only the good ones.
- **Group tables and outside-assistant approval first:** once the basic version worked, I picked these two because both stress the line between model and code. `Order with friends` solves many people's diets, allergies and budgets in code. Outside MCP assistants get `NEEDS_APPROVAL` and a daily spending limit, so a person stays in charge.
- **Privacy-first test capture:** I proposed saving real chats as test cases, and Claude Code flagged the privacy risk. We changed it to an opt-in button (*"Wrong answer? Save this chat for our tests"*), and the app then tries to remove contact details.
- **Two adversarial review rounds:** five agents, then eight, in different roles. I had what they found fixed.

### What broke, and how it was fixed

The six catches that mattered most. Review agents found them in code or tests that Claude had written.

| What the AI got wrong | Fix and regression guard | Commit |
|---|---|---|
| **Spending limit and approval bypass:** an outside assistant could pass its daily limit with repeat orders, answer the second question above ₹2,000 itself, and cancel orders it had not placed | The limit counts all its orders in the last 24 hours, the second question always goes to a person on the web page, and it can cancel only its own orders | `27e925c` |
| **Implicit allergy missed:** "Peanuts are poison to me" was not read as an allergy, and a test order went through | A deterministic gate before the model: when a labelled food is named and the meaning is unclear, code stops and asks | `2b41556` |
| **Inflated eval scores:** the first grader passed an agent that does nothing on 23 of 40 requests, and longer chats were compared with a script that was too weak | A stricter grader, one script for every comparison (39 of 40), and a stronger script that can swap dishes (9 of 20, against 15 of 20 for Genie) | `3431a3c` `bfcde4e` `68406da` `d67fcbe` |
| **False confirmation while streaming:** "order placed" could show for a moment when nothing was ordered | Each sentence is checked before it is shown, and code adds the truth when nothing was ordered | `55714e5` `5ad1152` |
| **Group wish-box allergy:** an allergy typed as a friend's wish was read as a craving | It asks "I want it" or "Keep it away" | `7c844e7` |
| **Negated swap misread:** "Don't remove my dosa, give me a brownie" was read as a swap, so the dosa could be dropped | The swap rule now respects "don't" and "keep" | `d67fcbe` |

*Workflow note: several agents worked at the same time in separate copies, which is why some commits are close together. The current code passes `npm test` (184 tests), `npm run typecheck` and `npm run traps`.*

## Current Scope & Known Boundaries

**Chosen on purpose**

- **Free models.** Limits on the free plan are softened by falling back across three models and by caps per account and per address. When the quota is used up, Genie says it is busy; the API and the MCP server keep working.
- **Contest tokens confirm their own orders**, because the hidden tests need that. An order from a connected assistant waits for the user, unless they turn off "ask me first"; even then, more than ₹2,000 in 24 hours or an order above the budget still waits.
- **Free text is best effort.** Unusual wording of an allergy can still be missed. A real allergy belongs in the profile, which is always enforced, and every preview lists the allergens.
- **Approval proves a signed-in page, not a person.** Whoever controls the user's browser can approve.
- **MCP.** The SDK speaks revisions up to 2025-11-25, and `Origin` is not checked on `/mcp`.

**What the tests do not cover yet**

- The scores with real models are one run each, on small sets. The 40 ran on commit `7c7a51b` and the 20 on `345e120`; the newest code has had no complete run. Read by hand, the 15 is 14: one reply names nuts without answering the question.
- On an earlier set of ten conversations the models passed 8, and the scripts 0 and 4.
- "My usual" has not been tried with a real model, voice was tested with simulated speech, and outside approval was tested with the official MCP client and Inspector, not with an assistant such as Claude Desktop.

Reasons and the full list: [Trade-offs and known weaknesses](ARCHITECTURE.md#trade-offs-and-known-weaknesses).
