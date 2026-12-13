// The fax book: numbers this phone has been on a call with, newest first.
// Kept in localStorage. The switchboard is told these numbers so it can say when they come
// online; it only does that when the other phone has this number in its fax book too.

const KEY = 'pf.book';
const MAX = 24;
const NUM_RE = /^[1-9]\d{5}$/;

export function loadBook() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(list) ? list.filter((e) => e && NUM_RE.test(e.n)).slice(0, MAX) : [];
  } catch { return []; }
}

function save(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX))); } catch { /* storage full or blocked */ }
}

export function addToBook(num) {
  if (!NUM_RE.test(num)) return loadBook();
  const list = [{ n: num, t: Date.now() }, ...loadBook().filter((e) => e.n !== num)];
  save(list);
  return list;
}

export function removeFromBook(num) {
  const list = loadBook().filter((e) => e.n !== num);
  save(list);
  return list;
}
