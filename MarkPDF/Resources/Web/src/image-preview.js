import { t } from "./strings.js";
import "./image-preview.css";

// Keep the image point underneath the pointer fixed, then constrain the edges
// so a drag can always be undone without losing the image outside the window.
export function imageTransform(old, size, viewport, scale, anchor = {x:0, y:0}) {
  const ratio = scale / old.scale;
  const position = (offset, focus, length, available) => {
    const limit = Math.max(0, (length * scale - available) / 2);
    return Math.max(-limit, Math.min(limit, focus + (offset - focus) * ratio));
  };
  return {
    scale,
    x: position(old.x, anchor.x, size.width, viewport.width),
    y: position(old.y, anchor.y, size.height, viewport.height),
  };
}

const symbols = {
  close: "M5 5l10 10M5 15 15 5",
  previous: "M13 4l-6 6 6 6",
  next: "M7 4l6 6-6 6",
  smaller: "M4 10h12",
  larger: "M4 10h12M10 4v12",
  fit: "M3 8V4h4m6 0h4v4m0 4v4h-4m-6 0H3v-4",
  edit: "M3 13l10-10a1.5 1.5 0 0 1 2 0l2 2a1.5 1.5 0 0 1 0 2L7 17l-5 1zM11 5l4 4",
};

export function imageButton(icon, title, action, text = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  if (icon) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 20 20");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", symbols[icon]);
    svg.append(path);
    button.append(svg);
  }
  if (text) button.append(text);
  button.onclick = e => { e.preventDefault(); e.stopPropagation(); action(); };
  return button;
}

function node(tag, cls, parent) {
  const el = document.createElement(tag);
  el.className = cls;
  parent.append(el);
  return el;
}

let active;
export function closeImagePreview() { active?.close(); }

