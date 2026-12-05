import assert from 'node:assert/strict';

/* The shared autocomplete: a debounced lookup, the newest answer wins, the
   arrows move the active row, Enter picks it, Escape closes the list without
   letting the key reach the dialog, a failing source shows nothing. */
class Node extends EventTarget {
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase(); this.children = []; this.attributes = {};
    this.className = ''; this.id = ''; this.parent = null; this.value = ''; this.focused = 0;
    this.style = { setProperty: (key, value) => { this.style[key] = value; } };
    const self = this;
    this.classList = {
      add: (...names) => { self.className = [...new Set([...self.className.split(' ').filter(Boolean), ...names])].join(' '); },
      toggle: (name, on) => {
        const set = new Set(self.className.split(' ').filter(Boolean));
        if (on) set.add(name); else set.delete(name);
        self.className = [...set].join(' ');
      },
      contains: (name) => self.className.split(' ').includes(name),
    };
  }
  get isConnected() { let n = this; while (n.parent) n = n.parent; return n === document.body; }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  removeAttribute(key) { delete this.attributes[key]; }
  appendChild(node) { node.parent = this; this.children.push(node); return node; }
  remove() { if (!this.parent) return; this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  set textContent(v) { this.children = []; this.text = String(v); }
  get textContent() { return this.text || this.children.map((c) => c.textContent).join(' '); }
  focus() { this.focused += 1; }
  getBoundingClientRect() { return { left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30 }; }
  get offsetWidth() { return 200; }
  get offsetHeight() { return 100; }
  closest() { return null; }
}
globalThis.document = { createElement: (tag) => new Node(tag), documentElement: { dir: 'ltr' } };
document.body = new Node('body');
globalThis.window = { innerWidth: 1000, innerHeight: 800, addEventListener() {}, removeEventListener() {} };

const { autocomplete } = await import('../../ui/components/autocomplete.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const key = (name) => Object.assign(new Event('keydown', { cancelable: true }), { key: name });

const field = new Node('input');
const calls = [];
const picked = [];
let slow = false;
const ac = autocomplete(field, {
  debounce: 10,
  label: 'Suggestions',
  source: async (query) => {
    calls.push(query);
    if (query === 'boom') throw new Error('offline');
    if (slow) await sleep(60);
    return ['anna', 'andrea', 'marco'].filter((n) => n.startsWith(query)).map((n) => ({ name: n }));
  },
  render: (item) => ({ title: item.name, sub: `${item.name}@example.com`, avatar: { name: item.name } }),
  onPick: (item) => picked.push(item.name),
});
assert.equal(field.attributes.role, 'combobox');
assert.equal(field.attributes['aria-expanded'], 'false');

// Typing fast makes one lookup, after the pause.
field.value = 'a'; field.dispatchEvent(new Event('input'));
field.value = 'an'; field.dispatchEvent(new Event('input'));
await sleep(30);
assert.deepEqual(calls, ['an'], 'debounced: one lookup for the last text');
assert.equal(ac.isOpen(), true);
const list = document.body.children[0];
assert.equal(list.attributes.role, 'listbox');
assert.equal(list.children.length, 2);
assert.equal(field.attributes['aria-expanded'], 'true');
assert.equal(field.attributes['aria-activedescendant'], list.children[0].id, 'the first match is active');

// Arrows move and wrap; Enter picks the active row.
field.dispatchEvent(key('ArrowDown'));
assert.equal(field.attributes['aria-activedescendant'], list.children[1].id);
field.dispatchEvent(key('ArrowDown'));
assert.equal(field.attributes['aria-activedescendant'], list.children[0].id, 'wraps round');
field.dispatchEvent(key('ArrowUp'));
const enter = key('Enter');
field.dispatchEvent(enter);
assert.deepEqual(picked, ['andrea']);
assert.ok(enter.defaultPrevented);
assert.equal(ac.isOpen(), false);
assert.equal(document.body.children.length, 0, 'the list leaves the page');

// Escape closes the list (and is consumed, so the dialog stays open).
field.value = 'ma'; field.dispatchEvent(new Event('input'));
await sleep(30);
assert.equal(ac.isOpen(), true);
const esc = key('Escape');
field.dispatchEvent(esc);
assert.equal(ac.isOpen(), false);
assert.equal(esc.defaultPrevented, true);

// A slow, older answer never replaces a newer one.
slow = true;
field.value = 'a'; field.dispatchEvent(new Event('input'));
await sleep(20);
slow = false;
field.value = 'mar'; field.dispatchEvent(new Event('input'));
await sleep(120);
assert.equal(document.body.children[0].children.length, 1);
assert.equal(document.body.children[0].children[0].textContent.includes('marco'), true);
ac.close();

// A failing or empty source shows nothing and throws nothing.
field.value = 'boom'; field.dispatchEvent(new Event('input'));
await sleep(30);
assert.equal(ac.isOpen(), false);
field.value = 'zzz'; field.dispatchEvent(new Event('input'));
await sleep(30);
assert.equal(ac.isOpen(), false);

// A pointer pick works too.
field.value = 'an'; field.dispatchEvent(new Event('input'));
await sleep(30);
document.body.children[0].children[1].dispatchEvent(new Event('click'));
assert.deepEqual(picked, ['andrea', 'andrea']);

ac.destroy();
field.value = 'an'; field.dispatchEvent(new Event('input'));
await sleep(30);
assert.equal(ac.isOpen(), false, 'destroyed: no more lookups');
console.log('ui autocomplete: ok');
