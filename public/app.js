import { setUpApprovals } from './approvals.js';
import { canListen, canSpeak, finishListening, hush, listen, listening, speak } from './voice.js';
import { STAGES, checkList, el, events, forPerson, once, refocus, request, rupees, showFormError, tidyAmounts, yesButton } from './lib.js';

const $ = (id) => document.getElementById(id);
const DIETS = { veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-vegetarian' };

let token = localStorage.getItem('token');
let user = null;
let mode = 'signup';
let busy = false;
let tracking = null;
let mayConfirm = true; // a yes could place an order now, or we cannot be sure; speech is then never sent without a tap
let heard = false; // the text in the box was spoken

async function api(path, options) {
  try { return await request(path, { ...options, headers: token && { authorization: `Bearer ${token}` } }); } catch (err) {
    if (err.status === 401 && token) { // only this means that the login is no longer good
      logout();
      setMode('login');
      $('form-error').textContent = 'Your login has ended. Please log in again.';
    }
    throw err;
  }
}
const json = async (...args) => (await api(...args)).json();
/** One short sentence for screen readers. The chat itself is not read out line by line, or every tool step would be. */
const announce = (text) => { $('news').textContent = text; };
/** The message box, or the page heading on a touch screen, where the box would open the keyboard over the page. */
const focusStart = () => $(matchMedia('(pointer: coarse)').matches ? 'shop-title' : 'message').focus({ preventScroll: true });
const showScreen = (id) => ['load-error', 'welcome', 'shop'].forEach((other) => { $(other).hidden = other !== id; });

// Account and profile

function setMode(next) {
  mode = next;
  const login = mode === 'login', needsLogin = mode !== 'edit';
  document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.mode === mode));
  document.querySelector('.tabs').hidden = mode === 'edit';
  $('credentials').hidden = $('credentials').disabled = !needsLogin;
  $('account').password.autocomplete = login ? 'current-password' : 'new-password';
  $('profile').hidden = $('profile').disabled = login;
  $('close-profile').hidden = mode !== 'edit';
  $('welcome-title').textContent = mode === 'edit' ? 'Your food profile' : 'Say what you feel like eating.';
  document.querySelectorAll('.first-visit').forEach((n) => { n.hidden = mode === 'edit'; });
  $('submit').textContent = { signup: 'Create account', login: 'Log in', edit: 'Save profile' }[mode];
  showFormError($('account'), $('form-error'));
}
document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

$('account').addEventListener('submit', (e) => {
  e.preventDefault();
  const data = new FormData(e.target);
  const login = { email: data.get('email'), password: data.get('password') };
  const profile = {
    city: data.get('city'), diet: data.get('diet'), allergens: data.getAll('allergens'),
    budget: Number(data.get('budget')) || null, address: data.get('address')?.trim() || undefined,
  };
  showFormError(e.target, $('form-error'));
  once($('submit'), async () => {
    if (mode === 'edit') await api('/api/me', { method: 'PUT', body: profile });
    else {
      const [path, body] = mode === 'login' ? ['/api/login', login] : ['/api/signup', { ...login, ...profile }];
      token = (await json(path, { method: 'POST', body })).token;
      localStorage.setItem('token', token);
    }
    await start();
  }).catch((err) => showFormError(e.target, $('form-error'), err));
});

$('who').addEventListener('click', () => {
  stopVoice();
  const f = $('account');
  f.city.value = user.city;
  f.diet.value = user.diet;
  f.budget.value = user.budget ?? '';
  f.address.value = user.address.startsWith('City centre, ') ? '' : user.address;
  f.querySelectorAll('[name=allergens]').forEach((c) => { c.checked = user.allergens.includes(c.value); });
  setMode('edit');
  showScreen('welcome');
  $('welcome-title').focus();
});
$('account').city.addEventListener('change', () => { $('account').address.value = ''; });

