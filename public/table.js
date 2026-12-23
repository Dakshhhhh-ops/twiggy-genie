import { STAGES, checkList, el, events, forPerson, once, refocus, request, rupees, showFormError, tidyAmounts, yesButton } from './lib.js';

const $ = (id) => document.getElementById(id);
const code = location.hash.slice(1).toUpperCase(); // after the #, so it is never sent to a server in the address
const token = localStorage.getItem('token');
let key = localStorage.getItem(`table-${code}`);
let shown = null; // the latest view of the table
let asking = null; // the confirmation the host is looking at
let editing = false;

async function api(path, options) {
  try { return await request(path, { ...options, headers: key ? { 'x-table-key': key } : token ? { authorization: `Bearer ${token}` } : {} }); } catch (err) {
    if (err.status === 401 && token && !key) { localStorage.removeItem('token'); location.reload(); } // an old login must not stop someone joining as a guest
    throw err;
  }
}
const url = `/api/tables/${encodeURIComponent(code)}`;
const people = (n) => (n === 1 ? '1 person' : `${n} people`);
const safeFor = (n) => (n === 1 ? 'Safe for you' : n === 2 ? 'Safe for both of you' : `Safe for all ${n} of you`);

/** After a step, the keyboard focus goes to the question that appeared, or to the heading. */
const moveOn = () => refocus($('plan').querySelector('.ask p') ?? $('plan').querySelector('h1'));

function show(t) {
  const reading = $('plan').contains(document.activeElement); // someone else's change also redraws the plan
  const changed = !shown || t.version !== shown.version;
  shown = t;
  const alone = t.you_are_host && t.people.length === 1 && !t.order; // then sharing the link is the next step, not ordering
  $('share').hidden = !!t.order || !!t.closed || alone;
  if (changed) asking = null; // someone changed something, so the old question no longer counts
  if (!editing && changed) fillSeat(t);
  $('seat').hidden = !!t.order || !!t.closed;
  const plan = t.plan, order = t.order;
  const rows = (order?.items ?? plan?.picks ?? t.people.map((p) => ({ for: p.name, diner_id: p.id })));
  $('plan').replaceChildren(
    el('h1', { textContent: t.closed ? 'This table has ordered' : order ? `${order.restaurant_name} is on it` : plan ? plan.restaurant_name : t.problem ? 'Nothing works yet' : `A table for ${t.people.length + 1}` }),
    el('p', { className: 'lead', textContent: order ? `${STAGES[order.status]}. ${rupees(order.total)} in all.`
      : t.closed ? 'It is too late to join this table.'
      : plan ? `${safeFor(t.people.length)}. ${plan.cuisine}, about ${plan.eta_minutes} minutes.`
      : t.problem ? t.problem.reason : 'Say what you eat, and Twiggy finds one restaurant that is safe for everyone.' }),
    ...(t.closed ? [el('p', {}, el('a', { href: '/', textContent: 'Order for yourself' }))] : []),
    ...(alone ? [
      el('p', { textContent: 'Now share the link. Each friend opens it and says what they eat.' }),
      el('button', { className: 'primary share-first', textContent: 'Share this link', onclick: (e) => share(e.target) })] : []),
    ...(t.problem?.for_you ? [el('p', { className: 'for-you', textContent: tidyAmounts(t.problem.for_you) })] : []),
    ...(t.problem?.others_deciding ? [el('p', { textContent: 'Someone at the table is still deciding.' })] : []),
    el('ul', { className: 'plates' }, ...rows.map((r) => el('li', {},
      el('b', { textContent: r.for }),
      el('span', { className: 'dish', textContent: r.name ?? (t.you ? '' : 'Joined') }),
      el('span', { className: 'price', textContent: r.price ? rupees(r.price) : '' }),
      ...(r.name && !order ? [el('small', { textContent: [r.wish === true ? 'What they asked for' : r.wish === false ? 'Closest safe dish' : '', r.allergens.length ? `Contains ${r.allergens.join(', ').replaceAll('_', ' ')}` : ''].filter(Boolean).join('. ') })] : []),
      ...(!order && r.diner_id && canRemove(t, r.diner_id) ? [el('button', { className: 'remove', textContent: r.diner_id === t.you?.id ? 'Leave' : 'Remove', ariaLabel: `Remove ${r.for}`, onclick: (e) => remove(e.target, r.diner_id) })] : [])))),
    ...(plan ? [
      el('div', { className: 'total' }, el('span', { textContent: 'Total' }), el('span', { textContent: rupees(plan.total) })),
      el('details', {}, el('summary', { textContent: `${plan.checked} restaurants checked, ${plan.works} ${plan.works === 1 ? 'works' : 'work'} for everyone` }), working(plan))] : []),
    ...(t.problem ? [el('details', {}, el('summary', { textContent: `${t.problem.checked} restaurants checked, none works` }), working(t.problem))] : []),
    ...(t.you_are_host && plan ? [hostButtons(t, alone)] : !t.you_are_host && plan ? [el('p', { className: 'quiet', textContent: 'The host places the order when everyone is ready.' })] : []),
    el('p', { id: 'order-error', role: 'alert' }));
  if (reading) moveOn();
  const news = `${$('plan').querySelector('h1').textContent}. ${$('plan').querySelector('.lead').textContent}`;
  if ($('news').textContent !== news) $('news').textContent = news; // read out by screen readers
}
const canRemove = (t, id) => (t.you_are_host ? id !== t.you.id : id === t.you?.id);
const working = (r) => el('p', { textContent: [
  r.left_out.unsafe && `${r.left_out.unsafe} had nothing safe for someone.`, r.left_out.over_budget && `${r.left_out.over_budget} were over someone's budget.`, r.left_out.over_cap && `${r.left_out.over_cap} were over the limit for the bill.`,
  `That covers ${r.combinations.toLocaleString('en-IN', { maximumSignificantDigits: 3 })} possible meals${r.milliseconds ? `, settled in ${r.milliseconds} ms by code, not by the AI` : ''}. The pick keeps the least happy person as happy as possible, then the whole table, then the bill low.`,
].filter(Boolean).join(' ') });

