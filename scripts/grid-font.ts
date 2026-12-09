import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readSfntOtf, writeSfntOtf } from "@ot-builder/io-bin-sfnt";
import { eastAsianWidthType } from "get-east-asian-width";
import opentype from "opentype.js";
import type { Font, Path } from "opentype.js";
import { compress, decompress } from "wawoff2";

const fontName = "NotoSansMonoCJKsc-Regular.otf";
const fontUrl = `https://raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004/Sans/Mono/${fontName}`;
const fontChecksum = "ec04cc376b34887cedbdf84074e2e226ed2761eeabdcb9173fc1dd7bfd153ef7";
const widePunctuation = new Set("‘’“”·…—");
// Glyph 723 (cid00723) is the pinned source font's fullwidth alternate for U+2014.
const fullwidthEmDash = 723;

interface Selection {
  glyphIndex: number;
  columns: number;
  offset: number;
}

function checkCharacter(character: string): void {
  if (character === "\t") throw new Error("不支持 Tab，请改用空格");
  if (/[\p{C}\p{M}\u2028\u2029\u3164\uffa0]/u.test(character)) {
    throw new Error("不支持控制字符、组合标记或不可见格式字符");
  }
  if (/[\u1100-\u11ff\ua960-\ua97f\ud7b0-\ud7ff]/u.test(character)) {
    throw new Error("请使用预组合的韩文音节");
  }
}

function checksum(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function loadSource(cache: string): Promise<Buffer> {
  const path = join(cache, fontName);
  try {
    const cached = await readFile(path);
    if (checksum(cached) === fontChecksum) return cached;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }

  const response = await fetch(fontUrl, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Noto 源字体下载失败：HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (checksum(bytes) !== fontChecksum) throw new Error("Noto 源字体的 SHA-256 校验失败");

  const temporary = await mkdtemp(join(cache, "font-"));
  try {
    const staged = join(temporary, fontName);
    await writeFile(staged, bytes);
    await rename(staged, path);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return bytes;
}

function translatedPath(path: Path, offset: number): Path {
  if (!offset) return path;

  const shifted = new opentype.Path();
  shifted.commands = path.commands.map((command) => {
    const point = { ...command };
    if ("x" in point) point.x += offset;
    if ("x1" in point) point.x1 += offset;
    if ("x2" in point) point.x2 += offset;
    return point;
  });
  return shifted;
}

export class GridFont {
  private readonly source: Font;
  private readonly halfWidth: number;
  private readonly originalHead: Buffer;
  private readonly characters = new Map<string, Selection>();
  private readonly advances = new Map<number, number>();

  static async load(cache: string): Promise<GridFont> {
    return new GridFont(await loadSource(cache));
  }

  private constructor(bytes: Buffer) {
    this.source = opentype.parse(Uint8Array.from(bytes).buffer, { lowMemory: true });
    this.halfWidth = this.source.unitsPerEm / 2;
    this.originalHead = readSfntOtf(bytes).tables.get("head")!;
  }

  columns(character: string): number {
    const existing = this.characters.get(character);
    if (existing) return existing.columns;

    checkCharacter(character);
    const glyphIndex = character === "—" ? fullwidthEmDash : this.source.charToGlyphIndex(character);
    if (!glyphIndex) throw new Error("Noto 字体没有此字形");

    const glyph = this.source.glyphs.get(glyphIndex);
    const advance = glyph.advanceWidth!;
    const columns = this.expectedColumns(character, advance);
    const target = columns * this.halfWidth;
    if ((this.advances.get(glyphIndex) ?? target) !== target) {
      throw new Error("此字形与另一个字符共用，无法分别设置列宽");
    }
    const offset = advance === target ? 0 : this.gridOffset(glyph.path, character, columns);
    this.advances.set(glyphIndex, target);
    this.characters.set(character, { glyphIndex, columns, offset });
    return columns;
  }

  private expectedColumns(character: string, advance: number): number {
    const width = eastAsianWidthType(character.codePointAt(0)!);
    if (width === "wide" || width === "fullwidth" || widePunctuation.has(character)) return 2;
    if (width !== "ambiguous" || /\p{L}/u.test(character)) return 1;
    if (advance === this.halfWidth || advance === 2 * this.halfWidth) return advance / this.halfWidth;
    throw new Error("歧义宽度字符在 Noto 中没有整数列宽");
  }

  private gridOffset(path: Path, character: string, columns: number): number {
    if (!path.commands.length) {
      if (/\p{Zs}/u.test(character)) return 0;
      throw new Error("Noto 字形没有可见轮廓");
    }
    const { x1, x2 } = path.getBoundingBox();
    const target = columns * this.halfWidth;
    const offset = Math.round((target - x1 - x2) / 2);
    if (x1 + offset < 0 || x2 + offset > target) {
      throw new Error(`Noto 字形的原始轮廓无法放进 ${columns} 列`);
    }
    return offset;
  }

  async toWoff2(): Promise<Uint8Array> {
    // The browser uses a space when asking document.fonts to load the face.
    this.columns(" ");
    const glyphs = [this.source.glyphs.get(0)];
    for (const [character, { glyphIndex, columns, offset }] of this.characters) {
      const unicode = character.codePointAt(0)!;
      const original = this.source.glyphs.get(glyphIndex);
      glyphs.push(new opentype.Glyph({
        name: `u${unicode.toString(16)}`,
        unicode,
        advanceWidth: columns * this.halfWidth,
        leftSideBearing: (original.leftSideBearing ?? 0) + offset,
        path: translatedPath(original.path, offset),
      }));
    }

    const source = this.source;
    const metrics = source.tables.os2;
    // Re-encode only the selected CFF outlines, without contextual substitutions or kerning.
    const options = {
      familyName: source.getEnglishName("fontFamily"),
      styleName: source.getEnglishName("fontSubfamily"),
      postScriptName: source.getEnglishName("postScriptName"),
      copyright: source.getEnglishName("copyright"),
      license: source.getEnglishName("license"),
      licenseURL: source.getEnglishName("licenseURL"),
      unitsPerEm: source.unitsPerEm,
      ascender: source.ascender,
      descender: source.descender,
      tables: {
        os2: {
          usWeightClass: metrics.usWeightClass,
          usWidthClass: metrics.usWidthClass,
          fsSelection: metrics.fsSelection,
          sTypoAscender: metrics.sTypoAscender,
          sTypoDescender: metrics.sTypoDescender,
          sTypoLineGap: metrics.sTypoLineGap,
          usWinAscent: metrics.usWinAscent,
          usWinDescent: metrics.usWinDescent,
        },
      },
      glyphs,
    };
    const subset = new opentype.Font(options);
    const sfnt = readSfntOtf(Buffer.from(subset.toArrayBuffer()));
    const head = sfnt.tables.get("head")!;
    // Keep the input font's created/modified timestamps so the WOFF2 hash is reproducible.
    this.originalHead.copy(head, 20, 20, 36);
    head.writeUInt32BE(0, 8);
    const woff2 = await compress(writeSfntOtf(sfnt));

    const decoded = await decompress(woff2);
    const compiled = opentype.parse(Uint8Array.from(decoded).buffer, { lowMemory: true });
    for (const [character, { columns }] of this.characters) {
      const glyph = compiled.charToGlyph(character);
      if (!glyph.index || glyph.advanceWidth !== columns * this.halfWidth) {
        throw new Error(`生成的字体缺字或列宽不匹配：${JSON.stringify(character)}`);
      }
    }
    return woff2;
  }
}
