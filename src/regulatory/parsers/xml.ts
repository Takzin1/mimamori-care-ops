import { UnsafeDocumentError } from "../errors.ts";

/**
 * Minimal XML parser for untrusted official documents (e-Gov law XML, OOXML parts).
 *
 * XXE / entity-expansion attacks are impossible by construction: any `<!DOCTYPE`,
 * `<!ENTITY` or other markup declaration is rejected, and only the five
 * predefined entities plus numeric character references are decoded.
 * Offsets are kept so callers can patch the source text surgically without
 * re-serializing untouched markup.
 */
export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  /** Offset of `<` of the start tag. */
  start: number;
  /** Offset just after the start tag's `>`. */
  openEnd: number;
  /** Offset of `</` (equals `end` for self-closing elements). */
  closeStart: number;
  /** Offset just after the element's last `>`. */
  end: number;
  selfClosing: boolean;
}

export type XmlNode = XmlElement | string;

export interface XmlLimits {
  maxChars?: number;
  maxNodes?: number;
  maxDepth?: number;
}

const DEFAULT_LIMITS: Required<XmlLimits> = { maxChars: 64 * 1024 * 1024, maxNodes: 2_000_000, maxDepth: 256 };

const ENTITY = /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);|&/g;

export function decodeXmlText(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(ENTITY, (match, body: string | undefined) => {
    if (!body) throw new UnsafeDocumentError("xml_unknown_entity");
    switch (body) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
    }
    const code = body.startsWith("#x") ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    if (!Number.isFinite(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
      throw new UnsafeDocumentError("xml_invalid_char_ref");
    }
    return String.fromCodePoint(code);
  });
}

export function escapeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replace(/"/g, "&quot;");
}

/** Characters not allowed in XML 1.0 documents (would corrupt the output). */
export function hasInvalidXmlChars(value: string): boolean {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/.test(value);
}

export function localName(name: string): string {
  const i = name.indexOf(":");
  return i === -1 ? name : name.slice(i + 1);
}

const NAME_CHAR = /[^\s/>=]/;

