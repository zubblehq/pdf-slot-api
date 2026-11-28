import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFPage,
  PDFRef,
  type PDFFont,
  PDFStream,
  PDFString,
  degrees,
  rgb,
} from '@cantoo/pdf-lib'
// fontkit@2.0.4's ESM build has no default export; its named exports
// (`create`, notably) satisfy @cantoo/pdf-lib's structural `Fontkit`
// interface directly via a namespace import. Never `@pdf-lib/fontkit`:
// that package crashes inside `TTFSubset.encode` on save when subsetting
// (see test/metrics-characterization.test.ts).
import * as fontkit from 'fontkit'
import type { EditorDocument, Slot } from '../document/types'
import type { FontBytes, FontId } from '../fonts/registry'
import { normalizeRotation, toUnrotatedPoint } from '../geometry/rotation'
import { SPACED_TEXT_FEATURES, createFontMetrics } from '../layout/metrics'
import { layoutText, slotLayout, type PositionedLine } from '../layout/wrap'
import { inlineBoxes, restoreOriginalContents, type InlineBox } from './inline'

/** Fixed so identical input yields identical bytes. */
const EPOCH = new Date(0)

/**
 * Key set on the dictionary of every content stream this tool adds to a
 * page, so a later `renderPdfIncremental` can tell its own text apart from
 * the document's original content and replace exactly that. Private keys
 * in a stream dictionary are legal PDF (ISO 32000-1 §7.3.7 says readers
 * ignore entries they don't recognise) and every viewer ignores this one.
 */
export const SLOT_STREAM_MARKER = 'PdfSlotText'

/**
 * Info-dictionary key carrying the id (content hash) of the *source* PDF an
 * export was made from. A downloaded copy has different bytes from its
 * source, so re-uploading it would not match by content; this is what
 * still lets it find its saved layout. Private Info keys are legal (ISO
 * 32000-1 §14.3.3) and ignored by viewers.
 */
export const SOURCE_STAMP_KEY = 'PdfSlotSource'

/** The source id an export was stamped with, or null for any other PDF. */
export async function readSourceStamp(bytes: Uint8Array): Promise<string | null> {
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false })
  const info = pdf.context.lookup(pdf.context.trailerInfo.Info)
  if (!(info instanceof PDFDict)) return null
  const value = info.lookup(PDFName.of(SOURCE_STAMP_KEY))
  if (value instanceof PDFHexString || value instanceof PDFString) return value.decodeText()
  return null
}

/**
 * From scratch: the original document plus every slot, written out as a
 * whole new file. This is the render whose bytes the preview is proven
 * against (see test/invariant.test.ts).
 *
 * Idempotent on its own output: any slot text an earlier render left in
 * the source is stripped first, so rendering from a downloaded copy draws
 * the current slots once, not on top of the old fill. On a source that
 * has no marked streams (every PDF not made by this tool) the strip finds
 * nothing and the output is unchanged.
 */
export async function renderPdf(
  doc: EditorDocument, slots: Slot[], fonts: FontBytes,
  options: RenderOptions = {},
): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(doc.source)
  // A whole-file rewrite has no history to keep: drop the stripped streams
  // from the context too, or save() would still write them as orphans.
  // Unlinked from every page first and only then deleted: copies of a
  // page (a table that continued) share its streams, and a stream deleted
  // while a later page still lists it would no longer be recognised there.
  const stripped = new Set<PDFRef>()
  for (const page of pdf.getPages()) {
    for (const ref of stripSlotStreams(pdf, page)) stripped.add(ref)
  }
  for (const ref of stripped) pdf.context.delete(ref)
  if (options.pageOrder) arrangePages(pdf, options.pageOrder)
  await drawSlots(pdf, slots, fonts)
  stampSource(pdf, doc.id)
  return finish(pdf, (p) => p.save({ useObjectStreams: false }))
}

export type RenderOptions = {
  /**
   * The source page each output page prints from, in order (`PagePlan`'s
   * `pageOrder`): how a table that continues gets the copies of its page.
   * Each source page must appear at least once and in order; a page listed
   * more than once is copied. Slots' `page` then counts output pages.
   * Absent: every page once, as it is.
   */
  pageOrder?: readonly number[]
}

