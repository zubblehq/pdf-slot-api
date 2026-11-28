import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
  PDFDocument,
  type PDFFont,
  type PDFPage,
} from '@cantoo/pdf-lib'
import { Encodings, Font as StandardFont, type IFontNames } from '@pdf-lib/standard-fonts'
// See render/pdf.ts for why this is a namespace import.
import * as fontkit from 'fontkit'
import type { PositionedLine } from '../layout/wrap'
import type { Slot } from '../document/types'
import { normalizeRotation, toUnrotatedPoint } from '../geometry/rotation'

/**
 * Writing a box's text into the page's own text, where the form's blank is,
 * rather than on a layer of its own at the end of the page.
 *
 * Why: a PDF has no notion of "this value fills that blank". Copying text out
 * of it, a screen reader, or any program reading it takes the page's text in
 * the order it is written. Text drawn on a layer of its own comes out after
 * everything printed on the page -- "certain contract ____ dated ___" and
 * then, at the very end, every value -- so a copy of a filled form reads as
 * nonsense. Written into the page's text at the blank it reads
 * "certain contract XYZ123 dated".
 *
 * How, for each box:
 *
 * 1. The page's text is read glyph by glyph (`readPageText`): where each one
 *    sits, in which font, and whether it is an underscore.
 * 2. The underscores under the box are its blank. They are taken out of the
 *    text -- each swapped for a gap exactly as wide, so nothing after it on
 *    the line moves -- and drawn again as filled shapes, the underscore's
 *    own outline, so the page looks the same and copies without them.
 * 3. The value is written in at the start of the blank, in the box's font,
 *    size and colour, at exactly the place the layer would have drawn it;
 *    then the page's font, spacing, colour and position are put back, so
 *    the text after it is drawn as it was.
 *
 * A box with no underscores under it is written in after the words to its
 * left on the same line (or before the first one to its right).
 *
 * Whatever cannot be done exactly is not done: a box with no text on its
 * line, a font whose widths are not in the file, text in a form XObject, a content stream this reader does not
 * follow -- that box stays on the layer, which is what every box did before.
 * An underscore whose shape cannot be read from its font is left where it
 * is and the value written in before it.
 *
 * The page's original content is kept (`ORIGINAL_CONTENTS_KEY`), so the next
 * render of the same file starts again from it rather than from this one.
 */

/** Set on the dictionary of the content stream this rewrote for a page. */
export const INLINE_STREAM_MARKER = 'PdfSlotInline'
/** Page key keeping the page's `/Contents` as it was before the rewrite. */
export const ORIGINAL_CONTENTS_KEY = 'PdfSlotOriginal'

// ---------------------------------------------------------------------------
// Reading a content stream
// ---------------------------------------------------------------------------

type Name = { name: string; raw: string }
type Value = number | boolean | null | Name | Uint8Array | Value[] | { dict: true }
export type ContentOp = { op: string; args: Value[]; start: number; end: number }

const isWhite = (c: number) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32
const isDelim = (c: number) =>
  c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37
const latin1 = (bytes: Uint8Array, from: number, to: number) => {
  let s = ''
  for (let i = from; i < to; i++) s += String.fromCharCode(bytes[i]!)
  return s
}

const ARRAY_END = Symbol('array end')
const DICT_END = Symbol('dict end')
type Keyword = { keyword: string }
type Token = Value | Keyword | typeof ARRAY_END | typeof DICT_END

/**
 * A content stream as its operators, each with its operands and the bytes it
 * spans. Throws on anything it cannot follow; the caller then leaves the
 * page alone.
 */
export function parseContent(bytes: Uint8Array): ContentOp[] {
  const n = bytes.length
  let i = 0

  const skip = () => {
    while (i < n) {
      const c = bytes[i]!
      if (isWhite(c)) i++
      else if (c === 37) while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++
      else break
    }
  }

  const literal = (): Uint8Array => {
    const out: number[] = []
    let depth = 1
    i++
    while (i < n) {
      const c = bytes[i++]!
      if (c === 92) {
        const e = bytes[i++]!
        if (e === 110) out.push(10)
        else if (e === 114) out.push(13)
        else if (e === 116) out.push(9)
        else if (e === 98) out.push(8)
        else if (e === 102) out.push(12)
        else if (e === 13) { if (bytes[i] === 10) i++ }
        else if (e === 10) { /* line continuation */ }
        else if (e >= 48 && e <= 55) {
          let v = e - 48
          for (let k = 0; k < 2 && bytes[i]! >= 48 && bytes[i]! <= 55; k++) v = v * 8 + (bytes[i++]! - 48)
          out.push(v & 255)
        } else out.push(e)
      } else if (c === 40) { depth++; out.push(c) }
      else if (c === 41) { if (--depth === 0) return new Uint8Array(out); out.push(c) }
      else out.push(c)
    }
    throw new Error('Unterminated string')
  }

  const hex = (): Uint8Array => {
    i++
    const digits: number[] = []
    while (i < n && bytes[i] !== 62) {
      const c = bytes[i++]!
      if (isWhite(c)) continue
      const v = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1
      if (v < 0) throw new Error('Bad hex string')
      digits.push(v)
    }
    if (i >= n) throw new Error('Unterminated hex string')
    i++
    if (digits.length % 2) digits.push(0)
    const out = new Uint8Array(digits.length / 2)
    for (let k = 0; k < out.length; k++) out[k] = digits[2 * k]! * 16 + digits[2 * k + 1]!
    return out
  }

  const token = (): Token | undefined => {
    skip()
    if (i >= n) return undefined
    const c = bytes[i]!
    if (c === 40) return literal()
    if (c === 60) {
      if (bytes[i + 1] === 60) {
        i += 2
        for (;;) {
          const t = token()
          if (t === undefined) throw new Error('Unterminated dictionary')
          if (t === DICT_END) return { dict: true }
          if (typeof t === 'object' && t !== null && 'keyword' in t) throw new Error('Operator in dictionary')
        }
      }
      return hex()
    }
    if (c === 62) {
      if (bytes[i + 1] === 62) { i += 2; return DICT_END }
      throw new Error('Stray >')
    }
    if (c === 91) {
      i++
      const items: Value[] = []
      for (;;) {
        const t = token()
        if (t === undefined) throw new Error('Unterminated array')
        if (t === ARRAY_END) return items
        if (t === DICT_END || (typeof t === 'object' && t !== null && 'keyword' in t)) throw new Error('Bad array')
        items.push(t)
      }
    }
    if (c === 93) { i++; return ARRAY_END }
    if (c === 47) {
      const from = i++
      while (i < n && !isWhite(bytes[i]!) && !isDelim(bytes[i]!)) i++
      const raw = latin1(bytes, from, i)
      return { name: raw.slice(1).replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))), raw }
    }
    if (c === 123 || c === 125 || c === 41) throw new Error('Unexpected delimiter')
    const from = i
    while (i < n && !isWhite(bytes[i]!) && !isDelim(bytes[i]!)) i++
    const word = latin1(bytes, from, i)
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return Number(word)
    if (word === 'true') return true
    if (word === 'false') return false
    if (word === 'null') return null
    return { keyword: word }
  }

  const ops: ContentOp[] = []
  let args: Value[] = []
  let start = -1
  for (;;) {
    skip()
    if (i >= n) break
    if (args.length === 0) start = i
    const t = token()
    if (t === undefined) break
    if (t === ARRAY_END || t === DICT_END) throw new Error('Stray close')
    if (typeof t === 'object' && t !== null && 'keyword' in t) {
      if (t.keyword === 'BI') {
        // An inline image: its data is binary, up to a whitespace-led `EI`.
        const id = findInlineImageData(bytes, i)
        let j = id
        for (;;) {
          if (j + 2 >= n) throw new Error('Unterminated inline image')
          if (isWhite(bytes[j]!) && bytes[j + 1] === 69 && bytes[j + 2] === 73 && (j + 3 >= n || isWhite(bytes[j + 3]!) || isDelim(bytes[j + 3]!))) break
          j++
        }
        i = j + 3
        ops.push({ op: 'BI', args: [], start, end: i })
      } else {
        ops.push({ op: t.keyword, args, start, end: i })
      }
      args = []
      continue
    }
    args.push(t)
  }
  if (args.length) throw new Error('Operands with no operator')
  return ops
}

/** Where an inline image's data starts: one byte past its `ID`. */
function findInlineImageData(bytes: Uint8Array, from: number): number {
  for (let j = from; j + 2 < bytes.length; j++) {
    if (bytes[j] === 73 && bytes[j + 1] === 68 && isWhite(bytes[j - 1] ?? 32) && isWhite(bytes[j + 2]!)) return j + 3
  }
  throw new Error('Inline image with no data')
}