export function parseXml(input: string | Uint8Array, limits: XmlLimits = {}): XmlElement {
  const { maxChars, maxNodes, maxDepth } = { ...DEFAULT_LIMITS, ...limits };
  const text = typeof input === "string" ? input : new TextDecoder("utf-8", { fatal: false }).decode(input);
  if (text.length > maxChars) throw new UnsafeDocumentError("xml_too_large");
  if (/<!DOCTYPE|<!ENTITY|<!ELEMENT|<!ATTLIST|<!NOTATION/i.test(text)) throw new UnsafeDocumentError("xml_doctype_forbidden");

  const root: XmlElement = { name: "#document", attrs: {}, children: [], start: 0, openEnd: 0, closeStart: text.length, end: text.length, selfClosing: false };
  const stack: XmlElement[] = [root];
  const preserve: boolean[] = [false];
  let nodes = 0;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const textEnd = lt === -1 ? text.length : lt;
    if (textEnd > i) {
      const raw = text.slice(i, textEnd);
      if (preserve[preserve.length - 1] || /\S/.test(raw)) {
        if (stack.length === 1) {
          if (/\S/.test(raw)) throw new UnsafeDocumentError("xml_text_outside_root");
        } else {
          stack[stack.length - 1]!.children.push(decodeXmlText(raw));
          if (++nodes > maxNodes) throw new UnsafeDocumentError("xml_too_many_nodes");
        }
      }
    }
    if (lt === -1) break;
    i = lt;

    if (text.startsWith("<?", i)) {
      const close = text.indexOf("?>", i + 2);
      if (close === -1) throw new UnsafeDocumentError("xml_malformed");
      i = close + 2;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      const close = text.indexOf("-->", i + 4);
      if (close === -1) throw new UnsafeDocumentError("xml_malformed");
      i = close + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      const close = text.indexOf("]]>", i + 9);
      if (close === -1) throw new UnsafeDocumentError("xml_malformed");
      if (stack.length === 1) throw new UnsafeDocumentError("xml_text_outside_root");
      stack[stack.length - 1]!.children.push(text.slice(i + 9, close));
      i = close + 3;
      continue;
    }
    if (text.startsWith("<!", i)) throw new UnsafeDocumentError("xml_declaration_forbidden");

    if (text.startsWith("</", i)) {
      const close = text.indexOf(">", i + 2);
      if (close === -1) throw new UnsafeDocumentError("xml_malformed");
      const name = text.slice(i + 2, close).trim();
      const current = stack.pop();
      preserve.pop();
      if (!current || current === root || current.name !== name) throw new UnsafeDocumentError("xml_mismatched_tag");
      current.closeStart = i;
      current.end = close + 1;
      i = close + 1;
      continue;
    }

    // Start tag.
    let j = i + 1;
    while (j < text.length && NAME_CHAR.test(text[j]!)) j += 1;
    const name = text.slice(i + 1, j);
    if (!name) throw new UnsafeDocumentError("xml_malformed");
    const attrs: Record<string, string> = {};
    let selfClosing = false;
    while (true) {
      while (j < text.length && /\s/.test(text[j]!)) j += 1;
      if (j >= text.length) throw new UnsafeDocumentError("xml_malformed");
      if (text[j] === ">") {
        j += 1;
        break;
      }
      if (text[j] === "/" && text[j + 1] === ">") {
        selfClosing = true;
        j += 2;
        break;
      }
      const nameStart = j;
      while (j < text.length && NAME_CHAR.test(text[j]!)) j += 1;
      const attrName = text.slice(nameStart, j);
      while (j < text.length && /\s/.test(text[j]!)) j += 1;
      if (!attrName || text[j] !== "=") throw new UnsafeDocumentError("xml_malformed");
      j += 1;
      while (j < text.length && /\s/.test(text[j]!)) j += 1;
      const quote = text[j];
      if (quote !== '"' && quote !== "'") throw new UnsafeDocumentError("xml_malformed");
      const valueEnd = text.indexOf(quote, j + 1);
      if (valueEnd === -1) throw new UnsafeDocumentError("xml_malformed");
      if (Object.hasOwn(attrs, attrName)) throw new UnsafeDocumentError("xml_duplicate_attribute");
      attrs[attrName] = decodeXmlText(text.slice(j + 1, valueEnd));
      j = valueEnd + 1;
    }
    const element: XmlElement = { name, attrs, children: [], start: i, openEnd: j, closeStart: j, end: j, selfClosing };
    if (++nodes > maxNodes) throw new UnsafeDocumentError("xml_too_many_nodes");
    const parent = stack[stack.length - 1]!;
    if (parent === root && root.children.some((c) => typeof c !== "string")) throw new UnsafeDocumentError("xml_multiple_roots");
    parent.children.push(element);
    if (!selfClosing) {
      if (stack.length > maxDepth) throw new UnsafeDocumentError("xml_too_deep");
      stack.push(element);
      const space = attrs["xml:space"];
      preserve.push(space === "preserve" ? true : space === "default" ? false : preserve[preserve.length - 1]!);
    }
    i = j;
  }
  if (stack.length !== 1) throw new UnsafeDocumentError("xml_unclosed_tag");
  const top = root.children.find((c): c is XmlElement => typeof c !== "string");
  if (!top) throw new UnsafeDocumentError("xml_empty");
  return top;
}

export function childElements(element: XmlElement, local?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of element.children) {
    if (typeof child !== "string" && (local === undefined || localName(child.name) === local)) out.push(child);
  }
  return out;
}

export function firstChild(element: XmlElement, local: string): XmlElement | null {
  for (const child of element.children) {
    if (typeof child !== "string" && localName(child.name) === local) return child;
  }
  return null;
}

/** Concatenated descendant text (document order). `skip` excludes subtrees by local name. */
export function textContent(element: XmlElement, skip: ReadonlySet<string> = new Set()): string {
  let out = "";
  for (const child of element.children) {
    if (typeof child === "string") out += child;
    else if (!skip.has(localName(child.name))) out += textContent(child, skip);
  }
  return out;
}
