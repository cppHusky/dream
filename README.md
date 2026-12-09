# 朝哈夕拾

`index.txt` 是首页简介。在 `story/` 下新增 UTF-8 TXT，例如 `story/雨夜.txt`，构建后首页会自动列出「雨夜」，正文位于 `/雨夜`。故事按文件名排序，改文件名也会改网址。

换行、空格和 ASCII 插图直接写在 TXT 中。每行最多 72 列：半角字符与西文字母占 1 列，汉字与全角字符占 2 列；`‘’“”·…—` 固定占 2 列。Tab、组合标记、缺字和无法对齐到列的字形会在构建时报告。窗口较窄时可横向滚动。正文要等网页字体加载成功后才显示；禁用 JavaScript 时正文保持隐藏。

## 构建与本地预览

使用 `.node-version` 指定的 Node.js 24 LTS 版本。项目用 `pnpm-lock.yaml` 锁定依赖，也可以用 npm 安装并运行相同的脚本。

| 用途 | pnpm | npm |
| --- | --- | --- |
| 安装依赖 | `pnpm install --frozen-lockfile` | `npm install --no-package-lock` |
| 校验 TXT 并生成 `dist/` | `pnpm run build` | `npm run build` |
| 构建并启动本地 Pages 预览 | `pnpm run dev` | `npm run dev` |
| 构建并发布到正式站点 | `pnpm run deploy` | `npm run deploy` |

首次构建会下载并校验 Noto Sans Mono CJK SC Regular。`dist/` 中的 HTML 和 WOFF2 都是生成文件；Pages 只发布这个目录。预览期间修改 TXT 后，可以在另一个终端重新运行构建命令。

## Cloudflare Pages

现有 `dream` 项目使用直接上传。首次发布前可用 `pnpm exec wrangler login`（或 `npx wrangler login`）登录 Cloudflare。发布脚本构建成功后，从现有生产部署读取分支名，再直接上传 `dist/`。该分支名以一个 U+0015 字符开头，脚本会完整传给 Wrangler。

如果另建 Git 集成的 Pages 项目，框架预设选无，根目录留空，使用以下设置：

| 设置 | 值 |
| --- | --- |
| 构建环境变量 | `PNPM_VERSION=12.25.1`、`SKIP_DEPENDENCY_INSTALL=1` |
| 构建命令 | `pnpm install --frozen-lockfile && pnpm run build` |
| 输出目录 | `dist` |
