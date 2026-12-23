// Just enough of a DOM to run the popup and history-page scripts in Node.
// Not a test file itself. Styles and layout are not modelled.

export class FakeNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDoc = doc;
    this.children = [];
    this.parent = null;
    this.listeners = {};
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.id = "";
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.checked = false;
    this.type = "";
    this.html = "";
    this.classList = {
      add: (...c) => (this.className = [...new Set([...this.classes(), ...c])].join(" ")),
      remove: (...c) => (this.className = this.classes().filter((x) => !c.includes(x)).join(" ")),
      toggle: (c, on) => (on ? this.classList.add(c) : this.classList.remove(c)),
      contains: (c) => this.classes().includes(c),
    };
  }
  classes() {
    return this.className.split(/\s+/).filter(Boolean);
  }
  append(...nodes) {
    for (const n of nodes) {
      const node = typeof n === "string" ? Object.assign(new FakeNode("#text", this.ownerDoc), { html: n }) : n;
      node.parent = this;
      this.children.push(node);
    }
  }
  appendChild(n) {
    this.append(n);
    return n;
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.html = "";
    this.append(...nodes);
  }
  get textContent() {
    return this.html + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.replaceChildren();
    this.html = String(v ?? "");
  }
  get innerHTML() {
    return this.html;
  }
  set innerHTML(v) {
    this.textContent = v;
  }
  get isConnected() {
    let n = this;
    while (n.parent) n = n.parent;
    return n.root === true;
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  focus() {}
  /** Runs the click handlers and waits for them. */
  async click() {
    if (this.disabled) return;
    for (const fn of this.listeners.click || []) await fn({ key: "", repeat: false });
  }
  all() {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  querySelector(selector) {
    const parts = selector.split(",").map((s) => s.trim());
    return (
      this.all().find((n) =>
        parts.some((p) => (p.startsWith("#") ? n.id === p.slice(1) : n.tagName === p.toUpperCase()))
      ) ?? null
    );
  }
}

/** A document whose getElementById creates the element on first use. */
export function fakeDocument() {
  const byId = new Map();
  const doc = {
    listeners: {},
    ranges: [],
    createElement: (tag) => new FakeNode(tag, doc),
    createTextNode: (text) => Object.assign(new FakeNode("#text", doc), { html: text }),
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, Object.assign(new FakeNode("div", doc), { id, root: true }));
      return byId.get(id);
    },
    querySelectorAll: () => doc.ranges,
    addEventListener: (type, fn) => (doc.listeners[type] ||= []).push(fn),
  };
  doc.body = new FakeNode("body", doc);
  return doc;
}

/** Lets pending promise callbacks run. */
export const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
