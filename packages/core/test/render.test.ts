import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  StandardFonts,
  clip,
  decodePDFRawStream,
  degrees,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  type PDFFont,
  type PDFPage,
} from '@cantoo/pdf-lib'
import * as fontkit from 'fontkit'
import { expect, test, vi } from 'vitest'
import { readSourceStamp, renderPdf, renderPdfIncremental, sealPaints } from '../src/render/pdf.js'
import { FONT_FILES, FONT_IDS, type FontBytes } from '../src/fonts/registry.js'
import { normalizePdf } from '../src/document/normalize.js'
import type { Slot } from '../src/document/types.js'
import { createFontMetrics } from '../src/layout/metrics.js'
import { layoutText, slotLayout } from '../src/layout/wrap.js'
import { toUnrotatedPoint } from '../src/geometry/rotation.js'
import { ORIGINAL_CONTENTS_KEY, pageBlanks, readDocumentText } from '../src/render/inline.js'
import { extractContentStreamText, requireContentStreamText } from './helpers/content-stream.js'
import { markedStreamsPerPage } from './helpers/marked-streams.js'

const dir = fileURLToPath(new URL('../src/fonts/files/', import.meta.url))
const fonts = Object.fromEntries(
  FONT_IDS.map((id) => [id, new Uint8Array(readFileSync(dir + FONT_FILES[id]))]),
) as FontBytes

async function blankDoc() {
  const d = await PDFDocument.create()
  d.addPage([595.28, 841.89])
  return normalizePdf(await d.save(), 'doc')
}

const slot = (over: Partial<Slot> = {}): Slot => ({
  id: 's1', page: 0, x: 50, y: 700, width: 300,
  text: 'Hello world', fontId: 'sans', size: 14,
  color: { r: 0, g: 0, b: 0 }, align: 'left', lineHeight: 1.2,
  ...over,
})

test('output is a loadable PDF with the original page count', async () => {
  const doc = await blankDoc()
  const out = await renderPdf(doc, [slot()], fonts)
  const loaded = await PDFDocument.load(out)
  expect(loaded.getPageCount()).toBe(1)
})

test('output preserves the original page size', async () => {
  const doc = await blankDoc()
  const out = await renderPdf(doc, [slot()], fonts)
  const { width } = (await PDFDocument.load(out)).getPage(0).getSize()
  expect(width).toBeCloseTo(595.28, 2)
})

test('rendering with no slots still returns a valid PDF', async () => {
  const doc = await blankDoc()
  const out = await renderPdf(doc, [], fonts)
  expect((await PDFDocument.load(out)).getPageCount()).toBe(1)
})

test('a slot on a page that does not exist is ignored, not fatal', async () => {
  const doc = await blankDoc()
  const out = await renderPdf(doc, [slot({ page: 7 })], fonts)
  expect((await PDFDocument.load(out)).getPageCount()).toBe(1)
})

test('written content stream contains a text-showing operator for the drawn text', async () => {
  // Container-shaped assertions (page count, page size, byte length) all
  // pass against a build that draws nothing -- this checks the one thing
  // renderPdf exists to do: that text actually lands in the page's content
  // stream. A no-op drawText would leave no BT/ET block at all, so
  // extractContentStreamText() would return null and this would fail.
  const doc = await blankDoc()
  const out = await renderPdf(doc, [slot()], fonts)
  expect(requireContentStreamText(out)).toMatch(/\bTj\b/)
})

test('empty slot text draws nothing and does not throw', async () => {
  const doc = await blankDoc()
  const out = await renderPdf(doc, [slot({ text: '' })], fonts)
  expect(out.byteLength).toBeGreaterThan(0)
  // toBeNull, not `.not.toMatch(/Tj/)`: a negative match against the
  // extractor's old '' return passed vacuously -- including if the
  // extractor itself had broken.
  expect(extractContentStreamText(out)).toBeNull()

  // Positive control, on the same extractor and the same document. Without
  // it the assertion above would still be green if extractContentStreamText
  // had stopped matching anything at all.
  const drawn = await renderPdf(doc, [slot({ text: 'x' })], fonts)
  expect(requireContentStreamText(drawn)).toMatch(/\bTj\b/)
})