// A fresh account for anyone trying the app, judges included, so no two people share a cart.
// It is a real signup, so the assistants dialog works too. example.com is reserved for examples; the password is never shown.
const SAMPLE = { city: 'Bengaluru', diet: 'veg', allergens: ['tree_nut'], budget: null };
$('test-account').addEventListener('click', (e) => {
  $('test-error').textContent = '';
  once(e.target, async () => {
    const id = crypto.randomUUID();
    token = (await json('/api/signup', { method: 'POST', body: { ...SAMPLE, email: `test-${id.slice(0, 13)}@example.com`, password: id } })).token;
    localStorage.setItem('token', token);
    localStorage.setItem('tour', 'on');
    await start();
  }).catch((err) => { $('test-error').textContent = err.message; });
});
/** "Things to try" is open before the first message, and one line after it, until the person hides it. */
function showTour(open) {
  $('tour').hidden = localStorage.getItem('tour') !== 'on';
  $('tour').open = open;
}
$('tour').addEventListener('click', ({ target }) => {
  if (target.dataset.say) send(target.dataset.say);
  if (target.dataset.press) $(target.dataset.press).click();
});
$('hide-tour').addEventListener('click', () => {
  localStorage.removeItem('tour');
  $('tour').hidden = true;
  $('message').focus();
});
$('mcp-here').textContent = `${location.origin}/mcp`;
$('close-profile').addEventListener('click', () => { showScreen('shop'); $('who').focus(); });

function logout() {
  tracking?.abort();
  approvals.stop();
  stopVoice();
  localStorage.removeItem('token');
  localStorage.removeItem('tour');
  token = user = null;
  $('log').replaceChildren();
  $('account').reset();
  setMode('signup');
  showScreen('welcome');
}
$('logout').addEventListener('click', () => {
  if (user.email?.startsWith('test-') && !confirm('This test account has no password. If you log out, you cannot open it again. Log out?')) return;
  api('/api/session', { method: 'DELETE' }).catch(() => {}); // ends the login on the server too; logging out here works without it
  logout();
  $('welcome-title').focus();
});

/** Opens the shop. When that fails the login is kept, because the next try may work. */
async function start() {
  try { await openShop(); } catch {
    if (!token) return; // logged out
    showScreen('load-error');
    $('load-error-title').focus();
  }
}
$('retry').addEventListener('click', (e) => once(e.target, start));
async function openShop() {
  user = await json('/api/me');
  const [chat] = await Promise.all([json('/api/chat'), showNow()]);
  $('who').textContent = `${DIETS[user.diet]}, ${user.city}${user.allergens.length ? `, no ${user.allergens.join(', ').replace('_', ' ')}` : ''}`;
  showScreen('shop');
  $('log').replaceChildren();
  chat.messages.forEach((m) => bubble(m.role, m.content));
  if (chat.pending) askYes(chat.pending); // the question was still open when the page was closed or reloaded
  if (chat.messages.length) $('log').lastChild.scrollIntoView({ block: 'end' });
  else scrollTo(0, 0);
  showTour(!chat.messages.length);
  if (!chat.messages.length) greet();
  mayConfirm = chat.messages.length > 0; // the saved chat may end in a question the page no longer shows
  focusStart();
  approvals.start(user).catch((err) => bubble('error', err.message));
}
/** The Yes and Not yet buttons under an order question, with the checks the server ran. Yes sends the id of this question, so an old screen cannot answer a newer one. */
function askYes(preview) {
  $('log').append(el('div', { className: 'confirm' }, checkList(preview.checks), el('div', { className: 'actions' },
    yesButton(`Yes, order for ${rupees(preview.total)}`, preview.again, () => send('yes', preview.id)),
    el('button', { textContent: 'Not yet', onclick: () => send('not yet') }))));
}
/** Buttons for another question code asked, such as "Keep it out" or "I want it". Typing the answer works as well. */
function offer(options) {
  $('log').append(el('div', { className: 'confirm' }, el('div', { className: 'actions' }, ...options.map((o) => el('button', { textContent: o.label, onclick: () => send(o.send) })))));
}
/** The cart and the order on its way, as the server has them now. */
async function showNow() {
  const [cart, { orders }] = await Promise.all([json('/api/cart'), json('/api/orders')]);
  const menu = cart.restaurant_id && await json(`/api/restaurants/${cart.restaurant_id}/menu`).catch(() => null);
  blocked = new Map((menu?.dishes ?? []).map((d) => [d.dish_id, d.blocked_reason]));
  showCart(cart);
  $('tracker').replaceChildren();
  if (orders[0] && !['DELIVERED', 'CANCELLED'].includes(orders[0].status)) track(orders[0]);
}

