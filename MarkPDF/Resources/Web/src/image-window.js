import * as Bridge from "./bridge.js";
import {openImagePreview} from "./image-preview.js";

let viewer;
Bridge.onMessage("editor.previewImages", gallery => {
  viewer = openImagePreview(gallery, {
    onClose: () => Bridge.notify("editor.closeImagePreview", {}),
    onMenu: (event, src) => {
      if (!src.startsWith("markpdf-file:")) return;
      event.preventDefault();
      Bridge.notify("editor.imageMenu", {src});
    },
  });
});
Bridge.onMessage("editor.imageGesture", ({action, scale, x, y}) => {
  if (action === "pan") viewer?.pan(x, y);
  else if (action === "fit") viewer?.reset();
  else viewer?.magnify(scale, x, y);
});
Bridge.notify("editor.ready", {});