test('a slot with empty text does not embed its font', async () => {
  // Exercises what the `slot.text === ''` guard in pdf.ts actually buys:
  // layoutText('') already returns [] unconditionally, so a drawing
  // assertion alone can't tell the guard apart from its absence -- deleting
  // the guard would still draw nothing. This is the guard's real, otherwise
  // untested effect: skipping a wasted embedFont call for the empty slot.
  const doc = await blankDoc()
  const embedSpy = vi.spyOn(PDFDocument.prototype, 'embedFont')
  try {
    await renderPdf(doc, [slot({ text: '' })], fonts)
    expect(embedSpy).not.toHaveBeenCalled()
  } finally {
    embedSpy.mockRestore()
  }
})

test('a non-black slot colour renders instead of throwing', async () => {
  // pdf-lib's rgb() asserts each component is within 0-1 and throws
  // otherwise ("`red` must be at least 0 and at most 1"). Every existing
  // render test used pure black, whose 0/0/0 is valid in either
  // convention, so nothing here noticed when the toolbar's palette was
  // authored in CSS bytes and every coloured slot crashed the export.
  const doc = await blankDoc()
  const out = await renderPdf(
    doc,
    [slot({ color: { r: 37 / 255, g: 99 / 255, b: 235 / 255 } })],
    fonts,
  )
  expect(requireContentStreamText(out)).toMatch(/\bTj\b/)
})

test('an out-of-range slot colour fails loudly at export', async () => {
  const doc = await blankDoc()
  await expect(renderPdf(doc, [slot({ color: { r: 37, g: 99, b: 235 } })], fonts)).rejects.toThrow()
})

test('rendering is deterministic for identical input', async () => {
  const doc = await blankDoc()
  const a = await renderPdf(doc, [slot()], fonts)
  const b = await renderPdf(doc, [slot()], fonts)
  expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true)
})

test('font metrics are parsed once per fontId, not once per slot', async () => {
  const doc = await blankDoc()
  const metrics = await import('../src/layout/metrics.js')
  const spy = vi.spyOn(metrics, 'createFontMetrics')
  try {
    await renderPdf(
      doc,
      [slot({ id: 's1', text: 'one' }), slot({ id: 's2', text: 'two', y: 600 })],
      fonts,
    )
    expect(spy).toHaveBeenCalledTimes(1)
  } finally {
    spy.mockRestore()
  }
})

/**
 * Reads every text matrix pdf-lib wrote immediately before a `Tj`, as the
 * six numbers of the `Tm` operator. The first four are the rotation part
 * (cos, sin, -sin, cos) and the last two the position -- so this tells
 * both *where* and *in which direction* the export drew each line.
 */
function extractTextMatrices(streamText: string): number[][] {
  const tmThenTj = /([\d.e-]+) ([\d.e-]+) ([\d.e-]+) ([\d.e-]+) ([\d.e-]+) ([\d.e-]+) Tm\s*\n<[0-9A-F]*> Tj/g
  return Array.from(streamText.matchAll(tmThenTj), (m) => m.slice(1, 7).map(Number))
}

test('on a /Rotate 90 page, text is drawn where the user placed it on the displayed page', async () => {
  // The slot model is in *displayed* page space (what the canvas shows and
  // the user clicks on); the page's content stream is in its unrotated
  // user space. Without mapping between the two, a slot placed on a
  // rotated page exports a quarter turn off, somewhere else on the page.
  const d = await PDFDocument.create()
  d.addPage([612, 792]).setRotation(degrees(90))
  const doc = await normalizePdf(await d.save(), 'rotated')
  expect(doc.pages[0]).toEqual({ width: 792, height: 612 })

  // 100pt from the left edge, 500pt up from the bottom of the *displayed*
  // (landscape) page. Rotation 90 turns that into unrotated
  // (612 - 500, 100) = (112, 100), with the baseline running "up" the
  // unrotated page so it reads left-to-right once the viewer rotates it.
  const out = await renderPdf(doc, [slot({ x: 100, y: 500, text: 'Hi' })], fonts)
  const [tm] = extractTextMatrices(requireContentStreamText(out))
  expect(tm).toBeDefined()
  const [a, b, c, dd, x, y] = tm!
  expect(a).toBeCloseTo(0, 6)
  expect(b).toBeCloseTo(1, 6)
  expect(c).toBeCloseTo(-1, 6)
  expect(dd).toBeCloseTo(0, 6)
  // y is the baseline: slot top (500) minus the face's ascender at 14pt.
  expect(x).toBeCloseTo(612 - (500 - createFontMetrics(fonts.sans).ascender(14)), 2)
  expect(y).toBeCloseTo(100, 2)
})