// Orders an outside assistant asks for

const approvals = setUpApprovals({ el, api, json, events, checkList, onOrder: async (order) => {
  track(order);
  tell('assistant', `Approved. Order placed with ${order.restaurant_name}: ${rupees(order.total)}.`);
  showCart(await json('/api/cart'));
}, onChange: async (text) => {
  if (text) tell('assistant', text).scrollIntoView({ block: 'nearest' });
  showCart(await json('/api/cart').catch(() => cartShown));
} });

// Chat

/** Genie's words with tidy amounts. A refused order comes with the server's reason, which was also written for a model. */
const fromGenie = (text) => (text.startsWith('I could not place the order.') ? forPerson(text) : tidyAmounts(text));
const words = (text) => el('span', { textContent: text });
/** One message. Its last child holds the words, after a label that only screen readers hear. */
function bubble(role, text) {
  const node = el('div', { className: `msg ${role}` },
    el('span', { className: 'sr-only', textContent: { user: 'You: ', assistant: 'Genie: ', error: 'Problem: ' }[role] }), words(role === 'user' ? text : fromGenie(text)));
  $('log').append(node);
  $('log').scrollTop = $('log').scrollHeight; // on a phone the whole page scrolls instead, and order updates do not move it
  return node;
}
/** A message that did not come from sending one, so it is also read out. */
function tell(role, text) {
  const node = bubble(role, text);
  announce(node.lastChild.textContent);
  return node;
}
async function greet() {
  const greeting = bubble('assistant', 'What do you feel like eating? You can mention a dish, a budget, how soon you want it, or anything to avoid.');
  $('ideas').replaceChildren();
  if (!$('tour').hidden) return; // one list of suggestions at a time
  const { why, dishes, weather_used } = await json('/api/ideas').catch(() => ({ dishes: [] })); // the chat works without ideas
  if (!dishes.length || $('log').lastChild !== greeting) return; // the chat has moved on
  $('ideas').replaceChildren(
    el('p', {}, `${why}. `, ...(weather_used ? [el('a', { href: 'https://open-meteo.com/', textContent: 'Weather data by Open-Meteo.com' })] : [])),
    ...dishes.map((text) => el('button', { type: 'button', textContent: text, onclick: () => send(text) })));
}

/** Opt-in: someone who thinks Genie got it wrong can save the chat as a test case. Nothing is sent before the tap on Save. */
function saveOffer() {
  const box = el('div', { className: 'save-chat' });
  const note = el('input', { maxLength: 300, placeholder: 'What went wrong? (optional)', ariaLabel: 'What went wrong' });
  const form = el('form', {
    hidden: true,
    onsubmit: (e) => { e.preventDefault(); attempt(() => once(e.submitter, async () => {
      await json('/api/chat/save', { method: 'POST', body: { note: note.value } });
      box.replaceChildren(el('p', { textContent: 'Saved, thank you. A person will write the right answer for it and add it to our tests.' }));
      refocus(box.firstChild);
    }), box); },
  },
  el('p', { textContent: 'This saves your messages (up to the last 12), Genie\'s replies, and your diet, allergies, city and budget. We try to remove your email, payment ids, long numbers such as phone numbers, and your saved address or parts of it. A name, another address, or something written in an unusual way can stay, so check your messages first. Your account id is not stored with it, but the chat stays on your account until you start a new one, so the two could be matched. Your messages may become a public test case.' }),
  note,
  el('div', { className: 'actions' },
    el('button', { className: 'primary', textContent: 'Save this chat' }),
    el('button', { type: 'button', textContent: 'Cancel', onclick: () => { form.hidden = true; open.hidden = false; open.focus(); } })));
  const open = el('button', { type: 'button', className: 'link', textContent: 'Wrong answer? Save this chat for our tests', onclick: () => { open.hidden = true; form.hidden = false; note.focus(); } });
  box.append(open, form);
  return box;
}
const attempt = async (run, where) => {
  try { await run(); } catch (err) { where.querySelector('.bad')?.remove(); where.append(el('p', { className: 'bad', textContent: err.message })); }
};