// ---------------------------------------------------------------------------
// Matrices: [a b c d e f], row vectors, as PDF writes them
// ---------------------------------------------------------------------------

type Matrix = [number, number, number, number, number, number]
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]
const multiply = (m: Matrix, k: Matrix): Matrix => [
  m[0] * k[0] + m[1] * k[2],
  m[0] * k[1] + m[1] * k[3],
  m[2] * k[0] + m[3] * k[2],
  m[2] * k[1] + m[3] * k[3],
  m[4] * k[0] + m[5] * k[2] + k[4],
  m[4] * k[1] + m[5] * k[3] + k[5],
]
const apply = (m: Matrix, x: number, y: number) => ({ x: x * m[0] + y * m[2] + m[4], y: x * m[1] + y * m[3] + m[5] })
function invert(m: Matrix): Matrix | null {
  const det = m[0] * m[3] - m[1] * m[2]
  if (Math.abs(det) < 1e-12) return null
  return [
    m[3] / det, -m[1] / det, -m[2] / det, m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det,
  ]
}
function boxOf(points: number[], m: Matrix): Box {
  const xs: number[] = []
  const ys: number[] = []
  for (let k = 0; k + 1 < points.length; k += 2) {
    const p = apply(m, points[k]!, points[k + 1]!)
    xs.push(p.x)
    ys.push(p.y)
  }
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) }
}
const EVERYWHERE: Box = { x0: -Infinity, x1: Infinity, y0: -Infinity, y1: Infinity }

/**
 * What an XObject paints, user space: an image its square; a form the
 * fills and images its own content draws (its strokes and text are thin and
 * do not cover a value). Null when it cannot be told.
 */
function xobjectPaints(xobject: PDFStream, ctm: Matrix, depth: number): Box[] | null {
  const dict = xobject.dict
  const subtype = dict.get(PDFName.of('Subtype'))
  if (subtype === PDFName.of('Image')) return [boxOf([0, 0, 1, 0, 1, 1, 0, 1], ctm)]
  if (subtype !== PDFName.of('Form') || depth > 4) return null
  const nums = (arr: unknown) =>
    arr instanceof PDFArray
      ? arr.asArray().map((v) => {
          const x = dict.context.lookup(v)
          return x instanceof PDFNumber ? x.asNumber() : NaN
        })
      : null
  const matrix = (nums(dict.lookup(PDFName.of('Matrix'))) ?? IDENTITY) as Matrix
  if (matrix.length !== 6 || !matrix.every(Number.isFinite)) return null
  let ops: ContentOp[]
  try {
    const bytes = bytesOf(xobject)
    if (!bytes) return null
    ops = parseContent(bytes)
  } catch {
    return null
  }
  const resources = dict.lookup(PDFName.of('Resources'))
  const xobjects = resources instanceof PDFDict ? resources.lookup(PDFName.of('XObject')) : undefined
  const out: Box[] = []
  let m = multiply(matrix, ctm)
  const stack: Matrix[] = []
  let path: Box[] = []
  const num = (v: Value | undefined) => (typeof v === 'number' ? v : NaN)
  for (const op of ops) {
    const a = op.args.map(num)
    switch (op.op) {
      case 'q': stack.push(m); break
      case 'Q': m = stack.pop() ?? m; break
      case 'cm': if (a.length === 6 && a.every(Number.isFinite)) m = multiply(a as Matrix, m); break
      case 're': path.push(a.every(Number.isFinite) ? boxOf([a[0]!, a[1]!, a[0]! + a[2]!, a[1]!, a[0]! + a[2]!, a[1]! + a[3]!, a[0]!, a[1]! + a[3]!], m) : EVERYWHERE); break
      case 'm': case 'l': case 'c': case 'v': case 'y': path.push(a.every(Number.isFinite) ? boxOf(a, m) : EVERYWHERE); break
      case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*': out.push(...path); path = []; break
      case 'S': case 's': case 'n': path = []; break
      case 'sh': return null
      case 'BI': out.push(boxOf([0, 0, 1, 0, 1, 1, 0, 1], m)); break
      case 'Do': {
        const name = op.args[0]
        const inner = name && typeof name === 'object' && 'name' in name && xobjects instanceof PDFDict ? xobjects.lookup(PDFName.of(name.name)) : undefined
        const painted = inner instanceof PDFStream ? xobjectPaints(inner, m, depth + 1) : null
        if (!painted) return null
        out.push(...painted)
        break
      }
    }
  }
  return out
}

const upright = (m: Matrix) => Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6 && m[0] > 0 && m[3] > 0

// ---------------------------------------------------------------------------
// Fonts: just enough to place each glyph and tell an underscore
// ---------------------------------------------------------------------------

export type Box = { x0: number; x1: number; y0: number; y1: number }
type PageFont = {
  twoByte: boolean
  /** Advance, glyph units (1000 an em); null when it cannot be known. */
  width: (code: number) => number | null
  /** The widths are the file's own, so every viewer uses exactly these. */
  exact: boolean
  isUnderscore: (code: number) => boolean
  /** The text a glyph stands for, where the file says. */
  char: (code: number) => string | undefined
  /** The underscore's outline box, glyph units, read from the embedded font. */
  underscoreBox: (code: number) => Box | null
}

const STANDARD_NAMES: Record<string, IFontNames> = {
  Helvetica: 'Helvetica', 'Helvetica-Bold': 'Helvetica-Bold', 'Helvetica-Oblique': 'Helvetica-Oblique',
  'Helvetica-BoldOblique': 'Helvetica-BoldOblique', 'Times-Roman': 'Times-Roman', 'Times-Bold': 'Times-Bold',
  'Times-Italic': 'Times-Italic', 'Times-BoldItalic': 'Times-BoldItalic', Courier: 'Courier',
  'Courier-Bold': 'Courier-Bold', 'Courier-Oblique': 'Courier-Oblique', 'Courier-BoldOblique': 'Courier-BoldOblique',
  Arial: 'Helvetica', ArialMT: 'Helvetica', 'Arial,Bold': 'Helvetica-Bold', 'Arial-BoldMT': 'Helvetica-Bold',
  TimesNewRoman: 'Times-Roman', TimesNewRomanPSMT: 'Times-Roman', 'TimesNewRoman,Bold': 'Times-Bold',
  'TimesNewRomanPS-BoldMT': 'Times-Bold', CourierNew: 'Courier', CourierNewPSMT: 'Courier',
}

let winAnsiNames: Map<number, string> | undefined
function winAnsiName(code: number): string | undefined {
  if (!winAnsiNames) {
    winAnsiNames = new Map()
    for (const cp of Encodings.WinAnsi.supportedCodePoints) {
      const { code: c, name } = Encodings.WinAnsi.encodeUnicodeCodePoint(cp)
      if (!winAnsiNames.has(c)) winAnsiNames.set(c, name)
    }
  }
  return winAnsiNames.get(code)
}

let winAnsiChars: Map<string, string> | undefined
function winAnsiChar(code: number, name: string | undefined): string | undefined {
  if (!name) return undefined
  if (!winAnsiChars) {
    winAnsiChars = new Map()
    for (const cp of Encodings.WinAnsi.supportedCodePoints) {
      const { name } = Encodings.WinAnsi.encodeUnicodeCodePoint(cp)
      if (!winAnsiChars.has(name)) winAnsiChars.set(name, String.fromCodePoint(cp))
    }
  }
  return winAnsiChars.get(name) ?? (code >= 32 && code < 127 ? String.fromCharCode(code) : undefined)
}

function bytesOf(obj: unknown): Uint8Array | null {
  if (obj instanceof PDFRawStream) return decodePDFRawStream(obj).decode()
  if (obj instanceof PDFStream) {
    const s = obj as PDFStream & { getUnencodedContents?: () => Uint8Array }
    return s.getUnencodedContents ? s.getUnencodedContents() : s.getContents()
  }
  return null
}

function parseToUnicode(bytes: Uint8Array): Map<number, string> {
  const text = latin1(bytes, 0, bytes.length)
  const map = new Map<number, string>()
  const utf16 = (h: string) => {
    let s = ''
    for (let k = 0; k + 3 < h.length + 1 && k < h.length; k += 4) s += String.fromCharCode(parseInt(h.slice(k, k + 4).padEnd(4, '0'), 16))
    return s
  }
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) map.set(parseInt(m[1]!, 16), utf16(m[2]!))
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
      const lo = parseInt(m[1]!, 16)
      const hi = parseInt(m[2]!, 16)
      if (hi - lo > 65535) continue
      const dst = m[3]!
      if (dst.startsWith('[')) {
        const items = [...dst.matchAll(/<([0-9a-fA-F]*)>/g)]
        for (let c = lo; c <= hi && c - lo < items.length; c++) map.set(c, utf16(items[c - lo]![1]!))
      } else {
        const base = utf16(dst.slice(1, -1))
        for (let c = lo; c <= hi; c++) {
          const last = base.charCodeAt(base.length - 1) + (c - lo)
          map.set(c, base.slice(0, -1) + String.fromCharCode(last))
        }
      }
    }
  }
  return map
}