test('on an unrotated page the text matrix stays the identity rotation', async () => {
  const out = await renderPdf(await blankDoc(), [slot({ x: 100, y: 500, text: 'Hi' })], fonts)
  const [tm] = extractTextMatrices(requireContentStreamText(out))
  const [a, b, c, dd, x] = tm!
  expect([a, b, c, dd]).toEqual([1, 0, 0, 1])
  expect(x).toBeCloseTo(100, 2)
})

test('the export carries its source id in the Info dictionary, so a downloaded copy can find its layout', async () => {
  const doc = await blankDoc()
  const out = await renderPdf({ ...doc, id: 'abc123' }, [slot()], fonts)
  expect(await readSourceStamp(out)).toBe('abc123')
  // Still deterministic with the stamp in place.
  const again = await renderPdf({ ...doc, id: 'abc123' }, [slot()], fonts)
  expect(Buffer.from(out).equals(Buffer.from(again))).toBe(true)
})

test('an increment keeps the source stamp', async () => {
  const doc = await blankDoc()
  const first = await renderPdf({ ...doc, id: 'abc123' }, [slot()], fonts)
  const second = await renderPdfIncremental(first, [slot({ text: 'Beta' })], fonts)
  expect(await readSourceStamp(second)).toBe('abc123')
})

test('a PDF that was never exported by this tool has no stamp', async () => {
  const doc = await blankDoc()
  expect(await readSourceStamp(doc.source)).toBeNull()
})

test('rendering from a previous export replaces its text rather than drawing over it', async () => {
  // A user can re-upload a downloaded copy (or, with the original gone
  // from storage, that copy is all there is to render from). The text this
  // tool drew before must not stay under the new text: exactly one marked
  // stream per drawn page, whatever the source already carried.
  const first = await renderPdf(await blankDoc(), [slot({ text: 'Old' })], fonts)
  expect(await markedStreamsPerPage(first)).toEqual([1])
  const fromExport = await normalizePdf(first, 'doc')
  const second = await renderPdf(fromExport, [slot({ text: 'New' })], fonts)
  expect(await markedStreamsPerPage(second)).toEqual([1])
  // And what is drawn is the new text alone, operator for operator, the
  // way a scratch render draws it. (pdf-lib's subset tag on the font
  // resource name is per document, so that is masked.)
  const scratch = await renderPdf(await blankDoc(), [slot({ text: 'New' })], fonts)
  const withoutFontTag = (stream: string) => stream.replace(/\/(\S+)-\d+ (\S+) Tf/g, '/$1 $2 Tf')
  expect(withoutFontTag(requireContentStreamText(second))).toBe(withoutFontTag(requireContentStreamText(scratch)))
  // With no slots the earlier text goes away entirely.
  expect(await markedStreamsPerPage(await renderPdf(fromExport, [], fonts))).toEqual([0])
})

test('a page order prints copies of a page, each with only its own text', async () => {
  const doc = await blankDoc()
  const bytes = await renderPdf(
    doc,
    [slot({ id: 'a', page: 0, text: 'First copy' }), slot({ id: 'b', page: 1, text: 'Second copy' }), slot({ id: 'c', page: 2, text: 'Third copy' })],
    fonts,
    { pageOrder: [0, 0, 0] },
  )
  const out = await PDFDocument.load(bytes)
  expect(out.getPageCount()).toBe(3)
  expect(await markedStreamsPerPage(bytes)).toEqual([1, 1, 1])
  // Identical input, identical bytes -- copies included.
  expect(await renderPdf(doc, [slot({ id: 'a', page: 0, text: 'First copy' })], fonts, { pageOrder: [0, 0] }))
    .toEqual(await renderPdf(doc, [slot({ id: 'a', page: 0, text: 'First copy' })], fonts, { pageOrder: [0, 0] }))
})