/** `confirm_id` names the question whose Yes button was tapped, so the server never orders something this page did not show. */
async function send(text, confirm_id) {
  if (busy || !text.trim()) return;
  busy = mayConfirm = true;
  if (heard) $('message').value = '';
  const aloud = heard || $('read-aloud').firstChild.checked;
  stopVoice();
  $('ideas').replaceChildren();
  $('tour').open = false;
  const question = document.querySelector('.confirm');
  document.querySelectorAll('.confirm, .save-chat').forEach((c) => c.remove());
  const mine = bubble('user', text);
  const steps = el('ol');
  const label = el('summary', { textContent: 'Thinking' });
  const trace = el('details', { className: 'trace' }, label, steps);
  $('log').append(trace);
  trace.scrollIntoView({ block: 'end' });
  refocus($('log')); // the Yes button that was tapped is gone
  announce('Genie is thinking.');
  let reply = null, preview = null, choices = null, arrived = false, finished = false, tableCode = null;
  const down = () => $('log').lastChild.scrollIntoView({ block: 'end' });
  try {
    const res = await api('/api/chat', { method: 'POST', body: { message: text, confirm_id } });
    arrived = true;
    for await (const e of events(res)) {
      if (e.type === 'text') { reply ??= bubble('assistant', ''); reply.lastChild.replaceWith(words(tidyAmounts(reply.lastChild.textContent + e.delta))); }
      if (e.type === 'tool') {
        reply?.remove(); reply = null; // Text before a tool call was only a working note.
        steps.append(el('li', {}, el('code', { textContent: `${e.name}(${JSON.stringify(e.args)})` })));
        label.textContent = `Using ${e.name.replaceAll('_', ' ')}`;
      }
      if (e.type === 'tool_result') steps.lastChild.append(el('div', { textContent: e.ok ? tidyAmounts(e.summary) : forPerson(e.summary), className: e.ok ? '' : 'bad' }));
      if (e.type === 'message') { reply ??= bubble('assistant', ''); reply.lastChild.replaceWith(words(fromGenie(e.text))); }
      if (e.type === 'error') { reply?.remove(); reply = bubble('error', forPerson(e.message)); finished = true; if (!['yes', 'not yet'].includes(text) && !$('message').value) $('message').value = text; }
      if (e.type === 'preview') preview = e;
      if (e.type === 'choices') choices = e.options;
      if (e.type === 'order') track(e.order);
      if (e.type === 'table') tableCode = e.code;
      if (e.type === 'cart') { showCart(e.cart); finished = true; } // the last event, unless an error follows
      down();
    }
  } catch (err) {
    if (!arrived) { // Genie never saw this message, so it goes back to where it was
      mine.remove();
      if (question) $('log').append(question);
      if (!['yes', 'not yet'].includes(text) && !$('message').value) $('message').value = text;
      reply = bubble('error', err.message);
    }
  }
  if (arrived && !finished) {
    reply = bubble('error', 'The answer broke off. Try again.');
    await showNow().catch(() => {}); // the order may have been placed before the answer broke off
  }
  const n = steps.children.length;
  if (n) label.textContent = `${n} tool call${n > 1 ? 's' : ''}`;
  else trace.remove();
  if (preview) askYes(preview);
  if (choices) offer(choices);
  if (tableCode) $('log').append(el('a', { className: 'open-table', href: `table.html#${tableCode}`, textContent: 'Open the table and share it' }));
  if (reply && finished) $('log').append(saveOffer());
  (reply ?? $('log').lastChild).scrollIntoView({ block: 'start' }); // the answer is read from its top, down to the Yes button
  if (document.activeElement === $('log')) $('log').blur(); // it only held the focus while Genie was thinking
  if (reply && document.activeElement === document.body) refocus(reply); // which reads it out
  else if (reply) announce(reply.textContent);
  mayConfirm = !!preview || !!choices || !finished || !!question;
  busy = false;
  if (aloud && reply) speak(reply.lastChild.textContent);
}
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  if (busy) return;
  const text = $('message').value;
  $('message').value = '';
  send(text);
});
/** Runs one request from a button. A problem is shown in the chat. */
const press = (button, work) => once(button, work).catch((err) => { tell('error', err.message).scrollIntoView({ block: 'nearest' }); });