/**
 * The source PDF with its pages arranged as `pageOrder` says: the bytes a
 * render with that order draws on. For a consumer that paints onto the
 * pages itself before handing them to `renderPdf` (the editor's
 * backgrounds), so its boxes land on the copies too.
 */
export async function arrangePdfPages(source: Uint8Array, pageOrder: readonly number[]): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(source)
  arrangePages(pdf, pageOrder)
  return finish(pdf, (p) => p.save({ useObjectStreams: false }))
}

/**
 * A second page drawing exactly what `page` draws, sharing its content and
 * resources rather than duplicating them: a scanned form copied five
 * times must not carry its scan five times. The copy gets a list of
 * content streams of its own, so text drawn on it lands on it alone, and
 * its links but not its form fields (see below).
 */
function copyPage(pdf: PDFDocument, page: PDFPage): PDFPage {
  const node = page.node.clone()
  // What the page inherits from the page tree (its size, crop, turn and
  // resources) is set on the copy itself: it is filed under the root, not
  // under the node the page inherits from.
  for (const key of ['MediaBox', 'CropBox', 'Rotate', 'Resources'] as const) {
    const value = page.node.getInheritableAttribute(PDFName.of(key))
    if (value !== undefined && !node.get(PDFName.of(key))) node.set(PDFName.of(key), value)
  }
  const contents = page.node.Contents()
  if (contents instanceof PDFArray) node.set(PDFName.of('Contents'), contents.clone())
  node.delete(PDFName.of('Annots'))
  const ref = pdf.context.register(node)
  // Links come along, each a copy pointing at its new page. Form fields do
  // not: a field has one value, and a widget on two pages would be a second
  // field the form does not know about.
  const annots = page.node.Annots()
  if (annots) {
    const links = pdf.context.obj([])
    for (let i = 0; i < annots.size(); i++) {
      const annot = pdf.context.lookup(annots.get(i))
      if (!(annot instanceof PDFDict) || annot.get(PDFName.of('Subtype')) !== PDFName.of('Link')) continue
      const link = annot.clone(pdf.context)
      link.set(PDFName.of('P'), ref)
      links.push(pdf.context.register(link))
    }
    if (links.size() > 0) node.set(PDFName.of('Annots'), links)
  }
  return PDFPage.of(node, ref, pdf)
}

/** Copies pages in place so the document reads as `pageOrder`. */
function arrangePages(pdf: PDFDocument, pageOrder: readonly number[]): void {
  const count = pdf.getPageCount()
  let expected = 0
  for (const page of pageOrder) {
    if (!Number.isInteger(page) || page < 0 || page >= count) {
      throw new Error(`Page order names page ${page + 1}, which the PDF does not have.`)
    }
    if (page === expected) expected++
    else if (page !== expected - 1) throw new Error('Page order must list every page once, in order, with copies straight after their page.')
  }
  if (expected !== count) throw new Error('Page order must list every page of the PDF.')
  if (pageOrder.length === count) return

  const originals = pdf.getPages()
  for (let at = 0; at < pageOrder.length; at++) {
    const page = pageOrder[at]!
    if (at > 0 && pageOrder[at - 1] === page) pdf.insertPage(at, copyPage(pdf, originals[page]!))
  }
}

/**
 * On top of a file this tool already produced (or the untouched source):
 * strips the text this tool drew before, draws the current slots, and
 * appends only that as an incremental update -- `previous` comes back as
 * an exact byte prefix of the result, the way "Save" (not "Export") works
 * in every PDF editor. Far cheaper than re-writing a large scan on every
 * download, and the original bytes are never rewritten.
 *
 * Equivalent to `renderPdf(source, slots)` in what is drawn (see
 * test/incremental.test.ts), not in bytes: superseded streams and font
 * subsets stay in the file as dead history, as with any incremental
 * update. Fonts are re-embedded (subset) per increment rather than
 * reusing an earlier embed, because a subset only carries the glyphs the
 * earlier text used.
 */
