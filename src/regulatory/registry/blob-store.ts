import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

import { RegulatoryConflictError, RegulatoryNotFoundError } from "../errors.ts";
import { sha256Hex } from "../util/text.ts";

/**
 * Content-addressed, write-once storage for official originals and document
 * versions. A blob's path is derived from its SHA-256, existing blobs are never
 * overwritten, and every read re-verifies the hash (tamper evidence).
 */
export interface BlobStore {
  put(bytes: Uint8Array): Promise<{ hash: string; path: string; created: boolean }>;
  get(path: string): Promise<Uint8Array>;
  has(path: string): Promise<boolean>;
}

export function blobPathFor(hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("invalid sha256");
  return `sha256/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`;
}

export function hashFromPath(path: string): string {
  const m = /^sha256\/[0-9a-f]{2}\/[0-9a-f]{2}\/([0-9a-f]{64})$/.exec(path);
  if (!m) throw new RegulatoryNotFoundError("blob path is not valid");
  return m[1]!;
}

export class InMemoryBlobStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();

  async put(bytes: Uint8Array) {
    const hash = sha256Hex(bytes);
    const path = blobPathFor(hash);
    const created = !this.blobs.has(path);
    if (created) this.blobs.set(path, bytes.slice());
    return { hash, path, created };
  }

  async get(path: string) {
    const expected = hashFromPath(path);
    const bytes = this.blobs.get(path);
    if (!bytes) throw new RegulatoryNotFoundError("blob not found");
    if (sha256Hex(bytes) !== expected) throw new RegulatoryConflictError("document_hash_mismatch", "stored blob does not match its hash");
    return bytes.slice();
  }

  async has(path: string) {
    return this.blobs.has(path);
  }

  /** Test hook: simulate storage corruption. */
  corruptForTest(path: string) {
    const bytes = this.blobs.get(path);
    if (bytes && bytes.length) bytes[0] = bytes[0]! ^ 0xff;
  }
}

export class FileSystemBlobStore implements BlobStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private file(path: string): string {
    hashFromPath(path);
    const full = resolve(join(this.root, path));
    if (!full.startsWith(this.root + sep)) throw new RegulatoryNotFoundError("blob path escapes store");
    return full;
  }

  async put(bytes: Uint8Array) {
    const hash = sha256Hex(bytes);
    const path = blobPathFor(hash);
    const full = this.file(path);
    if (await this.has(path)) {
      const existing = await readFile(full);
      if (sha256Hex(existing) !== hash) throw new RegulatoryConflictError("document_hash_mismatch", "existing blob is corrupt");
      return { hash, path, created: false };
    }
    await mkdir(dirname(full), { recursive: true });
    const tmp = `${full}.tmp-${crypto.randomUUID()}`;
    await writeFile(tmp, bytes, { flag: "wx", mode: 0o444 });
    await rename(tmp, full);
    await chmod(full, 0o444);
    return { hash, path, created: true };
  }

  async get(path: string) {
    const full = this.file(path);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(full));
    } catch {
      throw new RegulatoryNotFoundError("blob not found");
    }
    if (sha256Hex(bytes) !== hashFromPath(path)) {
      throw new RegulatoryConflictError("document_hash_mismatch", "stored blob does not match its hash");
    }
    return bytes;
  }

  async has(path: string) {
    try {
      await stat(this.file(path));
      return true;
    } catch {
      return false;
    }
  }
}