type FontProgram = { unitsPerEm: number; getGlyph(id: number): { advanceWidth: number; bbox: { minX: number; maxX: number; minY: number; maxY: number } }; glyphForCodePoint(cp: number): { id: number } }

function loadProgram(descriptor: PDFDict | undefined): FontProgram | null {
  if (!descriptor) return null
  const file = descriptor.lookup(PDFName.of('FontFile2')) ?? descriptor.lookup(PDFName.of('FontFile3'))
  if (!(file instanceof PDFStream)) return null
  const sub = file.dict.get(PDFName.of('Subtype'))
  if (descriptor.has(PDFName.of('FontFile3')) && sub !== PDFName.of('OpenType')) return null
  try {
    const bytes = bytesOf(file)
    if (!bytes) return null
    // A plain Uint8Array, not Node's Buffer: this runs in the browser too.
    const font = (fontkit as unknown as { create(b: Uint8Array): unknown }).create(bytes) as FontProgram
    return typeof font.getGlyph === 'function' ? font : null
  } catch {
    return null
  }
}

/**
 * The outline box of glyph `id`, glyph units -- only when it is plainly an
 * underscore as wide as the file says (`width`): a flat bar at or below the
 * baseline. Anything else means the glyph was not the one the page draws,
 * and drawing it back would put the wrong shape on the page.
 */
function glyphBox(program: FontProgram | null | undefined, id: number, width: number | null): Box | null {
  if (!program || id <= 0 || width === null || width <= 0) return null
  try {
    const glyph = program.getGlyph(id)
    const scale = 1000 / program.unitsPerEm
    const { bbox } = glyph
    const box = { x0: bbox.minX * scale, x1: bbox.maxX * scale, y0: bbox.minY * scale, y1: bbox.maxY * scale }
    if (!(box.x1 > box.x0) || !(box.y1 > box.y0)) return null
    if (Math.abs(glyph.advanceWidth * scale - width) > Math.max(2, width * 0.02)) return null
    if (box.y1 > 60 || box.y1 - box.y0 > 150 || box.x1 - box.x0 < width * 0.5) return null
    return box
  } catch {
    return null
  }
}

const numberAt = (dict: PDFDict, key: string): number | undefined => {
  const v = dict.lookup(PDFName.of(key))
  return v instanceof PDFNumber ? v.asNumber() : undefined
}

function readFont(dict: PDFDict): PageFont | null {
  const subtype = dict.get(PDFName.of('Subtype'))
  const toUnicodeStream = dict.lookup(PDFName.of('ToUnicode'))
  const toUnicode = toUnicodeStream instanceof PDFStream ? parseToUnicode(bytesOf(toUnicodeStream) ?? new Uint8Array()) : null

  if (subtype === PDFName.of('Type0')) {
    if (dict.get(PDFName.of('Encoding')) !== PDFName.of('Identity-H')) return null
    const descendants = dict.lookup(PDFName.of('DescendantFonts'))
    const cid = descendants instanceof PDFArray ? descendants.lookup(0) : undefined
    if (!(cid instanceof PDFDict)) return null
    const widths = new Map<number, number>()
    const w = cid.lookup(PDFName.of('W'))
    if (w instanceof PDFArray) {
      const items = w.asArray().map((x) => cid.context.lookup(x))
      for (let k = 0; k < items.length; ) {
        const first = items[k]
        const next = items[k + 1]
        if (!(first instanceof PDFNumber)) return null
        if (next instanceof PDFArray) {
          next.asArray().forEach((v, j) => {
            const value = cid.context.lookup(v)
            if (value instanceof PDFNumber) widths.set(first.asNumber() + j, value.asNumber())
          })
          k += 2
        } else {
          const last = items[k + 1]
          const value = items[k + 2]
          if (!(last instanceof PDFNumber) || !(value instanceof PDFNumber)) return null
          for (let c = first.asNumber(); c <= last.asNumber(); c++) widths.set(c, value.asNumber())
          k += 3
        }
      }
    }
    const dw = numberAt(cid, 'DW') ?? 1000
    const trueType = cid.get(PDFName.of('Subtype')) === PDFName.of('CIDFontType2')
    const map = cid.lookup(PDFName.of('CIDToGIDMap'))
    const gidMap = map instanceof PDFStream ? bytesOf(map) : null
    const gid = (c: number) => (gidMap ? ((gidMap[2 * c] ?? 0) << 8) | (gidMap[2 * c + 1] ?? 0) : c)
    let program: FontProgram | null | undefined
    const descriptor = cid.lookup(PDFName.of('FontDescriptor'))
    return {
      twoByte: true,
      width: (c) => widths.get(c) ?? dw,
      exact: true,
      isUnderscore: (c) => toUnicode?.get(c) === '_',
      char: (c) => toUnicode?.get(c),
      underscoreBox: (c) => {
        if (!trueType) return null
        if (program === undefined) program = loadProgram(descriptor instanceof PDFDict ? descriptor : undefined)
        return glyphBox(program, gid(c), widths.get(c) ?? dw)
      },
    }
  }

  if (subtype !== PDFName.of('Type1') && subtype !== PDFName.of('TrueType') && subtype !== PDFName.of('MMType1')) return null

  // Glyph names, for telling an underscore with no ToUnicode and for the
  // standard fonts' widths.
  const differences = new Map<number, string>()
  let base: 'WinAnsi' | 'Standard' | 'Other' = 'Standard'
  const encoding = dict.lookup(PDFName.of('Encoding'))
  const baseName = (n: unknown) =>
    n === PDFName.of('WinAnsiEncoding') ? 'WinAnsi' : n === PDFName.of('StandardEncoding') || n === undefined ? 'Standard' : 'Other'
  if (encoding instanceof PDFName) base = baseName(encoding)
  else if (encoding instanceof PDFDict) {
    base = baseName(encoding.get(PDFName.of('BaseEncoding')))
    const diffs = encoding.lookup(PDFName.of('Differences'))
    if (diffs instanceof PDFArray) {
      let code = 0
      for (const item of diffs.asArray()) {
        const v = dict.context.lookup(item)
        if (v instanceof PDFNumber) code = v.asNumber()
        else if (v instanceof PDFName) differences.set(code++, v.decodeText())
      }
    }
  }
  const glyphName = (c: number): string | undefined => {
    const d = differences.get(c)
    if (d) return d
    // The ASCII range reads the same in every base encoding but these two.
    if (base !== 'WinAnsi' && (c === 0x27 || c === 0x60 || c >= 128)) return undefined
    return winAnsiName(c)
  }

  const descriptor = dict.lookup(PDFName.of('FontDescriptor'))
  const desc = descriptor instanceof PDFDict ? descriptor : undefined
  const widthsArray = dict.lookup(PDFName.of('Widths'))
  const firstChar = numberAt(dict, 'FirstChar') ?? 0
  const missing = desc ? (numberAt(desc, 'MissingWidth') ?? 0) : 0
  let width: (c: number) => number | null
  let exact = true
  if (widthsArray instanceof PDFArray) {
    const ws = widthsArray.asArray().map((x) => {
      const v = dict.context.lookup(x)
      return v instanceof PDFNumber ? v.asNumber() : missing
    })
    width = (c) => ws[c - firstChar] ?? missing
  } else {
    const baseFont = dict.get(PDFName.of('BaseFont'))
    const name = baseFont instanceof PDFName ? baseFont.decodeText().replace(/^[A-Z]{6}\+/, '') : ''
    const standard = STANDARD_NAMES[name]
    if (!standard) return null
    const metrics = StandardFont.load(standard)
    // A standard font's widths are its published metrics, which every
    // viewer's stand-in matches; a look-alike only comes close.
    exact = standard === name
    width = (c) => {
      const glyph = glyphName(c)
      const v = glyph ? metrics.getWidthOfGlyph(glyph) : undefined
      return typeof v === 'number' ? v : null
    }
  }

  let program: FontProgram | null | undefined
  return {
    twoByte: false,
    width,
    exact,
    isUnderscore: (c) => (toUnicode?.has(c) ? toUnicode.get(c) === '_' : glyphName(c) === 'underscore'),
    char: (c) => toUnicode?.get(c) ?? winAnsiChar(c, glyphName(c)),
    underscoreBox: (c) => {
      if (!exact) return null
      if (program === undefined) program = loadProgram(desc)
      if (!program) return null
      let id = 0
      try {
        id = program.glyphForCodePoint(0x5f).id || program.glyphForCodePoint(0xf000 | c).id
      } catch {
        id = 0
      }
      return glyphBox(program, id, width(c))
    },
  }
}

