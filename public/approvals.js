// Orders that an outside assistant asked for: the request card, and the dialog that connects assistants.
const $ = (id) => document.getElementById(id);

/** `el`, `api`, `json` and `events` come from app.js. `onOrder` runs after an approval has placed an order. */
export function setUpApprovals({ el, api, json, events, onOrder }) {
  let watching = null, clock = null;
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
    const heading = el('h2', { tabIndex: -1, textContent: again ? `Check once more: ₹${request.total}` : `${request.assistant} wants to order for ₹${request.total}` });
    const left = el('p', {}), problem = el('p', { className: 'bad' });
    problem.setAttribute('role', 'alert');
    const approve = el('button', { className: 'primary', textContent: again ? `Yes, place the ₹${request.total} order` : `Approve ₹${request.total} order` });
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
      clear('Declined. Nothing was ordered.');
      $('message').focus();
    });
    const tick = () => {
      const s = Math.max(0, Math.round((ends - Date.now()) / 1000));
      left.textContent = s ? `Time left: ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : 'This request has run out of time. Nothing was ordered.';
      approve.disabled ||= !s;
    };
    card.replaceChildren(
      heading,
      el('p', { textContent: again ? request.will_ask_twice_because.join(' ') : 'Nothing is ordered until you approve it here.' }),
      ...request.items.map((i) => el('div', { className: 'line' },
        el('b', { textContent: `${i.quantity} x ${i.name}` }), el('span', { className: 'price', textContent: `₹${i.line_total}` }))),
      el('div', { className: 'total' }, el('span', { textContent: 'Total' }), el('span', { textContent: `₹${request.total}` })),
      el('dl', {}, ...[
        ['Contains', request.allergens.join(', ').replaceAll('_', ' ') || 'none of the allergens we track'],
        ['From', `${request.restaurant_name}, about ${request.eta_minutes} minutes`],
        ['To', request.address], ['Asked by', request.assistant],
      ].flatMap(([name, value]) => [el('dt', { textContent: name }), el('dd', { textContent: value })])),
      left, problem, el('div', { className: 'actions' }, decline, approve));
    tick();
    clock = setInterval(tick, 1000);
    document.title = `Approve ₹${request.total}? ${title}`;
    // The focus never jumps to Approve, so a key pressed while typing elsewhere cannot approve anything.
    if (takeFocus) heading.focus();
    else say(`${request.assistant} wants to order for ₹${request.total}. Review it at the top of the page.`);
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
          if (waiting && key !== shown) show(waiting);
          // Closed elsewhere. A card that shows an error, or that this page already closed, stays as it is.
          if (!waiting && shown && card.querySelector('.primary')) clear('The request is closed.');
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
      el('span', { textContent: `${a.name}, connected ${new Date(a.created_at).toLocaleDateString()}` }),
      el('button', { textContent: 'Disconnect', ariaLabel: `Disconnect ${a.name}`, onclick: () => attempt(async () => {
        await api(`/api/assistants/${a.id}`, { method: 'DELETE' });
        await refresh();
        $('assistant-name').focus();
      }) }))));
    if (!assistants.length) stop();
    else if (!watching) watch();
  }
  const refresh = async () => list(await json('/api/assistants'));
  async function attempt(work) {
    $('assistants-error').textContent = '';
    try { await work(); } catch (err) { $('assistants-error').textContent = err.message; }
  }

  let guest = true;
  $('open-assistants').addEventListener('click', () => {
    $('new-token').hidden = true;
    $('new-token-value').value = '';
    $('assistants-guest').hidden = !guest;
    $('assistants-body').hidden = guest;
    $('assistants').showModal();
    if (!guest) attempt(refresh);
  });
  $('close-assistants').addEventListener('click', () => $('assistants').close());
  $('connect').addEventListener('submit', (e) => {
    e.preventDefault();
    attempt(async () => {
      const { token } = await json('/api/assistants', { method: 'POST', body: { name: $('assistant-name').value } });
      $('assistant-name').value = '';
      $('mcp-address').value = `${location.origin}/mcp`;
      $('new-token-value').value = token;
      $('new-token').hidden = false;
      $('new-token-value').select();
      await refresh();
    });
  });
  $('copy-token').addEventListener('click', () => attempt(async () => {
    await navigator.clipboard.writeText($('new-token-value').value);
    $('copy-token').textContent = 'Copied';
    setTimeout(() => { $('copy-token').textContent = 'Copy token'; }, 2000);
  }));
  $('ask-first').addEventListener('change', (e) => attempt(async () => {
    const wanted = e.target.checked;
    e.target.checked = !wanted; // shows what the server holds until it agrees
    list(await json('/api/assistants', { method: 'PUT', body: { ask_first: wanted } }));
  }));

  return {
    /** Guests have no account to come back to, so they cannot connect an assistant. */
    async start(user) {
      guest = !user.email;
      if (!guest) await refresh();
    },
    stop,
  };
}
