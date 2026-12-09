import { createHash } from "node:crypto";
import { lstatSync, renameSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { caseFold } from "unicode-case-folding";
import { GridFont } from "./grid-font.ts";

const maxColumns = 72;
const notFound = "找不到这篇故事。";
const homeLink = "返回目录";
const storyHomeLink = "返回首页";
const previousStoryLink = "上一篇";
const nextStoryLink = "下一篇";
const reservedTitles = new Set(["index", "404", "_assets", "cdn-cgi"]);
const utf8 = new TextDecoder("utf-8", { fatal: true });
const sentenceSegmenter = new Intl.Segmenter("zh-Hans", { granularity: "sentence" });

interface Story {
  title: string;
  label: string;
  text: string;
}

async function readText(root: string, label: string): Promise<string> {
  const contents = await readFile(join(root, label));
  try {
    return utf8.decode(contents).replace(/\r\n?/g, "\n");
  } catch (error) {
    throw new Error(`${label}：不是有效的 UTF-8`, { cause: error });
  }
}

async function readStories(root: string): Promise<Story[]> {
  const storyDirectory = join(root, "story");
  if (!lstatSync(storyDirectory, { throwIfNoEntry: false })) return [];

  const entries = await readdir(storyDirectory, { recursive: true, withFileTypes: true });
  const textFiles = entries.filter((entry) => entry.name.endsWith(".txt"));
  // UTF-8 byte order matches Unicode code point order, including supplementary characters.
  textFiles.sort((a, b) => Buffer.compare(
    Buffer.from(b.name.slice(0, -4)),
    Buffer.from(a.name.slice(0, -4)),
  ));

  const stories: Story[] = [];
  const routeKeys = new Set<string>();
  for (const entry of textFiles) {
    const path = join(entry.parentPath, entry.name);
    const file = entry.isFile() || (entry.isSymbolicLink() && (await stat(path, { throwIfNoEntry: false }))?.isFile());
    if (!file) continue;

    const label = relative(root, path);
    if (entry.parentPath !== storyDirectory) {
      throw new Error(`${label}：故事 TXT 应直接放在 story/ 下`);
    }

    const title = entry.name.slice(0, -4);
    if (!title || title.startsWith(".") || title !== title.trim()) {
      throw new Error(`${label}：标题不可为空、以点开头或带首尾空白`);
    }
    if (/[\\\r\n]/.test(title)) throw new Error(`${label}：标题不能含换行或反斜杠`);
    if (title !== title.normalize("NFC")) throw new Error(`${label}：标题须为 Unicode NFC`);

    const key = caseFold(title);
    if (reservedTitles.has(key) || key.endsWith(".html") || routeKeys.has(key)) {
      throw new Error(`${label}：标题是保留名称或与另一篇故事的路由冲突`);
    }

    routeKeys.add(key);
    stories.push({ title, label, text: await readText(root, label) });
  }
  return stories;
}

function checkLines(font: GridFont, text: string, label: string): void {
  for (const [index, line] of text.split("\n").entries()) {
    let columns = 0;
    let characterNumber = 0;
    for (const character of line) {
      characterNumber += 1;
      try {
        columns += font.columns(character);
      } catch (error) {
        const codePoint = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${label}:${index + 1}:${characterNumber}：${message} (${JSON.stringify(character)}, U+${codePoint})`,
          { cause: error },
        );
      }
    }
    if (columns > maxColumns) {
      throw new Error(`${label}:${index + 1}：${columns} 列，最多 ${maxColumns} 列`);
    }
  }
}

function firstSentence(text: string): string {
  // Right-hand ASCII drawings follow a column gap or touch Chinese punctuation.
  const asciiArt = /(?: {2,}|(?<=[，。！？；：、])) *(?=[./\\_|^=~(\['-])[ -~]*(?:[\\|^]|[-_.=~]{2})[ -~]*$/;
  const prose = text.split("\n").map((line) => {
    const trimmed = line.replace(asciiArt, "").trim();
    return /^=== .+ ===$/.test(trimmed) ? "" : trimmed;
  }).join("\n").trim();

  const [paragraph] = prose.split("\n\n", 1);
  // Chinese hard wraps don't add spaces; wraps between ASCII text do.
  const unwrapped = paragraph.replace(/(?<=[!-~])\n(?=[!-~])/g, " ").replaceAll("\n", "");
  const [sentence] = sentenceSegmenter.segment(unwrapped);
  return sentence?.segment.trim() ?? "";
}

function escapeText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function renderStoryLink(title: string, label = title): string {
  const href = encodeURIComponent(title).replace(/[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `<a href="/${href}">${escapeText(label)}</a>`;
}

function storyHeading(title: string): string {
  return `【${title}】`;
}

function renderIndex(intro: string, stories: Story[]): string {
  let content = escapeText(intro);
  if (!stories.length) return content;
  if (intro && !intro.endsWith("\n\n")) content += intro.endsWith("\n") ? "\n" : "\n\n";

  const links = stories.map(({ title }) => renderStoryLink(title));
  return content + links.join("\n");
}

function renderPage(title: string, description: string, content: string, fontUrl: string): string {
  // HTML consumes the first LF after <pre>; this extra one preserves the TXT's first line.
  return `<!doctype html>
<html lang="zh-Hans">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${escapeText(description).replaceAll('"', "&quot;")}">
<title>${escapeText(title)}</title>
<link rel="preload" href="${fontUrl}" as="font" type="font/woff2" crossorigin>
<style>
@font-face {
  font-family: "Story Mono";
  src: url("${fontUrl}") format("woff2");
  font-weight: 400;
  font-display: block;
}
html {
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
}
main {
  overflow-x: auto;
}
pre {
  margin: 0;
  font: 400 1rem/1.6 "Story Mono";
  font-kerning: none;
  font-variant-ligatures: none;
  font-variant-emoji: text;
  font-synthesis: none;
  letter-spacing: 0;
  word-spacing: 0;
  text-autospace: no-autospace;
  text-spacing-trim: space-all;
  white-space: pre;
}
</style>
</head>
<body>
<main hidden tabindex="0"><pre id="top">
${content}</pre></main>
<script>
if (document.fonts) {
  document.fonts.load('400 1rem "Story Mono"').then((faces) => {
    if (faces.length) document.querySelector("main").hidden = false;
  }, () => {});
}
</script>
</body>
</html>
`;
}

export async function build(root: string, cache: string): Promise<void> {
  const dist = join(root, "dist");
  const backup = join(cache, "previous-dist");
  const current = lstatSync(dist, { throwIfNoEntry: false });
  if (current && !current.isDirectory()) throw new Error("dist 必须是构建输出目录");

  // Recover if a previous build was interrupted between moving the two directories.
  if (lstatSync(backup, { throwIfNoEntry: false })) {
    if (current) await rm(backup, { recursive: true });
    else renameSync(backup, dist);
  }

  const intro = await readText(root, "index.txt");
  const [introTitle, ...introBody] = intro.trimStart().split("\n");
  const siteTitle = introTitle.trim() || "/";
  const stories = await readStories(root);
  const font = await GridFont.load(cache);
  checkLines(font, intro, "index.txt");
  for (const { title, label, text } of stories) {
    checkLines(font, storyHeading(title), `${label} (标题)`);
    checkLines(font, text, label);
  }
  checkLines(font, `${notFound}\n${homeLink}`, "404 文案");
  if (stories.length) {
    const navigation = stories.length > 1
      ? `${storyHomeLink} ${previousStoryLink} ${nextStoryLink}`
      : storyHomeLink;
    checkLines(font, navigation, "故事页导航");
  }

  const fontData = await font.toWoff2();
  const hash = createHash("sha256").update(fontData).digest("hex").slice(0, 16);
  const fontName = `noto-mono.${hash}.woff2`;
  const fontUrl = `/_assets/${fontName}`;
  const temporary = await mkdtemp(join(cache, "build-"));
  try {
    const output = join(temporary, "dist");
    const assets = join(output, "_assets");
    await mkdir(assets, { recursive: true });
    await writeFile(join(assets, fontName), fontData);
    await copyFile(join(root, "OFL"), join(assets, "OFL.txt"));
    await writeFile(
      join(output, "index.html"),
      renderPage(siteTitle, firstSentence(introBody.join("\n")), renderIndex(intro, stories), fontUrl),
    );
    await writeFile(
      join(output, "404.html"),
      renderPage("404", notFound, `${notFound}\n<a href="/">${homeLink}</a>`, fontUrl),
    );
    for (const [index, { title, text }] of stories.entries()) {
      const links = [`<a href="/">${storyHomeLink}</a>`];
      const previous = stories[index - 1];
      const next = stories[index + 1];
      if (previous) links.push(renderStoryLink(previous.title, previousStoryLink));
      if (next) links.push(renderStoryLink(next.title, nextStoryLink));
      const content = `${links.join(" ")}\n${escapeText(storyHeading(title))}\n\n${escapeText(text)}`;
      await writeFile(join(output, `${title}.html`), renderPage(title, firstSentence(text), content, fontUrl));
    }

    const hasPrevious = Boolean(lstatSync(dist, { throwIfNoEntry: false }));
    if (hasPrevious) renameSync(dist, backup);
    try {
      renameSync(output, dist);
    } catch (error) {
      if (hasPrevious) renameSync(backup, dist);
      throw error;
    }
    if (hasPrevious) await rm(backup, { recursive: true });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  console.log(`已构建 ${stories.length} 篇故事，字体 ${fontData.length.toLocaleString("en-US")} 字节，输出到 dist/`);
}