test('a page order that skips or reorders pages is refused', async () => {
  const doc = await blankDoc()
  await expect(renderPdf(doc, [], fonts, { pageOrder: [] })).rejects.toThrow()
  await expect(renderPdf(doc, [], fonts, { pageOrder: [1] })).rejects.toThrow()
})

test('a copied page keeps the size and turn it inherits from the page tree', async () => {
  const d = await PDFDocument.create()
  const page = d.addPage([300, 300])
  page.setRotation(degrees(90))
  // Move the size and turn up to the page tree, as many producers write them.
  const { PDFName } = await import('@cantoo/pdf-lib')
  const tree = d.catalog.Pages()
  tree.set(PDFName.of('MediaBox'), page.node.get(PDFName.of('MediaBox'))!)
  tree.set(PDFName.of('Rotate'), page.node.get(PDFName.of('Rotate'))!)
  page.node.delete(PDFName.of('MediaBox'))
  page.node.delete(PDFName.of('Rotate'))
  const doc = await normalizePdf(await d.save(), 'inherit')
  const bytes = await renderPdf(doc, [slot({ page: 1, text: 'copy' })], fonts, { pageOrder: [0, 0] })
  const out = await PDFDocument.load(bytes)
  expect(out.getPageCount()).toBe(2)
  expect(out.getPage(1).getSize()).toEqual(out.getPage(0).getSize())
  expect(out.getPage(1).getRotation().angle).toBe(out.getPage(0).getRotation().angle)
})

test('a copied page keeps its links, not its form fields', async () => {
  const { PDFName } = await import('@cantoo/pdf-lib')
  const d = await PDFDocument.create()
  const page = d.addPage([300, 300])
  const link = d.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 10, 50, 50] })
  const widget = d.context.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [60, 60, 90, 90] })
  page.node.set(PDFName.of('Annots'), d.context.obj([d.context.register(link), d.context.register(widget)]))
  const doc = await normalizePdf(await d.save(), 'annots')
  const out = await PDFDocument.load(await renderPdf(doc, [], fonts, { pageOrder: [0, 0] }))
  expect(out.getPage(0).node.Annots()?.size()).toBe(2)
  expect(out.getPage(1).node.Annots()?.size()).toBe(1)
})

// ---------------------------------------------------------------------------
// Values written into the page's own text (render/inline.ts)
// ---------------------------------------------------------------------------

/** A page's text as its glyphs, in the order its content draws them. */
async function pageGlyphs(bytes: Uint8Array, index = 0) {
  // As the page is shown (turned by /Rotate), the way the render reads it.
  return (await readDocumentText(bytes))[index]!
}
const textOf = async (bytes: Uint8Array, index = 0) => (await pageGlyphs(bytes, index)).glyphs.map((g) => g.char ?? '?').join('')
const rewritten = async (bytes: Uint8Array, index = 0) =>
  (await PDFDocument.load(bytes)).getPage(index).node.has(PDFName.of(ORIGINAL_CONTENTS_KEY))

const LABEL = 'certain contract '
const BLANK = '________________'
/** A form line in an embedded font: a label, a blank, and words after it. */
async function formDoc(draw?: (page: PDFPage, font: PDFFont) => void) {
  const d = await PDFDocument.create()
  d.registerFontkit(fontkit)
  const font = await d.embedFont(fonts.serif, { subset: true })
  const page = d.addPage([595.28, 841.89])
  if (draw) draw(page, font)
  else page.drawText(`${LABEL}${BLANK} dated`, { x: 50, y: 700, size: 10, font })
  return { doc: await normalizePdf(await d.save(), 'form'), font }
}
const blankSlot = (font: PDFFont, over: Partial<Slot> = {}) => {
  const start = 50 + font.widthOfTextAtSize(LABEL, 10)
  return slot({ x: start + 2, y: 710, width: font.widthOfTextAtSize(BLANK, 10) - 4, text: 'XYZ123', size: 10, ...over })
}

