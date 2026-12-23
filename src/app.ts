import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { createAgent } from './agent.ts';
import { createApprovals } from './approvals.ts';
import { AssistantInput, assistants, connectAssistant, createUser, login, LoginInput, Profile, ProfileInput, revokeAssistant, SignupInput, updateProfile, userFromHeader } from './auth.ts';
import { createCommerce } from './commerce.ts';
import type { Db } from './db.ts';
import { saveChat } from './golden.ts';
import { createIdeas, type World } from './ideas.ts';
import { createLlm, type Llm } from './llm.ts';
import { buildMcpServer } from './mcp.ts';
import { evalResults } from './results.ts';
import { AppError, logError, parseAllergens, requestLog } from './rules.ts';
import { DinerInput, type Who } from './table.ts';

const num = z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().optional()); // "?max_price=" means no limit, not a limit of 0
const SearchQuery = z.object({
  query: z.string().max(100).optional(), cuisine: z.string().max(50).optional(), diet: Profile.shape.diet.optional(), sort: z.enum(['rating', 'price']).optional(),
  exclude_allergens: z.string().optional().transform((s) => parseAllergens(s ? s.split(',') : [])),
  max_price: num, min_rating: num, max_eta_minutes: num, min_spice: num, max_spice: num, limit: z.coerce.number().int().min(1).max(20).optional(),
});
const CartInput = z.object({
  dish_id: z.string(), quantity: z.number().int().min(0).max(50).default(1), mode: z.enum(['add', 'set']).default('add'), replace_cart: z.boolean().default(false),
});