// ---------------------------------------------------------------------------
// Following the page's text
// ---------------------------------------------------------------------------

type Fill = { space?: string; color?: string }
type TextState = {
  ctm: Matrix
  fill: Fill
  tc: number
  tw: number
  tz: number
  tl: number
  ts: number
  tr: number
  fontRaw: string | null
  font: PageFont | null
  size: number
  /** Clipping in force, user space: a rectangle each, or null for any other shape. */
  clips: (Box | null)[]
}

/** A straight ruled line on the page, user space: a stroked segment or a thin filled bar, across or down. */
export type Rule = { x0: number; y0: number; x1: number; y1: number }

/** Something painted (a fill, an image, a form), by the boxes it covers; null when unknown. */
type Paint = { index: number; boxes: Box[] | null }

export type PageGlyph = {
  op: number
  /** Which string of the operator's operands, and where in it. */
  part: number
  byte: number
  code: number
  underscore: boolean
  char: string | undefined
  /** Advance from the line matrix to this glyph's origin, text space. */
  dx: number
  /** Where it is on the page, user space: its advance and its baseline. */
  x0: number
  x1: number
  baseline: number
  /** Its font size on the page, user space. */
  size: number
}

type ShowOp = {
  index: number
  state: TextState
  tlm: Matrix
  glyphs: PageGlyph[]
  /** Advance from the line matrix after the operator; NaN once unknown. */
  dxEnd: number
  /** Whether every advance up to here on the line is one every viewer agrees on. */
  exact: boolean
  /** A later show on the same line goes on from where this one stops. */
  continued: boolean
}

/** The clipping and transform in force before an operator, and whether it is inside a text object or a path being built. */
type OpState = { clips: (Box | null)[]; ctm: Matrix; inText: boolean; inPath: boolean }

export type PageText = {
  ops: ContentOp[]
  shows: ShowOp[]
  glyphs: PageGlyph[]
  paints: Paint[]
  /** Its ruled lines, across or down (table grids, underlines). */
  rules: Rule[]
  /** Per operator, and one more for the end of the stream. */
  states: OpState[]
  source: Uint8Array
}

const POSITIONING = new Set(['Td', 'TD', 'Tm', 'T*', "'", '"', 'ET', 'BT'])
const SHOWING = new Set(['Tj', 'TJ', "'", '"'])

/** Every glyph the page's own content stream draws, in the order it draws them. */
export function readPageText(source: Uint8Array, resources: PDFDict | undefined, base: Matrix = IDENTITY): PageText {
  const ops = parseContent(source)
  const fontDict = resources?.lookup(PDFName.of('Font'))
  const fonts = new Map<string, PageFont | null>()
  const fontFor = (name: string): PageFont | null => {
    if (!fonts.has(name)) {
      const dict = fontDict instanceof PDFDict ? fontDict.lookup(PDFName.of(name)) : undefined
      let font: PageFont | null = null
      try {
        font = dict instanceof PDFDict ? readFont(dict) : null
      } catch {
        font = null
      }
      fonts.set(name, font)
    }
    return fonts.get(name)!
  }

  let s: TextState = { ctm: base, fill: {}, tc: 0, tw: 0, tz: 100, tl: 0, ts: 0, tr: 0, fontRaw: null, font: null, size: 0, clips: [] }
  const xobjects = resources?.lookup(PDFName.of('XObject'))
  const paints: Paint[] = []
  // The path being built: a box per subpath, and whether it is one plain rectangle.
  let boxes: Box[] = []
  let rect = true
  let clipping = false
  const square = (m: Matrix) => (Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9) || (Math.abs(m[0]) < 1e-9 && Math.abs(m[3]) < 1e-9)
  const extend = (points: number[]) => {
    if (!points.every(Number.isFinite)) { boxes.push({ x0: -Infinity, x1: Infinity, y0: -Infinity, y1: Infinity }); return }
    const b = boxOf(points, s.ctm)
    const last = boxes[boxes.length - 1]
    if (last) boxes[boxes.length - 1] = { x0: Math.min(last.x0, b.x0), x1: Math.max(last.x1, b.x1), y0: Math.min(last.y0, b.y0), y1: Math.max(last.y1, b.y1) }
    else boxes.push(b)
  }
  // Its straight segments too, user space, for the page's ruled lines.
  let segments: Rule[] = []
  let current: { x: number; y: number } | null = null
  let start: { x: number; y: number } | null = null
  const rules: Rule[] = []
  const lineTo = (to: { x: number; y: number }) => {
    if (current && [current.x, current.y, to.x, to.y].every(Number.isFinite)) segments.push({ x0: current.x, y0: current.y, x1: to.x, y1: to.y })
    current = to
  }
  const endPath = (index: number, painted: boolean, stroked = false) => {
    if (stroked) {
      for (const g of segments) {
        if (Math.abs(g.x0 - g.x1) < 0.5 || Math.abs(g.y0 - g.y1) < 0.5) rules.push(g)
      }
    }
    // A thin filled bar is a ruled line too.
    if (painted && !stroked) {
      for (const b of boxes) {
        if (!Number.isFinite(b.x0 + b.x1 + b.y0 + b.y1)) continue
        if (b.x1 - b.x0 <= 2 && b.y1 - b.y0 > 2) rules.push({ x0: (b.x0 + b.x1) / 2, y0: b.y0, x1: (b.x0 + b.x1) / 2, y1: b.y1 })
        else if (b.y1 - b.y0 <= 2 && b.x1 - b.x0 > 2) rules.push({ x0: b.x0, y0: (b.y0 + b.y1) / 2, x1: b.x1, y1: (b.y0 + b.y1) / 2 })
      }
    }
    segments = []
    current = null
    start = null
    if (painted) paints.push({ index, boxes })
    if (clipping) s = { ...s, clips: [...s.clips, rect && boxes.length === 1 ? boxes[0]! : null] }
    boxes = []
    rect = true
    clipping = false
  }
  const stack: TextState[] = []
  let tlm: Matrix = IDENTITY
  let dx = 0
  let exact = true
  const shows: ShowOp[] = []
  const glyphs: PageGlyph[] = []
  const num = (v: Value | undefined) => (typeof v === 'number' ? v : NaN)
  const raw = (op: ContentOp) => latin1(source, op.start, op.end)
  const position = (m: Matrix) => { tlm = m; dx = 0; exact = true }

  const states: OpState[] = []
  let inText = false
  ops.forEach((op, index) => {
    const a = op.args
    states.push({ clips: s.clips, ctm: s.ctm, inText, inPath: boxes.length > 0 || clipping })
    switch (op.op) {
      case 'ET': inText = false; return
      case 'q': stack.push({ ...s, fill: { ...s.fill } }); return
      case 'Q': if (stack.length) s = stack.pop()!; return
      case 're': {
        const [x, y, w, h] = a.map(num) as [number, number, number, number]
        if (boxes.length > 0 || !square(s.ctm)) rect = false
        boxes.push(boxOf([x, y, x + w, y, x + w, y + h, x, y + h], s.ctm))
        const corner = apply(s.ctm, x, y)
        current = corner
        lineTo(apply(s.ctm, x + w, y))
        lineTo(apply(s.ctm, x + w, y + h))
        lineTo(apply(s.ctm, x, y + h))
        lineTo(corner)
        start = corner
        return
      }
      case 'm': {
        rect = false
        boxes.push(boxOf([num(a[0]), num(a[1])], s.ctm))
        current = start = apply(s.ctm, num(a[0]), num(a[1]))
        return
      }
      case 'l': rect = false; extend(a.map(num)); lineTo(apply(s.ctm, num(a[0]), num(a[1]))); return
      case 'c': case 'v': case 'y': {
        rect = false
        extend(a.map(num))
        current = apply(s.ctm, num(a[a.length - 2]), num(a[a.length - 1]))
        return
      }
      case 'h': if (start) lineTo(start); return
      case 'W': case 'W*': clipping = true; return
      case 'f': case 'F': case 'f*': endPath(index, true); return
      case 'b': case 'b*': if (start) lineTo(start); endPath(index, true, true); return
      case 'B': case 'B*': endPath(index, true, true); return
      case 's': if (start) lineTo(start); endPath(index, false, true); return
      case 'S': endPath(index, false, true); return
      case 'n': endPath(index, false); return
      case 'sh': {
        const clip = s.clips.every((c) => c !== null) && s.clips.length > 0 ? s.clips as Box[] : null
        paints.push({ index, boxes: clip })
        return
      }
      case 'BI': paints.push({ index, boxes: [boxOf([0, 0, 1, 0, 1, 1, 0, 1], s.ctm)] }); return
      case 'Do': {
        const name = a[0]
        const xobject = name && typeof name === 'object' && 'name' in name && xobjects instanceof PDFDict ? xobjects.lookup(PDFName.of(name.name)) : undefined
        const covered = xobject instanceof PDFStream ? xobjectPaints(xobject, s.ctm, 0) : null
        paints.push({ index, boxes: covered })
        return
      }
      case 'cm': {
        const m = a.map(num) as Matrix
        if (m.length === 6 && m.every(Number.isFinite)) s = { ...s, ctm: multiply(m, s.ctm) }
        return
      }
      case 'g': case 'rg': case 'k': s = { ...s, fill: { color: raw(op) } }; return
      case 'cs': s = { ...s, fill: { space: raw(op) } }; return
      case 'sc': case 'scn': s = { ...s, fill: { space: s.fill.space, color: raw(op) } }; return
      case 'BT': inText = true; position(IDENTITY); return
      case 'Tc': s = { ...s, tc: num(a[0]) }; return
      case 'Tw': s = { ...s, tw: num(a[0]) }; return
      case 'Tz': s = { ...s, tz: num(a[0]) }; return
      case 'TL': s = { ...s, tl: num(a[0]) }; return
      case 'Ts': s = { ...s, ts: num(a[0]) }; return
      case 'Tr': s = { ...s, tr: num(a[0]) }; return
      case 'Tf': {
        const name = a[0]
        const fontRaw = name && typeof name === 'object' && 'raw' in name ? name.raw : null
        s = { ...s, fontRaw, font: name && typeof name === 'object' && 'name' in name ? fontFor(name.name) : null, size: num(a[1]) }
        return
      }
      case 'Td': position(multiply([1, 0, 0, 1, num(a[0]), num(a[1])], tlm)); return
      case 'TD': s = { ...s, tl: -num(a[1]) }; position(multiply([1, 0, 0, 1, num(a[0]), num(a[1])], tlm)); return
      case 'Tm': position(a.map(num) as Matrix); return
      case 'T*': position(multiply([1, 0, 0, 1, 0, -s.tl], tlm)); return
    }
    if (!SHOWING.has(op.op)) return

    let parts: Value[]
    if (op.op === "'") { position(multiply([1, 0, 0, 1, 0, -s.tl], tlm)); parts = [a[0]!] }
    else if (op.op === '"') {
      s = { ...s, tw: num(a[0]), tc: num(a[1]) }
      position(multiply([1, 0, 0, 1, 0, -s.tl], tlm))
      parts = [a[2]!]
    } else if (op.op === 'TJ') parts = Array.isArray(a[0]) ? a[0] : []
    else parts = [a[0]!]

    const show: ShowOp = { index, state: s, tlm, glyphs: [], dxEnd: NaN, exact: false, continued: false }
    shows.push(show)
    const font = s.font
    const th = s.tz / 100
    const frame = multiply(tlm, s.ctm)
    const known = font && Number.isFinite(s.size) && tlm.every(Number.isFinite) && [s.tc, s.tw, s.tz, s.ts].every(Number.isFinite)
    parts.forEach((part, p) => {
      if (typeof part === 'number') { dx -= (part / 1000) * s.size * th; return }
      if (!(part instanceof Uint8Array)) return
      const step = font?.twoByte ? 2 : 1
      for (let b = 0; b + step <= part.length; b += step) {
        const code = step === 2 ? (part[b]! << 8) | part[b + 1]! : part[b]!
        const w = known ? font!.width(code) : null
        if (w === null || !Number.isFinite(dx)) { dx = NaN; continue }
        const advance = (w / 1000) * s.size
        const start = apply(frame, dx, s.ts)
        const end = apply(frame, dx + advance * th, s.ts)
        if (upright(frame)) {
          const glyph: PageGlyph = {
            op: index, part: p, byte: b, code,
            underscore: font!.isUnderscore(code),
            char: font!.char(code),
            dx, x0: start.x, x1: end.x, baseline: start.y,
            size: Math.abs(s.size * frame[3]),
          }
          show.glyphs.push(glyph)
          glyphs.push(glyph)
        }
        dx += (advance + s.tc + (step === 1 && code === 32 ? s.tw : 0)) * th
      }
    })
    if (font && !font.exact) exact = false
    show.dxEnd = dx
    show.exact = exact && Number.isFinite(dx)
  })

  // Which shows run straight on into a later one, with no positioning between.
  for (let k = 0; k < shows.length; k++) {
    for (let j = shows[k]!.index + 1; j < ops.length; j++) {
      const op = ops[j]!.op
      if (POSITIONING.has(op)) break
      if (op === 'Tj' || op === 'TJ') { shows[k]!.continued = true; break }
    }
  }
  states.push({ clips: s.clips, ctm: s.ctm, inText, inPath: boxes.length > 0 || clipping })
  return { ops, shows, glyphs, paints, rules, states, source }
}

