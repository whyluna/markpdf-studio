import { numeric } from "./table-model.js";

export function plot(canvas, sheet, box, options) {
  const { kind, title, xLabel, yLabel } = options;
  const { left, right, top, bottom } = box;
  if (left === right) throw Error("至少选择两列，首列为横轴");
  if (right - left > 10) throw Error("最多同时比较 10 条序列");
  const first = top + Number(options.header);
  const rows = [];
  let lo = Infinity,
    hi = -Infinity,
    xlo = Infinity,
    xhi = -Infinity;
  for (let r = first; r <= bottom; r++) {
    const label = sheet.get(r, left);
    if (kind === "scatter" && !numeric(label)) continue;
    const x = kind === "scatter" ? +label : rows.length;
    const values = [];
    for (let c = left + 1; c <= right; c++) {
      const v = sheet.get(r, c);
      values.push(numeric(v) ? +v : null);
      if (numeric(v)) {
        lo = Math.min(lo, +v);
        hi = Math.max(hi, +v);
      }
    }
    xlo = Math.min(xlo, x);
    xhi = Math.max(xhi, x);
    rows.push({ x, label, values });
  }
  if (!rows.length || lo === Infinity) throw Error("选区没有可绘制的数值");
  if (kind === "bar") {
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
    xlo -= 0.5;
    xhi += 0.5;
  }
  if (lo === hi) {
    hi++;
    lo--;
  }
  if (xlo === xhi) {
    xhi++;
    xlo--;
  }
  const step = (hi - lo) / 5,
    unit = 10 ** Math.floor(Math.log10(step));
  const tick = ([1, 2, 2.5, 5, 10].find((x) => x * unit >= step) ?? 10) * unit;
  if (!Number.isFinite(tick) || !tick) throw Error("数值范围超出绘图精度");
  lo = Math.floor(lo / tick) * tick;
  hi = Math.ceil(hi / tick) * tick;
  const ticks = Math.round((hi - lo) / tick);
  canvas.width = 1800;
  canvas.height = 1040;
  const ctx = canvas.getContext("2d");
  ctx.scale(2, 2);
  const colors = [
    "#1368be",
    "#d65e26",
    "#008872",
    "#9d4aaf",
    "#b63b5f",
    "#528223",
    "#007c98",
    "#836648",
    "#5d52ba",
    "#cb7723",
  ];
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, 900, 520);
  function label(s, x, y, size = 13, align = "left", max = 780) {
    ctx.fillStyle = "#293c54";
    ctx.textAlign = align;
    ctx.font = (size > 18 ? "600 " : "") + size + "px -apple-system, sans-serif";
    ctx.fillText(s, x, y, max);
  }
  label(title, 34, 42, 22);
  label(xLabel, 478, 497, 15, "center");
  ctx.save();
  ctx.translate(21, 270);
  ctx.rotate(-Math.PI / 2);
  label(yLabel, 0, 0, 14, "center", 270);
  ctx.restore();
  const px = (x) => 102 + (760 * (x - xlo)) / (xhi - xlo),
    py = (v) => 434 - (308 * (v - lo)) / (hi - lo);
  for (let i = 0; i <= ticks; i++) {
    const value = lo + tick * i,
      y = py(value);
    ctx.fillStyle = "#dfe6ee";
    ctx.fillRect(102, y, 760, 1);
    label(Number(value.toPrecision(5)), 92, y + 4, 13, "right", 60);
  }
  if (kind === "scatter") {
    for (let i = 0; i <= 6; i++)
      label(Number((xlo + ((xhi - xlo) * i) / 6).toPrecision(5)), 102 + (i * 760) / 6, 460, 13, "center", 98);
  } else
    rows.forEach(({ x, label: s }, i) => {
      if (i % Math.ceil(rows.length / 8) === 0) label(s, px(x), 460, 13, "center", 88);
    });
  for (let j = 0; j < right - left; j++) {
    const color = colors[j],
      lx = 40 + (j % 5) * 170,
      ly = 76 + Math.floor(j / 5) * 23;
    ctx.fillStyle = color;
    ctx.fillRect(lx, ly - 9, 12, 9);
    label(options.header ? sheet.get(top, left + 1 + j) : sheet.name(left + 1 + j), lx + 20, ly, 13, "left", 144);
    ctx.fillStyle = ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    let previous = null;
    for (const { x, values } of rows) {
      if (values[j] === null) {
        previous = null;
        continue;
      }
      const a = px(x),
        b = py(values[j]);
      if (kind === "bar") {
        const w = 550 / rows.length / (right - left);
        ctx.fillRect(a - 275 / rows.length + j * w, b, w * 0.9, py(0) - b);
        continue;
      }
      if (previous && kind === "line") {
        ctx.beginPath();
        ctx.moveTo(...previous);
        ctx.lineTo(a, b);
        ctx.stroke();
      }
      if (kind === "scatter" || rows.length < 180) {
        ctx.beginPath();
        ctx.arc(a, b, 3, 0, 2 * Math.PI);
        ctx.fill();
      }
      previous = [a, b];
    }
  }
}