export function openImagePreview({ images, index }, { onClose, onMenu } = {}) {
  closeImagePreview();
  if (!images?.[index]) return;
  const previousFocus = document.activeElement;
  const overlay = node("div", "cm-lightbox", document.body);
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", t("previewImage"));
  overlay.tabIndex = -1;
  const listeners = new AbortController();
  const { signal } = listeners;
  const header = node("div", "mp-image-heading", overlay);
  const counter = node("span", "mp-image-counter", header);
  const caption = node("span", "cm-lightbox-caption", header);
  caption.setAttribute("aria-live", "polite");
  const stage = node("div", "mp-image-stage", overlay);
  const status = node("div", "mp-image-status", stage);
  const bar = node("div", "mp-image-tools", overlay);
  let img, drag, size, fitting = true;
  let transform = {x:0, y:0, scale:1};
  let fit = 1;
  const closeButton = imageButton("close", t("closeImage"), close);
  closeButton.className = "mp-image-close";
  overlay.append(closeButton);
  const prev = imageButton("previous", t("previousImage"), () => step(-1));
  const next = imageButton("next", t("nextImage"), () => step(1));
  prev.className = "mp-image-prev";
  next.className = "mp-image-next";
  if (images.length > 1) overlay.append(prev, next);
  const minus = imageButton("smaller", t("smaller"), () => zoom(transform.scale / 1.25));
  const plus = imageButton("larger", t("larger"), () => zoom(transform.scale * 1.25));
  const percent = document.createElement("output");
  const fitButton = imageButton("fit", t("fitImage"), reset, t("fitImage"));
  const actual = imageButton(null, t("actualImage"), () => zoom(1), "1:1");
  bar.append(minus, percent, plus, fitButton, actual);

  function close() {
    if (signal.aborted) return;
    listeners.abort();
    active = undefined;
    overlay.remove();
    if (previousFocus?.isConnected) previousFocus.focus({preventScroll:true});
    onClose?.();
  }
  function viewport() {
    return {width:stage.clientWidth, height:stage.clientHeight};
  }
  function paint() {
    const {x, y, scale} = transform;
    img.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')';
    img.classList.toggle("movable", scale > fit + .0001);
    percent.textContent = Math.round(scale * 100) + "%";
    minus.disabled = scale <= Math.min(.1, fit) + .0001;
    plus.disabled = scale >= 8;
    fitButton.setAttribute("aria-pressed", String(fitting));
    actual.setAttribute("aria-pressed", String(!fitting && scale === 1));
  }
  function reset() {
    if (!size) return;
    fitting = true;
    transform = {scale:fit, x:0, y:0};
    paint();
  }
  function resize() {
    if (!size) return;
    const box = viewport();
    if (!box.width || !box.height) return;
    fit = Math.min(1, box.width / size.width, box.height / size.height);
    if (fitting) reset();
    else zoom(transform.scale);
  }
  function zoom(value, event) {
    if (!size || !Number.isFinite(value)) return;
    const scale = Math.min(8, Math.max(Math.min(.1, fit), value));
    const rect = stage.getBoundingClientRect();
    const anchor = event && {x:event.clientX - rect.left - rect.width/2, y:event.clientY - rect.top - rect.height/2};
    fitting = false;
    transform = imageTransform(transform, size, viewport(), scale, anchor);
    paint();
  }
  function pan(dx, dy) {
    if (!size || fitting) return;
    const moved = {...transform, x:transform.x + dx, y:transform.y + dy};
    transform = imageTransform(moved, size, viewport(), moved.scale);
    paint();
  }
  function step(delta) {
    if (!images[index + delta]) return;
    index += delta;
    show();
    overlay.focus({preventScroll:true});
  }
  function show() {
    const entry = images[index];
    counter.textContent = images.length > 1 ? (index + 1) + " / " + images.length : "";
    caption.textContent = entry.alt || "";
    caption.title = caption.textContent;
    prev.disabled = index === 0;
    next.disabled = index === images.length - 1;
    drag = size = null;
    fitting = true;
    img?.remove();
    bar.hidden = true;
    status.hidden = false;
    status.textContent = t("loadingImage");
    const image = img = node("img", "mp-preview-image", stage);
    image.hidden = true;
    image.alt = entry.alt;
    image.draggable = false;
    image.onload = () => {
      if (image !== img || signal.aborted) return;
      if (!image.naturalWidth || !image.naturalHeight) return image.onerror();
      size = {width:image.naturalWidth, height:image.naturalHeight};
      image.style.width = size.width + "px";
      image.style.height = size.height + "px";
      status.hidden = true;
      image.hidden = bar.hidden = false;
      resize();
    };
    image.onerror = () => {
      if (image !== img || signal.aborted) return;
      status.textContent = t("imageLoadFailed") + (entry.alt || t("imageFallbackAlt"));
      status.append(imageButton(null, t("retryImage"), show, t("retryImage")));
    };
    image.oncontextmenu = e => onMenu?.(e, entry.src);
    image.ondblclick = e => {
      e.preventDefault();
      if (fitting) zoom(fit === 1 ? 2 : 1, e);
      else reset();
    };
    image.onpointerdown = e => {
      if (e.button !== 0 || e.ctrlKey || !size || transform.scale <= fit) return;
      image.setPointerCapture(e.pointerId);
      drag = {id:e.pointerId, x:e.clientX - transform.x, y:e.clientY - transform.y};
      image.classList.add("dragging");
    };
    image.onpointermove = e => {
      if (drag?.id !== e.pointerId) return;
      const moved = {scale:transform.scale, x:e.clientX - drag.x, y:e.clientY - drag.y};
      transform = imageTransform(moved, size, viewport(), moved.scale);
      paint();
    };
    image.onlostpointercapture = () => { drag = null; image.classList.remove("dragging"); };
    image.src = entry.src;
  }

  overlay.onclick = e => {
    if (e.target === stage || e.target === overlay || header.contains(e.target)) close();
  };
  overlay.addEventListener("wheel", e => {
    e.preventDefault();
    // Pixel scroll events are two-finger movement, not incremental zoom.
    // Pinches are delivered independently by WebKit or the native window.
    if (e.deltaX !== 0 || (!e.ctrlKey && !e.metaKey && e.deltaMode === 0)) {
      pan(-e.deltaX, -e.deltaY);
      return;
    }
    if (!e.deltaY) return;
    const amount = e.deltaMode ? Math.sign(e.deltaY)*40 : e.deltaY;
    zoom(transform.scale * Math.exp(-Math.max(-.3, Math.min(.3, amount * (e.ctrlKey ? .008 : .002)))), e);
  }, {passive:false});
  let startScale;
  overlay.addEventListener("gesturestart", e => { e.preventDefault(); startScale = transform.scale; });
  overlay.addEventListener("gesturechange", e => { e.preventDefault(); zoom(startScale * e.scale, e); });
  overlay.onkeydown = e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.key) {
      case "Escape": close(); break;
      case "ArrowLeft": step(-1); break;
      case "ArrowRight": step(1); break;
      case "+": case "=": zoom(transform.scale * 1.25); break;
      case "-": zoom(transform.scale / 1.25); break;
      case "0": reset(); break;
      case "1": zoom(1); break;
      case "Tab": {
        const buttons = [...overlay.querySelectorAll("button:not(:disabled)")].filter(b => !b.closest("[hidden]"));
        const i = buttons.indexOf(document.activeElement);
        buttons[(i + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
        break;
      }
      default:return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener("resize", resize, {signal});
  active = {close};
  show();
  overlay.focus({preventScroll:true});
  return {
    close, pan, reset,
    magnify:(scale, x, y) => zoom(transform.scale * scale, x == null ? undefined : {clientX:x,clientY:y}),
  };
}
