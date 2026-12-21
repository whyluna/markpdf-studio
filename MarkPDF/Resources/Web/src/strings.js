// 内核界面文案（FR：界面语言设置）：语言由 native 经页面 URL ?lang= 注入，
// 重启后生效（每个 WebView 加载时取一次）。缺省中文。
const STRINGS = {
  zh: {
    previewImage:"查看大图", editImage:"编辑图片源码", retryImage:"重新加载", closeImage:"关闭预览",
    previousImage:"上一张", nextImage:"下一张", smaller:"缩小", larger:"放大",
    fitImage:"适应窗口", actualImage:"原始尺寸", loadingImage:"正在加载图片…",
    imageEditHint:"编辑图片源码（⌥ 单击）",
    placeholder: "开始输入 Markdown…",
    copy: "复制", language: "语言", lineNumbers: "行号", wrap: "自动换行",
    table: "表格", copyMarkdown: "复制 Markdown 表格", copyTSV: "复制到电子表格",
    copyCode: "复制代码",
    imageFallbackAlt: "图片",
    imageDraftUnsupported: "（草稿暂不支持相对路径图片）",
    imageLoadFailed: "图片加载失败：",
    exportFallbackTitle: "Markdown 导出",
  },
  en: {
    previewImage:"View image", editImage:"Edit image source", retryImage:"Retry", closeImage:"Close preview",
    previousImage:"Previous image", nextImage:"Next image", smaller:"Zoom out", larger:"Zoom in",
    fitImage:"Fit to window", actualImage:"Actual size", loadingImage:"Loading image…",
    imageEditHint:"Edit image source (⌥ click)",
    placeholder: "Start typing Markdown…",
    copy: "Copy", language: "Language", lineNumbers: "Line numbers", wrap: "Wrap lines",
    table: "Table", copyMarkdown: "Copy Markdown", copyTSV: "Copy as TSV",
    copyCode: "Copy code",
    imageFallbackAlt: "Image",
    imageDraftUnsupported: " (relative-path images are not supported in drafts)",
    imageLoadFailed: "Failed to load image: ",
    exportFallbackTitle: "Markdown Export",
  },
};

function currentLang() {
  try {
    const lang = new URLSearchParams(location.search).get("lang");
    return lang === "en" ? "en" : "zh";
  } catch {
    return "zh";
  }
}

const lang = currentLang();

export function t(key) {
  return STRINGS[lang][key] ?? STRINGS.zh[key] ?? key;
}

export { STRINGS };