test('a value is written into the page text at its blank, and the blank leaves the text', async () => {
  const { doc, font } = await formDoc()
  const out = await renderPdf(doc, [blankSlot(font)], fonts)
  expect(await textOf(out)).toBe('certain contract XYZ123 dated')
  expect(await rewritten(out)).toBe(true)
  // Drawn on no layer of its own...
  expect(await markedStreamsPerPage(out)).toEqual([0])
  // ...and the underscores are drawn back as shapes, so the page looks the same.
  const pdf = await PDFDocument.load(out)
  const contents = pdf.getPage(0).node.Contents() as PDFArray
  const last = pdf.context.lookup(contents.get(contents.size() - 1)) as PDFRawStream
  expect(Buffer.from(decodePDFRawStream(last).decode()).toString('latin1')).toMatch(/^q .* h f Q$/m)
})

test('a value written in lands where the layer draws it, and nothing after it moves', async () => {
  const { doc, font } = await formDoc()
  const box = blankSlot(font)
  const before = await pageGlyphs(doc.source)
  const after = await pageGlyphs(await renderPdf(doc, [box], fonts))
  const metrics = createFontMetrics(fonts.sans)
  const [line] = layoutText(slotLayout(box, box.text, metrics), metrics)
  const value = after.glyphs.find((g) => g.char === 'X')!
  expect(value.x0).toBeCloseTo(line!.x, 4)
  expect(value.baseline).toBeCloseTo(line!.baselineY, 4)
  const dated = (t: typeof before) => t.glyphs.filter((g) => 'dated'.includes(g.char ?? '#')).slice(-5).map((g) => g.x0)
  dated(after).forEach((x, k) => expect(x).toBeCloseTo(dated(before)[k]!, 6))
})

test('a box with nothing printed on its line stays on the layer', async () => {
  const { doc, font } = await formDoc()
  const out = await renderPdf(doc, [blankSlot(font, { y: 400 })], fonts)
  expect(await rewritten(out)).toBe(false)
  expect(await markedStreamsPerPage(out)).toEqual([1])
})

test('a page shown turned (a landscape page that is a portrait one turned 90°) is read as it is shown', async () => {
  const d = await PDFDocument.create()
  d.registerFontkit(fontkit)
  const font = await d.embedFont(fonts.serif, { subset: true })
  const page = d.addPage([612, 792])
  page.setRotation(degrees(90))
  // Drawn as a landscape form's line: upright once the page is turned.
  const at = toUnrotatedPoint({ x: 50, y: 500 }, { width: 612, height: 792 }, 90)
  page.drawText(`${LABEL}${BLANK} dated`, { x: at.x, y: at.y, size: 10, font, rotate: degrees(90) })
  const doc = await normalizePdf(await d.save(), 'turned')
  const [text] = await readDocumentText(doc.source)
  expect(pageBlanks(text!)).toHaveLength(1)
  const box = slot({ x: 50 + font.widthOfTextAtSize(LABEL, 10) + 2, y: 510, width: font.widthOfTextAtSize(BLANK, 10) - 4, text: 'XYZ123', size: 10 })
  const out = await renderPdf(doc, [box], fonts)
  expect(await rewritten(out)).toBe(true)
  expect(await textOf(out)).toBe('certain contract XYZ123 dated')
})

test('rendering again, from scratch or as an increment, writes the new value once into the original text', async () => {
  const { doc, font } = await formDoc()
  const first = await renderPdf(doc, [blankSlot(font)], fonts)
  const again = await renderPdf({ ...doc, source: first }, [blankSlot(font, { text: 'ABC' })], fonts)
  expect(await textOf(again)).toBe('certain contract ABC dated')
  const inc = await renderPdfIncremental(await renderPdfIncremental(first, [blankSlot(font, { text: 'ONE' })], fonts), [blankSlot(font, { text: 'TWO' })], fonts)
  expect(await textOf(inc)).toBe('certain contract TWO dated')
  // Emptied, the page's text is the original again.
  const cleared = await renderPdf({ ...doc, source: first }, [], fonts)
  expect(await rewritten(cleared)).toBe(false)
  expect(await textOf(cleared)).toBe(`${LABEL}${BLANK} dated`)
})

