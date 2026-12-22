/** Builds elements with textContent, so text from the server, a friend or the model can never become HTML. */
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}
/** One request. Every failure becomes an error with a sentence for a person, and the HTTP status when there was an answer. */
export async function request(path, { method = 'GET', body, headers, signal } = {}) {
  const res = await fetch(path, {
    method, signal, body: body && JSON.stringify(body), headers: { ...(body && { 'content-type': 'application/json' }), ...headers },
  }).catch((err) => {
    if (signal?.aborted) throw err;
    throw new Error('Twiggy could not be reached. Check your internet connection and try again.');
  });
  if (res.ok) return res;
  const data = await res.json().catch(() => ({}));
  throw Object.assign(new Error('Twiggy could not be reached. Please try again.'), data, { status: res.status });
}
/** Runs `work` with its button switched off, so a double click cannot send the same request twice. */
export async function once(button, work) {
  if (button.disabled) return;
  button.disabled = true;
  try { await work(); } finally {
    button.disabled = false;
    if (document.activeElement === document.body) button.focus(); // switching it off took the keyboard focus away
  }
}
/** Server-sent events, read with fetch so that tokens stay in headers and out of the URL. */
export async function* events(res) {
  let buffer = '';
  for await (const text of res.body.pipeThrough(new TextDecoderStream())) {
    const parts = (buffer + text).split('\n\n');
    buffer = parts.pop();
    for (const p of parts) yield JSON.parse(p.slice(6));
  }
}
/** The checks the server ran for this exact cart, shown next to every yes. The text comes from server code, not the model.
 * On a small screen they start closed, so that the dish, the address and the allergens stay in view above the button. */
export const checkList = (checks = []) => (checks.length ? el('details', { className: 'checks', open: !matchMedia('(max-width: 820px), (max-height: 500px)').matches },
  el('summary', { textContent: 'Checked by Twiggy for this cart' }), el('ul', {}, ...checks.map((c) => el('li', { textContent: c })))) : '');
