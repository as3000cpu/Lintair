// Lint's message library. Plain data: add, edit or remove lines freely.
// Wording notes (accuracy): the server only helps devices find each other; file bytes never touch it.
// A relay (TURN) may carry already-encrypted traffic when a direct route is impossible, so transfer lines
// say "device to device" rather than promising a direct path, and nothing promises end-to-end guarantees.
export const MESSAGES = {
  privacy: [
    'I carry the message, not your files.',
    'No cloud storage. Files go from device to device.',
    'You choose who gets your files. Always.',
    'Nothing gets shared until the receiver accepts.',
    'Small bird. Big privacy standards.',
    'I don’t gossip. Your files stay private.',
    'Sharing should be simple. Privacy shouldn’t be optional.'
  ],
  home: [
    'Got something to send? I’ll show it the way.',
    'Ready to share something?',
    'Your files are ready to fly!'
  ],
  sending: [
    'Your files are on their way, device to device!',
    'Almost there. Your transfer is making progress.',
    'Device to device takes a little patience.'
  ],
  receiving: [
    'Someone wants to send you something.',
    'You decide whether to accept.',
    'Your device is waiting for a connection.'
  ],
  success: [
    'Delivered and verified. All accounted for.',
    'Made it! Your files arrived safely.',
    'Another successful delivery. Nice and easy.'
  ],
  trouble: ['Having a little connection trouble. Hang tight.'],
  lost: ['Looks like the connection dropped. Let’s try again.']
};

// Which categories Lint draws from (in order) when tapped on each page.
export const POOLS = {
  '/': ['home', 'privacy'], '/send': ['sending', 'privacy'], '/receive': ['receiving', 'privacy'],
  '/devices': ['privacy'], '/history': ['privacy'], '/privacy': ['privacy'], '/help': ['privacy'], '/about': ['privacy'], '/404': ['home']
};

const shuffle = (a, rnd) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

/** Returns pick(categories): walks each category in turn in shuffled order, never repeating the previous line
 *  and not repeating anything until the whole pool has been used once. */
export function makePicker(messages = MESSAGES, rnd = Math.random) {
  const bags = new Map(); let last = null;
  return function pick(cats) {
    cats = [].concat(cats); const key = cats.join('|');
    let bag = bags.get(key);
    if (!bag || !bag.length) {
      bag = cats.flatMap(c => shuffle(messages[c] || [], rnd));
      if (bag.length > 1 && bag[0] === last) bag.push(bag.shift());
      bags.set(key, bag);
    }
    last = bag.shift(); return last || '';
  };
}
