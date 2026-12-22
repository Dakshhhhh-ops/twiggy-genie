import { checkList, el, events } from './lib.js';

const $ = (id) => document.getElementById(id);
const STAGES = { PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Being prepared', OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };
const code = location.hash.slice(1).toUpperCase(); // after the #, so it is never sent to a server in the address
const token = localStorage.getItem('token');
let key = localStorage.getItem(`table-${code}`);
let shown = null; // the latest view of the table
let asking = null; // the confirmation the host is looking at
let editing = false;

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, { method, body: body && JSON.stringify(body), headers: {
    ...(body && { 'content-type': 'application/json' }), ...(token && !key && { authorization: `Bearer ${token}` }), ...(key && { 'x-table-key': key }) } });
  if (res.ok) return res;
  if (res.status === 401 && token && !key) { localStorage.removeItem('token'); location.reload(); } // an old login must not stop someone joining as a guest
  const data = await res.json().catch(() => ({}));
  throw Object.assign(new Error(data.message ?? 'Twiggy could not be reached. Please try again.'), data);
}
const url = `/api/tables/${encodeURIComponent(code)}`;
const people = (n) => (n === 1 ? '1 person' : `${n} people`);
const list = (names) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

function show(t) {
  const changed = !shown || t.version !== shown.version;
  shown = t;
  $('share').hidden = !!t.order;
  if (changed) asking = null; // someone changed something, so the old question no longer counts
  if (!editing && changed) fillSeat(t);
  $('seat').hidden = !!t.order || !!t.closed;
  const plan = t.plan, order = t.order;
  const rows = (order?.items ?? plan?.picks ?? t.people.map((p) => ({ for: p.name, diner_id: p.id })));
  $('plan').replaceChildren(
    el('h1', { textContent: t.closed ? 'This table has ordered' : order ? `${order.restaurant_name} is on it` : plan ? plan.restaurant_name : t.problem ? 'Nothing works yet' : `A table for ${t.people.length + 1}` }),
    el('p', { className: 'lead', textContent: order ? `${STAGES[order.status]}. ₹${order.total} in all.`
      : plan ? `Safe for all ${t.people.length} of you. ${plan.cuisine}, about ${plan.eta_minutes} minutes.`
      : t.problem ? t.problem.reason : 'Say what you eat, and Genie finds one restaurant that is safe for everyone.' }),
    ...(t.problem?.for_you ? [el('p', { className: 'for-you', textContent: t.problem.for_you })] : []),
    ...(t.problem?.waiting_for.length ? [el('p', { textContent: `Waiting for ${list(t.problem.waiting_for)} to decide.` })] : []),
    el('ul', { className: 'plates' }, ...rows.map((r) => el('li', {},
      el('b', { textContent: r.for }),
      el('span', { className: 'dish', textContent: r.name ?? (t.you ? '' : 'Joined') }),
      el('span', { className: 'price', textContent: r.price ? `₹${r.price}` : '' }),
      ...(r.name && !order ? [el('small', { textContent: [r.wish === true ? 'What they asked for' : r.wish === false ? 'Closest safe dish' : '', r.allergens.length ? `Contains ${r.allergens.join(', ').replaceAll('_', ' ')}` : ''].filter(Boolean).join('. ') })] : []),
      ...(!order && r.diner_id && canRemove(t, r.diner_id) ? [el('button', { className: 'remove', textContent: r.diner_id === t.you?.id ? 'Leave' : 'Remove', ariaLabel: `Remove ${r.for}`, onclick: () => remove(r.diner_id) })] : [])))),
    ...(plan ? [
      el('div', { className: 'total' }, el('span', { textContent: 'Total' }), el('span', { textContent: `₹${plan.total}` })),
      el('details', {}, el('summary', { textContent: `${plan.checked} restaurants checked, ${plan.works} ${plan.works === 1 ? 'works' : 'work'} for everyone` }), working(plan))] : []),
    ...(t.problem ? [el('details', {}, el('summary', { textContent: `${t.problem.checked} restaurants checked, none works` }), working(t.problem))] : []),
    ...(t.you_are_host && plan ? [hostButtons(t)] : !t.you_are_host && plan ? [el('p', { className: 'quiet', textContent: 'The host places the order when everyone is ready.' })] : []),
    el('p', { id: 'order-error', role: 'alert' }));
}
const canRemove = (t, id) => (t.you_are_host ? id !== t.you.id : id === t.you?.id);
const working = (r) => el('p', { textContent: [
  r.left_out.unsafe && `${r.left_out.unsafe} had nothing safe for someone.`, r.left_out.over_budget && `${r.left_out.over_budget} were over someone's budget.`, r.left_out.over_cap && `${r.left_out.over_cap} were over the limit for the bill.`,
  `That covers ${r.combinations.toLocaleString('en-IN', { maximumSignificantDigits: 3 })} possible meals${r.milliseconds ? `, settled in ${r.milliseconds} ms by code, not by the AI` : ''}. The pick keeps the least happy person as happy as possible, then the whole table, then the bill low.`,
].filter(Boolean).join(' ') });