// ---------------------------------------------------------------------------
// Placing boxes
// ---------------------------------------------------------------------------

/** A box to place: its lines as laid out, and how wide a line of its text is, PDF points. */
export type PlacedBox = {
  slot: Slot
  lines: PositionedLine[]
  measure: (text: string) => number
  /** Where it goes among boxes written in at the same place (a table's cells, row by row); else by its left edge. */
  order?: number
}
/**
 * A box's background, written in with its value: painted just before it,
 * so it covers what the page drew there first and the value sits on it.
 * `box` is in the space the page is shown in, as a slot's `x`/`y` are.
 */
export type InlineFill = { box: Box; color: { r: number; g: number; b: number } }
export type InlineBox = PlacedBox & { font: PDFFont; fill?: InlineFill }

type Insert = { box: PlacedBox; at: number }

type Plan = {
  /** Per operator: glyphs (`part:byte`) taken out, and boxes written in before a glyph or at the end. */
  removed: Map<number, Set<string>>
  inserts: Map<number, Map<string, Insert[]>>
  /** Boxes written in a text object of their own, just before an operator (or at the end). */
  outside: Map<number, Insert[]>
  shapes: { glyph: PageGlyph; show: ShowOp; box: Box }[]
  placed: Set<PlacedBox>
}

const key = (g: { part: number; byte: number }) => `${g.part}:${g.byte}`