$('new-chat').addEventListener('click', (e) => {
  if (busy) return tell('error', 'Genie is still answering. Start a new chat when the answer is complete.');
  stopVoice();
  press(e.target, async () => {
    await api('/api/chat', { method: 'DELETE' });
    mayConfirm = false;
    $('log').replaceChildren();
    showTour(true);
    scrollTo(0, 0);
    greet();
    focusStart();
    announce('New chat.');
  });
});

$('friends').addEventListener('click', (e) => press(e.target, async () => {
  location.href = `table.html#${(await json('/api/tables', { method: 'POST', body: {} })).code}`;
}));

// Voice

const HINT = canListen ? 'Your browser may send your voice to its maker.'
  : 'Voice input needs Chrome, Edge or Safari on a secure (https) page. You can type instead.';
function showVoice(status = HINT) {
  $('voice-status').textContent = status;
  $('mic').setAttribute('aria-pressed', listening());
}
function stopVoice() {
  hush();
  heard = false;
  showVoice();
}
$('mic').hidden = $('voice-lang').hidden = !canListen;
$('read-aloud').hidden = !canSpeak;
showVoice();

$('mic').addEventListener('click', () => {
  if (listening()) return finishListening();
  const box = $('message'), typed = heard ? '' : box.value.trim();
  const fill = (text) => { box.value = `${typed} ${text}`.trim(); };
  heard = false;
  listen($('voice-lang').value, fill, (text, problem) => {
    fill(text);
    heard = !!text;
    if (problem) return showVoice(problem);
    if (busy || mayConfirm) return showVoice(`I heard: "${text}". Nothing is sent yet. If it is right, tap Send.`);
    send(box.value);
  });
  if (listening()) showVoice('Listening. Tap the mic again when you are done.');
});
$('message').addEventListener('input', stopVoice);
$('read-aloud').addEventListener('change', (e) => { if (e.target.checked) speak(' '); else hush(); }); // iOS needs a first word during a tap

// Cart