export async function renderPdfIncremental(
  previous: Uint8Array, slots: Slot[], fonts: FontBytes,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.load(previous, { forIncrementalUpdate: true })
  for (const page of pdf.getPages()) stripSlotStreams(pdf, page)
  await drawSlots(pdf, slots, fonts)
  return finish(pdf, (p) => p.save())
}

/**
 * Removes this tool's earlier content streams from a page's Contents.
 * Returns the refs it unlinked; the stream objects themselves stay in the
 * context (an incremental update keeps them as history).
 */
function stripSlotStreams(pdf: PDFDocument, page: PDFPage): PDFRef[] {
  // A page whose own text an earlier render wrote values into gets its
  // original content back first (see render/inline.ts).
  const removed: PDFRef[] = restoreOriginalContents(pdf, page)
  const contents = page.node.normalizedEntries().Contents
  if (!contents) return removed
  for (let i = contents.size() - 1; i >= 0; i--) {
    const entry = contents.get(i)
    const obj = pdf.context.lookup(entry)
    if (obj instanceof PDFStream && obj.dict.has(PDFName.of(SLOT_STREAM_MARKER))) {
      contents.remove(i)
      if (entry instanceof PDFRef) removed.push(entry)
    }
  }
  return removed
}

/** Marks the content stream most recently added to `page` as this tool's. */
function markLatestSlotStream(pdf: PDFDocument, page: PDFPage): void {
  const contents = page.node.normalizedEntries().Contents
  if (!contents || contents.size() === 0) return
  const obj = pdf.context.lookup(contents.get(contents.size() - 1))
  if (obj instanceof PDFStream) obj.dict.set(PDFName.of(SLOT_STREAM_MARKER), PDFBool.True)
}

function stampSource(pdf: PDFDocument, sourceId: string): void {
  // setCreationDate (in finish) would create the Info dict if missing; do it
  // here so the stamp lands in the same dict.
  pdf.setCreationDate(EPOCH)
  const info = pdf.context.lookup(pdf.context.trailerInfo.Info)
  if (info instanceof PDFDict) info.set(PDFName.of(SOURCE_STAMP_KEY), PDFHexString.fromText(sourceId))
}

async function finish(pdf: PDFDocument, save: (p: PDFDocument) => Promise<Uint8Array>): Promise<Uint8Array> {
  // Pin every source of nondeterminism so repeated renders are byte-identical.
  // No explicit `/ID` fix is needed alongside these: @cantoo/pdf-lib's
  // generateRandomFileId() (core/security/PDFSecurity.js) is only reachable
  // from convertToPDFA() and PDFSecurity's own encryption setup, neither of
  // which this function calls, so plain save() never stamps a random /ID.
  pdf.setCreationDate(EPOCH)
  pdf.setModificationDate(EPOCH)
  return save(pdf)
}

