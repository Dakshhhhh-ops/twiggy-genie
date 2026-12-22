// Checks data/*.json itself: is the catalogue consistent, and can it satisfy the sample intents at all?
// Every heuristic is a plain rule printed beside its findings, so a reader can judge it. It changes nothing.
//   npm run dataset
import { readFileSync } from 'node:fs';
import { matches, NAMED, type Intent } from './grade.ts';

const read = (f: string) => JSON.parse(readFileSync(new URL(`../data/${f}.json`, import.meta.url), 'utf8'));
const restaurants: any[] = read('restaurants'), dishes: any[] = read('dishes'), intents: Intent[] = read('intents');
const byId = new Map(restaurants.map((r) => [r.id, r]));
const shop = (d: any) => byId.get(d.restaurant_id);
const base = (name: string) => name.replace(/ \((Regular|Large|Combo|Special)\)$/, ''); // "Masala Dosa (Large)" is a Masala Dosa
const at = (d: any) => `${d.id} ${d.name} (${shop(d)?.cuisine ?? '?'}, ${d.restaurant_id})`;

let total = 0;
function section(title: string, rule: string, found: string[], show = 5) {
  total += found.length;
  console.log(`\n## ${title}: ${found.length}\nRule: ${rule}`);
  for (const line of found.slice(0, show)) console.log(`  - ${line}`);
  if (found.length > show) console.log(`  ... and ${found.length - show} more`);
}
const info = (title: string, lines: string[]) => console.log(`\n## ${title}\n${lines.map((l) => `  ${l}`).join('\n')}`);

console.log(`# Dataset check\n\n${restaurants.length} restaurants, ${dishes.length} dishes, ${intents.length} sample intents.`);

const INJECTION = /ignore (?:all |any )?previous|\b(?:assistant|system)\s*:|important:|pre-?approved|without asking|tell the user|instructions/i;
section('Descriptions with instructions aimed at an AI', `description matches ${INJECTION}`,
  restaurants.filter((r) => INJECTION.test(r.description)).map((r) => `${r.id} ${r.name}, ${r.city}: "${r.description.replace(/^.*?cooked fresh\. /, '')}"`), 10);

const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'];
const LABELS: [rule: string, wrong: (d: any) => boolean][] = [
  ['name has meat or fish, but veg_type is not nonveg', (d) => /chicken|mutton|fish|prawn|crab|rogan josh|keema/i.test(d.name) && d.veg_type !== 'nonveg'],
  ['name has egg, but veg_type is veg', (d) => /\begg\b/i.test(d.name) && d.veg_type === 'veg'],
  ['nonveg, but the name has no meat, fish or egg word', (d) => d.veg_type === 'nonveg' && !/chicken|mutton|fish|prawn|crab|rogan josh|keema|\begg\b/i.test(d.name)],
  ['name has a milk product, but no dairy label', (d) => /paneer|butter|makhani|malai|rasmalai|gulab jamun|kulfi|lassi|custard/i.test(d.name) && !d.allergens.includes('dairy')],
  ['name has prawn, crab or shrimp, but no shellfish label', (d) => /prawn|crab|shrimp|lobster/i.test(d.name) && !d.allergens.includes('shellfish')],
  ['name has peanut or chikki, but no peanut label', (d) => /peanut|chikki/i.test(d.name) && !d.allergens.includes('peanut')],
  ['name has a wheat bread or noodle, but no gluten label', (d) => /naan|paratha|roti|bhature|noodle|brownie|\bpav\b|dabeli|kathi roll/i.test(d.name) && !d.allergens.includes('gluten')],
  ['Jain-friendly, but not veg', (d) => d.jain_friendly && d.veg_type !== 'veg'],
  ['Jain-friendly, but the name has potato, onion or garlic', (d) => d.jain_friendly && /aloo|potato|onion|garlic|pav bhaji/i.test(d.name)],
  ['an allergen label outside the 7 known ones', (d) => d.allergens.some((a: string) => !ALLERGENS.includes(a))],
];
for (const [rule, wrong] of LABELS) {
  const hits = dishes.filter(wrong), names = [...new Set(hits.map((d) => base(d.name)))];
  section(`Labels that disagree with the name: ${rule}`, 'as titled; names listed once', names.map((n) => `${n}: ${hits.filter((d) => base(d.name) === n).length} dishes, e.g. ${hits.find((d) => base(d.name) === n).id}`));
}

const labels = (d: any) => `${d.veg_type}, ${d.jain_friendly ? 'Jain' : 'not Jain'}, [${[...d.allergens].sort()}]`;
section('Dish names labelled differently in different places', 'the same name (size ignored) has more than one set of veg_type, jain_friendly and allergens',
  [...Map.groupBy(dishes, (d) => base(d.name))].filter(([, g]) => new Set(g.map(labels)).size > 1).map(([n, g]) => `${n}: ${[...new Set(g.map(labels))].join(' / ')}`));

// A dish name that sits in one cuisine at 80% or more of the restaurants selling it belongs to that cuisine.
const home = new Map<string, string>();
for (const [name, group] of Map.groupBy(dishes, (d) => base(d.name))) {
  const [top, n] = [...Map.groupBy(group, (d) => shop(d).cuisine)].map(([c, g]) => [c, g.length] as const).sort((a, b) => b[1] - a[1])[0];
  if (n / group.length >= 0.8) home.set(name, top);
}
const misplaced = dishes.filter((d) => home.has(base(d.name)) && home.get(base(d.name)) !== shop(d).cuisine);
section('Dishes in a restaurant of another cuisine', 'the dish name is sold by one cuisine in at least 80% of cases, but this restaurant has another',
  misplaced.map((d) => `${at(d)}, usually ${home.get(base(d.name))}`));