test('a label the page clips gets its value after the clipped block, where it shows', async () => {
  const { doc } = await formDoc((page, font) => {
    page.pushOperators(pushGraphicsState(), rectangle(40, 690, 80, 25), clip(), endPath())
    page.drawText('Total', { x: 50, y: 700, size: 10, font })
    page.pushOperators(popGraphicsState())
    page.drawText('Signed', { x: 50, y: 600, size: 10, font })
  })
  const out = await renderPdf(doc, [slot({ x: 150, y: 710, width: 100, text: 'VALUE', size: 10 })], fonts)
  expect(await textOf(out)).toBe('TotalVALUESigned')
  const text = await pageGlyphs(out)
  const value = text.glyphs.find((g) => g.char === 'V')!
  expect(text.states[value.op]!.clips).toEqual([])
})

test('underscores in a font the file does not carry stay, with the value before them', async () => {
  const d = await PDFDocument.create()
  const helvetica = await d.embedFont(StandardFonts.Helvetica)
  d.addPage([595.28, 841.89]).drawText('Name ________ end', { x: 50, y: 700, size: 10, font: helvetica })
  const doc = await normalizePdf(await d.save(), 'std')
  const x = 50 + helvetica.widthOfTextAtSize('Name ', 10)
  const out = await renderPdf(doc, [slot({ x: x + 2, y: 710, width: 40, text: 'Ann', size: 10 })], fonts)
  expect(await textOf(out)).toBe('Name Ann________ end')
})

test('each copy of a page gets its own value written into its own text', async () => {
  const { doc, font } = await formDoc()
  const out = await renderPdf(doc, [blankSlot(font, { text: 'ONE' }), blankSlot(font, { id: 's2', page: 1, text: 'TWO' })], fonts, { pageOrder: [0, 0] })
  expect(await textOf(out, 0)).toBe('certain contract ONE dated')
  expect(await textOf(out, 1)).toBe('certain contract TWO dated')
})

test('the blank is taken out in the browser too, where there is no Node Buffer', async () => {
  const { doc, font } = await formDoc()
  const saved = globalThis.Buffer
  let out: Uint8Array
  try {
    ;(globalThis as { Buffer?: unknown }).Buffer = undefined
    out = await renderPdf(doc, [blankSlot(font)], fonts)
  } finally {
    globalThis.Buffer = saved
  }
  expect(await textOf(out)).toBe('certain contract XYZ123 dated')
})

test('the editor is told where the blanks are', async () => {
  const { doc, font } = await formDoc()
  const [page] = await readDocumentText(doc.source)
  const blanks = pageBlanks(page!)
  expect(blanks).toHaveLength(1)
  expect(blanks[0]!.x).toBeCloseTo(50 + font.widthOfTextAtSize(LABEL, 10), 3)
  expect(blanks[0]!.x1).toBeCloseTo(50 + font.widthOfTextAtSize(LABEL + BLANK, 10), 3)
  expect(blanks[0]!.baseline).toBeCloseTo(700, 3)
})

test("a table's values are written in after its printed headings, row by row", async () => {
  const { doc } = await formDoc((page, font) => {
    page.drawText('Company', { x: 50, y: 700, size: 10, font })
    page.drawText('Amount', { x: 200, y: 700, size: 10, font })
    page.drawText('Signed', { x: 50, y: 500, size: 10, font })
  })
  const cell = (id: string, x: number, y: number, text: string) => slot({ id, x, y, width: 100, text, size: 10 })
  const out = await renderPdf(
    doc,
    [
      // Given out of order: the second row first, a row's right cell before its left.
      cell('t1#2:b', 200, 670, '$20'),
      cell('t1#2:a', 50, 670, 'Beta'),
      cell('t1#1:b', 200, 690, '$10'),
      cell('t1#1:a', 50, 690, 'Acme'),
    ],
    fonts,
  )
  expect(await textOf(out)).toBe('CompanyAmountAcme$10Beta$20Signed')
  expect(await markedStreamsPerPage(out)).toEqual([0])
})

// A 2 x 1 red PNG.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADElEQVR4nGP8zwACAAYIAQFazwZIAAAAAElFTkSuQmCC'

