// A small, deliberately non-executable subset of HTML. Even disclosure bodies
// are text, never innerHTML. Research identifiers are local to the current file.
import { WidgetType } from "@codemirror/view";

export function documentFeatures(text, excluded, maths = []) {
  const disclosures = [], definitions = new Map(), labels = new Map(), citations = [], keys = [];
  const blocked = (from, to) => [...excluded, ...disclosures].some(x => from < x.to && to > x.from);
  const yaml = /^---[ \t]*\n([\s\S]+?)\n(?:---|\.\.\.)[ \t]*(?=\n|$)/.exec(text);
  if (yaml && /^[\w.-]+\s*:/m.test(yaml[1])) {
    disclosures.push({ from: 0, to: yaml[0].length, body: yaml[1], title: "YAML" });
  }
  for (const match of text.matchAll(/^<details(?:\s+(open))?>\s*<summary>([^<\n]+)<\/summary>([\s\S]*?)<\/details>[ \t]*$/gim)) {
    const from = match.index, to = from + match[0].length;
    if (!blocked(from, from + 1) && !/<\/?details/i.test(match[3])) {
      disclosures.push({ from, to, title: match[2], body: match[3].trim(), open: !!match[1] });
    }
  }
  for (const match of text.matchAll(/<kbd>([^<\n]+)<\/kbd>/gi)) {
    const from = match.index, to = from + match[0].length;
    if (!blocked(from, to)) keys.push({ from, to, caption: match[1] });
  }
  for (const m of maths) {
    if (!m.displayMode) continue;
    const id = /\\label\{([\w:.-]+)\}/.exec(m.latex)?.[1];
    if (!id || labels.has(id)) continue;
    const number = labels.size + 1;
    labels.set(id, {from:m.from, number});
    m.anchor = id;
    m.latex = m.latex.replace(/\\label\{[\w:.-]+\}/, "");
    if (!/\\tag\*?\{/.test(m.latex)) m.latex += "\n\\tag{" + number + "}";
  }
  const used = new Map();
  for (const match of text.matchAll(/\[@([\w:.-]+)\](?!\()|\\eqref\{([\w:.-]+)\}/g)) {
    const from = match.index, to = from + match[0].length;
    if (blocked(from, to) || maths.some(m => from >= m.from && from < m.to)) continue;
    if (match[2]) {
      const target = labels.get(match[2]);
      if (target) citations.push({from, to, target:match[2], caption:"(" + target.number + ")"});
    } else {
      const key = match[1];
      const definition = text[to] === ":" && (from === 0 || text[from-1] === "\n");
      if (definition && !definitions.has(key)) definitions.set(key, from);
      if (!definition && !used.has(key)) used.set(key, used.size + 1);
      citations.push({from, to: definition ? to+1 : to, key, definition});
    }
  }
  for (const c of citations) {
    if (!c.key || !definitions.has(c.key)) continue;
    c.caption = "[" + (used.get(c.key) ?? "@" + c.key) + "]";
    if (c.definition) c.anchor = "ref-" + c.key;
    else c.target = "ref-" + c.key;
  }
  return {disclosures, keys, citations: citations.filter(c => c.caption), definitions, labels};
}

export class DisclosureWidget extends WidgetType {
  constructor(spec) { super(); this.spec = spec; }
  eq(other) {
    const {title,body,open} = this.spec;
    return title === other.spec.title && body === other.spec.body && open === other.spec.open;
  }
  toDOM(view) {
    const details = document.createElement("details");
    details.className = "cm-disclosure";
    details.open = !!this.spec.open;
    const summary = document.createElement("summary");
    summary.textContent = this.spec.title;
    const pre = document.createElement("pre");
    pre.textContent = this.spec.body;
    details.append(summary, pre);
    details.ontoggle = () => view.requestMeasure();
    details.ondblclick = () => {
      if (view.state.readOnly) return;
      view.dispatch({selection: {anchor:view.posAtDOM(details)}});
      view.focus();
    };
    return details;
  }
}
