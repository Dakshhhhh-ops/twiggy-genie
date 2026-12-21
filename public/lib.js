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