async function drawSlots(pdf: PDFDocument, slots: Slot[], fonts: FontBytes): Promise<void> {
  pdf.registerFontkit(fontkit)

  const pages = pdf.getPages()
  // Pages this call drew on: each gets exactly one new content stream
  // (pdf-lib creates it on the page's first drawText and reuses it after),
  // which is marked once all drawing is done.
  const touched = new Set<PDFPage>()
  // Keyed by face *and* whether the text is spaced: spaced text is shaped
  // without ligatures (SPACED_TEXT_FEATURES), and pdf-lib fixes a font's
  // shaping features when it embeds it, so a face used both ways is
  // embedded twice. A document with no spacing embeds exactly as before.
  const embedded = new Map<string, Awaited<ReturnType<typeof pdf.embedFont>>>()
  // Scoped to this render call only: createFontMetrics() re-parses the TTF
  // (~150-250 KB per face), so without this a document with many slots on
  // one font would pay that cost once per slot instead of once per font. No
  // cache lives longer than a single renderPdf() call -- a module-level or
  // cross-call cache would need invalidation nobody has asked for.
  const metrics = new Map<FontId, ReturnType<typeof createFontMetrics>>()

  // Every box's font and lines first: the ones that can be written into
  // their page's own text are (render/inline.ts), the rest drawn as before.
  type Prepared = { slot: Slot; page: PDFPage; font: PDFFont; lines: PositionedLine[]; metrics: ReturnType<typeof createFontMetrics> }
  const prepared: Prepared[] = []
  for (const slot of slots) {
    if (slot.text === '') continue
    const page = pages[slot.page]
    if (!page) continue

    const spacing = slot.letterSpacing ?? 0
    const fontKey = spacing === 0 ? slot.fontId : `${slot.fontId}:spaced`
    let font = embedded.get(fontKey)
    if (!font) {
      // A copy of the features: fontkit writes its defaults into the object.
      font = await pdf.embedFont(
        fonts[slot.fontId],
        spacing === 0 ? { subset: true } : { subset: true, features: { ...SPACED_TEXT_FEATURES } },
      )
      embedded.set(fontKey, font)
    }

    let slotMetrics = metrics.get(slot.fontId)
    if (!slotMetrics) {
      slotMetrics = createFontMetrics(fonts[slot.fontId])
      metrics.set(slot.fontId, slotMetrics)
    }

    const lines = layoutText(slotLayout(slot, slot.text, slotMetrics), slotMetrics)
    prepared.push({ slot, page, font, lines, metrics: slotMetrics })
  }

  // Written into the page's text where they can be (render/inline.ts);
  // what cannot stays on the layer drawn below. A table's cells go in together (see render/inline.ts), keyed by table
  // and page: the copies of a page each carry their own.
  const inline = new Set<Slot>()
  const byPage = new Map<PDFPage, { boxes: InlineBox[]; tables: Map<string, InlineBox[]> }>()
  for (const p of prepared) {
    const entry = byPage.get(p.page) ?? { boxes: [], tables: new Map<string, InlineBox[]>() }
    byPage.set(p.page, entry)
    const spacing = p.slot.letterSpacing ?? 0
    const box: InlineBox = {
      slot: p.slot,
      lines: p.lines.filter((l) => l.text !== ''),
      font: p.font,
      measure: (t) => p.metrics.widthOfText(t, p.slot.size, spacing),
    }
    const hash = p.slot.id.indexOf('#')
    if (hash < 0) entry.boxes.push(box)
    else {
      const tableId = p.slot.id.slice(0, hash)
      entry.tables.set(tableId, [...(entry.tables.get(tableId) ?? []), box])
    }
  }
  for (const [page, { boxes, tables }] of byPage) {
    for (const box of inlineBoxes(pdf, page, boxes, [...tables.values()])) inline.add(box.slot)
  }

  for (const { slot, page, font, lines } of prepared) {
    if (inline.has(slot)) continue
    const spacing = slot.letterSpacing ?? 0

    // Slots (and so `lines`) are in the page's *displayed* space; the
    // content stream is in its unrotated user space. Map each baseline
    // origin across and turn the text by the same angle, so it reads
    // upright once a viewer applies `/Rotate` -- see geometry/rotation.ts.
    const rotation = normalizeRotation(page.getRotation().angle)
    const unrotatedSize = page.getSize()
    for (const line of lines) {
      if (line.text === '') continue
      const origin = toUnrotatedPoint({ x: line.x, y: line.baselineY }, unrotatedSize, rotation)
      page.drawText(line.text, {
        x: origin.x,
        y: origin.y,
        rotate: degrees(rotation),
        size: slot.size,
        font,
        color: rgb(slot.color.r, slot.color.g, slot.color.b),
        // `Tc`, inside the `q ... Q` pdf-lib wraps each line in, so it
        // never leaks onto the next slot -- which is why an unspaced slot
        // need not reset it, and is given no operator at all: its content
        // stream stays byte-for-byte what it was before spacing existed.
        ...(spacing === 0 ? {} : { characterSpacing: spacing }),
      })
      touched.add(page)
    }
  }

  for (const page of touched) markLatestSlotStream(pdf, page)
}