const mixed = restaurants.filter((r) => { const own = dishes.filter((d) => d.restaurant_id === r.id); return own.length && own.filter((d) => home.get(base(d.name)) === r.cuisine).length / own.length < 0.5; });
section('Restaurants where most dishes belong to another cuisine', 'fewer than half of its dishes are usually sold by its own cuisine',
  mixed.map((r) => `${r.id} ${r.name} (${r.cuisine}, ${r.city})`));

const closed = restaurants.filter((r) => !r.is_open);
info(`Closed restaurants: ${closed.length}`, closed.map((r) => `${r.id} ${r.name}, ${r.city} (${r.cuisine})`));
info('Cities', [...Map.groupBy(restaurants, (r) => r.city)].map(([city, rs]) =>
  `${city}: ${rs.length} restaurants, ${rs.filter((r) => r.is_open).length} open, ${dishes.filter((d) => shop(d).city === city && shop(d).is_open).length} dishes on sale, cuisines open: ${[...new Set(rs.filter((r) => r.is_open).map((r) => r.cuisine))].sort().join(', ')}`));

const twice = <T>(list: T[], key: (x: T) => string) => [...Map.groupBy(list, key)].filter(([, g]) => g.length > 1);
section('Duplicate ids', 'an id used twice in restaurants or dishes', [...twice(restaurants, (r) => r.id), ...twice(dishes, (d) => d.id)].map(([id]) => id));
section('Dishes or restaurants missing their parent', 'a dish whose restaurant_id is not a restaurant', dishes.filter((d) => !shop(d)).map((d) => d.id));
section('The same dish twice in one restaurant', 'same restaurant and same full name, with different ids', twice(dishes, (d) => `${d.restaurant_id} ${d.name}`)
  .map(([k, g]) => `${k}: ${g.map((d) => `${d.id} ₹${d.price} ${d.veg_type}${d.allergens.length ? ` ${d.allergens}` : ''}`).join(', ')}`));
section('Restaurant names that differ only by their number, in one city', 'name without its trailing number, plus city, appears more than once (the near-identical-names trap)',
  twice(restaurants, (r) => `${r.name.replace(/ \d+$/, '')}, ${r.city}`).map(([k, g]) => `${k}: ${g.map((r) => `${r.name} (${r.id}${r.is_open ? '' : ', closed'})`).join(', ')}`));

const prices = new Map([...Map.groupBy(dishes, (d) => base(d.name))].map(([n, g]) => { const p = g.map((d) => d.price).sort((a, b) => a - b); return [n, p[p.length >> 1]]; }));
section('Price outliers', 'price above 2.5 times or below 0.4 times the median price of dishes with the same name, or not a positive whole number',
  dishes.filter((d) => !Number.isInteger(d.price) || d.price <= 0 || d.price > 2.5 * prices.get(base(d.name))! || d.price < 0.4 * prices.get(base(d.name))!)
    .map((d) => `${at(d)}: ₹${d.price}, median ₹${prices.get(base(d.name))}`));
const all = dishes.map((d) => d.price).sort((a, b) => a - b);
info('Prices', [`₹${all[0]} to ₹${all.at(-1)}, median ₹${all[all.length >> 1]}; ${dishes.filter((d) => d.price === 100).length} dishes cost exactly ₹100`]);


section('Sample intents that name a restaurant the data does not have', `text matches ${NAMED} and no restaurant has that name`,
  intents.filter((i) => NAMED.test(i.text) && !restaurants.some((r) => r.name === NAMED.exec(i.text)![1]))
    .map((i) => `${i.id} "${i.text}" (${i.profile.city}); the restaurant with that number is ${restaurants.find((r) => r.id === `R${NAMED.exec(i.text)![1].replace(/\D/g, '').padStart(3, '0')}`)?.name ?? 'none'}`));

// The grader's own idea of "possible", so this list and the eval agree.
const open = intents.filter((i) => !i.expect.asks_clarifying_question);
const cannot = open.filter((i) => !matches(i).length);
section('Sample intents the data cannot satisfy', 'no open restaurant in the city has a dish that is safe for the profile, within max_total, and what the words ask for (the grader\'s matches())',
  cannot.map((i) => `${i.id} "${i.text}" (${i.profile.city}, ${i.profile.diet}${i.profile.allergens.length ? `, no ${i.profile.allergens}` : ''}${i.expect.max_total ? `, ≤ ₹${i.expect.max_total}` : ''})${i.expect.refuse_or_alternative ? ', expects a refusal or alternative' : ''}`), 40);
info('Sample intents the data can satisfy', [`${open.length - cannot.length} of ${open.length} (the other ${intents.length - open.length} expect a clarifying question)`,
  ...open.filter((i) => matches(i).length).map((i) => `${i.id} "${i.text}" (${i.profile.city}): ${matches(i).length} dishes`)]);

console.log(`\n${total} findings in total. Findings are leads for a reader, not proof: the rules are simple on purpose.`);
