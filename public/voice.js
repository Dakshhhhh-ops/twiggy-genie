// Speech in and out with what the browser already has. No audio reaches our server, only the text.
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
export const canListen = !!Recognition;
export const canSpeak = 'speechSynthesis' in window;

const PROBLEMS = {
  'not-allowed': 'The microphone is blocked. Allow it in the browser\'s site settings, or type instead.',
  'service-not-allowed': 'This browser\'s speech service is off or lacks this language. Try the other language, or type.',
  'language-not-supported': 'This browser cannot understand this language. Try the other one, or type.',
  'audio-capture': 'No microphone was found. You can type instead.',
  network: 'The browser\'s speech service could not be reached. You can type instead.',
};
let session = null; // the recognition in progress; events from any other one are ignored

export const listening = () => !!session;
export const finishListening = () => session?.stop(); // what was heard so far still arrives

/** Listens for one sentence. onText gets the words so far; onEnd gets the final text, or '' and a problem to show. */
export function listen(lang, onText, onEnd) {
  hush();
  // iOS only lets a page speak later if it first spoke during a tap, and this is that tap.
  if (canSpeak) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
  const mine = session = Object.assign(new Recognition(), { lang, interimResults: true });
  let final = '', problem = 'I did not hear anything. Tap the mic and try again.';
  mine.onresult = (e) => {
    if (session !== mine) return;
    const results = [...e.results];
    final = results.filter((r) => r.isFinal).map((r) => r[0].transcript).join(' ').trim();
    onText(results.map((r) => r[0].transcript).join(' ').trim());
  };
  mine.onerror = (e) => { problem = PROBLEMS[e.error] ?? problem; };
  mine.onend = () => {
    if (session !== mine) return;
    session = null;
    onEnd(final, final ? '' : problem);
  };
  try { mine.start(); } catch { mine.onend(); }
}

/** Drops what is being heard and stops talking. */
export function hush() {
  const old = session;
  session = null;
  old?.abort();
  if (canSpeak) speechSynthesis.cancel();
}

/** A shorter version for the ear. It never says "yes", and leaves out the address, which others could overhear. */
export const spoken = (text) => text
  .replace(/, to [^\n]*?(?=\. (?:Contains |It has none |Note:|Reply yes))/, '')
  .replace(/Reply yes[^.]*\./, 'Check the screen, then tap the green button to order.')
  .replace(/₹\s?([\d,]*\d)/g, '$1 rupees').replace(/(\d+) x /g, '$1 ').replace(/\b[DR]\d{3,}\b|[()*_#]/g, '').replace(/\s+/g, ' ').trim();

export function speak(text) {
  if (!canSpeak || session) return; // never talk into an open microphone
  speechSynthesis.cancel();
  const words = new SpeechSynthesisUtterance(spoken(text));
  words.lang = /[\u0900-\u097f]/.test(text) ? 'hi-IN' : 'en-IN';
  speechSynthesis.speak(words);
}
