// The food-safety rules. Pure functions: no database, no model, nothing a prompt can change.
import { plain, whole } from './hinglish.ts';

export class AppError extends Error {
  code: string; status: number;
  constructor(code: string, message: string, status = 400) { super(message); this.code = code; this.status = status; }
}
/** One way to write an amount wherever a person may read it: ₹1,343. */
export const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;
/** One line per chat turn and per MCP request, for the log of a running server: who called what and how long it took, never what anyone wrote.
 *  Off until the real server starts, so tests and eval scripts, which start the app themselves, print only their own reports. */
export const requestLog = { on: false, line(text: string) { if (this.on) console.log(text); } };
/** An unexpected error, for our log: its code and message only. The whole error can carry query values such as chat text. */
export const logError = (e: unknown) => console.error(`error ${(e as { code?: string })?.code ?? ''}: ${(e as Error)?.message ?? e}`);

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];
export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

const ALIASES: Record<string, Allergen[]> = {
  peanuts: ['peanut'], groundnut: ['peanut'], groundnuts: ['peanut'],
  nut: ['peanut', 'tree_nut'], nuts: ['peanut', 'tree_nut'], tree_nuts: ['tree_nut'], cashew: ['tree_nut'], cashews: ['tree_nut'], almond: ['tree_nut'], almonds: ['tree_nut'], walnut: ['tree_nut'], walnuts: ['tree_nut'], pistachio: ['tree_nut'], pistachios: ['tree_nut'], hazelnut: ['tree_nut'], hazelnuts: ['tree_nut'], treenut: ['tree_nut'], treenuts: ['tree_nut'],
  milk: ['dairy'], lactose: ['dairy'], wheat: ['gluten'], soya: ['soy'], soybean: ['soy'], soybeans: ['soy'], eggs: ['egg'],
  prawn: ['shellfish'], prawns: ['shellfish'], shrimp: ['shellfish'], shrimps: ['shellfish'], crab: ['shellfish'], crabs: ['shellfish'], lobster: ['shellfish'], shell_fish: ['shellfish'], crustacean: ['shellfish'], crustaceans: ['shellfish'],
};
// In a list of allergies these foods can only mean dairy. In a chat sentence they may be a dish someone wants, so they are not in ALIASES.
const DAIRY_FOODS = ['paneer', 'cheese', 'curd', 'dahi', 'ghee', 'butter', 'cream', 'yogurt', 'yoghurt', 'malai'];

/** Unknown allergens are an error: ignoring one silently would be unsafe, since dishes are not labelled for it. */
export function parseAllergens(input: string[]): Allergen[] {
  const out = new Set<Allergen>();
  for (const raw of input) {
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    const found = (ALLERGENS as readonly string[]).includes(key) ? [key as Allergen] : Object.hasOwn(ALIASES, key) ? ALIASES[key] : DAIRY_FOODS.includes(key) ? ['dairy' as const] : undefined;
    if (!found) throw new AppError('unknown_allergen', `Dishes are not labelled for "${raw}". Known allergens: ${ALLERGENS.join(', ')}.`);
    found.forEach((a) => out.add(a));
  }
  return [...out].sort();
}

/** True for "peanuts" when peanut is already in the list, so the word is a limit and not part of a dish name. */
export function namesAllergen(word: string, allergens: string[]): boolean {
  const found = (ALLERGENS as readonly string[]).includes(word) ? [word] : Object.hasOwn(ALIASES, word) ? ALIASES[word] : [];
  return found.length > 0 && found.every((a) => allergens.includes(a));
}

/** Why this person must not be served this dish, or null when it is fine. */
export function blockedReason(dish: Dish, diet: Diet, allergens: string[]): string | null {
  const hit = dish.allergens.filter((a) => allergens.includes(a));
  if (hit.length) return `contains ${hit.join(', ')}, which is on the user's allergen list`;
  if (diet === 'jain' && !(dish.veg_type === 'veg' && dish.jain_friendly)) return 'is not Jain-friendly';
  if (diet === 'veg' && dish.veg_type !== 'veg') return `is ${dish.veg_type}, and the user is vegetarian`;
  if (diet === 'eggetarian' && dish.veg_type === 'nonveg') return 'is non-vegetarian, and the user is eggetarian';
  return null;
}

