import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

import { UnsafeDocumentError } from "../errors.ts";

/**
 * ZIP reader/writer for OOXML packages (xlsx). Untrusted input is checked for
 * zip bombs (entry count, declared and actual inflated size, compression ratio),
 * path traversal, encryption, duplicates and CRC mismatches before any entry
 * is used. The writer copies untouched entries' compressed bytes verbatim and
 * keeps timestamps, so identical input + identical edits ⇒ identical output.
 */
export interface ZipLimits {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxRatio?: number;
  maxArchiveBytes?: number;
}

export const DEFAULT_ZIP_LIMITS: Required<ZipLimits> = {
  maxEntries: 5000,
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxRatio: 200,
  maxArchiveBytes: 50 * 1024 * 1024,
};

export interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  dataOffset: number;
  versionMadeBy: number;
  versionNeeded: number;
  modTime: number;
  modDate: number;
  internalAttrs: number;
  externalAttrs: number;
  extra: Uint8Array;
  comment: Uint8Array;
}

export interface ZipArchive {
  bytes: Uint8Array;
  entries: ZipEntry[];
  byName: Map<string, ZipEntry>;
}

function view(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function safeName(name: string): boolean {
  if (!name || name.length > 512) return false;
  if (name.includes("\\") || name.includes("\u0000") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) return false;
  return !name.split("/").some((part) => part === ".." || part === ".");
}

export function readZip(bytes: Uint8Array, limits: ZipLimits = {}): ZipArchive {
  const lim = { ...DEFAULT_ZIP_LIMITS, ...limits };
  if (bytes.byteLength > lim.maxArchiveBytes) throw new UnsafeDocumentError("archive_too_large");
  if (bytes.byteLength < 22) throw new UnsafeDocumentError("not_a_zip");
  const dv = view(bytes);
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 65535); i -= 1) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new UnsafeDocumentError("not_a_zip");
  const disk = dv.getUint16(eocd + 4, true);
  const cdDisk = dv.getUint16(eocd + 6, true);
  const total = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (disk !== 0 || cdDisk !== 0) throw new UnsafeDocumentError("zip_multi_disk");
  if (total === 0xffff || cdOffset === 0xffffffff) throw new UnsafeDocumentError("zip64_unsupported");
  if (total > lim.maxEntries) throw new UnsafeDocumentError("zip_too_many_entries");
  if (cdOffset + cdSize > eocd) throw new UnsafeDocumentError("zip_corrupt");

  const entries: ZipEntry[] = [];
  const byName = new Map<string, ZipEntry>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let p = cdOffset;
  let declaredTotal = 0;
  for (let n = 0; n < total; n += 1) {
    if (p + 46 > bytes.byteLength || dv.getUint32(p, true) !== 0x02014b50) throw new UnsafeDocumentError("zip_corrupt");
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const compressedSize = dv.getUint32(p + 20, true);
    const uncompressedSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localHeaderOffset = dv.getUint32(p + 42, true);
    let name: string;
    try {
      name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    } catch {
      throw new UnsafeDocumentError("zip_bad_name");
    }
    if (!safeName(name)) throw new UnsafeDocumentError("zip_path_traversal");
    if (flags & 0x1) throw new UnsafeDocumentError("zip_encrypted");
    if (method !== 0 && method !== 8) throw new UnsafeDocumentError("zip_unsupported_method");
    if (byName.has(name)) throw new UnsafeDocumentError("zip_duplicate_entry");
    if (uncompressedSize > lim.maxEntryBytes) throw new UnsafeDocumentError("zip_entry_too_large");
    if (compressedSize > 0 && uncompressedSize / compressedSize > lim.maxRatio) throw new UnsafeDocumentError("zip_ratio_exceeded");
    if (compressedSize === 0 && uncompressedSize > 0) throw new UnsafeDocumentError("zip_ratio_exceeded");
    declaredTotal += uncompressedSize;
    if (declaredTotal > lim.maxTotalBytes) throw new UnsafeDocumentError("zip_total_too_large");
    if (localHeaderOffset + 30 > bytes.byteLength || dv.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new UnsafeDocumentError("zip_corrupt");
    }
    const localNameLen = dv.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = dv.getUint16(localHeaderOffset + 28, true);
    const dataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataOffset + compressedSize > bytes.byteLength) throw new UnsafeDocumentError("zip_corrupt");
    const entry: ZipEntry = {
      name,
      method,
      flags,
      crc32: dv.getUint32(p + 16, true),
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      dataOffset,
      versionMadeBy: dv.getUint16(p + 4, true),
      versionNeeded: dv.getUint16(p + 6, true),
      modTime: dv.getUint16(p + 12, true),
      modDate: dv.getUint16(p + 14, true),
      internalAttrs: dv.getUint16(p + 36, true),
      externalAttrs: dv.getUint32(p + 38, true),
      extra: bytes.slice(p + 46 + nameLen, p + 46 + nameLen + extraLen),
      comment: bytes.slice(p + 46 + nameLen + extraLen, p + 46 + nameLen + extraLen + commentLen),
    };
    entries.push(entry);
    byName.set(name, entry);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { bytes, entries, byName };
}

