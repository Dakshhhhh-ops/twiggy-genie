// Orders that an outside assistant asked for: the request card, and the dialog that connects assistants.
import { once, rupees, showFormError, tidyAmounts } from './lib.js';

const $ = (id) => document.getElementById(id);
const day = (iso) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** An assistant's limits in words. `names` turns restaurant ids into names. An id itself is never shown. */
function limitsText({ max_day, restaurants, expires_at }, names) {
  const known = (restaurants ?? []).map((id) => names.get(id)).filter(Boolean);
  return [
    max_day ? `up to ${rupees(max_day)} a day` : 'any amount',
    restaurants ? `only from ${known.length === restaurants.length ? known.join(', ') : 'the restaurants you chose'}` : 'any restaurant',
    `until ${day(expires_at)}`,
  ].join(', ');
}

/** `el`, `api`, `json`, `events` and `checkList` come from app.js. `onOrder` runs after an approval has placed an order.
 * `onChange` runs whenever a request comes or goes, because the assistant may have changed the cart. */
export function setUpApprovals({ el, api, json, events, checkList, onOrder, onChange }) {
  let watching = null, clock = null, names = new Map();
  const card = $('approval'), title = document.title;
  const say = (text) => { $('approval-news').textContent = text; }; // read out by screen readers

  function clear(news = '') {
    clearInterval(clock);
    card.replaceChildren();
    document.title = title;
    say(news);
  }

  function show(request, takeFocus = false) {
    clearInterval(clock);
    const again = request.step > 1, ends = Date.now() + request.seconds_left * 1000;
    const heading = el('h2', { tabIndex: -1, textContent: again ? `Check once more: ${rupees(request.total)}` : `${request.assistant} wants to order for ${rupees(request.total)}` });
    const left = el('p', {}), problem = el('p', { className: 'bad' });
    problem.setAttribute('role', 'alert');
    const approve = el('button', { className: 'primary', textContent: again ? `Yes, place the ${rupees(request.total)} order` : `Approve ${rupees(request.total)} order` });
    const decline = el('button', { textContent: 'Decline' });
    const act = async (work) => {
      approve.disabled = decline.disabled = true;
      try { await work(); } catch (err) {
        clearInterval(clock);
        problem.textContent = err.message;
        left.textContent = '';
        approve.remove();
        decline.replaceWith(el('button', { textContent: 'Close', onclick: () => { clear(); $('message').focus(); } }));
      }
    };
    approve.onclick = () => act(async () => {
      const r = await json(`/api/approvals/${request.id}/approve`, { method: 'POST', body: { step: request.step } });
      if (r.order) { clear('Order placed.'); onOrder(r.order); $('message').focus(); }
      else if (r.waiting) show(r.waiting, true);
      else clear('This request is closed.');
    });
    decline.onclick = () => act(async () => {
      await api(`/api/approvals/${request.id}/decline`, { method: 'POST' });
      clear();
      onChange('Declined. Nothing was ordered.');
      $('message').focus();
    });
    const tick = () => {
      const s = Math.max(0, Math.round((ends - Date.now()) / 1000));
      left.textContent = s ? `Time left: ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : 'This request has run out of time. Nothing was ordered.';
      approve.disabled ||= !s;
    };
    card.replaceChildren(
      heading,
      el('p', { textContent: again ? tidyAmounts(request.will_ask_twice_because.join(' ')) : 'Nothing is ordered until you approve it here.' }),
      ...request.items.map((i) => el('div', { className: 'line' },
        el('b', { textContent: `${i.quantity} x ${i.name}` }), el('span', { className: 'price', textContent: rupees(i.line_total) }))),
      el('div', { className: 'total' }, el('span', { textContent: 'Total' }), el('span', { textContent: rupees(request.total) })),
      el('dl', {}, ...[
        ['Contains', request.allergens.join(', ').replaceAll('_', ' ') || 'none of the allergens we track'],
        ['From', `${request.restaurant_name}, about ${request.eta_minutes} minutes`],
        ['To', request.address], ['Asked by', request.assistant],
        ...(request.limits ? [['Its limits', limitsText(request.limits, names)]] : []),
        ...(request.fingerprint ? [['Cart code', request.fingerprint]] : []), // the assistant gets the same code, so two requests can be compared
      ].flatMap(([name, value]) => [el('dt', { textContent: name }), el('dd', { textContent: value })])),
      checkList(request.checks), left, problem, el('div', { className: 'actions' }, decline, approve));
    tick();
    clock = setInterval(tick, 1000);
    document.title = `Approve ${rupees(request.total)}? ${title}`;
    // The focus never jumps to Approve, so a key pressed while typing elsewhere cannot approve anything.
    if (takeFocus) heading.focus();
    else say(`${request.assistant} wants to order for ${rupees(request.total)}. Review it at the top of the page.`);
    card.scrollIntoView({ block: 'start' });
  }

  /** Listens until `stop`. The server ends each stream after a while, and this opens the next one. */
  async function watch() {
    watching?.abort();
    const mine = watching = new AbortController();
    let shown = null;
    while (!mine.signal.aborted) {
      try {
        for await (const { waiting } of events(await api('/api/approvals/events', { signal: mine.signal }))) {
          const key = waiting && `${waiting.id} ${waiting.step}`;
          if (waiting?.limits?.restaurants) await restaurants().catch(() => {}); // for their names; the card works without them
          if (waiting && key !== shown) show(waiting);
          // Closed elsewhere. A card that shows an error, or that this page already closed, stays as it is.
          if (!waiting && shown && card.querySelector('.primary')) clear('The request is closed.');
          if (key !== shown) onChange();
          shown = key;
        }
      } catch { if (!mine.signal.aborted) await new Promise((r) => setTimeout(r, 4000)); }
    }
  }
  function stop() {
    watching?.abort();
    watching = null;
    clear();
  }
  // A phone that was asleep may hold a dead connection.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && watching) watch(); });

  /** Fills the dialog, and listens only when there is an assistant that could ask. */
  function list({ ask_first, assistants }) {
    $('ask-first').checked = ask_first;
    $('assistant-list').replaceChildren(...assistants.map((a) => el('li', {},
      el('span', {}, `${a.name}, connected ${day(a.created_at)}`, el('small', { textContent: limitsText(a, names) })),
      el('button', { textContent: 'Disconnect', ariaLabel: `Disconnect ${a.name}`, onclick: (e) => attempt(() => once(e.target, async () => {
        await api(`/api/assistants/${a.id}`, { method: 'DELETE' });
        await refresh();
        $('assistant-name').focus();
      })) }))));
    if (!assistants.length) stop();
    else if (!watching) watch();
  }
  const refresh = async () => {
    const all = await json('/api/assistants');
    if (all.assistants.some((a) => a.restaurants)) await restaurants().catch(() => {});
    list(all);
  };
  async function attempt(work) {
    showFormError($('connect'), $('assistants-error'));
    try { await work(); } catch (err) { showFormError($('connect'), $('assistants-error'), err); }
  }

  let guest = true;
  $('open-assistants').addEventListener('click', () => {
    $('new-token').hidden = true;
    $('new-token-value').value = $('mcp-setup').value = '';
    $('assistants-guest').hidden = !guest;
    $('assistants-body').hidden = guest;
    $('until').min = new Date().toISOString().slice(0, 10);
    $('assistants').showModal();
    if (!guest) attempt(async () => { await restaurants(); await refresh(); });
  });
  /** The restaurants that deliver to this user, to pick from. Loaded once. */
  async function restaurants() {
    if (names.size) return;
    const found = (await json('/api/restaurants?limit=20')).restaurants;
    names = new Map(found.map((r) => [r.restaurant_id, r.name]));
    $('restaurant-choices').replaceChildren(...found.map((r) => el('label', {},
      el('input', { type: 'checkbox', name: 'restaurant', value: r.restaurant_id }), ` ${r.name}`)));
  }
  $('close-assistants').addEventListener('click', () => $('assistants').close());
  $('connect').addEventListener('submit', (e) => {
    e.preventDefault();
    attempt(() => once(e.submitter, async () => {
      const chosen = [...document.querySelectorAll('[name=restaurant]:checked')].map((c) => c.value);
      const until = $('until').value && new Date(`${$('until').value}T23:59:59`).toISOString(); // the end of that day, where the person is
      const { token } = await json('/api/assistants', { method: 'POST', body: {
        name: $('assistant-name').value, max_day: Number($('max-day').value) || null, until: until || null, restaurants: chosen.length ? chosen : null,
      } });
      $('connect').reset();
      $('choose-restaurants').open = false; // so the new token is in view
      $('mcp-address').value = `${location.origin}/mcp`;
      $('new-token-value').value = token;
      $('mcp-setup').value = JSON.stringify({ mcpServers: { twiggy: { type: 'http', url: `${location.origin}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
      $('new-token').hidden = false;
      $('new-token-value').select();
      await refresh();
    }));
  });
  for (const [button, field] of [['copy-token', 'new-token-value'], ['copy-setup', 'mcp-setup']]) {
    const text = $(button).textContent;
    $(button).addEventListener('click', () => attempt(async () => {
      await navigator.clipboard.writeText($(field).value);
      $(button).textContent = 'Copied';
      setTimeout(() => { $(button).textContent = text; }, 2000);
    }));
  }
  $('ask-first').addEventListener('change', (e) => attempt(async () => {
    const wanted = e.target.checked;
    e.target.checked = !wanted; // shows what the server holds until it agrees
    list(await json('/api/assistants', { method: 'PUT', body: { ask_first: wanted } }));
  }));

  return {
    /** Guests have no account to come back to, so they cannot connect an assistant. */
    async start(user) {
      guest = !user.email;
      names = new Map(); // this person may live in another city
      if (!guest) await refresh();
    },
    stop,
  };
}