function hostButtons(t, alone) {
  if (!asking) return el('div', { className: 'actions' }, el('button', { className: alone ? '' : 'primary', textContent: `Review the order for ${people(t.people.length)}`, onclick: review }));
  return el('div', { className: 'ask' },
    el('p', { textContent: asking.text }), checkList(asking.checks),
    el('div', { className: 'actions' }, yesButton(`Yes, order for ${rupees(asking.total)}`, asking.again, place), el('button', { textContent: 'Not yet', onclick: () => { asking = null; show(shown); } })));
}
const attempt = (run) => async (e) => {
  e.target.disabled = true;
  try { await run(); } catch (err) { asking = null; show(shown); $('order-error').textContent = err.message; }
  moveOn();
};
const review = attempt(async () => {
  const p = await (await api(`${url}/preview`, { method: 'POST' })).json();
  asking = { id: p.confirmation_id, total: p.total, checks: p.checks, text: `To ${p.address}, in about ${p.eta_minutes} minutes. You pay for everyone.` };
  show(shown);
});
const place = attempt(async () => {
  const r = await (await api('/api/orders', { method: 'POST', body: { confirmation_id: asking.id } })).json();
  if (r.status !== 'NEEDS_SECOND_CONFIRMATION') return show(await (await api(url)).json());
  asking = { ...asking, id: r.confirmation_id, total: r.total, again: true, text: forPerson(`Please check once more. ${r.reasons.join(' ')}`) };
  show(shown);
});
const remove = (button, id) => once(button, async () => {
  await api(`${url}/people/${id}`, { method: 'DELETE' });
  if (id === shown.you?.id) { localStorage.removeItem(`table-${code}`); localStorage.removeItem(`table-${code}-foods`); key = null; }
  show(await (await api(url)).json());
  moveOn();
}).catch((err) => { $('order-error').textContent = err.message; });

// Your seat