function planBoxes(text: PageText, boxes: PlacedBox[], tables: PlacedBox[][] = [], later: Box[] = []): Plan {
  const plan: Plan = { removed: new Map(), inserts: new Map(), outside: new Map(), shapes: [], placed: new Set() }
  const showOf = new Map(text.shows.map((s) => [s.index, s]))
  const order = new Map(text.glyphs.map((g, k) => [g, k]))
  const taken = new Set<PageGlyph>()

  const overlaps = (p: Box, q: Box) => p.x0 < q.x1 && q.x0 < p.x1 && p.y0 < q.y1 && q.y0 < p.y1
  // What would draw over a box where it is inked, later in the page: the
  // last painting operator, and the page's own glyphs (by their place in
  // `text.glyphs`). A rule (an underline drawn as a thin fill, or an
  // underscore) touching a value's descenders hides nothing.
  type Covers = { lastPaint: number; glyphs: number[] }
  // `later` is what the caller paints over the whole page afterwards
  // (backgrounds, pictures): a box under one of them shows nowhere, so it
  // never goes in -- except under its own background, which it carries.
  const carried = (box: PlacedBox) => (box as InlineBox).fill
  // `whole`: for a background, which hides everything under it -- a thin
  // rule or an underscore drawn after it would show on it, where painted
  // over the page it covered them.
  const coversOf = (inked: Box[], own?: InlineFill, whole = false): Covers => {
    let lastPaint = -1
    // Less the half point a neighbour's background reaches under the next
    // (sealPaints), which a table's cells, written in row by row, draw in
    // the order they were painted.
    const seamless = (p: Box): Box => ({ x0: p.x0 + 0.6, x1: p.x1 - 0.6, y0: p.y0 + 0.6, y1: p.y1 - 0.6 })
    if (later.some((p) => p !== own?.box && Math.min(p.x1 - p.x0, p.y1 - p.y0) > 1.5 && inked.some((b) => overlaps(seamless(p), b)))) {
      lastPaint = Infinity
    }
    for (const paint of text.paints) {
      if (!paint.boxes || paint.boxes.some((p) => (whole || Math.min(p.x1 - p.x0, p.y1 - p.y0) > 1.5) && inked.some((b) => overlaps(p, b)))) {
        lastPaint = Math.max(lastPaint, paint.index)
      }
    }
    const glyphs: number[] = []
    text.glyphs.forEach((g, k) => {
      if (g.underscore && !whole) return
      const ink = { x0: g.x0, x1: g.x1, y0: g.baseline - g.size * 0.2, y1: g.baseline + g.size * 0.75 }
      if (inked.some((b) => overlaps(ink, b))) glyphs.push(k)
    })
    return { lastPaint, glyphs }
  }
  // The first of the page's glyphs drawn at or after operator `op`.
  const glyphAtOp = (op: number) => {
    let k = 0
    while (k < text.glyphs.length && text.glyphs[k]!.op < op) k++
    return k
  }
  // Would a box drawn from operator `from` (and from glyph `fromGlyph`) on
  // show in full? Not where the page clips it, nor where something drawn
  // later covers it: on the layer it was drawn over everything.
  const visible = (clips: (Box | null)[], from: number, fromGlyph: number, inked: Box[], covers: Covers): boolean => {
    for (const clip of clips) {
      if (!clip) return false
      if (inked.some((b) => b.x0 < clip.x0 - 0.5 || b.x1 > clip.x1 + 0.5 || b.y0 < clip.y0 - 0.5 || b.y1 > clip.y1 + 0.5)) return false
    }
    return covers.lastPaint < from && covers.glyphs.every((k) => k < fromGlyph)
  }
  // Can a box be written into the text object before `glyph` (or after the
  // whole operator), with the page's text put back as it was after it?
  const inText = (show: ShowOp, before: PageGlyph | null, inked: Box[], covers: Covers): boolean => {
    const s = show.state
    if (!s.font || !s.fontRaw || !(s.size * s.tz)) return false
    const fromGlyph = before ? order.get(before)! : glyphAtOp(show.index + 1)
    if (!invert(s.ctm) || !visible(s.clips, show.index + 1, fromGlyph, inked, covers)) return false
    if (before) return Number.isFinite(before.dx) && show.exact
    return !show.continued || show.exact
  }
  // Failing that, the first place after the operator, outside any text
  // object and before the page's next text, where it would show in full:
  // past the end of a label's clipped block, say.
  const outsideAfter = (show: ShowOp, inked: Box[], covers: Covers): number | null => {
    let newText = false
    for (let j = show.index + 1; j <= text.ops.length; j++) {
      const op = text.ops[j]
      if (newText && op && SHOWING.has(op.op)) return null
      const state = text.states[j]!
      if (!state.inText && !state.inPath && invert(state.ctm) && visible(state.clips, j, glyphAtOp(j), inked, covers)) return j
      if (op?.op === 'BT') newText = true
    }
    return null
  }
  // A background must show whole from where it goes in, as it did painted
  // over the page; its edge, where a neighbour's reaches 0.5 under it, is
  // left out of that.
  const backgroundInk = (fill: InlineFill): Box => ({
    x0: fill.box.x0 + 0.6, x1: fill.box.x1 - 0.6, y0: fill.box.y0 + 0.6, y1: fill.box.y1 - 0.6,
  })
  const outsideFor = (show: ShowOp, box: PlacedBox, inked: Box[]): number | null => {
    const { ink, covers } = coversFor(box, inked)
    return outsideAfter(show, ink, covers)
  }
  // Every cover a box with a background must be clear of: its value's, and its whole background's.
  const coversFor = (box: PlacedBox, inked: Box[]): { ink: Box[]; covers: Covers } => {
    const fill = carried(box)
    if (!fill) return { ink: inked, covers: coversOf(inked) }
    const text = coversOf(inked, fill)
    const background = coversOf([backgroundInk(fill)], fill, true)
    return {
      ink: [...inked, backgroundInk(fill)],
      covers: { lastPaint: Math.max(text.lastPaint, background.lastPaint), glyphs: [...text.glyphs, ...background.glyphs] },
    }
  }
  const visibleAt = (j: number, box: PlacedBox, inked: Box[]): boolean => {
    const state = text.states[j]
    if (!state || state.inText || state.inPath || !invert(state.ctm)) return false
    const { ink, covers } = coversFor(box, inked)
    return visible(state.clips, j, glyphAtOp(j), ink, covers)
  }
  const insert = (show: ShowOp, before: PageGlyph | null, box: PlacedBox, inked: Box[], at?: number): boolean => {
    const fill = carried(box)
    const covers = coversOf(inked, fill)
    if (at !== undefined) {
      const list = plan.outside.get(at) ?? []
      list.push({ box, at: box.order ?? box.slot.x })
      plan.outside.set(at, list)
      plan.placed.add(box)
      return true
    }
    // A background is a path, which cannot go inside a text object.
    if (!fill && inText(show, before, inked, covers)) {
      const where = before ? key(before) : 'end'
      let byOp = plan.inserts.get(show.index)
      if (!byOp) plan.inserts.set(show.index, (byOp = new Map()))
      const list = byOp.get(where) ?? []
      list.push({ box, at: box.order ?? box.slot.x })
      list.sort((p, q) => p.at - q.at)
      byOp.set(where, list)
    } else {
      const j = outsideFor(show, box, inked)
      if (j === null) return false
      const list = plan.outside.get(j) ?? []
      list.push({ box, at: box.order ?? box.slot.x })
      plan.outside.set(j, list)
    }
    plan.placed.add(box)
    return true
  }

  for (const box of boxes) {
    const { slot, lines } = box
    if (lines.length === 0) continue
    const left = slot.x
    const right = slot.x + slot.width
    const lowest = Math.min(...lines.map((l) => l.baselineY))
    const bottom = Math.min(slot.y - (slot.height ?? 0), lowest - slot.size * 0.25) - slot.size * 0.6
    const top = slot.y
    // Where its letters are inked.
    const inked = lines.map((l) => ({
      x0: l.x,
      x1: l.x + box.measure(l.text) + Math.max(0, slot.letterSpacing ?? 0),
      y0: l.baselineY - slot.size * 0.2,
      y1: l.baselineY + slot.size * 0.75,
    }))

    // The blank: underscores under the box, each grown to its whole run.
    const hits = text.glyphs.filter(
      (g) => g.underscore && !taken.has(g) && g.x1 > left + 0.5 && g.x0 < right - 0.5 && g.baseline >= bottom && g.baseline <= top,
    )
    if (hits.length > 0) {
      const run = new Set<PageGlyph>(hits)
      for (const hit of hits) {
        for (const dir of [-1, 1]) {
          let k = order.get(hit)!
          let cur = hit
          for (;;) {
            const next = text.glyphs[k + dir]
            if (!next || !next.underscore || taken.has(next) || Math.abs(next.baseline - cur.baseline) > 0.5) break
            const gap = dir > 0 ? next.x0 - cur.x1 : cur.x0 - next.x1
            if (gap > 1 || gap < -1) break
            run.add(next)
            cur = next
            k += dir
          }
        }
      }
      const glyphs = [...run].sort((p, q) => order.get(p)! - order.get(q)!)
      const anchor = glyphs.find((g) => g.x1 > left + 0.5) ?? glyphs[0]!
      const show = showOf.get(anchor.op)!
      if (!insert(show, anchor, box, inked)) continue
      // Taken out only when every one of them can be drawn back exactly.
      const shapes = glyphs.map((g) => {
        const owner = showOf.get(g.op)!
        const s = owner.state
        const box = s.tr === 0 && s.font?.exact && Number.isFinite(g.dx) ? s.font.underscoreBox(g.code) : null
        return box ? { glyph: g, show: owner, box } : null
      })
      // Under the box's own background they were hidden: taken out, they
      // are not drawn back over it. One only partly under it is left in
      // the text, and the whole run with it, so what shows of it still does.
      const fill = carried(box)
      const ink = (g: PageGlyph): Box => ({ x0: g.x0, x1: g.x1, y0: g.baseline - g.size * 0.3, y1: g.baseline + g.size * 0.1 })
      const hidden = (g: PageGlyph) => {
        if (!fill) return false
        const b = ink(g)
        return b.x0 >= fill.box.x0 && b.x1 <= fill.box.x1 && b.y0 >= fill.box.y0 && b.y1 <= fill.box.y1
      }
      const partly = fill !== undefined && glyphs.some((g) => !hidden(g) && overlaps(ink(g), fill.box))
      if (shapes.every((x) => x !== null) && !partly) {
        for (const shape of shapes) {
          const set = plan.removed.get(shape.glyph.op) ?? new Set()
          set.add(key(shape.glyph))
          plan.removed.set(shape.glyph.op, set)
          if (!hidden(shape.glyph)) plan.shapes.push(shape)
        }
      }
      glyphs.forEach((g) => taken.add(g))
      continue
    }

    // No blank: after the words to its left on its first line.
    const first = lines[0]!
    const onLine = text.glyphs.filter((g) => Math.abs(g.baseline - first.baselineY) <= 0.5 * Math.max(slot.size, g.size))
    const before = onLine.filter((g) => g.x1 <= left + 1)
    if (before.length > 0) {
      const last = before.reduce((p, q) => (q.x1 > p.x1 ? q : p))
      const show = showOf.get(last.op)!
      const next = show.glyphs[show.glyphs.indexOf(last) + 1] ?? null
      insert(show, next, box, inked)
      continue
    }
    const after = onLine.filter((g) => g.x0 >= right - 1)
    if (after.length > 0) {
      const firstAfter = after.reduce((p, q) => (q.x0 < p.x0 ? q : p))
      const show = showOf.get(firstAfter.op)!
      insert(show, firstAfter, box, inked)
    }
  }

  // A table's cells, all written in at one place, row by row: just after
  // the page's own words heading it (its printed column headings, or the
  // title over it), so a copy reads the headings and then the rows. Empty
  // printed cells have no words on their line to go beside, which is why
  // the cells are not placed one by one as boxes are.
  for (const cells of tables) {
    const placedCells = cells.filter((c) => c.lines.length > 0)
    if (placedCells.length === 0) continue
    const x0 = Math.min(...placedCells.map((c) => c.slot.x))
    const x1 = Math.max(...placedCells.map((c) => c.slot.x + c.slot.width))
    const top = Math.max(...placedCells.map((c) => c.slot.y))
    const bottom = Math.min(...placedCells.map((c) => Math.min(...c.lines.map((l) => l.baselineY))))
    const size = Math.max(...placedCells.map((c) => c.slot.size))
    const across = (g: PageGlyph) => !g.underscore && g.x1 > x0 && g.x0 < x1
    // The nearest band of words above it, else words inside it (printed row labels).
    const above = text.glyphs.filter((g) => across(g) && g.baseline > top - size * 0.3)
    const nearest = above.length ? Math.min(...above.map((g) => g.baseline)) : null
    const heading =
      nearest === null ? [] : above.filter((g) => g.baseline <= nearest + size * 6 && g.baseline <= top + size * 12)
    const inside = text.glyphs.filter((g) => across(g) && g.baseline <= top && g.baseline >= bottom - size)
    const candidates = heading.length ? heading : inside
    if (candidates.length === 0) continue
    const last = candidates.reduce((p, q) => (order.get(q)! > order.get(p)! ? q : p))
    const show = showOf.get(last.op)!
    const next = show.glyphs[show.glyphs.indexOf(last) + 1] ?? null
    const rows = [...placedCells].sort((p, q) => q.slot.y - p.slot.y || p.slot.x - q.slot.x)
    const inkOf = (cell: PlacedBox) => cell.lines.map((l) => ({
      x0: l.x,
      x1: l.x + cell.measure(l.text) + Math.max(0, cell.slot.letterSpacing ?? 0),
      y0: l.baselineY - cell.slot.size * 0.2,
      y1: l.baselineY + cell.slot.size * 0.75,
    }))
    // A table's backgrounds go in all together or not at all: some moved
    // under the page's later paint and some not would change which of two
    // neighbours' shared edge shows. Left out, they are painted over the
    // page as before, and the cells under them stay on the layer.
    // And at one place, in the order they were painted, so each shared
    // edge is covered by the same neighbour as before: the latest place
    // any of them needs, where all of them must show.
    const filled = rows.filter((cell) => carried(cell))
    let together: number | undefined
    if (filled.length > 0) {
      const places = filled.map((cell) => outsideFor(show, cell, inkOf(cell)))
      const last = places.every((j) => j !== null) ? Math.max(...(places as number[])) : null
      if (last !== null && rows.every((cell) => visibleAt(last, cell, inkOf(cell)))) together = last
      else for (const cell of rows) delete (cell as InlineBox).fill
    }
    rows.forEach((cell, k) => {
      cell.order = k
      insert(show, next, cell, inkOf(cell), together)
    })
  }
  return plan
}

