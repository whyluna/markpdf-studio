// Parse a closed expression grammar. Workbook text never runs as JavaScript.
const token =
  /\s*(?:(?<ref>(?:(?:'(?:[^']|'')+'|[\p{L}\d_.]+)!)?\$?[a-z]{1,3}\$?\d+)(?![\w.(])|(?<num>(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)|(?<str>"(?:[^"]|"")*")|(?<name>[a-z_][a-z\d_.]*)|(?<op><>|>=|<=|[():,+*/%^&=<>-]))/iuy;
function fail(code) {
  throw Error(code);
}
function number(x) {
  const n = +x;
  return Number.isFinite(n) ? n : fail("#VALUE!");
}
function address(s, sheet) {
  const match = /^(?:(.+)!)?\$?([a-z]+)\$?(\d+)$/i.exec(s);
  const c = Array.from(match[2].toUpperCase()).reduce((n, v) => 26 * n + v.charCodeAt(0) - 64, 0);
  return [match[1]?.replace(/^'|'$/g, "").replaceAll("''", "'") ?? sheet, +match[3] - 1, c - 1];
}
function calculate(op, a, b) {
  if (op === "&") return String(a) + String(b);
  if (["=", "<>", "<", ">", "<=", ">="].includes(op)) {
    if (a !== "" && b !== "" && Number.isFinite(+a) && Number.isFinite(+b)) {
      a = +a;
      b = +b;
    }
    return { "=": a === b, "<>": a !== b, "<": a < b, ">": a > b, "<=": a <= b, ">=": a >= b }[op];
  }
  a = number(a);
  b = number(b);
  if (op === "/" && !b) fail("#DIV/0!");
  return number({ "+": a + b, "-": a - b, "*": a * b, "/": a / b, "^": a ** b }[op]);
}
function apply(name, args) {
  const values = args.flat(),
    nums = values.filter((v) => v !== "" && Number.isFinite(+v)).map(Number);
  const n = nums.length,
    sum = nums.reduce((s, v) => s + v, 0);
  switch (name) {
    case "COUNT":
      return n;
    case "COUNTA":
      return values.filter((v) => v !== "").length;
    case "SUM":
      return sum;
    case "AVERAGE":
      return n ? sum / n : fail("#DIV/0!");
    case "MIN":
      return n ? nums.reduce((a, b) => Math.min(a, b)) : 0;
    case "MAX":
      return n ? nums.reduce((a, b) => Math.max(a, b)) : 0;
    case "AND":
      return values.every(Boolean);
    case "OR":
      return values.some(Boolean);
    case "NOT":
      return !args[0];
    case "ROUND": {
      const k = 10 ** number(args[1] ?? 0);
      return (Math.sign(number(args[0])) * Math.round(Math.abs(args[0]) * k)) / k;
    }
    case "ABS":
      return Math.abs(number(args[0]));
    case "STDEV":
    case "STDEV.S":
    case "STDEV.P":
    case "STDEVP": {
      const d = n - (name.endsWith("P") ? 0 : 1);
      return d > 0 ? Math.sqrt(nums.reduce((s, x) => s + (x - sum / n) ** 2, 0) / d) : fail("#DIV/0!");
    }
    default:
      fail("#NAME?");
  }
}
export function evaluate(formula, sheet, read) {
  const tokens = [];
  formula = formula.slice(1).trim();
  for (let pos = 0; pos < formula.length;) {
    token.lastIndex = pos;
    const m = token.exec(formula);
    if (!m || tokens.length > 4096) fail("#NAME?");
    tokens.push(m.groups);
    pos = token.lastIndex;
  }
  let i = 0;
  const accept = (op) => (tokens[i]?.op === op ? (i++, true) : false);
  const require = (op) => accept(op) || fail("#VALUE!");
  const prec = {
    "=": 1,
    "<>": 1,
    "<": 1,
    ">": 1,
    ">=": 1,
    "<=": 1,
    "&": 2,
    "+": 3,
    "-": 3,
    "*": 4,
    "/": 4,
    "^": 5,
  };
  function atom() {
    if (accept("(")) {
      const a = expression();
      require(")");
      return a;
    }
    if (accept("-")) {
      const a = atom();
      return () => -number(a());
    }
    if (accept("+")) return atom();
    const t = tokens[i++] ?? fail("#VALUE!");
    if (t.num) return () => number(t.num);
    if (t.str) return () => t.str.slice(1, -1).replaceAll('""', '"');
    if (t.ref) {
      const [name, r, c] = address(t.ref, sheet);
      if (!accept(":")) return () => read(name, r, c);
      const [end, y, x] = address(tokens[i++]?.ref ?? fail("#REF!"), name);
      if (end !== name || y < r || x < c || (y - r + 1) * (x - c + 1) > 500000) fail("#REF!");
      return () => {
        const values = [];
        for (let a = r; a <= y; a++) for (let b = c; b <= x; b++) values.push(read(name, a, b));
        return values;
      };
    }
    if (!t.name) fail("#VALUE!");
    const fn = t.name.toUpperCase();
    if (["TRUE", "FALSE"].includes(fn)) return () => fn === "TRUE";
    require("(");
    const args = [];
    if (!accept(")")) {
      do {
        args.push(expression());
      } while (accept(","));
      require(")");
    }
    if (fn === "IF") return () => (args[0]() ? args[1]() : (args[2]?.() ?? false));
    return () =>
      apply(
        fn,
        args.map((f) => f()),
      );
  }
  function expression(min = 1) {
    let result = atom();
    if (accept("%")) {
      const a = result;
      result = () => number(a()) / 100;
    }
    while ((prec[tokens[i]?.op] ?? 0) >= min) {
      const op = tokens[i++].op,
        a = result,
        b = expression(prec[op] + 1);
      result = () => calculate(op, a(), b());
    }
    return result;
  }
  const result = expression();
  if (i !== tokens.length) fail("#VALUE!");
  return result();
}
export function calculator(get) {
  const cache = new Map(),
    visiting = new Set();
  function read(sheet, r, c) {
    if (r < 0 || c < 0 || r >= 1048576 || c >= 16384) fail("#REF!");
    const key = JSON.stringify([sheet, r, c]);
    if (cache.has(key)) return cache.get(key);
    if (visiting.has(key)) fail("#CYCLE!");
    const { value, formula } = get(sheet, r, c) ?? fail("#REF!");
    if (!formula) return value;
    visiting.add(key);
    try {
      const result = evaluate(value, sheet, read);
      if (Array.isArray(result)) fail("#VALUE!");
      cache.set(key, result);
      return result;
    } finally {
      visiting.delete(key);
    }
  }
  return {
    reset: () => cache.clear(),
    display(...args) {
      try {
        return String(read(...args));
      } catch (err) {
        return err.message.startsWith("#") ? err.message : "#VALUE!";
      }
    },
  };
}
