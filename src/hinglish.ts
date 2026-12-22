// Hinglish spellings, typed or as speech engines write them (hi-IN returns Devanagari), and the one word the rules below look for.
// Devanagari is written without nukta dots and with ं for ँ, because plain() rewrites the text that way first.
const HINGLISH: [word: string, spellings: string][] = [
  ['nahi', 'na+h[ie]+n?|nhi|nai|नहीं|नही'], ['mat', 'मत'], ['na', 'ना|न'],
  ['haan', 'haan?|han|हां|हा'], ['ji', 'जी'], ['bhai', 'bhaiya|bro|भाई|भैया'], ['yes', 'यस'], ['ok', 'ओके'], ['please', 'plz|pls|प्लीज'],
  ['kar do', '(?:kar|kr) ?(?:do|de|den|dein|dijiye|dijiyega|dena)|karo|कर ?(?:दो|दे|दें|दीजिए|दीजिये|देना)|करो'],
  ['kar do', '(?:bhej|mang[wv]a|manga|laga) ?(?:do|dijiye)|(?:भेज|मंगवा|मंगा|लगा) ?(?:दो|दीजिए|दीजिये)'],
  ['theek hai', '(?:th(?:ee|i)k|tee?k) (?:hai|h)|ठीक है'], ['bilkul', 'बिल्कुल|बिलकुल'], ['chalega', 'चलेगा'], ['abhi', 'अभी'],
  ['order', 'ऑर्डर|आर्डर'], ['cancel', 'radd|rad(?= (?:kar|kr|ho))|कैंसल|कैंसिल|कैन्सल|कैन्सिल|रद्द'], ['gluten allergy', 'co?eliac'], ['confirm', 'कन्फर्म|कंफर्म'],
  ['se', 'से'], ['ke', 'के'], ['ki', 'की'], ['ka', 'का'], ['hai', 'hain|h|है|हैं'], ['ho', 'हो'], ['to', 'toh|तो'], ['aur', 'और'], ['ya', 'या'], ['bhi', 'भी'],
  ['hoon', 'hoo|hun?|हूं'], ['hum', 'ham|हम'], ['mujhe', 'mujhko|muje|मुझे|मुझको'], ['bahut', 'bohot|bahot|bhot|बहुत'],
  ['bina', 'bin|bagair|बिना|बगैर'], ['mana', 'मना'], ['chahiye', 'chaiye|chahie|चाहिए|चाहिये'], ['wala', 'wal[ie]|वाला|वाली|वाले'],
  ['khata', 'kha+t[aie]|खाता|खाती|खाते'], ['khana', 'kha+n[ae]|खाना|खाने|भोजन'], ['dalna', 'da+l(?:na|o|e)|डालना|डालो'],
  ['andar', 'andr|bhitar|अंदर|अन्दर|भीतर'], ['kam', 'कम'], ['tak', 'तक'], ['zyada', 'jyada|zada|ज्यादा'], ['mein', 'me|में'],
  ['rs', 'rupees?|rupa[iy]?y?[ae]|रुपये|रुपए|रुपया|रु'], ['minute', 'मिनट'], ['budget', 'बजट'],
  ['vegetarian', 'sha+kaha+ri|शाकाहारी|वेजिटेरियन'], ['nonveg', 'non[ -]?veg(?:etarian)?|ma+nsaha+ri|ma+ns|maas|meat|मांसाहारी|मांस|नॉनवेज|नॉन वेज|मीट'],
  ['sirf', 'सिर्फ'], ['veg', 'वेज'], ['jain', 'जैन'],
  ['allergy', 'allerg(?:ic|ies)|all?[ea]r[gj](?:y|i|ic)|intoleran(?:t|ce)|एलर्जी|एलर्जिक|अलर्जी'], ['problem', 'dikkat|pareshani|दिक्कत|परेशानी|प्रॉब्लम'],
  ['peanut', 'm(?:oo|u)[nm]?g?[ -]?(?:ph|f)al+(?:i|ee|y|iya+n?|iyon)|singdana|penuts?|मू[ं]?गफली|मुंगफली|मूंगफलियां|मूंगफलियों|पीनट|पीनट्स'],
  ['egg', 'and[ae]y?|an?ndon|अंडा|अंडे|अंडों|अण्डा|अण्डे|अण्डों|एग'], ['egg free', 'eggless|एगलेस'],
  ['milk', 'doo?dh|dudh|दूध|मिल्क|dairy products?|डेयरी|डेरी|लैक्टोज'],
  ['gluten', 'ge+hun?|gehoo|maida|atta|गेहूं|मैदा|आटा|ग्लूटेन'],
  ['tree nut', 'ka+ju|bada+m|akhrot|pista|mewa|dry ?fruits?|walnuts?|pistachios?|hazelnuts?|pecans?|cashews|almonds|काजू|बादाम|अखरोट|पिस्ता|मेवा|मेवे'],
  ['nuts', 'नट्स'], ['soy', 'soya ?beans?|soybeans?|सोया|सोयाबीन'], ['shellfish', 'jh[ie]+ng[ae]|kekd[ae]|lobster|झींगा|झींगे|केकड़ा|केकडा|प्रॉन'],
];
const NUMBERS: [n: number, spellings: string][] = [
  [1, 'ek|one|एक'], [1.5, 'dedh|डेढ'], [2, 'do|two|दो'], [2.5, 'dhai|ढाई'], [3, 'teen|three|तीन'], [4, 'cha+r|four|चार'], [5, 'pa+nch|five|पांच'],
  [6, 'che+|chhe+|six|छह|छे'], [7, 'sa+t|seven|सात'], [8, 'a+th|eight|आठ'], [9, 'nau|nine|नौ'],
];
/** \b only knows Latin letters, so whole words are found by what is not beside them. */
export const whole = (spellings: string) => new RegExp(`(?<![\\p{L}\\p{M}\\d])(?:${spellings})(?![\\p{L}\\p{M}])`, 'gu');
const REPLACE: [RegExp, string][] = [
  ...NUMBERS.flatMap(([n, w]): [RegExp, string][] => [[whole(`(?:${w}) (?:sau|hundred|सौ)`), `${n * 100}`], [whole(`(?:${w}) (?:haza+r|thousand|हजार)`), `${n * 1000}`]]),
  ...HINGLISH.map(([word, w]): [RegExp, string] => [whole(w.normalize('NFD').replace(/\u093c/g, '')), word]),
];

/** Lower case, one script and one spelling per known word. Other words stay as they are. */
export function plain(text: string): string {
  const t = text.toLowerCase().normalize('NFD').replace(/[\u093c\u200c\u200d@]/g, '').replace(/\u0901/g, '\u0902').replace(/’/g, "'").replace(/।/g, '.')
    .replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966)).replace(/\s+/g, ' ');
  return REPLACE.reduce((s, [from, to]) => s.replace(from, to), t);
}
