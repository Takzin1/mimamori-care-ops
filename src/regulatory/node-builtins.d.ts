/**
 * Minimal type declarations for the Node.js built-ins the Regulatory module
 * uses (zip/xlsx I/O, SHA-256 and the local blob store).
 *
 * The repository deliberately ships TypeScript as its only dev dependency and
 * the rest of src/ is runtime-neutral, so instead of adding @types/node this
 * declares exactly the signatures used here (ADR 0022). Keep it narrow: add a
 * signature only together with the code that calls it.
 */
declare module "node:crypto" {
  interface Hash {
    update(data: Uint8Array | string): Hash;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: "sha256"): Hash;
}

declare module "node:zlib" {
  export function crc32(data: Uint8Array | string, value?: number): number;
  export function inflateRawSync(data: Uint8Array, options?: { maxOutputLength?: number }): Uint8Array;
  export function deflateRawSync(data: Uint8Array, options?: { level?: number }): Uint8Array;
  export function gunzipSync(data: Uint8Array, options?: { maxOutputLength?: number }): Uint8Array;
  export function gzipSync(data: Uint8Array, options?: { level?: number }): Uint8Array;
}

declare module "node:fs" {
  export function readFileSync(path: string): Uint8Array;
  export function readFileSync(path: string, encoding: "utf8"): string;
}

declare module "node:fs/promises" {
  export function readFile(path: string): Promise<Uint8Array>;
  export function readFile(path: string, encoding: "utf8"): Promise<string>;
  export function writeFile(path: string, data: Uint8Array | string, options?: { flag?: string; mode?: number }): Promise<void>;
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>;
  export function rename(from: string, to: string): Promise<void>;
  export function chmod(path: string, mode: number): Promise<void>;
  export function stat(path: string): Promise<{ size: number; mode: number }>;
}

declare module "node:path" {
  export const sep: string;
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function dirname(path: string): string;
}
