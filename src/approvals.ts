// An outside assistant can preview an order, but only a tap on our own page can place it.
import type { AssistantLimits, User } from './auth.ts';
import { REASK_ABOVE, UUID, type Commerce } from './commerce.ts';
import type { Db, Queryable } from './db.ts';
import { AppError, rupees } from './rules.ts';

const MAX_REQUESTS = 10; // in 10 minutes, so an assistant cannot wear the user down with requests

/** What this assistant's orders came to in the last 24 hours, cancelled ones left out. */
const spentToday = async (q: Queryable, tokenId: string) => (await q.query(
  `SELECT coalesce(sum(total), 0)::int AS n FROM orders WHERE token_id=$1 AND cancelled_at IS NULL AND placed_at > now() - interval '1 day'`, [tokenId])).rows[0].n as number;

/** The limits the person set when connecting this assistant. Checked before a request is made and again at Approve.
 * The amount is for a day, not for one order, so many small orders cannot add up past it. */
async function assertWithin(q: Queryable, tokenId: string, t: AssistantLimits & { name: string | null }, order: { total: number; restaurant_id: string | null; restaurant_name: string | null }) {
  if (new Date(t.expires_at) <= new Date()) throw new AppError('assistant_expired', `The user's permission for ${t.name} has ended. Nothing was ordered.`, 403);
  const spent = t.max_day === null ? 0 : await spentToday(q, tokenId);
  if (t.max_day !== null && spent + order.total > t.max_day)
    throw new AppError('over_assistant_limit', `${rupees(order.total)} more would bring ${t.name} to ${rupees(spent + order.total)} in 24 hours, above the ${rupees(t.max_day)} a day the user allows. Nothing was ordered.`, 403);
  if (t.restaurants && !t.restaurants.includes(order.restaurant_id!))
    throw new AppError('restaurant_not_allowed', `The user lets ${t.name} order only from restaurants they chose, and ${order.restaurant_name} is not one of them. Nothing was ordered.`, 403);
}

