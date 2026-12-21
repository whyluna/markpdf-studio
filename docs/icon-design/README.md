# Figfold 研页

![Figfold 研页](../images/figfold-v1.2.0.png)

应用在 Finder、程序坞和菜单中使用 **Figfold**。中文介绍和欢迎页配以「研页」。英文名称取自论文图注里的 *Fig.* 与纸页折叠的 *fold*。

白色和青绿色的两页纸构成 F 的横画，蓝色折面连成书脊。琥珀色圆点是 *Fig.* 的句点，也像图中的一个观测值。深蓝底让纸边在浅色与深色背景上都能辨认。

![在浅色和深色背景上对比 128、64、48、32、16 像素](figfold-sizes.png)

## 图标资源

- [标准矢量图](figfold.svg) 用于 64 至 1024 像素，保留折面、边缘光和投影。
- [小尺寸矢量图](figfold-small.svg) 用于 16 和 32 像素，放大圆点和字母内侧的空隙，去掉容易糊在一起的细阴影。
- [Xcode 图标集](../../MarkPDF/Assets.xcassets/AppIcon.appiconset/) 包含 7 个 PNG 尺寸，供 10 个常规及 Retina 槽位复用。海报中的 48 像素预览从 64 像素缩放。

如需修改图标，编辑矢量源稿，在仓库根目录运行以下命令。导出工具单独安装在构建目录，不进入应用。

```sh
npm install --prefix .build/icon-tools --no-save sharp@0.35.6
NODE_PATH="$PWD/.build/icon-tools/node_modules" node docs/icon-design/export-icons.cjs
```

## 升级兼容性

Xcode 项目、构建方案与 Swift 模块保留 MarkPDF，构建产物为 Figfold.app。正式构建继续使用 `com.whyluna.markpdf`。保留历史数据路径、钥匙串服务名、`.markpdf` 元数据、报告快照标记和本地文件协议。升级时先退出旧版，避免两个同标识的版本同时读写工作区。

---

## 历史方案 · MarkPDF Studio App Icon v2

> 状态：简洁版设计候选，尚未替换正式 `AppIcon.appiconset`。

### 设计原则

参考 Bear、iA Writer、Ulysses、PDF Expert、Craft、Obsidian 与主流 AI 应用在 macOS / App Store 上的图标后，只保留一个主轮廓：

- **Markdown**：文档上的大号 `#`。
- **PDF**：右上角小红色折角。
- **AI**：嵌在 `#` 中央交点的单个紫色四角星。
- **轻量**：单文档、无双页、无书本、无文字行、无复杂材质和装饰。

图标用一个符号同时表达三项能力，避免把功能拆成多个并列对象；大色块与粗线保证 16px / 32px 仍可辨认。

### 资产

- `app-icon-v2-master.png`：1024×1024 RGBA 母图，圆角外为真实透明像素。
- `AppIcon-v2.appiconset/`：16、32、64、128、256、512、1024 px 完整 Xcode 候选资产。

### 生成方式

底稿使用 Codex 内置 ImageGen 的 `logo-brand` 模式生成，外围透明使用确定性 Alpha 遮罩提取，尺寸由同一母图缩放。

最终提示词摘要：

> 为 MarkPDF Studio 设计一个极简 macOS 图标：钴蓝色圆角方形上只有一张居中的白色文档；文档右上角一个小红折角代表 PDF，文档中央一个粗体蓝色 `#` 代表 Markdown，`#` 的中央交点嵌入一个紫色四角星代表 AI。扁平、几何、高对比、16px 可读；仅一张文档、一个 `#`、一个折角、一个星，不使用双页、书本、文字行、金色标注、纸张纹理、玻璃效果或复杂阴影。