// ---------------------------------------------------------------------------
// Writing it back
// ---------------------------------------------------------------------------

const fmt = (n: number) => {
  const v = Number(n.toFixed(6))
  return Object.is(v, -0) ? '0' : String(v)
}
const hexOf = (bytes: number[]) => `<${bytes.map((b) => b.toString(16).padStart(2, '0')).join('')}>`
const fillOf = (fill: Fill) => (fill.space || fill.color ? `${fill.space ?? ''} ${fill.color ?? ''}` : '0 g')

function writeBox(insert: Insert, show: ShowOp, dx: number, needsDx: boolean, fontKey: (f: PDFFont) => string): string {
  const s = show.state
  const { slot, lines, font } = insert.box as InlineBox
  const back = invert(s.ctm)!
  const c = slot.color
  let out = `\n${fmt(c.r)} ${fmt(c.g)} ${fmt(c.b)} rg ${fontKey(font)} ${fmt(slot.size)} Tf ${fmt(slot.letterSpacing ?? 0)} Tc 0 Tw 100 Tz 0 Ts 0 Tr\n`
  for (const line of lines) {
    if (line.text === '') continue
    const m = multiply([1, 0, 0, 1, line.x, line.baselineY], back)
    out += `${m.map(fmt).join(' ')} Tm ${font.encodeText(line.text).toString()} Tj\n`
  }
  out += `${fillOf(s.fill)} ${s.fontRaw} ${fmt(s.size)} Tf ${fmt(s.tc)} Tc ${fmt(s.tw)} Tw ${fmt(s.tz)} Tz ${fmt(s.ts)} Ts ${fmt(s.tr)} Tr ${show.tlm.map(fmt).join(' ')} Tm`
  if (needsDx && Math.abs(dx) > 1e-9) out += ` [${fmt((-dx * 1000) / (s.size * (s.tz / 100)))}] TJ`
  return `${out}\n`
}

/** A box in a text object of its own, its state kept to itself. */
function writeOutside(insert: Insert, state: OpState, fontKey: (f: PDFFont) => string): string {
  const { slot, lines, font } = insert.box as InlineBox
  const back = invert(state.ctm)!
  const c = slot.color
  const fill = (insert.box as InlineBox).fill
  let background = ''
  if (fill) {
    const { x0, x1, y0, y1 } = fill.box
    const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => apply(back, x!, y!))
    const f = fill.color
    background = `\nq ${fmt(f.r)} ${fmt(f.g)} ${fmt(f.b)} rg ${corners.map((p, k) => `${fmt(p.x)} ${fmt(p.y)} ${k === 0 ? 'm' : 'l'}`).join(' ')} h f Q`
  }
  let out = `${background}\nq ${fmt(c.r)} ${fmt(c.g)} ${fmt(c.b)} rg BT ${fontKey(font)} ${fmt(slot.size)} Tf ${fmt(slot.letterSpacing ?? 0)} Tc 0 Tw 100 Tz 0 Ts 0 Tr\n`
  for (const line of lines) {
    if (line.text === '') continue
    const m = multiply([1, 0, 0, 1, line.x, line.baselineY], back)
    out += `${m.map(fmt).join(' ')} Tm ${font.encodeText(line.text).toString()} Tj\n`
  }
  return `${out}ET Q\n`
}

function rewriteShow(text: PageText, show: ShowOp, plan: Plan, fontKey: (f: PDFFont) => string): string {
  const op = text.ops[show.index]!
  const removed = plan.removed.get(show.index) ?? new Set<string>()
  const inserts = plan.inserts.get(show.index) ?? new Map<string, Insert[]>()
  const s = show.state
  const a = op.args
  const glyphAt = new Map(show.glyphs.map((g) => [key(g), g]))

  let prefix = ''
  let parts: Value[]
  if (op.op === "'") { prefix = 'T* '; parts = [a[0]!] }
  else if (op.op === '"') { prefix = `${fmt(s.tw)} Tw ${fmt(s.tc)} Tc T* `; parts = [a[2]!] }
  else if (op.op === 'TJ') parts = Array.isArray(a[0]) ? a[0] : []
  else parts = [a[0]!]

  let out = prefix
  let items: string[] = []
  let bytes: number[] = []
  const flushBytes = () => { if (bytes.length) items.push(hexOf(bytes)); bytes = [] }
  const flush = () => { flushBytes(); if (items.length) out += `[${items.join(' ')}] TJ`; items = [] }
  const step = s.font?.twoByte ? 2 : 1

  parts.forEach((part, p) => {
    if (typeof part === 'number') { flushBytes(); items.push(fmt(part)); return }
    if (!(part instanceof Uint8Array)) return
    for (let b = 0; b + step <= part.length; b += step) {
      const k = `${p}:${b}`
      const glyph = glyphAt.get(k)
      for (const ins of inserts.get(k) ?? []) {
        flush()
        out += writeBox(ins, show, glyph!.dx, true, fontKey)
      }
      if (removed.has(k) && glyph) {
        const code = glyph.code
        const w = s.font!.width(code)!
        flushBytes()
        items.push(fmt(-(w + (s.tc * 1000) / s.size)))
      } else {
        for (let j = 0; j < step; j++) bytes.push(part[b + j]!)
      }
    }
  })
  flush()
  for (const ins of inserts.get('end') ?? []) out += writeBox(ins, show, show.dxEnd, show.continued, fontKey)
  return out
}