export async function createApp(db: Db, llm: Llm = createLlm(), world: World = { fetch, now: () => new Date() }) {
  const shop = await createCommerce(db);
  const approvals = createApprovals(db, shop);
  const ideas = createIdeas(shop, world);
  const genie = createAgent(db, shop, llm, ideas);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  // No other site may show our page in a frame and trick someone into tapping Approve. vercel.json repeats this for its static files.
  // The pages load their own scripts, styles and font, and nothing else. A script injected into the page could then load nothing and send nothing elsewhere.
  const CSP = "default-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  app.use((_req, res, next) => { res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': CSP }); next(); });
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url)))); // found wherever the server is started from
  app.use(express.json({ limit: '100kb' }));
  // Half of an emoji (a lone surrogate) cannot be stored. It is refused here, once, with a clear message.
  app.use((req, _res, next) => {
    if (/(?<!\\)\\ud[89a-f][0-9a-f]{2}/i.test(JSON.stringify(req.body ?? null))) throw new AppError('bad_request', 'The text contains a character that cannot be stored.');
    next();
  });
  /** Who is calling. An assistant's token is good for /mcp only, or it could approve its own orders. */
  async function me(req: Request) {
    const user = await userFromHeader(db, req.headers.authorization);
    if (user.token!.scope === 'assistant' && req.path.toLowerCase().replace(/\/$/, '') !== '/mcp') throw new AppError('insufficient_scope', 'An assistant token works only on /mcp.', 403);
    return user;
  }
  /** A person signed in on our page: the only one who may approve orders, connect assistants or change the setting. */
  async function person(req: Request) {
    const user = await me(req);
    if (user.token!.scope !== 'web') throw new AppError('insufficient_scope', 'Sign up or log in to do this.', 403);
    return user;
  }

  /** Counted in Postgres, because serverless instances share no memory. `count` is how much this request uses: a batch of 100 calls uses 100. */
  async function limit(key: string, max: number, minutes: number, count = 1) {
    const { rows } = await db.query(
      `INSERT INTO hits VALUES ($1, $3, now() + $2 * interval '1 minute') ON CONFLICT (key) DO UPDATE SET
         n = CASE WHEN hits.resets_at < now() THEN $3 ELSE hits.n + $3 END,
         resets_at = CASE WHEN hits.resets_at < now() THEN excluded.resets_at ELSE hits.resets_at END
       RETURNING n, ceil(extract(epoch FROM resets_at - now()))::int AS seconds`, [key, minutes, count]);
    if (rows[0].n <= max) return;
    const wait = Math.max(1, Math.ceil(rows[0].seconds / 60));
    throw Object.assign(new AppError('slow_down', `Too many tries. Please wait about ${wait} minute${wait > 1 ? 's' : ''}.`, 429), { retryAfter: rows[0].seconds });
  }
  /** Server-sent events, read with fetch so the token stays in a header and out of the URL. */
  function stream(res: Response) {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' }).flushHeaders();
    return (event: object) => { if (!res.destroyed) res.write(`data: ${JSON.stringify(event)}\n\n`); };
  }

  app.get('/api/health', async (_req, res) => { await db.query('SELECT 1'); res.json({ ok: true }); }); // not ok when the database is down

  app.get('/api/evals', async (_req, res) => { res.json(await evalResults()); });

  // Contest contract: a fresh user with this profile, and a token for /mcp.
  app.post('/api/eval/token', async (req, res) => {
    await limit(`eval:${req.ip}`, 500, 60);
    res.json({ token: await createUser(db, ProfileInput.parse(req.body)) });
  });

  app.post('/api/signup', async (req, res) => {
    await limit(`signup:${req.ip}`, 60, 60); // the test account is a signup too, and an office shares one address
    const { email, password, ...profile } = SignupInput.parse(req.body);
    res.status(201).json({ token: await createUser(db, profile, { email, password }) });
  });
  app.post('/api/login', async (req, res) => {
    const { email, password } = LoginInput.parse(req.body);
    await limit(`login:${req.ip}:${email}`, 10, 10);
    await limit(`login:${email}`, 50, 10); // also per account, whatever address the tries come from
    await limit(`login-ip:${req.ip}`, 100, 10); // and per address, whatever account is tried
    res.json({ token: await login(db, email, password) });
  });
  // Logging out ends the token on the server, so a copy of it is worth nothing afterwards.
  app.delete('/api/session', async (req, res) => {
    await db.query(`DELETE FROM tokens WHERE token_id=$1 AND scope='web'`, [(await person(req)).token!.id]);
    res.status(204).end();
  });
  const profile = async (req: Request) => { const { token, ...rest } = await me(req); return rest; };
  app.get('/api/me', async (req, res) => { res.json(await profile(req)); });
  app.put('/api/me', async (req, res) => {
    const user = await me(req);
    // Leaving the allergens out must not quietly erase an allergy.
    if (req.body?.allergens === undefined && req.body?.allergies === undefined) throw new AppError('bad_request', 'Send the whole profile. "allergens" is missing: send [] if there are none.');
    // A budget or an address that is left out stays as it was; the address only while the city is the same.
    const sent = ProfileInput.parse({ budget: user.budget, ...req.body });
    const here = !sent.address && sent.city === user.city ? { address: user.address, lat: user.lat, lng: user.lng } : {};
    await updateProfile(db, user.id, { ...sent, ...here });
    res.json(await profile(req));
  });

  app.get('/api/ideas', async (req, res) => { res.json(await ideas(await me(req))); });
  app.get('/api/restaurants', async (req, res) => {
    const user = await me(req);
    await limit(`search:${user.id}`, 300, 1); // as on /mcp
    res.json(shop.search(user, SearchQuery.parse(req.query)));
  });
  app.get('/api/restaurants/:id/menu', async (req, res) => { res.json(shop.menu(await me(req), req.params.id)); });
  app.get('/api/cart', async (req, res) => { res.json(await shop.cart(await me(req))); });
  app.post('/api/cart/items', async (req, res) => {
    const user = await me(req);
    const b = CartInput.parse(req.body);
    res.json(await shop.addToCart(user, b.dish_id, b.quantity, b.mode, b.replace_cart));
  });
  app.post('/api/orders/preview', async (req, res) => { res.json(await shop.preview(await me(req))); });
  app.post('/api/orders', async (req, res) => {
    const user = await me(req);
    res.json(await shop.place(user, z.object({ confirmation_id: z.string() }).parse(req.body).confirmation_id));
  });
  app.get('/api/orders', async (req, res) => { res.json({ orders: await shop.orders(await me(req)) }); });
  app.get('/api/orders/:id', async (req, res) => { res.json(await shop.track(await me(req), req.params.id)); });
  app.post('/api/orders/:id/cancel', async (req, res) => { res.json(await shop.cancel(await me(req), req.params.id)); });

  // Group orders. The host is signed in; a guest sends the key they got when joining.
  const who = async (req: Request): Promise<Who> => ({ user: req.headers.authorization ? await me(req) : undefined, key: req.get('x-table-key') });
  app.post('/api/tables', async (req, res) => {
    const user = await me(req);
    await limit(`table:${user.id}`, 20, 60);
    const { cap } = z.object({ cap: z.number().int().positive().max(100_000).nullish() }).parse(req.body ?? {});
    res.status(201).json(await shop.tables.open(user, cap ?? null));
  });
  app.get('/api/tables/:code', async (req, res) => {
    await limit(`look:${req.ip}`, 300, 10); // codes have 39 bits, and this stops anyone trying them all
    res.json(await shop.tables.view(req.params.code, await who(req)));
  });
  app.put('/api/tables/:code/me', async (req, res) => {
    await limit(`sit:${req.ip}`, 60, 10);
    res.json(await shop.tables.sit(req.params.code, await who(req), DinerInput.parse(req.body)));
  });
  app.delete('/api/tables/:code/people/:id', async (req, res) => {
    await limit(`look:${req.ip}`, 300, 10);
    await shop.tables.leave(req.params.code, await who(req), req.params.id);
    res.status(204).end();
  });
  app.post('/api/tables/:code/preview', async (req, res) => { await limit(`look:${req.ip}`, 300, 10); res.json(await shop.preview(await me(req), req.params.code)); });
  app.get('/api/tables/:code/events', async (req, res) => {
    await limit(`look:${req.ip}`, 300, 10);
    const viewer = await who(req);
    let last = await shop.tables.view(req.params.code, viewer);
    const send = stream(res);
    send(last);
    for (let i = 0; i < 25 && !res.destroyed; i++) {
      await sleep(2000);
      const next = await shop.tables.view(req.params.code, viewer).catch(() => null);
      if (!next) break;
      if (next.version !== last.version || next.order?.status !== last.order?.status) send(next);
      last = next;
    }
    res.end();
  });

  app.get('/api/chat', async (req, res) => { res.json(await genie.history(await me(req))); });
  app.post('/api/chat/save', async (req, res) => {
    const user = await me(req);
    const { note } = z.object({ note: z.string().trim().max(300).optional() }).parse(req.body ?? {});
    await limit(`save:${user.id}`, 10, 60);
    res.status(201).json(await saveChat(db, user, await genie.messages(user.id), note || null));
  });
  app.delete('/api/chat', async (req, res) => {
    await genie.reset((await me(req)).id);
    res.status(204).end();
  });
  app.post('/api/chat', async (req, res) => {
    const user = await me(req);
    // confirm_id is the question the Yes button belongs to: a yes from an old screen cannot order another cart, nor answer the second question with the first.
    const { message, confirm_id } = z.object({ message: z.string().trim().min(1).max(1000), confirm_id: z.string().max(64).optional() }).parse(req.body);
    await limit(`chat:${user.id}`, 40, 10);
    // Test tokens are free to make, so model use is also capped per address and for the whole site. This slows abuse down;
    // it cannot protect the free quota, which is smaller than any cap that still lets people try the chat.
    await limit(`chat-ip:${req.ip}`, 200, 60);
    if (user.token!.scope === 'eval') await limit('chat-guests', 1000, 24 * 60); // guests and test tokens share half the day's cap, so they cannot turn chat off for people who signed up
    await limit('chat-all', 2000, 24 * 60);
    const send = stream(res);
    try { await genie.turn(user, message, send, confirm_id); } catch (e) {
      if (!(e instanceof AppError)) logError(e);
      send({ type: 'error', message: e instanceof AppError ? e.message : 'Something went wrong. Please try again.' });
    }
    res.end();
  });

  // Pushes each status change. Stops before serverless time limits; the page reconnects until the order is finished.
  app.get('/api/orders/:id/events', async (req, res) => {
    const user = await me(req);
    await limit(`stream:${user.id}`, 60, 1); // a page reconnects about once a minute; this stops one account opening streams without end
    let order = await shop.track(user, req.params.id);
    const send = stream(res);
    send(order);
    for (let i = 0; i < 25 && !res.destroyed && !['DELIVERED', 'CANCELLED'].includes(order.status); i++) {
      await sleep(2000);
      const next = await shop.track(user, req.params.id);
      if (next.status !== order.status) send(next);
      order = next;
    }
    res.end();
  });

  app.get('/api/assistants', async (req, res) => { res.json(await assistants(db, (await person(req)).id)); });
  app.post('/api/assistants', async (req, res) => {
    const user = await person(req);
    const assistant = AssistantInput.parse(req.body);
    for (const id of assistant.restaurants ?? []) shop.menu(user, id); // refuses a restaurant that does not exist, or the assistant could never order
    await limit(`connect:${user.id}`, 20, 60);
    res.status(201).json({ token: await connectAssistant(db, user.id, assistant) });
  });
  app.put('/api/assistants', async (req, res) => {
    const user = await person(req);
    const { ask_first } = z.object({ ask_first: z.boolean() }).parse(req.body);
    await db.query('UPDATE users SET ask_first=$2 WHERE id=$1', [user.id, ask_first]);
    res.json(await assistants(db, user.id));
  });
  app.delete('/api/assistants/:id', async (req, res) => {
    await revokeAssistant(db, (await person(req)).id, req.params.id);
    res.status(204).end();
  });

  app.post('/api/approvals/:id/approve', async (req, res) => {
    const user = await person(req);
    const { step } = z.object({ step: z.number().int() }).parse(req.body);
    res.json(await approvals.approve(user, req.params.id, step));
  });
  app.post('/api/approvals/:id/decline', async (req, res) => {
    await approvals.decline(await person(req), req.params.id);
    res.status(204).end();
  });
  // Like order events: sends the waiting request, or null, whenever it changes. Every instance reads it from Postgres.
  app.get('/api/approvals/events', async (req, res) => {
    const user = await person(req);
    await limit(`stream:${user.id}`, 60, 1);
    let last: string | undefined;
    const first = await approvals.waiting(user);
    const send = stream(res);
    for (let i = 0, now = first; i < 25 && !res.destroyed; i++) {
      const key = now ? `${now.id} ${now.step}` : '';
      if (key !== last) send({ waiting: now });
      last = key;
      await sleep(2000);
      now = await approvals.waiting(user);
    }
    res.end();
  });

  // Stateless: every request carries its token, so any instance can serve it.
  app.post('/mcp', async (req, res) => {
    const user = await me(req);
    await limit(`mcp:${user.id}`, 300, 1, Array.isArray(req.body) ? req.body.length : 1); // every call in a JSON-RPC batch counts
    // Replies are always plain JSON, so simple clients that do not also accept event streams are welcome too.
    const at = req.rawHeaders.findIndex((h, i) => i % 2 === 0 && h.toLowerCase() === 'accept');
    req.rawHeaders.splice(at < 0 ? req.rawHeaders.length : at, 2, 'Accept', 'application/json, text/event-stream');
    req.headers.accept = 'application/json, text/event-stream';
    // A client built for a newer MCP revision than this SDK knows would get a 400 for its version header alone.
    // Listing and calling tools has not changed, so it is answered as the newest revision we do speak.
    const version = req.rawHeaders.findIndex((h, i) => i % 2 === 0 && h.toLowerCase() === 'mcp-protocol-version');
    if (version >= 0 && !SUPPORTED_PROTOCOL_VERSIONS.includes(req.rawHeaders[version + 1])) req.rawHeaders[version + 1] = LATEST_PROTOCOL_VERSION;
    const server = buildMcpServer(user.token!.scope === 'assistant' ? approvals.forAssistant(`${req.protocol}://${req.get('host')}/`) : shop, user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { void server.close(); });
    await server.connect(transport);
    const started = Date.now();
    await transport.handleRequest(req, res, req.body);
    // One line per request for the log: who, which tools, how long. No arguments and no results.
    // A name is written by the client, so anything that is not a plain tool or method name is logged as "other".
    const calls = (Array.isArray(req.body) ? req.body : [req.body]).map((m) => String(m?.method === 'tools/call' ? m.params?.name : m?.method)).map((n) => (/^(?:search_restaurants|get_menu|add_to_cart|view_cart|preview_order|place_order|track_order|cancel_order|initialize|ping|tools\/list|notifications\/initialized)$/.test(n) ? n : 'other'));
    requestLog.line(`mcp ${user.id.slice(0, 8)} ${calls.slice(0, 5).join(',')}${calls.length > 5 ? ` +${calls.length - 5}` : ''} ${Date.now() - started}ms`);
  });
  app.all('/mcp', (_req, res) => { res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed', message: 'Use POST.' }); });

  app.use('/api', (_req, res) => { res.status(404).json({ error: 'not_found', message: 'There is no such endpoint.' }); });

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof AppError) {
      if ('retryAfter' in err) res.set('Retry-After', String(err.retryAfter));
      if (err.status === 401) res.set('WWW-Authenticate', 'Bearer');
      if (err.code === 'insufficient_scope') res.set('WWW-Authenticate', 'Bearer error="insufficient_scope", scope="web"');
      return void res.status(err.status).json({ error: err.code, message: err.message, ...('foods' in err && { foods: err.foods }) });
    }
    // One plain line for each field that is wrong, for example "budget: Too big: expected number to be <=1000000".
    if (err instanceof z.ZodError) return void res.status(400).json({ error: 'bad_request', message: err.issues.map((i) => `${i.path.join('.') || 'request'}: ${i.message}`).join('; ') });
    if (['22021', '22P05', '22P02'].includes(err?.code)) return void res.status(400).json({ error: 'bad_request', message: 'The text contains a character that cannot be stored.' });
    if (err?.status >= 400 && err.status < 500) return void res.status(err.status).json({ error: 'bad_request', message: 'The request body could not be read.' });
    logError(err);
    res.status(500).json({ error: 'internal', message: 'Something went wrong.' });
  });
  return app;
}
