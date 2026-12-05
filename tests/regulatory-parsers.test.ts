import assert from "node:assert/strict";
import test from "node:test";

import { xlsxAdapter } from "../src/regulatory/documents/formats.ts";
import { UnsafeDocumentError } from "../src/regulatory/errors.ts";
import { parseXml, textContent } from "../src/regulatory/parsers/xml.ts";
import { buildZip, readEntry, readZip, rewriteZip } from "../src/regulatory/parsers/zip.ts";
import { buildXlsx } from "./support/xlsx-builder.ts";

const unsafe = (reason: string) => (error: unknown) => error instanceof UnsafeDocumentError && error.reason === reason;

/** Finds the first ZIP record with `signature` and returns its offset. */
function recordOffset(bytes: Uint8Array, signature: number): number {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i + 4 <= bytes.byteLength; i++) if (dv.getUint32(i, true) === signature) return i;
  throw new Error("record not found");
}
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;

test("XML: DOCTYPE and entity declarations are refused (no external entity can ever be resolved)", () => {
  const xxe = '<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]><r>&x;</r>';
  assert.throws(() => parseXml(xxe), unsafe("xml_doctype_forbidden"));
  const billionLaughs = '<?xml version="1.0"?><!DOCTYPE l [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;&a;">]><l>&b;</l>';
  assert.throws(() => parseXml(billionLaughs), unsafe("xml_doctype_forbidden"));
  assert.throws(() => parseXml("<r>&undefined;</r>"), unsafe("xml_unknown_entity"), "only the five predefined entities and character references");
  assert.equal(textContent(parseXml("<r>&lt;&amp;&#x41;&#12354;</r>")), "<&Aあ", "predefined entities and character references still decode");
  assert.throws(() => parseXml(`<r>${"<i/>".repeat(50)}</r>`, { maxNodes: 10 }), unsafe("xml_too_many_nodes"));
  assert.throws(() => parseXml(`${"<d>".repeat(40)}${"</d>".repeat(40)}`, { maxDepth: 16 }));
});

test("xlsx: an XXE payload inside a package part is refused when the document is opened", () => {
  const bytes = buildXlsx([{ name: "基本情報入力シート", cells: { A1: "x" } }]);
  const archive = readZip(bytes);
  const poisoned = rewriteZip(
    archive,
    new Map([["xl/workbook.xml", new TextEncoder().encode('<?xml version="1.0"?><!DOCTYPE w [<!ENTITY x SYSTEM "http://169.254.169.254/">]><workbook>&x;</workbook>')]]),
  );
  assert.throws(() => xlsxAdapter.open(poisoned), unsafe("xml_doctype_forbidden"));
});

test("ZIP bomb: an extreme compression ratio is refused before inflating", () => {
  const bomb = buildZip([["xl/worksheets/sheet1.xml", "0".repeat(4 * 1024 * 1024)]]);
  assert.ok(bomb.byteLength < 64 * 1024, `4 MiB of zeros compresses to ${bomb.byteLength} bytes`);
  assert.throws(() => readZip(bomb), unsafe("zip_ratio_exceeded"));
});

test("ZIP: a declared size smaller than the real content cannot inflate past the declaration", () => {
  const zip = buildZip([["a.xml", `<a>${"x".repeat(2000)}</a>`]]);
  const lying = zip.slice();
  const dv = new DataView(lying.buffer);
  const central = recordOffset(lying, CENTRAL);
  const local = recordOffset(lying, LOCAL);
  const compressed = dv.getUint32(central + 20, true);
  dv.setUint32(central + 24, compressed, true); // claims ratio 1:1
  dv.setUint32(local + 22, compressed, true);
  const archive = readZip(lying);
  assert.throws(() => readEntry(archive, "a.xml"), (e: unknown) => e instanceof UnsafeDocumentError && /zip_inflate_failed|zip_size_mismatch/.test(e.reason));
});

test("ZIP: path traversal, too many entries, encryption and duplicates are refused", () => {
  assert.throws(() => readZip(buildZip([["../../evil.xml", "<x/>"]])), unsafe("zip_path_traversal"));
  assert.throws(() => readZip(buildZip([["/abs.xml", "<x/>"]])), unsafe("zip_path_traversal"));
  const six = buildZip(Array.from({ length: 6 }, (_, i) => [`p${i}.xml`, "<x/>"] as [string, string]));
  assert.throws(() => readZip(six, { maxEntries: 5 }), unsafe("zip_too_many_entries"));
  const encrypted = buildZip([["a.xml", "<a/>"]]).slice();
  const dv = new DataView(encrypted.buffer);
  dv.setUint16(recordOffset(encrypted, CENTRAL) + 8, 0x1, true);
  assert.throws(() => readZip(encrypted), unsafe("zip_encrypted"));
  assert.throws(() => readZip(buildZip([["a.xml", "<a/>"], ["a.xml", "<b/>"]])), unsafe("zip_duplicate_entry"));
  assert.throws(() => readZip(new Uint8Array(1024)), unsafe("not_a_zip"));
});