export const CITIES: Record<string, [lat: number, lng: number]> = {
  Bengaluru: [12.968, 77.5871], Pune: [18.5116, 73.8745], Mumbai: [19.059, 72.8782],
  Chennai: [13.0689, 80.2747], Delhi: [28.6225, 77.2146], Hyderabad: [17.3892, 78.4804],
};

/** Straight-line distance, stretched 1.3x for roads, at 25 km/h. */
export function travelMinutes(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  const km = 2 * 6371 * Math.asin(Math.sqrt(h));
  return Math.ceil((km * 1.3 * 60) / 25);
}

export const LIFECYCLE = [['PLACED', 0], ['ACCEPTED', 15], ['PREPARING', 45], ['OUT_FOR_DELIVERY', 120], ['DELIVERED', 240]] as const;
export type OrderStatus = (typeof LIFECYCLE)[number][0] | 'CANCELLED';

/** The simulator: status is a function of elapsed time, so it survives restarts and needs no background worker. */
export function orderStatus(placedAt: Date, cancelledAt: Date | null, now = new Date()): OrderStatus {
  if (cancelledAt) return 'CANCELLED';
  const secs = (now.getTime() - placedAt.getTime()) / 1000;
  return LIFECYCLE.findLast(([, start]) => secs >= start)?.[0] ?? 'PLACED';
}

const KNOWN = [...ALLERGENS, ...Object.keys(ALIASES)].sort((a, b) => b.length - a.length);
const KNOWN_WORD = new RegExp(`\\b(${KNOWN.join('|').replaceAll('_', '[ _-]')})\\b`, 'g');
const AND = '(?:and|or|nor|aur|ya|&)';
const LIST = `@\\w+(?:(?:\\s*,\\s*|\\s+)(?:${AND}\\s+)?@\\w+)*`;
// After "no", a comma may start the order itself: "no peanuts, egg biryani please" must not ban egg.
const NO_LIST = `@\\w+(?:\\s*,?\\s*${AND}\\s+@\\w+|\\s*,\\s*@\\w+(?=\\s*(?:$|[,.;!?]|${AND}\\b)))*`;
/** The foods before the last one may be unknown to us: "no sesame, onion or @peanut". */
const OTHERS = `(?:(?!(?:thanks?|problem|worries|issues?|rush)\\b)\\w+(?:\\s*,\\s*\\w+){0,4}\\s*,?\\s*${AND}\\s+)?`;
const NOT_NEGATED = '(?!\\s+(?:hai\\s+)?(?:nahi|not)\\b)';
/** Every way we know to rule an allergen out. "Do not eat" counts like "allergic to": hiding too much is the safe mistake. */
const AVOIDS = [
  `\\b(?:no|without|avoid|bina|exclude|skip|hold|hate|dislike|leave out|keep out|free (?:of|from)|nothing (?:with|containing)|(?:don't|dont|do not|can't|cant|cannot|never) (?:eat|have|want|add|put|tolerate|digest|like))\\s+(?:(?:any|all|the|both)\\s+)*${OTHERS}${NO_LIST}`,
  `\\b(?:keep|leave)\\s+(?:(?:any|all|the)\\s+)*${LIST}\\s+(?:out|away|off)\\b`,
  `${LIST}\\s+(?:is|are)\\s+(?:not (?:allowed|ok|okay|fine)|off limits)\\b`,
  `(?<!\\b(?:no|not) )\\ballergy\\s+(?:to|of|from|:)\\s*(?:(?:any|all|the|both)\\s+)*${LIST}`,
  `\\ballergy\\s+(?:hai|hoon)\\s+(?:mujhe\\s+)?${LIST}(?=\\s+(?:se|ki|ka)\\b)`, // allergy hai moongfali se
  `${LIST}[ -]free\\b`,
  `${LIST}[ -](?:(?:se|ki|ka|ke|mujhe|bahut|bhi|khana|severe|strong)\\s+)*(?:allergy|problem)\\b${NOT_NEGATED}`, // moongfali se allergy hai
  `${LIST}\\s+ke bina\\b`,
  `${LIST}\\s+(?:(?:bilkul|bhi|kabhi|wala|allowed|ho|hai|to|kha\\w*|pee\\w*|dalna)\\s+)*(?:nahi|mat|na (?:ho|dalna)|mana|avoid)\\b(?!\\s+bhool)`, // anda nahi khata
].map((p) => new RegExp(p, 'g'));

