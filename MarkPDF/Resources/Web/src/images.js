import { EditorView, WidgetType } from "@codemirror/view";
import { docContext } from "./doccontext.js";
import { imageButton, openImagePreview } from "./image-preview.js";
import { t } from "./strings.js";

// Walk the editor's complete decoration set, not just mounted DOM nodes. Two
// references to the same file are distinct slides, keyed by their document positions.
export function galleryAt(view, pos) {
  const items = [];
  for (const set of view.state.facet(EditorView.decorations)) {
    if (typeof set === "function") continue;
    set.between(0, view.state.doc.length, (from, _to, decoration) => {
      const widget = decoration.spec.widget;
      if (widget instanceof ImageWidget && widget.src) items.push({from, widget});
    });
  }
  items.sort((a,b) => a.from - b.from);
  const index = items.findIndex(item => item.from === pos);
  return {index, images:items.map(({widget}) => ({src:widget.src, alt:widget.alt}))};
}

export class ImageWidget extends WidgetType {
  constructor(src, alt, width, height, readOnly = false) {
    super();
    Object.assign(this, {src, alt, width, height, readOnly});
  }
  eq(o) {
    return o.src === this.src && o.alt === this.alt && o.width === this.width &&
      o.height === this.height && o.readOnly === this.readOnly;
  }
  // Keep CodeMirror from moving its selection on mousedown and replacing the
  // image with Markdown before the browser can deliver the ensuing click.
  ignoreEvent() { return true; }
  toDOM(view) {
    const frame = document.createElement("span");
    frame.className = "cm-image-frame";
    frame.onmousedown = e => {
      if (e.button === 0) e.preventDefault();
    };
    const edit = () => {
      if (this.readOnly || view.state.readOnly || !frame.isConnected) return;
      const pos = view.posAtDOM(frame) + 2; // just inside ![
      view.dispatch({selection:{anchor:pos}, effects:EditorView.scrollIntoView(pos,{y:"nearest"})});
      view.focus();
    };
    const preview = () => {
      const gallery = galleryAt(view, view.posAtDOM(frame));
      if (gallery.index < 0) return;
      if (docContext.imageAction && !gallery.images.some(i => i.src.startsWith("blob:"))) {
        docContext.imageAction("editor.previewImages", gallery);
      } else {
        openImagePreview(gallery);
      }
    };
    const activate = e => {
      e.preventDefault();
      e.stopPropagation();
      if (e.metaKey && frame.closest(".cm-link")) return;
      if (e.altKey && !this.readOnly) edit();
      else preview();
    };
    const failure = () => {
      frame.classList.add("cm-image-broken");
      const message = document.createElement("span");
      message.textContent = this.src ? t("imageLoadFailed") + (this.alt || t("imageFallbackAlt"))
        : (this.alt || t("imageFallbackAlt")) + t("imageDraftUnsupported");
      frame.replaceChildren(message);
      if (this.src) frame.append(imageButton(null, t("retryImage"), load, t("retryImage")));
      if (!this.readOnly) frame.append(imageButton("edit", t("imageEditHint"), edit, t("editImage")));
      view.requestMeasure();
    };
    const load = () => {
      if (!this.src) return failure();
      frame.classList.remove("cm-image-broken");
      const img = document.createElement("img");
      img.className = "cm-rendered-image";
      img.alt = this.alt;
      img.originalSource = this.src;
      img.draggable = false;
      img.tabIndex = 0;
      img.setAttribute("role", "button");
      img.setAttribute("aria-label", [t("previewImage"), this.alt].filter(Boolean).join(" · "));
      img.title = t("previewImage");
      if (this.width) img.style.width = this.width + "px";
      if (this.height) img.style.height = this.height + "px";
      img.onload = () => view.requestMeasure();
      // A WKURLSchemeHandler request can be interrupted during tab switching.
      // Retry once, but never let a stale event replace a newer image.
      let retried = false;
      img.onerror = () => {
        if (!frame.contains(img) || !frame.isConnected) return;
        if (retried) return failure();
        retried = true;
        setTimeout(() => {
          if (frame.isConnected && frame.contains(img) && !img.naturalWidth) img.src = this.src;
        }, 250);
      };
      img.onclick = activate;
      img.onkeydown = e => { if (e.key === "Enter" || e.key === " ") activate(e); };
      img.oncontextmenu = e => {
        if (!docContext.imageAction || !this.src.startsWith("markpdf-file:")) return;
        e.preventDefault();
        docContext.imageAction("editor.imageMenu", {src:this.src});
      };
      frame.replaceChildren(img);
      if (!this.readOnly) {
        const pencil = imageButton("edit", t("imageEditHint"), edit);
        pencil.className = "cm-image-edit";
        frame.append(pencil);
      }
      img.src = this.src;
    };
    load();
    return frame;
  }
}
