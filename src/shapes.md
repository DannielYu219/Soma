# 胶囊、菜单与多行框：同源、同 R（交付硬约束）

用户设计要求：各种菜单、多行输入框与单行输入框 Capsule 的 R 必须相同，R 角圆心对齐，动画不能任意放大 R，也不能靠叠层补形状。0.1.5 的“胶囊 25px 圆弧、菜单 / 多行 34px squircle”不符合要求，以下规则取代旧版约定。

## 唯一基准

- 唯一尺寸基准是 CSS `--composer-height`：常规窗口 50px，窄窗口 46px。
- 共同 R = 单行输入框高度 / 2，因此分别为 25px、23px。CSS 使用 `--surface-radius-rect: calc(var(--composer-height) / 2)`，JS 从同一高度计算，不另设 34px 等参数。
- 单行输入框、多行输入框、工具菜单、模型菜单、模型 / 项目下拉列表、Creator 导出 / 修改日志和历史面板都保持这个 R。
- 只有控件短边不足 2R 时才限制到短边的一半。紧凑单行消息必须保持真正胶囊，因此仍按自身短边限制 R。

## 同一种圆弧来源

- 所有关键外轮廓使用 `getRoundedRectPath` 的真实圆弧。`getCapsulePath` 只是同一函数在短边 / 2 时的调用，不是另一套曲线。
- 不混用 Figma squircle、G2 肩部或 superellipse 来近似这些圆弧；CSS 使用 `corner-shape: round`。
- `CapsuleShape` 与所有菜单的 `Surface` 复用 `ShapePaint`；组件不接受随意指定外 R 的参数。
- 不用 CSS 拉伸旧 viewBox。`ShapePaint` 在布局及 ResizeObserver 中同步设置 SVG 尺寸、viewBox、填充和内缩描边。

## 圆心与绘制层

- 单行输入框高度 H、按钮直径 D、布局透明边框 B 时，横向 padding = (H − D) / 2 − B，使按钮圆心与胶囊端部圆心重合。
- 描边内缩 1px、R 同减 1px、平移 `(1,1)`，内外四个 R 角保持共同圆心。
- 每个控件只有一个绘制 SVG；背景、描边和投影从该形状产生。宿主 CSS 背景透明、box-shadow 为 none，不再叠加原生背景、旧 outline SVG 或额外描边。
- 菜单滚动内容与固定绘制层分开，避免滚动时背景或圆角一起移走。内容裁剪沿用同一圆弧基准；保留键盘焦点环。
- Creator 紧凑配色只改变同一层的 fill / filter，不新增背景层。

## 动画

- 展开 / 收起只改变表面宽高和内容透明度，R 始终保持单行胶囊的基准值；不能再从 25px 变为 34px。
- 中途反向从当前帧继续。填充、描边、裁剪使用同一帧几何；内容不能相对裁剪路径独立平移。
- 按压反馈使用颜色或透明度，不缩放外轮廓。关闭后的透明内容不可继续接收点击或焦点。
- 换行检测按行位置判断，同一行的中文、拉丁字符、emoji 或字体分段不会被误判为多行。

## 验证

`tests/surface-geometry.test.ts` 验证胶囊 / 菜单 / 多行框同源圆弧和相同 R，及展开维度变化不增大 R。`tests/shape-audit.mjs` 读取本次实际挂载控件，在三种宽度和浅 / 深色下直接比较 R，并以圆方程检查四角；历史动画展开、收起和反向共采样 108 帧，要求每帧 R 都保持 25px。`tests/browser-smoke.mjs` 还打开项目下拉、Creator 导出与修改日志检查实际绘制层。

运行：`npm run build`，再运行 `npm test` 和 `node --experimental-strip-types tests/browser-smoke.mjs`。明确容许布局 / 路径序列化的小于像素数值误差，不允许用宽松阈值掩盖 R 的设计差异。浏览器测试与截图不能替代真实 Tauri 桌面窗口的视觉验收；未完成必须如实标记。