function fillSeat({ you }) {
  const f = $('seat');
  $('seat-title').textContent = you ? 'Your seat' : 'Take a seat';
  $('save').textContent = you ? 'Save my seat' : 'Join the table';
  if (!you) return;
  f.elements.name.value = you.name; f.craving.value = you.craving; f.diet.value = you.diet; f.budget.value = you.budget ?? '';
  document.querySelectorAll('[name=allergens]').forEach((c) => { c.checked = you.allergens.includes(c.value); });
  showFoods(JSON.parse(localStorage.getItem(`table-${code}-foods`) ?? '{}'));
}
$('seat').addEventListener('input', () => { editing = true; });
$('seat').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  showFormError(e.target, $('seat-error'));
  once($('save'), async () => {
    const foods = Object.fromEntries([...f].filter(([k]) => k.startsWith('food:')).map(([k, v]) => [k.slice(5), v]));
    const body = { name: f.get('name'), craving: f.get('craving'), diet: f.get('diet'), budget: Number(f.get('budget')) || null, allergens: f.getAll('allergens'), foods };
    const r = await (await api(`${url}/me`, { method: 'PUT', body })).json();
    localStorage.setItem(`table-${code}-foods`, JSON.stringify(foods)); // the answers stay in the form, so they can be changed
    if (r.key) localStorage.setItem(`table-${code}`, key = r.key);
    editing = false;
    show(await (await api(url)).json());
    moveOn();
    $('plan').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }).catch((err) => {
    if (err.error === 'check_foods') return askFoods(err.foods);
    showFormError(e.target, $('seat-error'), err);
  });
});
/** A wish is free text, so the server asks instead of guessing: "peanuts could kill me" and "peanut chikki" both name peanut. */
const ALLERGY_BOX = { peanut: 'peanut', nuts: 'tree_nut', 'tree nut': 'tree_nut', milk: 'dairy', gluten: 'gluten', soy: 'soy', egg: 'egg', shellfish: 'shellfish' };
/** "I want it" never unticks an allergy or loosens a diet by itself. It says that they still leave this food out. */
function checkWants() {
  const f = $('seat');
  for (const row of $('food-list').children) {
    const { word } = row.dataset, wanted = row.querySelector('[value=want]').checked;
    const ruledOut = word === 'meat' ? f.diet.value !== 'nonveg' : !!f.querySelector(`[name=allergens][value="${ALLERGY_BOX[word]}"]`)?.checked;
    row.lastChild.hidden = !(wanted && ruledOut);
  }
}
$('seat').addEventListener('change', checkWants);
function foodRow(word, answer) {
  const choice = (value, text) => el('label', {}, el('input', { type: 'radio', name: `food:${word}`, value, required: true, checked: value === answer }), ` ${text}`);
  const row = el('div', { className: 'food' }, el('b', { textContent: word }), choice('want', 'I want it'), choice('avoid', 'Keep it away from me'),
    el('p', { hidden: true, textContent: 'Your diet or allergies above still leave this out. Change them too if you can eat it.' }));
  row.dataset.word = word;
  return row;
}
function showFoods(answers) {
  $('food-list').replaceChildren(...Object.entries(answers).map(([word, answer]) => foodRow(word, answer)));
  $('foods').hidden = !$('food-list').children.length;
  checkWants();
}
function askFoods(words) {
  const rows = words.map((w) => foodRow(w));
  $('food-list').append(...rows);
  $('foods').hidden = false;
  rows[0].querySelector('input').focus();
}
// A question about the old wish must not block saving the new one. Answers already given stay.
$('seat').craving.addEventListener('input', () => {
  for (const row of [...$('food-list').children]) if (!row.querySelector(':checked')) row.remove();
  $('foods').hidden = !$('food-list').children.length;
});
async function share(button) {
  const link = { title: 'Eat together', text: 'Join my table and say what you eat:', url: location.href };
  if (navigator.share) return navigator.share(link).catch(() => {});
  const text = button.textContent;
  try { await navigator.clipboard.writeText(location.href); } catch { return prompt('Copy this link and send it to your friends:', location.href); }
  button.textContent = 'Link copied';
  setTimeout(() => { button.textContent = text; }, 2000);
}
$('share').addEventListener('click', (e) => share(e.target));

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
