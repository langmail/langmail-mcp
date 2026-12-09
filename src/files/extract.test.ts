// The text extraction read_file uses. node:test and node:assert, so
// `bun run test:node` runs it under Node too (scripts/test-node.ts): the
// libraries have to work in the npm package, not only under Bun.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { zipSync } from 'fflate'

import { minimalPdf } from '../test-support/pdf.ts'
import {
  boundedZip,
  decodeText,
  docxText,
  looksLikeText,
  odsSheets,
  pdfPages,
  TooLargeError,
  xlsxSheets,
} from './extract.ts'

const TOTAL_RE = /Total due: EUR 1,274\.30/u
const NO_CONTENT_RE = /no content\.xml/u

// From the repository root, where both `bun test` and test-node.ts run: the
// Node bundle lives elsewhere, so import.meta.url would not find the files.
const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(path.resolve('src/files/fixtures', name)))

const ods = (content: string): Uint8Array =>
  zipSync({
    'content.xml': new TextEncoder().encode(
      `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet>${content}</office:spreadsheet></office:body></office:document-content>`
    ),
    mimetype: new TextEncoder().encode('application/vnd.oasis.opendocument.spreadsheet'),
  })

describe('extract', () => {
  test('a PDF comes back a page at a time', async () => {
    const pages = await pdfPages(minimalPdf(['Lease 2024', 'Notice period: three months.']))
    assert.deepEqual(pages, ['Lease 2024\nNotice period: three months.'])
    const invoice = await pdfPages(fixture('invoice.pdf'))
    assert.equal(invoice.length, 2)
    assert.match(invoice[1] ?? '', TOTAL_RE)
  })

  test('a Word document comes back a paragraph per line', async () => {
    assert.equal(
      await docxText(fixture('lease.docx')),
      'Lease contract\nThe rent is EUR 950 per month.\nNotice period: three months.'
    )
  })

  test('an Excel workbook comes back as CSV per sheet', async () => {
    assert.deepEqual(await xlsxSheets(fixture('budget.xlsx')), [
      '# Sheet: Expenses\nItem,Amount\n"Rent, flat",950\nPower,72.5',
      '# Sheet: Income\nSource,Amount\nSalary,4200',
    ])
  })

  test('an OpenDocument spreadsheet comes back as CSV per sheet, padding dropped', () => {
    const sheets = odsSheets(
      ods(
        '<table:table table:name="Costs">' +
          '<table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Amount</text:p></table:table-cell></table:table-row>' +
          '<table:table-row><table:table-cell><text:p>Rent, flat</text:p></table:table-cell><table:table-cell office:value="950"><text:p>950</text:p></table:table-cell><table:table-cell table:number-columns-repeated="16000"/></table:table-row>' +
          '<table:table-row table:number-rows-repeated="2"><table:table-cell><text:p>Same</text:p></table:table-cell></table:table-row>' +
          '<table:table-row table:number-rows-repeated="1048000"><table:table-cell table:number-columns-repeated="1024"/></table:table-row>' +
          '</table:table>' +
          '<table:table table:name="Empty"/>'
      )
    )
    assert.deepEqual(sheets, ['# Sheet: Costs\nItem,Amount\n"Rent, flat",950\nSame\nSame', '# Sheet: Empty'])
  })

  test('empty rows between rows with values are kept', () => {
    const sheets = odsSheets(
      ods(
        '<table:table table:name="Gaps">' +
          '<table:table-row><table:table-cell><text:p>a</text:p></table:table-cell></table:table-row>' +
          '<table:table-row table:number-rows-repeated="2"><table:table-cell/></table:table-row>' +
          '<table:table-row><table:table-cell/><table:table-cell><text:p>b</text:p></table:table-cell></table:table-row>' +
          '</table:table>'
      )
    )
    assert.deepEqual(sheets, ['# Sheet: Gaps\na\n\n\n,b'])
  })

  test('the cell cap counts every sheet of a workbook together', async () => {
    // 1,000 sheets with two far-apart cells each: under the cap one by one.
    const sheet = new TextEncoder().encode('<worksheet><c r="A1"/><c r="T101"/></worksheet>')
    const many = zipSync(
      Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`xl/worksheets/sheet${i}.xml`, sheet]))
    )
    await assert.rejects(xlsxSheets(many), TooLargeError)
    const cell =
      '<table:table-row><table:table-cell table:number-columns-repeated="1999"><text:p>x</text:p></table:table-cell></table:table-row>'
    const tables = Array.from({ length: 1001 }, (_, i) => `<table:table table:name="S${i}">${cell}</table:table>`).join(
      ''
    )
    assert.throws(() => odsSheets(ods(tables)), TooLargeError)
  })

  test('an OpenDocument workbook whose text passes the cap is refused', () => {
    const long = 'x'.repeat(100_000)
    const row = `<table:table-row table:number-rows-repeated="201"><table:table-cell><text:p>${long}</text:p></table:table-cell></table:table-row>`
    assert.throws(() => odsSheets(ods(`<table:table table:name="Big">${row}</table:table>`)), TooLargeError)
  })

  test('an OpenDocument file without content.xml is refused', () => {
    assert.throws(() => odsSheets(zipSync({ 'other.xml': new Uint8Array(1) })), NO_CONTENT_RE)
  })

  test('a zip that inflates past the limit is refused', () => {
    const bomb = zipSync({ 'big.xml': new Uint8Array(2 * 1024 * 1024) })
    assert.throws(() => boundedZip(bomb, 1024 * 1024), TooLargeError)
    assert.throws(() => odsSheets(zipSync({ 'content.xml': new Uint8Array(2048) }), 1024), TooLargeError)
  })

  test('text is decoded as UTF-8, UTF-16 or Windows-1252', () => {
    assert.equal(decodeText(new TextEncoder().encode('Grüße')), 'Grüße')
    assert.equal(decodeText(new Uint8Array([0xff, 0xfe, 0x48, 0, 0x69, 0])), 'Hi')
    assert.equal(decodeText(new Uint8Array([0x47, 0x72, 0xfc, 0xdf, 0x65])), 'Grüße')
  })

  test('looksLikeText tells text from binary', () => {
    assert.equal(looksLikeText(new TextEncoder().encode('plain text')), true)
    assert.equal(looksLikeText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0])), false)
  })
})