// An allergy is too serious for sentence patterns: "allergic to fish and peanuts" must not lose the peanuts because fish is unknown.
// So first the clear denials go, then every allergen in a sentence about an allergy counts, except foods the user plainly wants.
/** What a food is made of, read only when the message is about an allergy: "no paneer" is a taste, "allergic to paneer" is dairy. */
const MADE_OF: [food: Allergen, names: string][] = [
  ['dairy', 'paneer|cheese|curd|dahi|ghee|makhan|malai|cream|yogh?urt|whey|(?<!peanut )butter|पनीर|दही|घी|मक्खन|मलाई'],
  ['gluten', 'bread|roti|naan|suji|rava'], ['soy', 'tofu'], ['egg', 'omelett?e|mayo(?:nnaise)?'],
  ['shellfish', 'seafood|squid|oysters?|shell fish|सीफूड'],
];
const NO_ALLERGY = /\b(?:no|not|(?:don't|dont|do not) have(?: an?| any)?)(?: known| really| actually| an?)? allergy\b/;
const EXCEPT = /\b(?:no|not) allergy (?:to (?:anything|any \w+) )?(?:else )?(?:except|other than|apart from|besides|but)(?: for| to)? (?=@)/g;
const DENIED = new RegExp([
  `\\b(?:no|not|(?:don't|dont|do not) have(?: an?| any)?)(?: known)? @\\w+ allergy\\b`,
  `\\b(?:(?:no|not)(?: known| really| actually)?|(?:don't|dont|do not) have(?: an?| any)) allergy (?:to|of|from) (?:any |all |the )*${LIST}`,
  `${LIST} (?:(?:se|ki|ka|ke|mujhe|koi|bhi) )*allergy (?:hai )?(?:nahi|not)\\b`,
].join('|'), 'g');
// Danger said without the word "allergy" counts the same: "peanuts could kill me", "egg gives me hives". plain() spells "me" as "mein".
const ABOUT_ALLERGY = /\ballergy\b|\bmakes? me(?:in)? (?:\w+ )?(?:sick|ill|unwell)\b|\banaphyla|\b(?:can|could|will|would|might|may) (?:\w+ )?kill me(?:in)?\b|\b(?:deadly|dangerous|fatal|harmful|bad) (?:for|to) (?:me(?:in)?|us)\b|\breact(?:s|ions?)?\b|\bsensitive to\b|\b(?:hospital|epipen|hives|rash|shock)\b|\bthroat (?:closes|swells)\b|\bupsets? my stomach\b|\bjaan ja sakti\b/;
const WANTED = /\b(?:love|can (?:eat|have)) (?:some |an? |the )?@\w+|@\w+ (?:is |are |hai )?(?:fine|ok|okay|chalega)\b|@\w+ (?:fried )?(?:biryani|curry|rice|rolls?|fry|masala|noodles|manchurian|thali|paratha|upma|dosa|salad|chaat|brownie|cake|chikki|custard|tikka|bowl)\b/g;

/** The person clearly asks for the food: "I want eggs", "prawns please", "anda chahiye". Used only to decide whether to ask. */
const WISH = /\b(?:love|like|want|craving|need|get|give|bring|order|add|extra)(?: to (?:eat|have|try))? (?:(?:some|an?|the|me(?:in)?|us|\d+|boiled|fried|more) )*@\w+|@\w+ (?:bhi )?(?:please|chahiye|kar do|dalna|wala \w+)\b|\bshow (?:me(?:in)? )?(?:some |any )?@\w+|@\w+ (?:dish(?:es)?|items?|options?)\b/g;
/** With one of these beside it, even a dish name is not a clear wish: "don't give me peanut chikki", "I want eggs removed". */
const REJECTS = /\b(?:nahi|mat|never|\w+n't|dont|cant|wont|cannot|(?:do|did|can|could|should|would|will|must) not|no more|without|bina|avoid|stop\w*|die|kill\w*|poison\w*|ill|sick|mar|out|away|gone|off|remov\w*|exclud\w*|nowhere|zero)\b/;
const DANGER = /\b(?:allergy|deadly|fatal|dangerous|die|dies|kill\w*|poison\w*|hospital|sick|ill|tabiyat|mar ja\w*|ulti)\b/;
/** The message speaks against the food in some way, so it is never read as a wish for it. */
export const rejects = (text: string) => REJECTS.test(plain(text));

const HINDI_BUDGET = /(?<![\d:.,])(\d[\d,]{2,}|\d+(?=\s*rs)|(?<=₹\s*)\d+)\s*(?:rs\.?\s*)?(?:ke (?:andar|under|neeche|niche)|se (?:kam|neeche|niche|zyada (?:nahi|mat|na))|tak|max(?:imum)?|or less|ka budget|(?<=rs\.? )mein)(?!\w)/;
const BUDGET = /(?<!\b(?:ke|not) )(?:\b(?:under|below|within|less than|cheaper than|(?:not|no) (?:more than|above|over)|at most|up ?to|max(?:imum)?|budget(?: is| of| hai)?(?: around| about)?|between (?:₹|rs\.? )?\d[\d,]* (?:and|to|aur))|<=?)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]+)(?![\d,]|\s*(?:min|sec|km|m\b|met(?:er|re)|star|hour|ghant|k?cal|g\b|gram|dish|item|plate|piece|people|person))/;
/** Ways to say "I am vegetarian", in English or Hinglish. "Only veg biryani" names a dish, so it is not here. */
const VEG = [
  `\\b(?:i am|i'm|im|we are|we're)\\s+(?:(?:an?|all|both|pure|strict|strictly|totally)\\s+)*veg(?:etarians?)?\\b`,
  `\\b(?:eat|want|need|have) only (?:pure )?veg(?:etarian)?\\b`,
  `(?<!\\b(?:not|don't|dont) )\\bonly (?:eat|want|have|take) (?:pure )?veg(?:etarian)?\\b`,
  `\\bveg(?:etarian)? (?:food )?only\\b`,
  `\\bonly (?:pure )?veg(?:etarian)? (?:food )?for (?:me(?:in)?|us)\\b`,
  `\\b(?:strictly|sirf) (?:pure )?veg(?:etarian)?(?=\\s*(?:$|[.,!;]|please|food|khana|hai|for))`, // sirf veg please
  `(?<!\\bnot (?:on )?(?:an? )?)\\bveg(?:etarian)? diet\\b`, // I follow a vegetarian diet
  `^(?:only |pure )?veg(?:etarian)?(?: food)?(?: please)?[.!]?$`, // the whole message is "veg please"
  `\\b(?:no|without|avoid|(?:don't|dont|do not|can't|cant|cannot|never) (?:eat|have|want)) (?:any )?nonveg\\b`,
  `(?<!\\bnot (?:an? )?)\\bvegan\\b`,
  `\\bveg(?:etarian)? (?:hoon|here)\\b`,
  `\\b(?:gave|given|give|giving) up (?:eating )?nonveg\\b|\\b(?:stopped|quit) eating nonveg\\b|\\bquit nonveg\\b`,
  `\\bnonveg mat\\b|\\bbina nonveg\\b|\\bveg (?:khana|food) chahiye\\b`,
  `\\bhum(?: log| sab)? (?:pure |shuddh )?veg(?:etarian)? hai\\b`,
  `\\bveg(?:etarian)? (?:hi )?khata\\b(?! ho\\b)`,
  `\\bnonveg (?:bilkul |bhi )?nahi(?: (?:khata|chahiye|chalega)\\b|(?=\\s*(?:$|[.,!;])))`, // aaj mangalwar hai, nonveg nahi
].map((p) => new RegExp(p));
/** Eggs yes, meat no. Looked for before VEG, because "I eat eggs but no meat" also says "no meat". */
const EGGETARIAN = [
  `(?<!\\bnot (?:an? )?)\\begg[ei]tarian\\b`,
  `\\beat eggs?,? but (?:no|not|never|(?:don't|dont|do not) eat) (?:any )?nonveg\\b`,
  `\\begg (?:to |bhi )?khata (?:hoon )?(?:\\w+ |, ?)?nonveg nahi\\b`, // anda khata hoon par nonveg nahi
].map((p) => new RegExp(p));
const says = (patterns: RegExp[], t: string) => patterns.some((p) => p.test(t));
/** The diet a message states, already through plain(). */
const dietIn = (t: string): Diet | undefined =>
  /(?<!\bnot (?:a )?)\bjain\b(?! nahi)/.test(t) ? 'jain' : says(EGGETARIAN, t) ? 'eggetarian' : says(VEG, t) ? 'veg' : undefined;

const STRICTNESS: Diet[] = ['jain', 'veg', 'eggetarian', 'nonveg']; // strictest first
/** The stricter of two diets, so nothing said in a chat can loosen one that is already set. */
export const stricter = (a?: Diet, b?: Diet) => STRICTNESS.find((d) => d === a || d === b);

/** Limits a user states in chat, in English or Hinglish. They add to the profile and can never loosen its diet or allergens. */
export interface Limits {
  allergens: Allergen[]; diet?: Diet; budget?: number;
  wanted?: Allergen[]; // foods the user was asked about and said they want, so they are not asked again
}

/** "no @milk or @tree_nuts": every food we label gets an @, and clear denials ("not allergic to nuts") are taken out. */
const mark = (text: string) => text.replace(KNOWN_WORD, (w) => `@${w.replace(/[ -]/g, '_')}`).replace(EXCEPT, 'allergy to ').replace(DENIED, ' ');
const marked = (text: string) => parseAllergens(text.match(/(?<=@)\w+/g) ?? []);

export function statedLimits(text: string, before: Limits): Limits {
  const t = plain(text);
  const found = new Set(before.allergens);
  const s = t.replace(/\s*[/+]\s*/g, ' or ');
  const foods = mark(ABOUT_ALLERGY.test(t) ? MADE_OF.reduce((out, [food, names]) => out.replace(whole(names), food), s) : s);
  for (const pattern of AVOIDS) for (const [phrase] of foods.matchAll(pattern)) marked(phrase).forEach((a) => found.add(a));
  const sentences = foods.split(/[.!?;]+/).map((x) => ({ about: ABOUT_ALLERGY.test(x), denied: NO_ALLERGY.test(x), named: marked(x.replace(WANTED, ' ')) }));
  // "Does it have peanuts? I'm allergic." names the food one sentence earlier.
  sentences.forEach(({ about, denied, named }, i) => {
    if (about) (named.length || denied ? named : sentences[i - 1]?.named ?? []).forEach((a) => found.add(a));
  });
  if (/(?<!\bnot (?:an? )?)\bvegan\b/.test(t)) found.add('dairy');
  const sums = t.replace(/(\d+(?:\.\d+)?) ?(?:k\b|thousand\b|haza+r\b|हजार)/g, (_, n) => `${Math.round(n * 1000)}`) // under 1.5k
    .replace(/(\d+(?:\.\d+)?) ?(?:hundred\b|sau\b|सौ)/g, (_, n) => `${Math.round(n * 100)}`); // 3 sau tak
  const money = HINDI_BUDGET.exec(sums) ?? BUDGET.exec(sums);
  return {
    ...before, allergens: [...found],
    diet: stricter(before.diet, dietIn(t)),
    budget: money ? Number(money[1].replaceAll(',', '')) : before.budget,
  };
}

/** Every food we label that a message names, whatever it says about it. */
export const foodsNamed = (text: string) => marked(mark(plain(text)));

const NOT_A_FOOD = new Set('i m s re im am is are was be been very so also really highly slightly quite not no severe bad serious strong known food have has with got wife husband son daughter kid mein mujhe hai a an any all the both my some many most few certain anything everything nothing something food foods it that this these those cheez kuch kisi'.split(' '));
/** Foods a message calls an allergy that no dish is labelled for: "allergic to sesame and peanuts" gives ["sesame"].
 *  We cannot keep such a food out of an order, so the agent says that plainly instead of going on as if it could. */
export function unlabelled(text: string): string[] {
  const known = MADE_OF.reduce((out, [food, names]) => out.replace(whole(names), food), plain(text)); // paneer counts as dairy here too
  const found = mark(known).split(/[.!?;]+/).filter((sentence) => !NO_ALLERGY.test(sentence)).flatMap((sentence) => [
    // After a comma the next word is part of the list only if the list goes on or ends there: "allergic to sesame, get me a dosa" names one food.
    ...[...sentence.matchAll(/\ballergy (?:to|of|from|:)\s*(@?\w+(?:\s*(?:\band\b|\bor\b|\baur\b|&)\s*@?\w+|\s*,\s*@?\w+(?=\s*(?:$|,|\band\b|\bor\b|\baur\b|&)))*)/g)]
      .flatMap(([, list]) => list.split(/\s*(?:,|\band\b|\bor\b|\baur\b|&)\s*/)),
    ...[...sentence.matchAll(/(?<![@\p{L}\p{M}\w])([\p{L}\p{M}\w]+) (?:se|ki|ka|से|की|का) allergy(?![\p{L}\w])(?! (?:hai )?nahi)/gu)].map(([, word]) => word), // til se allergy hai
    ...[...sentence.matchAll(/(?:^\s*|\b(?:have|has|got|with|an?|my) )(\w+) allergy\b(?! (?:to|of|from)\b)/g)].map(([, word]) => word), // I have a mustard allergy
  ]);
  return [...new Set(found)].filter((word) => word && !word.startsWith('@') && !NOT_A_FOOD.has(word));
}

/**
 * The foods a message names without a clear wish for them. No parser understands every way of saying "peanuts are poison to me",
 * so when such a food is not in `settled` (a limit we already have, or an earlier answer), the agent asks instead of guessing.
 */
export function unclearFoods(text: string, settled: string[]): Allergen[] {
  const said = plain(text), t = DANGER.test(said) ? MADE_OF.reduce((out, [food, names]) => out.replace(whole(names), food), said) : said; // "cheese is poison to me" is about dairy
  const ok = dietIn(t) === 'eggetarian' ? [...settled, 'egg'] : settled; // "I eat eggs but no meat" is clear about eggs
  // "I want peanut chikki but I am allergic": an allergy to a food we could not read. Then no wish in the message is clear.
  const allergyUnread = ABOUT_ALLERGY.test(t) && !NO_ALLERGY.test(t) && !statedLimits(text, { allergens: [] }).allergens.length && !unlabelled(text).length;
  const parts = mark(t).split(/[.!?;,]+|\bbut\b/).map((part) => (allergyUnread || REJECTS.test(part) ? part : part.replace(WANTED, ' ').replace(WISH, ' ')));
  return marked(parts.join('.')).filter((a) => !ok.includes(a));
}