export function readEntry(archive: ZipArchive, name: string): Uint8Array | null {
  const entry = archive.byName.get(name);
  if (!entry) return null;
  const raw = archive.bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  let data: Uint8Array;
  if (entry.method === 0) {
    data = raw.slice();
  } else {
    try {
      // The declared size is a ceiling: a lying header cannot inflate past it.
      data = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    } catch {
      throw new UnsafeDocumentError("zip_inflate_failed");
    }
  }
  if (data.byteLength !== entry.uncompressedSize) throw new UnsafeDocumentError("zip_size_mismatch");
  if ((crc32(data) >>> 0) !== entry.crc32) throw new UnsafeDocumentError("zip_crc_mismatch");
  return data;
}

export function readEntryText(archive: ZipArchive, name: string): string | null {
  const data = readEntry(archive, name);
  return data ? new TextDecoder("utf-8").decode(data) : null;
}

/**
 * Rebuilds the archive with `replacements` (name → new bytes). Untouched
 * entries keep their exact compressed bytes, method, flags (minus the data
 * descriptor bit), timestamps and attributes.
 */
export function rewriteZip(archive: ZipArchive, replacements: ReadonlyMap<string, Uint8Array>): Uint8Array {
  for (const name of replacements.keys()) {
    if (!archive.byName.has(name)) throw new Error(`rewriteZip: unknown entry ${name}`);
  }
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const encoder = new TextEncoder();
  for (const entry of archive.entries) {
    const replacement = replacements.get(entry.name);
    let data: Uint8Array;
    let method = entry.method;
    let crc = entry.crc32;
    let uncompressed = entry.uncompressedSize;
    if (replacement) {
      data = deflateRawSync(replacement, { level: 6 });
      method = 8;
      crc = crc32(replacement) >>> 0;
      uncompressed = replacement.byteLength;
    } else {
      data = archive.bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
    }
    const nameBytes = encoder.encode(entry.name);
    const flags = (entry.flags & ~0x0008) | (/[^\x00-\x7f]/.test(entry.name) ? 0x0800 : 0);
    const local = new Uint8Array(30 + nameBytes.byteLength);
    const lv = view(local);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, entry.versionNeeded, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, entry.modTime, true);
    lv.setUint16(12, entry.modDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.byteLength, true);
    lv.setUint32(22, uncompressed, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.byteLength + entry.extra.byteLength + entry.comment.byteLength);
    const cv = view(cd);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, entry.versionMadeBy, true);
    cv.setUint16(6, entry.versionNeeded, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, entry.modTime, true);
    cv.setUint16(14, entry.modDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.byteLength, true);
    cv.setUint32(24, uncompressed, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, entry.extra.byteLength, true);
    cv.setUint16(32, entry.comment.byteLength, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, entry.internalAttrs, true);
    cv.setUint32(38, entry.externalAttrs, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cd.set(entry.extra, 46 + nameBytes.byteLength);
    cd.set(entry.comment, 46 + nameBytes.byteLength + entry.extra.byteLength);

    chunks.push(local, data);
    central.push(cd);
    offset += local.byteLength + data.byteLength;
  }
  const cdStart = offset;
  const cdSize = central.reduce((n, c) => n + c.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = view(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, archive.entries.length, true);
  ev.setUint16(10, archive.entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);
  const total = offset + cdSize + 22;
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of [...chunks, ...central, eocd]) {
    out.set(part, p);
    p += part.byteLength;
  }
  return out;
}

/** Test helper / fixture builder: a fresh archive from name → bytes (deflated). */
export function buildZip(files: ReadonlyArray<[string, Uint8Array | string]>): Uint8Array {
  const encoder = new TextEncoder();
  const entries: ZipEntry[] = [];
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const raw = typeof content === "string" ? encoder.encode(content) : content;
    const data = deflateRawSync(raw);
    const nameBytes = encoder.encode(name);
    const local = new Uint8Array(30 + nameBytes.byteLength);
    const lv = view(local);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(14, crc32(raw) >>> 0, true);
    lv.setUint32(18, data.byteLength, true);
    lv.setUint32(22, raw.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    local.set(nameBytes, 30);
    entries.push({
      name,
      method: 8,
      flags: 0,
      crc32: crc32(raw) >>> 0,
      compressedSize: data.byteLength,
      uncompressedSize: raw.byteLength,
      localHeaderOffset: offset,
      dataOffset: offset + local.byteLength,
      versionMadeBy: 20,
      versionNeeded: 20,
      modTime: 0,
      modDate: 0x21,
      internalAttrs: 0,
      externalAttrs: 0,
      extra: new Uint8Array(),
      comment: new Uint8Array(),
    });
    parts.push(local, data);
    offset += local.byteLength + data.byteLength;
  }
  const joined = new Uint8Array(offset);
  let p = 0;
  for (const part of parts) {
    joined.set(part, p);
    p += part.byteLength;
  }
  return rewriteZip({ bytes: joined, entries, byName: new Map(entries.map((e) => [e.name, e])) }, new Map());
}