export function createApprovals(db: Db, shop: Commerce) {
  /** Every change below first locks the user's row, like carts and orders do, so taps and tool calls take turns. */
  const lock = async (q: Queryable, user: User) =>
    (await q.query('SELECT ask_first FROM users WHERE id=$1 FOR UPDATE', [user.id])).rows[0].ask_first as boolean;

  /** One request by its id, or the newest. `open` is false once its confirmation is used or expired.
   * Something that is not an id finds nothing here, and the shop then refuses it with a clear error. */
  const find = async (q: Queryable, user: User, id?: string, tokenId?: string) => (id !== undefined && !UUID.test(id) ? undefined : (await q.query(
    `SELECT a.id, a.status, a.reason, a.preview, a.order_id, a.confirmation_id, a.created_at, a.token_id, t.name AS assistant, c.step, c.expires_at,
       t.max_day, t.restaurants, t.expires_at AS token_expires_at, t.expires_at > now() AS token_live,
       a.status='WAITING' AND NOT c.used AND c.expires_at > now() AS open, extract(epoch FROM c.expires_at - now())::int AS seconds_left
     FROM approvals a JOIN confirmations c ON c.id = a.confirmation_id JOIN tokens t ON t.token_id = a.token_id
     WHERE a.user_id=$1 AND ($2::text IS NULL OR a.id::text=$2) AND ($3::text IS NULL OR a.token_id::text=$3) ORDER BY a.created_at DESC LIMIT 1`, [user.id, id?.toLowerCase() ?? null, tokenId ?? null])).rows[0]);

  /** Ends waiting requests and spends their confirmation ids, so nothing can order with them later. */
  const close = (q: Queryable, user: User, status: 'DECLINED' | 'FAILED', reason: string, id?: string) => q.query(
    `WITH closed AS (UPDATE approvals SET status=$2, reason=$3 WHERE user_id=$1 AND status='WAITING' AND ($4::text IS NULL OR id::text=$4) RETURNING confirmation_id)
     UPDATE confirmations SET used=true WHERE id IN (SELECT confirmation_id FROM closed)`, [user.id, status, reason, id ?? null]);

  function assertOpen(a: any) {
    if (a.status === 'DECLINED') throw new AppError('declined', 'The user declined this order. Nothing was ordered. Do not ask again unless the user wants to.', 409);
    if (a.status === 'FAILED') throw new AppError('approval_failed', `Nothing was ordered. ${a.reason}`, 409);
    if (!a.token_live) throw new AppError('assistant_expired', `Your permission for ${a.assistant} has ended, so this request was not ordered.`, 409);
    if (!a.open) throw new AppError('approval_expired', 'This request ran out of time, or another order was placed instead. This one was not ordered. Call preview_order to start again.', 409);
  }

  /** At a group table each guest typed their own name. An assistant's model reads seat numbers instead, as Genie's model does. */
  const seated = <T extends { items: object[] }>(order: T): T => ({ ...order, items: order.items.map((i: any, n) => (i.for ? { ...i, for: `Person ${n + 1}` } : i)) });

  /** What the assistant is told: the order, "still waiting", or an error that says why not. */
  async function answer(q: Queryable, user: User, a: any, page: string) {
    if (a.status === 'APPROVED') return seated(await shop.track(user, a.order_id, q));
    assertOpen(a);
    return {
      status: 'NEEDS_APPROVAL' as const, confirmation_id: a.id as string, total: a.preview.total as number,
      expires_at: new Date(a.expires_at).toISOString(), approve_at: page, fingerprint: a.preview.fingerprint as string | undefined,
      message: `Nothing is ordered yet. Ask the user to open ${page} and approve this order of ${rupees(a.preview.total)} there. ` +
        'You cannot approve it. Afterwards, call place_order again with this same confirmation_id to learn the result.',
    };
  }

  /** The shop as an assistant's token sees it: the same, except that placing may have to wait for a person. */
  const forAssistant = (page: string) => ({
    ...shop,
    place: (user: User, anyCase: string) => db.tx(async (q) => {
      const id = anyCase.toLowerCase();
      const askFirst = await lock(q, user);
      const known = await find(q, user, id, user.token!.id); // before the setting: a request that waits or was declined stays so
      if (known) return answer(q, user, known, page);
      const preview = await shop.checkConfirmation(q, user, id);
      await assertWithin(q, user.token!.id, user.token!, preview); // before a person is even asked, and also when they turned asking off
      // "Don't ask me first" covers plain orders only. An order that must be asked about twice always waits for the person,
      // so an assistant never answers the second question itself. The ₹2,000 line counts this assistant's whole day,
      // or five orders of ₹1,900 would pass without a single question.
      const dayTotal = await spentToday(q, user.token!.id) + preview.total;
      if (!askFirst && !preview.will_ask_twice_because.length && dayTotal <= REASK_ABOVE) return shop.placeIn(q, user, id);

      const { rows } = await q.query(`SELECT count(*)::int AS n FROM approvals WHERE user_id=$1 AND created_at > now() - interval '10 minutes'`, [user.id]);
      if (rows[0].n >= MAX_REQUESTS) throw new AppError('slow_down', 'Too many approval requests. Nothing was ordered. Wait a few minutes.', 429);
      await close(q, user, 'FAILED', 'A newer request replaced it.'); // one cart, so one open request
      await q.query('UPDATE confirmations SET step=1 WHERE id=$1', [id]); // no person has answered on our page yet
      await q.query('INSERT INTO approvals (id, user_id, token_id, confirmation_id, preview) VALUES ($1,$2,$3,$1,$4::text::jsonb)',
        [id, user.id, user.token!.id, JSON.stringify(preview)]);
      return answer(q, user, await find(q, user, id), page);
    }),
    /** An assistant may cancel only an order it placed itself. Orders the person made stay theirs to cancel. */
    cancel: async (user: User, orderId: string) => {
      const order = await shop.track(user, orderId);
      const { rows } = await db.query('SELECT token_id FROM orders WHERE id=$1', [order.order_id]);
      if (rows[0].token_id !== user.token!.id)
        throw new AppError('not_your_order', `${user.token!.name} did not place this order, so it cannot cancel it. The user can cancel it by asking Genie on Twiggy.`, 403);
      return seated(await shop.cancel(user, orderId));
    },
    /** Takes an order id or the confirmation id. Without one, a request newer than the last order is the answer.
     *  Only this assistant's own requests: what another assistant asked for is not its business. */
    track: async (user: User, id?: string) => {
      const a = await find(db, user, id, user.token!.id);
      const newer = a && !id && (await shop.orders(user)).every((o) => new Date(o.placed_at) < new Date(a.created_at));
      return a && (id || newer) ? answer(db, user, a, page) : seated(await shop.track(user, id));
    },
  });

  /** What the page shows. The assistant's name was typed by the user, so an assistant cannot pretend to be another one. */
  async function waiting(user: User, q: Queryable = db) {
    const a = await find(q, user);
    return a?.open && a.token_live ? {
      ...a.preview, id: a.id as string, assistant: a.assistant as string, step: a.step as number, seconds_left: a.seconds_left as number,
      limits: { max_day: a.max_day as number | null, restaurants: a.restaurants as string[] | null, expires_at: new Date(a.token_expires_at).toISOString() },
    } : null;
  }

  /** `step` says which of the two questions the person answered, so a double tap cannot answer both. */
  async function approve(user: User, id: string, step: number) {
    try {
      return await db.tx(async (q) => {
        await lock(q, user);
        const a = await find(q, user, id) ?? notFound();
        if (a.status === 'APPROVED') return { waiting: null, order: await shop.track(user, a.order_id, q) };
        assertOpen(a);
        if (a.step !== step) return { waiting: await waiting(user, q), order: null };
        await assertWithin(q, a.token_id, { name: a.assistant, max_day: a.max_day, restaurants: a.restaurants, expires_at: a.token_expires_at }, a.preview);
        const result = await shop.placeIn(q, user, a.confirmation_id, a.token_id); // every rule is checked again here
        if (result.status === 'NEEDS_SECOND_CONFIRMATION') {
          await q.query('UPDATE approvals SET confirmation_id=$2 WHERE id=$1', [a.id, result.confirmation_id]);
          return { waiting: await waiting(user, q), order: null };
        }
        await q.query(`UPDATE approvals SET status='APPROVED', order_id=$2 WHERE id=$1`, [a.id, result.order_id]);
        return { waiting: null, order: result };
      });
    } catch (e) {
      if (!(e instanceof AppError) || e.code === 'approval_expired') throw e;
      await close(db, user, 'FAILED', e.message, id); // the assistant learns the reason too
      throw new AppError(e.code, e.message.replace(/ Call preview_order.*/, ' Ask your assistant to start again.'), e.status);
    }
  }

  const decline = (user: User, id: string) => db.tx(async (q) => {
    await lock(q, user);
    const a = await find(q, user, id) ?? notFound();
    if (a.status === 'APPROVED') throw new AppError('too_late', 'This order was already approved.', 409);
    await close(q, user, 'DECLINED', 'The user declined it.', id);
  });

  return { forAssistant, waiting, approve, decline };
}

function notFound(): never { throw new AppError('not_found', 'No such request.', 404); }