let cartShown = { items: [] };
let blocked = new Map(); // dish id -> why this person may no longer order it, for a cart filled before a change of profile
function showCart(cart) {
  const question = document.querySelector('.confirm');
  if (question && JSON.stringify(cart.items) !== JSON.stringify(cartShown.items)) { // that Yes was for another cart
    question.remove();
    tell('assistant', 'Cart changed. Review it again.').scrollIntoView({ block: 'nearest' });
  }
  cartShown = cart;
  if (!cart.items.length) return $('cart').replaceChildren(el('h2', { textContent: 'Your cart is empty' }), el('p', { textContent: 'Dishes Genie picks will show up here.' }));
  const change = (button, item, quantity) => {
    if (busy) return;
    press(button, async () => {
      const now = await json('/api/cart/items', { method: 'POST', body: { dish_id: item.dish_id, quantity, mode: 'set' } });
      const asked = document.querySelector('.confirm'); // then showCart reads out that the cart changed
      showCart(now);
      refocus([...$('cart').querySelectorAll('button')].find((b) => b.ariaLabel === button.ariaLabel) ?? $('cart').querySelector('h2')); // the same button, in the new list
      if (!asked) announce(`${quantity} x ${item.name}. Total ${rupees(now.total)}.`);
    });
  };
  $('cart').replaceChildren(
    el('h2', { textContent: cart.restaurant_name }),
    el('p', { textContent: `Arrives in about ${cart.eta_minutes} minutes` }),
    ...cart.items.map((i) => el('div', { className: 'line' },
      el('b', { textContent: i.name }), el('span', { className: 'price', textContent: rupees(i.line_total) }),
      blocked.get(i.dish_id) ? el('div', { className: 'blocked' },
        el('p', { className: 'bad', textContent: forPerson(blocked.get(i.dish_id)) }),
        el('button', { textContent: 'Remove', ariaLabel: `Remove ${i.name}`, onclick: (e) => change(e.target, i, 0) })) :
      el('div', { className: 'qty' },
        el('button', { textContent: '−', ariaLabel: `One less ${i.name}`, onclick: (e) => change(e.target, i, i.quantity - 1) }),
        el('span', { textContent: i.quantity }),
        el('button', { textContent: '+', ariaLabel: `One more ${i.name}`, onclick: (e) => change(e.target, i, i.quantity + 1) })))),
    el('div', { className: 'total' }, el('span', { textContent: 'Total' }), el('span', { textContent: rupees(cart.total) })),
    el('button', { className: 'primary', textContent: 'Review order', onclick: () => send('Show me the order preview') }));
}

// Live tracking

async function track(order) {
  tracking?.abort();
  const mine = tracking = new AbortController();
  showOrder(order);
  let last = order.status;
  while (!mine.signal.aborted && !['DELIVERED', 'CANCELLED'].includes(last)) {
    try {
      for await (const o of events(await api(`/api/orders/${order.order_id}/events`, { signal: mine.signal }))) {
        if (o.status !== last) tell('assistant', o.status === 'CANCELLED' ? 'Your order was cancelled.' : `Order update: ${STAGES[o.status].toLowerCase()}.`);
        last = o.status;
        showOrder(o);
      }
    } catch { if (!mine.signal.aborted) await new Promise((r) => setTimeout(r, 4000)); }
  }
}
function showOrder(o) {
  const keys = Object.keys(STAGES).filter((k) => k !== 'CANCELLED'), at = keys.indexOf(o.status), reading = $('tracker').contains(document.activeElement);
  $('tracker').replaceChildren(
    el('h2', { textContent: o.status === 'CANCELLED' ? 'Order cancelled' : `Order from ${o.restaurant_name}` }),
    el('p', { textContent: `${rupees(o.total)}, to ${o.address}` }),
    ...(at < 0 || o.status === 'DELIVERED' ? [] : [el('p', { textContent: 'This is a demo, so delivery is sped up: about 4 minutes.' })]),
    ...(at < 0 ? [] : [el('ol', {}, ...keys.map((k, i) => el('li', { textContent: STAGES[k], className: i < at ? 'done' : i === at ? 'done now' : '' })))]),
    ...(at === 0 || at === 1 ? [el('button', {
      textContent: 'Cancel order',
      onclick: (e) => confirm(`Cancel your order from ${o.restaurant_name}?`) && press(e.target, async () => {
        showOrder(await json(`/api/orders/${o.order_id}/cancel`, { method: 'POST' }));
        refocus($('tracker').querySelector('h2'));
      }),
    })] : []));
  if (reading) refocus($('tracker').querySelector('h2'));
}

setMode('signup');
if (token) start();
else showScreen('welcome');
