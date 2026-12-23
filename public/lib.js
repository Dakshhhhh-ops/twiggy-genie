/** Builds elements with textContent, so text from the server, a friend or the model can never become HTML. */
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  if (/[\u0900-\u097f]/.test(props.textContent)) node.lang = 'hi'; // so a screen reader reads Hindi letters with a Hindi voice
  node.append(...children);
  return node;
}
export const STAGES = { PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Being prepared', OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };
export const rupees = (n) => `₹${n.toLocaleString('en-IN')}`;
/** Every amount in a text the way rupees() writes it: "₹4090" becomes "₹4,090". */
export const tidyAmounts = (text) => text.replace(/₹\s?(\d+)(?!,?\d)/g, (_, n) => rupees(Number(n)));

/** Server messages are also read by models. For a person, this takes out ids such as (D0621), status codes and tips for a model such as "Call preview_order". */
export function forPerson(text) {
  return tidyAmounts(text)
    .replace('This confirmation id is unknown or expired.', 'This question is no longer open. Review the order again.')
    .replace(/ ?\(?\b[DR]\d{3,4}\b\)?/g, '')
    .replace(/\b[A-Z]+(?:_[A-Z]+)*\b/g, (word) => STAGES[word]?.toLowerCase() ?? word)
    .replaceAll('tree_nut', 'tree nut')
    .replace(/(^|[.;:])\s*[^.;:\n]*(?:\b[a-z]+_[a-z]+\b|suggest an alternative|ask the user|do not ask again|use mode)[^.;:\n]*\.?/gi, (_, end) => end && '.')
    .replace(/\bthe user's\b/gi, 'your').replace(/\bthe user is\b/gi, 'you are').replace(/\bthe user (allow|let)s\b/gi, 'you $1').replace(/\bthe user\b/gi, 'you')
    .replace(/(^|[.!?] )([a-z])/g, (_, start, letter) => start + letter.toUpperCase())
    .trim();
}
/** Input the server refused comes as "budget: Too big: ...; email: ...". This says it in a sentence, for the field of that name. */
const FIELD_ERRORS = {
  budget: 'The budget must be a whole number from ₹1 to ₹10,00,000.', address: 'The address needs 3 to 300 letters.',
  email: 'Write a full email address, such as name@example.com.', password: 'The password needs at least 8 characters.',
  name: 'The name needs 1 to 40 letters.', max_day: 'The most for a day must be a whole number from ₹1 to ₹1,00,000.', until: 'The last day must be in the future.',
};
const FIELDS_OF = { bad_login: ['email', 'password'], email_taken: ['email'] }; // error code -> the fields it is about
/** Shows a form's error, or clears it, and ties it to the fields it is about. */
export function showFormError(form, node, err) {
  node.textContent = err?.message ?? '';
  for (const field of form.elements) { field.removeAttribute('aria-invalid'); field.removeAttribute('aria-describedby'); }
  const wrong = (err?.fields ?? []).map((name) => form.elements[name]).filter((field) => field instanceof Element);
  for (const field of wrong) { field.setAttribute('aria-invalid', 'true'); field.setAttribute('aria-describedby', node.id); }
  wrong[0]?.focus();
}
/** When the button that was used is gone, the keyboard focus goes to what came in its place. */
export function refocus(node) {
  if (document.activeElement !== document.body) return;
  if (node.tabIndex < 0) node.tabIndex = -1;
  node.focus({ preventScroll: true });
}

/** The button for a yes. The second question appears where the first was, so its button waits a second and says something else: a double click answers one question. */
export function yesButton(text, again, onclick) {
  const button = el('button', { className: 'primary', textContent: again ? `${text} (second yes)` : text, disabled: !!again, onclick });
  if (again) setTimeout(() => { button.disabled = false; }, 1000);
  return button;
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
  const { message = 'Twiggy could not be reached. Please try again.', ...data } = await res.json().catch(() => ({}));
  const fields = FIELDS_OF[data.error] ?? message.split('; ').map((part) => /^(\w+): /.exec(part)?.[1]).filter((name) => name in FIELD_ERRORS);
  const text = data.error === 'bad_request' && fields.length
    ? fields.map((f) => FIELD_ERRORS[f]).join(' ')
    : forPerson(message) || 'That did not work. Please try again.';
  throw Object.assign(new Error(text), data, { fields, status: res.status });
}
/** Runs `work` with its button switched off, so a double click cannot send the same request twice. */
export async function once(button, work) {
  if (button.disabled) return;
  button.disabled = true;
  try { await work(); } finally {
    button.disabled = false;
    if (button.isConnected) refocus(button); // switching it off took the keyboard focus away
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
  el('summary', { textContent: 'Checked by Twiggy for this cart' }), el('ul', {}, ...checks.map((c) => el('li', { textContent: tidyAmounts(c), className: /none set|asked twice/.test(c) ? 'plain' : '' })))) : '');
