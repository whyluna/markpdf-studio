<p align="center">
  <img src="docs/images/figfold-v1.2.0.png" width="100%" alt="Figfold 研页 · 文献阅读、数据分析、报告写作">
</p>

<p align="center">
  <a href="https://github.com/whyluna/markpdf-studio/releases/download/v1.2.0/Figfold-1.2.0.dmg"><strong>下载 Figfold 1.2.0</strong></a>
  &nbsp; · &nbsp; <a href="https://github.com/whyluna/markpdf-studio/releases/tag/v1.2.0">版本说明</a>
  &nbsp; · &nbsp; <a href="docs/功能说明.md">使用手册</a>
  &nbsp; · &nbsp; <a href="docs/科研工作台.md">数据格式与限制</a>
</p>

**Figfold 研页** 是一款 macOS 原生科研工作台，原名 MarkPDF Studio。把论文、数据和笔记放在同一个文件夹里，就能一边读 PDF，一边核对原始数据，把图表和带页码的引用写进 Markdown 报告。

核心阅读、标注、数据分析和写作功能可离线使用，无需注册。支持 macOS 15 及以上的 Apple Silicon 和 Intel Mac。

## 从一篇论文到一份报告

下面的四张截图来自 Figfold 1.2.0。示例使用模拟观测值，演示如何比较广场、林荫步道和湖畔的午后气温。

### 01　对照原文做笔记

按 **⌘⇧O** 打开工作文件夹，将笔记标签拖到右侧分栏。选中 PDF 中的一段话，按 **⇧⌘C** 复制带页码的引用。写作时按住 **⌘** 点击笔记中的链接，就能回到对应页面。

![Figfold 分栏阅读，左侧为示例 PDF，右侧为带原文链接的 Markdown 笔记](docs/images/figfold-v1.2.0-split.png)

### 02　选中数据生成图表

打开[逐时气温模拟数据](docs/逐时气温-模拟数据.csv)，选择 **A1 到 D16**，点击「图表与报告」。第一列是观测时间，另外三列分别对应三个站点。还可以切换柱状图或散点图，在选区中计算均值、标准差、P95 和 P99。

![Figfold 中从 CSV 选区生成三条气温曲线，预览后可插入报告](docs/images/figfold-v1.2.0-chart.png)

### 03　把结论写入报告

广场的日最高气温出现在 14:00，另外两个站点晚了一小时。用同一时刻的温度做比较，才能回答「14:00 的湖畔比广场低几度」。把选区插入报告，表格和图像会保留当前结果。数据更新后，可以只刷新选中的那一份快照。

![Figfold 阅读模式下的分析报告，包含温差表格、计算公式、目录和反向链接](docs/images/figfold-v1.2.0-report.png)

### 04　保留可复查的计算步骤

把脚本、公式和原始数据链接写进同一份笔记。代码块支持语法高亮、行号、自动换行和复制。导出 HTML 可内嵌本地图片、公式字体与 Mermaid 图表，导出 PDF 可用于打印。

![Figfold 深色模式中的 Python 代码、行内公式与数据链接](docs/images/figfold-v1.2.0-code.png)

## 安装与升级

1. 下载 [**Figfold-1.2.0.dmg**](https://github.com/whyluna/markpdf-studio/releases/download/v1.2.0/Figfold-1.2.0.dmg)。如果已安装 MarkPDF，请先保存修改并退出旧版。
2. 打开磁盘映像，把 **Figfold.app** 拖入「应用程序」，从该目录启动。
3. 从 MarkPDF 升级时，Figfold 会沿用原来的应用标识和数据目录。确认工作区恢复后，可移走旧的 MarkPDF.app。请避免两个版本同时运行。

应用使用 ad-hoc 签名，未经 Apple 公证，首次启动可能出现系统提示。可下载 [SHA-256 校验文件](https://github.com/whyluna/markpdf-studio/releases/download/v1.2.0/Figfold-1.2.0.dmg.sha256) 核对安装包。

~~~text
5935e4080699b75247386816958ad0db38dd2d8d7e612cb7258866b363884648  Figfold-1.2.0.dmg
~~~

## 工作区与数据

| 工作内容 | 功能 |
| --- | --- |
| 论文阅读 | 目录、缩略图、书签、页内搜索、夜间模式、划词翻译。可高亮、下划线、删除线和批注，支持将标注导出为 Markdown。 |
| Markdown | 所见即所得、源码和阅读模式。支持 GFM、脚注、公式、Mermaid、图片预览、宽表横向滚动与双向链接。 |
| 表格编辑 | 多编码 CSV、TSV、分列或定宽 TXT、JSON、JSONL、普通 XLSX 和基础 ODS。支持多列排序、筛选与批量替换。保存保留原始行序，也能单独导出当前视图。 |
| 文件保护 | XLS、XLSM、Parquet 只读，部分复杂工作簿限制写回。大文件按页读取，检测到数据源被外部修改时保护原件。详见[格式与实测范围](docs/科研工作台.md)。 |
| 多窗口 | 工作区、文件标签、分栏、收藏、最近打开和阅读位置。按 **⌘P** 快速打开文件，**⌘⇧F** 全文搜索，**⌘O** 查找命令。 |

## AI 助手与隐私

按 **⌘⇧A** 打开助手。可以选用当前选区、文档或工作区资料，沿引用跳回原文。写作修改会先展示差异，由你决定是否应用。

AI 功能需要自行配置服务和 API Key。支持 OpenAI、DeepSeek、Kimi、Qwen、Gemini、Claude 及兼容端点。使用 AI 时，你选择的内容会发送给所配置的服务。API Key 保存在本机，旧钥匙串条目继续兼容。

Markdown 保持纯文本格式，PDF 可以写入标准标注。为兼容旧版，本地会话目录仍使用 MarkPDF，报告快照元数据仍保存在工作区的 `.markpdf/reports/` 目录。

## 从源码构建

仓库名、Xcode 项目名和 Swift 模块名保留旧标识。运行 MarkPDF 方案会生成 Figfold.app。

```bash
# 前置：Xcode 16+，Node.js 20+（编辑器内核构建），XcodeGen
brew install node xcodegen

git clone git@github.com:whyluna/markpdf-studio.git
cd markpdf-studio

# 构建编辑器内核（生成 dist/editor.js；首次必须先做这一步）
cd MarkPDF/Resources/Web && npm ci && npm run build && cd ../../..

# 生成 Xcode 工程（.xcodeproj 不入库，由 project.yml 生成）
xcodegen generate

open MarkPDF.xcodeproj   # 选择 MarkPDF scheme，按 Cmd+R 运行 Figfold.app
```

测试：Swift 单元测试 `xcodebuild -scheme MarkPDF test`；编辑器内核测试 `cd MarkPDF/Resources/Web && npm test`。AI 链路可用 `python3 scripts/mock_ai_server.py` 本地仿真双协议（无需真实 Key）。

## 文档

- [科研工作台](docs/科研工作台.md) · [模拟实验表](docs/科研工作台示例.csv) · [图标设计与源文件](docs/icon-design/README.md)

- [**代码渲染测试**](docs/代码渲染测试.md) 包含多语言示例、长行、嵌套围栏和宽表。
- [**功能说明**](docs/功能说明.md)：完整功能与快捷键手册（Markdown 语法、PDF 标注、划词翻译、AI 助手、联动、设置、已知限制）

## License

[MIT](LICENSE)
