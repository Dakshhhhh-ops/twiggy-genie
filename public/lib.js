/** Builds elements with textContent, so text from the server, a friend or the model can never become HTML. */
export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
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
/** The checks the server ran for this exact cart, shown next to every yes. The text comes from server code, not the model. */
export const checkList = (checks = []) => (checks.length ? el('details', { className: 'checks', open: true },
  el('summary', { textContent: 'Checked by Twiggy for this cart' }), el('ul', {}, ...checks.map((c) => el('li', { textContent: c })))) : '');