/** The underscores taken out, drawn back as their own outlines, in user space. */
function shapesStream(plan: Plan, toUser: Matrix): string {
  let out = ''
  for (const { glyph, show, box } of plan.shapes) {
    const s = show.state
    const scale = (s.size * s.tz) / 100 / 1000
    const frame = multiply(show.tlm, s.ctm)
    const corners = [
      apply(frame, glyph.dx + box.x0 * scale, s.ts + (box.y0 * s.size) / 1000),
      apply(frame, glyph.dx + box.x1 * scale, s.ts + (box.y0 * s.size) / 1000),
      apply(frame, glyph.dx + box.x1 * scale, s.ts + (box.y1 * s.size) / 1000),
      apply(frame, glyph.dx + box.x0 * scale, s.ts + (box.y1 * s.size) / 1000),
    ].map((p) => apply(toUser, p.x, p.y))
    out += `q ${fillOf(s.fill)} ${corners.map((p, k) => `${fmt(p.x)} ${fmt(p.y)} ${k === 0 ? 'm' : 'l'}`).join(' ')} h f Q\n`
  }
  return out
}

/**
 * From the page's own (unrotated) user space to the space it is shown in,
 * turned by its `/Rotate` -- the space a box's `x`/`y` are in (see
 * geometry/rotation.ts). Everything here is read in that space, so a page
 * shown turned (a landscape G703 that is a portrait page turned 90°) reads
 * the same as one that is not; what is written back is turned back.
 */
function displayMatrix(page: PDFPage): Matrix {
  const rotation = normalizeRotation(page.getRotation().angle)
  if (rotation === 0) return IDENTITY
  const size = page.getSize()
  const user = (x: number, y: number) => toUnrotatedPoint({ x, y }, size, rotation)
  const o = user(0, 0)
  const ex = user(1, 0)
  const ey = user(0, 1)
  return invert([ex.x - o.x, ex.y - o.y, ey.x - o.x, ey.y - o.y, o.x, o.y]) ?? IDENTITY
}

function pageContentBytes(pdf: PDFDocument, page: PDFPage): Uint8Array | null {
  const contents = page.node.Contents()
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => pdf.context.lookup(r)) : [contents]
  const chunks: Uint8Array[] = []
  for (const stream of streams) {
    if (stream === undefined) continue
    let bytes: Uint8Array | null
    try {
      bytes = bytesOf(stream)
    } catch {
      return null
    }
    if (!bytes) return null
    chunks.push(bytes, new Uint8Array([10]))
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.length }
  return out
}

/**
 * Writes the boxes it can into `page`'s own text and returns those it wrote;
 * the rest are for the caller to draw as before. Leaves the page untouched
 * when it writes none.
 */
export function inlineBoxes(
  pdf: PDFDocument,
  page: PDFPage,
  boxes: InlineBox[],
  tables: InlineBox[][] = [],
  /** What the caller paints over the page afterwards, in the space it is shown in. */
  later: Box[] = [],
): Set<InlineBox> {
  if (boxes.length === 0 && tables.length === 0) return new Set()
  const source = pageContentBytes(pdf, page)
  if (!source) return new Set()
  const base = displayMatrix(page)
  let text: PageText
  try {
    text = readPageText(source, page.node.Resources(), base)
  } catch {
    return new Set()
  }
  const plan = planBoxes(text, boxes, tables, later)
  if (plan.placed.size === 0) return new Set()
  const placed = new Set([...boxes, ...tables.flat()].filter((b) => plan.placed.has(b)))

  const original = page.node.get(PDFName.of('Contents'))
  const keys = new Map<PDFFont, string>()
  const fontKey = (font: PDFFont) => {
    let k = keys.get(font)
    if (!k) {
      k = page.node.newFontDictionary(font.name, font.ref).toString()
      keys.set(font, k)
    }
    return k
  }

  // Every change as a span of the source and what goes there instead, in order.
  const edits: { start: number; end: number; text: string }[] = []
  for (const show of text.shows) {
    if (!plan.removed.has(show.index) && !plan.inserts.has(show.index)) continue
    const op = text.ops[show.index]!
    edits.push({ start: op.start, end: op.end, text: ` ${rewriteShow(text, show, plan, fontKey)} ` })
  }
  for (const [j, inserts] of plan.outside) {
    const at = j < text.ops.length ? text.ops[j]!.start : source.length
    const written = inserts.sort((p, q) => p.at - q.at).map((ins) => writeOutside(ins, text.states[j]!, fontKey)).join('')
    edits.push({ start: at, end: at, text: written })
  }
  edits.sort((p, q) => p.start - q.start || p.end - q.end)
  const chunks: Uint8Array[] = []
  let at = 0
  const encoder = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0) & 255)
  for (const edit of edits) {
    chunks.push(source.subarray(at, edit.start), encoder(edit.text))
    at = edit.end
  }
  chunks.push(source.subarray(at))
  const rewritten = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let pos = 0
  for (const c of chunks) { rewritten.set(c, pos); pos += c.length }

  const streams: PDFRef[] = [pdf.context.register(pdf.context.flateStream(rewritten, { [INLINE_STREAM_MARKER]: true }))]
  const shapes = shapesStream(plan, invert(base)!)
  if (shapes) streams.push(pdf.context.register(pdf.context.flateStream(shapes, { [INLINE_STREAM_MARKER]: true })))
  if (original) page.node.set(PDFName.of(ORIGINAL_CONTENTS_KEY), original)
  page.node.set(PDFName.of('Contents'), pdf.context.obj(streams))
  return placed
}

/**
 * Puts back the content a page had before `inlineBoxes` rewrote it. Returns
 * the rewritten streams it unlinked, or none for a page never rewritten.
 */
export function restoreOriginalContents(pdf: PDFDocument, page: PDFPage): PDFRef[] {
  const original = page.node.get(PDFName.of(ORIGINAL_CONTENTS_KEY))
  if (!original) return []
  const removed: PDFRef[] = []
  const contents = page.node.Contents()
  if (contents instanceof PDFArray) {
    for (const entry of contents.asArray()) {
      const obj = pdf.context.lookup(entry)
      if (entry instanceof PDFRef && obj instanceof PDFStream && obj.dict.has(PDFName.of(INLINE_STREAM_MARKER))) removed.push(entry)
    }
  }
  page.node.set(PDFName.of('Contents'), original)
  page.node.delete(PDFName.of(ORIGINAL_CONTENTS_KEY))
  return removed
}

// ---------------------------------------------------------------------------
// For the editor: the blanks on a page
// ---------------------------------------------------------------------------

/** A run of underscores printed on the page: a blank to fill. User space, PDF points. */
export type Blank = { x: number; x1: number; baseline: number; size: number }

/**
 * Every page's text, read once, for `pageBlanks`, in the space it is shown
 * in (turned by `/Rotate`, as a box's `x`/`y` are); null for a page whose
 * text cannot be read.
 */
export async function readDocumentText(source: Uint8Array): Promise<(PageText | null)[]> {
  const pdf = await PDFDocument.load(source, { updateMetadata: false })
  return pdf.getPages().map((page) => {
    const bytes = pageContentBytes(pdf, page)
    if (!bytes) return null
    try {
      return readPageText(bytes, page.node.Resources(), displayMatrix(page))
    } catch {
      return null
    }
  })
}

/** The page's blanks: runs of at least three underscores, left to right, top to bottom. */
export function pageBlanks(text: PageText | null): Blank[] {
  if (!text) return []
  const blanks: (Blank & { count: number })[] = []
  let run: (Blank & { count: number }) | null = null
  for (const g of text.glyphs) {
    if (g.underscore && run && Math.abs(g.baseline - run.baseline) <= 0.5 && Math.abs(g.x0 - run.x1) <= 1) {
      run.x1 = g.x1
      run.count++
      continue
    }
    if (run) blanks.push(run)
    run = g.underscore ? { x: g.x0, x1: g.x1, baseline: g.baseline, size: g.size, count: 1 } : null
  }
  if (run) blanks.push(run)
  return blanks
    .filter((b) => b.count >= 3)
    .map(({ count: _, ...b }) => b)
    .sort((p, q) => q.baseline - p.baseline || p.x - q.x)
}
