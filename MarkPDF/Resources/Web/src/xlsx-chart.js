import { strFromU8, strToU8 } from "fflate";
import { columnName } from "./csv.js";

const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const drawing = "http://schemas.openxmlformats.org/drawingml/2006";
const rels = "http://schemas.openxmlformats.org/package/2006/relationships";
const contentType = "application/vnd.openxmlformats-officedocument.drawing";
const elements = (d, n) => Array.from(d.getElementsByTagNameNS("*", n));
const parse = (s) => {
  const doc = new DOMParser().parseFromString(s, "application/xml");
  if (elements(doc, "parsererror").length) throw Error("图表结构无效");
  return doc;
};
const text = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const write = (parts, k, doc) => (parts[k] = strToU8(new XMLSerializer().serializeToString(doc)));
function relation(parts, path, type, target) {
  const file = path.replace(/([^/]+)$/, "_rels/$1.rels");
  const doc = parse(parts[file] ? strFromU8(parts[file]) : '<Relationships xmlns="' + rels + '"/>');
  const node = doc.createElementNS(rels, "Relationship");
  const ids = elements(doc, "Relationship").map((r) => r.getAttribute("Id"));
  let i = 1;
  while (ids.includes("rId" + i)) i++;
  node.setAttribute("Id", "rId" + i);
  node.setAttribute("Target", "/" + target);
  node.setAttribute("Type", office + "/" + type);
  doc.documentElement.append(node);
  write(parts, file, doc);
  return "rId" + i;
}
function part(parts, path, mime) {
  const key = "[Content_Types].xml";
  const doc = parse(strFromU8(parts[key]));
  const el = doc.createElementNS(doc.documentElement.namespaceURI, "Override");
  el.setAttribute("PartName", "/" + path);
  el.setAttribute("ContentType", contentType + mime + "+xml");
  doc.documentElement.append(el);
  write(parts, key, doc);
}
function free(parts, prefix) {
  let i = 1;
  while (parts[prefix + i + ".xml"]) i++;
  return prefix + i + ".xml";
}
function chartXML(name, box, { kind, title, header, xLabel, yLabel }) {
  const { left, right, top, bottom } = box;
  const r = top + 1 + Number(header);
  const ref = (c) => text("'" + name.replaceAll("'", "''") + "'!$" + columnName(c) + "$");
  const range = (c) => ref(c) + r + ":$" + columnName(c) + "$" + (bottom + 1);
  const scatter = kind === "scatter";
  const label = (s) =>
    s
      ? "<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>" +
        text(s) +
        "</a:t></a:r></a:p></c:rich></c:tx></c:title>"
      : "";
  const series = [];
  for (let c = left + 1; c <= right; c++) {
    const index = c - left - 1;
    const tx = header ? "<c:tx><c:strRef><c:f>" + ref(c) + (top + 1) + "</c:f></c:strRef></c:tx>" : "";
    const data = (axis, type, col) =>
      "<c:" + axis + "><c:" + type + "Ref><c:f>" + range(col) + "</c:f></c:" + type + "Ref></c:" + axis + ">";
    series.push(
      '<c:ser><c:idx val="' +
        index +
        '"/><c:order val="' +
        index +
        '"/>' +
        tx +
        data(scatter ? "xVal" : "cat", scatter ? "num" : "str", left) +
        data(scatter ? "yVal" : "val", "num", c) +
        "</c:ser>",
    );
  }
  const config = scatter
    ? '<c:scatterStyle val="marker"/>'
    : kind === "bar"
      ? '<c:barDir val="col"/><c:grouping val="clustered"/>'
      : '<c:grouping val="standard"/>';
  const axis = (type, id, cross, pos, name) =>
    "<c:" +
    type +
    '><c:axId val="' +
    id +
    '"/><c:scaling><c:orientation val="minMax"/></c:scaling>' +
    '<c:axPos val="' +
    pos +
    '"/>' +
    label(name) +
    '<c:crossAx val="' +
    cross +
    '"/><c:crosses val="autoZero"/></c:' +
    type +
    ">";
  return parse(
    '<c:chartSpace xmlns:c="' +
      drawing +
      '/chart" xmlns:a="' +
      drawing +
      '/main"><c:chart>' +
      label(title) +
      "<c:plotArea><c:" +
      kind +
      "Chart>" +
      config +
      series.join("") +
      '<c:axId val="101"/><c:axId val="102"/></c:' +
      kind +
      "Chart>" +
      axis(scatter ? "valAx" : "catAx", 101, 102, "b", xLabel) +
      axis("valAx", 102, 101, "l", yLabel) +
      '</c:plotArea><c:legend><c:legendPos val="b"/></c:legend><c:plotVisOnly val="1"/></c:chart></c:chartSpace>',
  );
}

// Attach a native chart using worksheet references, leaving existing objects intact.
export function attachChart(parts, path, doc, name, box, options, index) {
  if (!["line", "bar", "scatter"].includes(options.kind)) throw Error("图表类型不受支持");
  const chart = free(parts, "xl/charts/chart");
  write(parts, chart, chartXML(name, box, options));
  part(parts, chart, "ml.chart");
  let node = elements(doc, "drawing")[0],
    file;
  if (!node) {
    file = free(parts, "xl/drawings/drawing");
    node = doc.createElementNS(doc.documentElement.namespaceURI, "drawing");
    node.setAttributeNS(office, "r:id", relation(parts, path, "drawing", file));
    doc.documentElement.append(node);
    part(parts, file, "");
  } else {
    const id = node.getAttributeNS(office, "id");
    const details = parse(strFromU8(parts[path.replace(/([^/]+)$/, "_rels/$1.rels")]));
    const link = elements(details, "Relationship").find((x) => x.getAttribute("Id") === id);
    if (!link) throw Error("未找到工作簿绘图区域");
    file = new URL(link.getAttribute("Target"), "https://local.invalid/" + path).pathname.slice(1);
    if (!parts[file] || !/^xl\/drawings\/drawing\d+\.xml$/.test(file)) throw Error("不支持的绘图关系");
  }
  const d = parse(
    parts[file] ? strFromU8(parts[file]) : '<xdr:wsDr xmlns:xdr="' + drawing + '/spreadsheetDrawing"/>',
  );
  const id = relation(parts, file, "chart", chart);
  const number = elements(d, "cNvPr").reduce((n, x) => Math.max(n, Number(x.getAttribute("id"))), 0) + 1;
  const anchor = parse(
    '<xdr:oneCellAnchor xmlns:xdr="' +
      drawing +
      '/spreadsheetDrawing" xmlns:a="' +
      drawing +
      '/main" xmlns:c="' +
      drawing +
      '/chart" xmlns:r="' +
      office +
      '">' +
      "<xdr:from><xdr:col>" +
      box.left +
      "</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>" +
      (box.bottom + 2 + index * 21) +
      "</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
      '<xdr:ext cx="6540500" cy="3746500"/><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="' +
      number +
      '" name="Chart ' +
      number +
      '"/>' +
      '<xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm/><a:graphic><a:graphicData uri="' +
      drawing +
      '/chart"><c:chart r:id="' +
      id +
      '"/>' +
      "</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor>",
  );
  d.documentElement.append(d.importNode(anchor.documentElement, true));
  write(parts, file, d);
}