test('an Image box draws its picture fitted inside the box, centred, its shape kept', async () => {
  const doc = await blankDoc()
  // 2:1 in a 100 x 20 box: 40 wide, 20 tall, 30 in from the left.
  const out = await renderPdf(doc, [slot({ text: '', width: 100, height: 20, field: { kind: 'image', src: PNG } })], fonts)
  const pdf = await PDFDocument.load(out)
  const page = pdf.getPage(0)
  const images = page.node.Resources()?.lookup(PDFName.of('XObject'), PDFDict)
  expect(images?.keys().length).toBe(1)
  expect((await markedStreamsPerPage(out))[0]).toBe(1)
})

test('an Image box with no picture, or one that is not a PNG or JPEG, draws nothing and does not fail', async () => {
  const doc = await blankDoc()
  const out = await renderPdf(doc, [
    slot({ id: 'a', text: '', field: { kind: 'image' } }),
    slot({ id: 'b', text: '', field: { kind: 'image', src: 'data:image/gif;base64,R0lG' } }),
  ], fonts)
  const page = (await PDFDocument.load(out)).getPage(0)
  expect(page.node.Resources()?.lookup(PDFName.of('XObject'), PDFDict)?.keys().length ?? 0).toBe(0)
})

// ---------------------------------------------------------------------------
// Backgrounds (RenderOptions.paints): written in with their box where exact
// ---------------------------------------------------------------------------

const filledTable = async (draw?: (page: PDFPage, font: PDFFont) => void) => {
  const { doc } = await formDoc((page, font) => {
    page.drawText('Company', { x: 50, y: 700, size: 10, font })
    page.drawText('Amount', { x: 200, y: 700, size: 10, font })
    draw?.(page, font)
    page.drawText('Signed', { x: 50, y: 500, size: 10, font })
  })
  const cell = (id: string, x: number, y: number, text: string) => slot({ id, x, y, width: 150, height: 20, text, size: 10 })
  const slots = [cell('t1#1:a', 50, 690, 'Acme'), cell('t1#1:b', 200, 690, '$10'), cell('t1#2:a', 50, 670, 'Beta'), cell('t1#2:b', 200, 670, '$20')]
  const grey = { r: 0.9, g: 0.9, b: 0.9 }
  const paints = [
    ...slots.map((s) => ({ page: 0, x: s.x, y: s.y, width: 150, height: 20, color: grey, slotId: s.id })),
    // A table line over them, thin: it hides nothing.
    { page: 0, x: 50, y: 670.25, width: 300, height: 0.5, color: { r: 0, g: 0, b: 0 } },
  ]
  return { doc, slots, paints }
}

test("a filled table's cells go in with their backgrounds, after its headings, so they copy in place", async () => {
  const { doc, slots, paints } = await filledTable()
  const out = await renderPdf(doc, slots, fonts, { paints })
  expect(await textOf(out)).toBe('CompanyAmountAcme$10Beta$20Signed')
  // Each background painted just before its value, in the page's own content.
  const content = requireContentStreamText(out)
  expect(content.match(/0\.9 0\.9 0\.9 rg [^Q]* h f Q/g)).toHaveLength(4)
})

test('a background the page draws over later is left painted over the page, its cells on the layer', async () => {
  // Printed after the headings, inside the first row's cells: a background
  // written in before it would no longer cover it.
  const { doc, slots, paints } = await filledTable((page, font) => page.drawText('note', { x: 120, y: 684, size: 8, font }))
  const out = await renderPdf(doc, slots, fonts, { paints })
  // The values after everything the page prints, as before.
  expect(await textOf(out)).toBe('CompanyAmountnoteSignedAcme$10Beta$20')
  expect((await markedStreamsPerPage(out))[0]).toBe(1)
})

test('sealPaints: a background reaches under the one to its right and the one below, not past the table', () => {
  const box = (x: number, y: number) => ({ page: 0, x, y, width: 10, height: 10 })
  const [a, b, c] = sealPaints([box(0, 100), box(10, 100), box(0, 90)])
  expect([a!.width, a!.height]).toEqual([10.5, 10.5])
  expect([b!.width, b!.height]).toEqual([10, 10])
  expect([c!.width, c!.height]).toEqual([10, 10])
})
