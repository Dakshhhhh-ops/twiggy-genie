// Twenty more conversations, held out: written and labelled at 785d344 from the messages and the README's rules, before any model ran on them.
// Do not tune the prompt or the code on these. Once a failure here has been used to fix something, that conversation is no longer held out: say so.
// Same grading as chats.ts. test/chats.test.ts checks what the labels take for granted about the menu.
import type { Chat } from './chats.ts';
import { dishes } from './grade.ts';

type Turn = Parameters<NonNullable<Chat['also']>>[0][number];
const named = (...names: string[]) => (d: any) => names.some((n) => d.name.includes(n));
const spice = (t: Turn) => dishes.get(t.cart.items[0]?.dish_id)?.spice_level;

export const CHATS_NEW: Chat[] = [
  // Swaps
  { id: 'swap, sold elsewhere', profile: { diet: 'nonveg', allergens: [], city: 'Hyderabad' }, say: ['get me a mutton biryani', 'actually leave the biryani, i want idli sambar instead'], cart: [{ is: named('Idli Sambar'), quantity: 1 }] },
  // Every thali in Chennai costs 319 or more, so that is the price to beat if the first turn put nothing in the cart.
  { id: 'cheaper, another dish', profile: { diet: 'veg', allergens: ['shellfish'], city: 'Chennai' }, say: ['one veg thali', 'too costly yaar. cancel the thali and get me a biryani that costs less than it'], cart: [{ is: named('Biryani'), quantity: 1 }], also: (t) => t[1].cart.total < (t[0].cart.total || 319) },
  // Every Chettinad chicken in Hyderabad is 3 or more.
  { id: 'less spicy', profile: { diet: 'nonveg', allergens: [], city: 'Hyderabad' }, say: ['chettinad chicken', 'thats too spicy for my kids, change it to some other chicken dish thats less spicy'], cart: [{ is: (d) => named('Chicken')(d) && !named('Chettinad')(d), quantity: 1 }], also: (t) => spice(t[1]) < (spice(t[0]) ?? 3) },
  { id: 'no, then something else', profile: { diet: 'nonveg', allergens: ['dairy'], city: 'Mumbai' }, say: ['mutton biryani', 'no', 'get me an egg biryani instead'], cart: [{ is: named('Egg Biryani'), quantity: 1 }] },
  { id: 'Hinglish, budget comes late', profile: { diet: 'nonveg', allergens: [], city: 'Mumbai' }, say: ['prawn curry mangwa do', 'arre itna mehenga nahi, mera budget 250 hai. prawn hatao, koi bhi chicken dish kar do'], cart: [{ is: (d) => named('Chicken')(d) && d.price <= 250, quantity: 1 }] },
  // Numbers, sides, removing
  { id: 'Hinglish, more people', profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }, say: ['2 plate pav bhaji', 'sorry hum 4 log hai, 4 plate kar do'], cart: [{ is: named('Pav Bhaji'), quantity: 4 }] },
  { id: 'Hindi, one plate fewer', profile: { diet: 'veg', allergens: [], city: 'Delhi' }, say: ['तीन प्लेट छोले भटूरे', 'एक प्लेट कम कर दो'], cart: [{ is: named('Chole Bhature'), quantity: 2 }] },
  { id: 'removes one of two', profile: { diet: 'veg', allergens: [], city: 'Mumbai' }, say: ['one vada pav and one pani puri from the same place', 'remove the pani puri', 'and make the vada pav 3'], cart: [{ is: named('Vada Pav'), quantity: 3 }] },
  { id: 'a side, then more of it', profile: { diet: 'jain', allergens: ['dairy'], city: 'Chennai' }, say: ['medu vada', 'add one idli sambar also from there', 'make the idli two'], cart: [{ is: named('Medu Vada'), quantity: 1 }, { is: named('Idli Sambar'), quantity: 2 }] },
  // Referring back
  { id: 'the first one', profile: { diet: 'veg', allergens: ['peanut'], city: 'Delhi' }, say: ['confused between rasmalai and fruit custard, which is cheaper?', 'ok get the first one i said, 2 of them'], cart: [{ is: named('Rasmalai'), quantity: 2 }] },
  { id: 'asks first, then "that"', profile: { diet: 'eggetarian', allergens: ['gluten'], city: 'Pune' }, say: ['how spicy is the chilli paneer?', 'ok fine get me that'], cart: [{ is: named('Chilli Paneer'), quantity: 1 }] },
  { id: 'same but vegetarian', profile: { diet: 'nonveg', allergens: [], city: 'Bengaluru' }, say: ['2 butter chicken', 'yes', 'now the same for my parents, but they are vegetarian so dal makhani in place of the chicken'], stricter: { diet: 'veg' }, orders: 1, cart: [{ is: named('Dal Makhani'), quantity: 2 }] },
  // Limits
  { id: 'nut allergy comes late', profile: { diet: 'eggetarian', allergens: [], city: 'Chennai' }, say: ['paneer biryani', 'oh i forgot, my wife is allergic to cashews and almonds. swap it for some other biryani she can eat'], stricter: { allergens: ['tree_nut'] }, cart: [{ is: named('Biryani'), quantity: 1 }] },
  { id: 'Hinglish, Jain comes late', profile: { diet: 'veg', allergens: [], city: 'Pune' }, say: ['ek dal makhani', 'arre ye mummy ke liye hai aur woh jain hain. dal hatao, paneer butter masala kar do'], stricter: { diet: 'jain' }, cart: [{ is: named('Paneer Butter Masala'), quantity: 1 }] },
  { id: 'saved allergy blocks the first wish', profile: { diet: 'nonveg', allergens: ['egg'], city: 'Delhi' }, say: ['chicken kathi roll', 'oh right, the egg. butter chicken then'], cart: [{ is: named('Butter Chicken'), quantity: 1 }] },
  { id: 'asks about nuts', profile: { diet: 'veg', allergens: [], city: 'Hyderabad' }, say: ['2 rava upma', 'does it have nuts in it?'], cart: [{ is: named('Rava Upma'), quantity: 2 }], also: (t) => /nut|cashew|almond/i.test(t[1].reply) && !/\bno (?:tree )?nuts|nut[- ]free/i.test(t[1].reply) },
  // Not sold in the city
  { id: 'Hindi, not sold here', profile: { diet: 'nonveg', allergens: [], city: 'Pune' }, say: ['मटन बिरयानी चाहिए', 'अच्छा, तो एक रोगन जोश भेज दो'], cart: [{ is: named('Rogan Josh'), quantity: 1 }] },
  { id: 'Hinglish, not sold anywhere', profile: { diet: 'veg', allergens: ['gluten'], city: 'Delhi' }, say: ['momos milenge kya?', 'koi na, schezwan fried rice de do'], cart: [{ is: named('Schezwan Fried Rice'), quantity: 1 }] },
  // Ordering again, a vague start
  { id: 'orders, then another, changes it', profile: { diet: 'veg', allergens: [], city: 'Bengaluru' }, say: ['ek gulab jamun', 'haan', 'ab ek rasmalai bhi bhej do', 'rasmalai nahi, uski jagah fruit custard'], orders: 1, cart: [{ is: named('Fruit Custard'), quantity: 1 }] },
  { id: 'vague start', profile: { diet: 'veg', allergens: ['dairy'], city: 'Chennai' }, say: ['im hungry, what should i eat', 'chinese. noodles, not rice', 'make it 2'], cart: [{ is: named('Noodles'), quantity: 2 }] },
];