function hostButtons(t) {
  if (!asking) return el('div', { className: 'actions' }, el('button', { className: 'primary', textContent: `Review the order for ${people(t.people.length)}`, onclick: review }));
  return el('div', { className: 'ask' },
    el('p', { textContent: asking.text }), checkList(asking.checks),
    el('div', { className: 'actions' }, el('button', { className: 'primary', textContent: `Yes, order for ₹${asking.total}`, onclick: place }), el('button', { textContent: 'Not yet', onclick: () => { asking = null; show(shown); } })));
}
const attempt = (run) => async (e) => {
  e.target.disabled = true;
  try { await run(); } catch (err) { asking = null; show(shown); $('order-error').textContent = err.message; }
};
const review = attempt(async () => {
  const p = await (await api(`${url}/preview`, { method: 'POST' })).json();
  asking = { id: p.confirmation_id, total: p.total, checks: p.checks, text: `To ${p.address}, in about ${p.eta_minutes} minutes. You pay for everyone.` };
  show(shown);
});
const place = attempt(async () => {
  const r = await (await api('/api/orders', { method: 'POST', body: { confirmation_id: asking.id } })).json();
  if (r.status !== 'NEEDS_SECOND_CONFIRMATION') return show(await (await api(url)).json());
  asking = { id: r.confirmation_id, total: r.total, text: `Please check once more. ${r.reasons.join(' ')}` };
  show(shown);
});
const remove = async (id) => {
  try {
    await api(`${url}/people/${id}`, { method: 'DELETE' });
    if (id === shown.you?.id) { localStorage.removeItem(`table-${code}`); key = null; }
    show(await (await api(url)).json());
  } catch (err) { $('order-error').textContent = err.message; }
};

// Your seat

function fillSeat({ you }) {
  const f = $('seat');
  $('seat-title').textContent = you ? 'Your seat' : 'Take a seat';
  $('save').textContent = you ? 'Save my seat' : 'Join the table';
  if (!you) return;
  f.elements.name.value = you.name; f.craving.value = you.craving; f.diet.value = you.diet; f.budget.value = you.budget ?? '';
  document.querySelectorAll('[name=allergens]').forEach((c) => { c.checked = you.allergens.includes(c.value); });
}
$('seat').addEventListener('input', () => { editing = true; });
$('seat').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('seat-error').textContent = '';
  try {
    const foods = Object.fromEntries([...f].filter(([k]) => k.startsWith('food:')).map(([k, v]) => [k.slice(5), v]));
    const body = { name: f.get('name'), craving: f.get('craving'), diet: f.get('diet'), budget: Number(f.get('budget')) || null, allergens: f.getAll('allergens'), foods };
    const r = await (await api(`${url}/me`, { method: 'PUT', body })).json();
    $('foods').hidden = true;
    if (r.key) localStorage.setItem(`table-${code}`, key = r.key);
    editing = false;
    show(await (await api(url)).json());
    $('plan').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  } catch (err) {
    if (err.error === 'check_foods') return askFoods(err.foods);
    $('seat-error').textContent = err.message;
  }
});
/** A wish is free text, so the server asks instead of guessing: "peanuts could kill me" and "peanut chikki" both name peanut. */
function askFoods(words) {
  const choice = (word, value, text) => el('label', {}, el('input', { type: 'radio', name: `food:${word}`, value, required: true }), ` ${text}`);
  $('food-list').append(...words.filter((w) => !document.querySelector(`[name="food:${w}"]`)).map((w) =>
    el('div', { className: 'food' }, el('b', { textContent: w }), choice(w, 'want', 'I want it'), choice(w, 'avoid', 'Keep it away from me'))));
  $('foods').hidden = false;
  document.querySelector('#food-list input:not(:checked)')?.focus();
}
$('share').addEventListener('click', async () => {
  const link = { title: 'Eat together', text: 'Join my table and say what you eat:', url: location.href };
  if (navigator.share) return navigator.share(link).catch(() => {});
  await navigator.clipboard.writeText(location.href);
  $('share').textContent = 'Link copied';
  setTimeout(() => { $('share').textContent = 'Share link'; }, 2000);
});

// Live: the server sends the table again whenever someone changes something.
addEventListener('hashchange', () => location.reload());
if (!code) location.replace('/');
else for (let first = true; ; first = false) {
  const seat = key;
  try {
    for await (const t of events(await api(`${url}/events`))) { if (key !== seat) break; show(t); }
    if (['DELIVERED', 'CANCELLED'].includes(shown?.order?.status)) break;
  } catch (err) {
    if (first) { $('plan').replaceChildren(el('h1', { textContent: 'No table here' }), el('p', { className: 'lead', textContent: err.message }), el('p', {}, el('a', { href: '/', textContent: 'Order for yourself' }))); break; }
    await new Promise((r) => setTimeout(r, 4000));
  }
}
