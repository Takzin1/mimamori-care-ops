import { cellRef, columnLetters, parseCellRef, type CellModel, type DataValidationModel, type SheetModel, type WorkbookModel } from "../parsers/xlsx.ts";
import type { RegulatoryDiff } from "../types.ts";
import { normalizeForCompare, textSimilarity } from "../util/text.ts";
import { buildDiff, classifyTextChange, KAIGO_SERVICE_NAMES, servicesIn, type DiffDraft, type DiffSide } from "./common.ts";

/**
 * Structural diff of two official Excel forms (様式).
 *
 * - Sheets are matched by name, then by their 様式番号 (別紙様式2-1 …).
 * - Visible sheets: label/constant cells are compared by position, then by
 *   identical text elsewhere (MOVE, aggregated per row/column offset), then by
 *   similarity (MODIFY / UNKNOWN). Repeated labels (e.g. 100 table rows) are
 *   reported once with a count.
 * - Formulas belong to the official form and are never interpreted: changes
 *   are reported per sheet as UNKNOWN for a human to read.
 * - Hidden reference sheets (加算率表等) are summarised; rows keyed by a care
 *   service name are compared value-by-value with their column headers so a
 *   reviewer sees e.g. the 訪問介護 rate row before/after.
 */

const MAX_LIST = 20;
const PAIR_BUDGET = 250_000;
const MAX_MOVE_GROUPS = 10;
const CLUSTER_ROW_GAP = 2;

interface ContentCell {
  ref: string;
  row: number;
  col: number;
  raw: string;
  norm: string;
}

function contentCells(sheet: SheetModel): ContentCell[] {
  const out: ContentCell[] = [];
  for (const cell of sheet.cells.values()) {
    if (cell.formula) continue;
    let raw: string;
    if (typeof cell.value === "string") raw = cell.value;
    else if (typeof cell.value === "number") raw = String(cell.value);
    else continue;
    const norm = normalizeForCompare(raw);
    if (!norm) continue;
    out.push({ ref: cell.ref, row: cell.row, col: cell.col, raw: raw.trim(), norm });
  }
  return out.sort((a, b) => a.row - b.row || a.col - b.col);
}

const FORM_NO = /^(別紙様式?\s*[0-9０-９]+(?:\s*[-－ー‐]\s*[0-9０-９]+)*)/;

function formNumber(name: string): string | null {
  const m = FORM_NO.exec(name.normalize("NFKC"));
  return m ? normalizeForCompare(m[1]!) : null;
}

export function matchSheets(before: readonly string[], after: readonly string[]): Array<[string | null, string | null]> {
  const pairs: Array<[string | null, string | null]> = [];
  const usedA = new Set<string>();
  const usedB = new Set<string>();
  for (const b of before) {
    const a = after.find((x) => !usedA.has(x) && normalizeForCompare(x) === normalizeForCompare(b));
    if (a) {
      pairs.push([b, a]);
      usedA.add(a);
      usedB.add(b);
    }
  }
  for (const b of before.filter((x) => !usedB.has(x))) {
    const no = formNumber(b);
    const candidates = after.filter((x) => !usedA.has(x));
    const byNumber = no ? candidates.find((x) => formNumber(x) === no) : undefined;
    const bySimilarity = candidates.map((x) => ({ x, s: textSimilarity(x, b) })).sort((p, q) => q.s - p.s)[0];
    const a = byNumber ?? (bySimilarity && bySimilarity.s >= 0.6 ? bySimilarity.x : undefined);
    if (a) {
      pairs.push([b, a]);
      usedA.add(a);
      usedB.add(b);
    }
  }
  for (const b of before.filter((x) => !usedB.has(x))) pairs.push([b, null]);
  for (const a of after.filter((x) => !usedA.has(x))) pairs.push([null, a]);
  return pairs;
}

/** "A11:R26" bounding box (+ count when the cells are not a full block). */
export function summarizeRefs(refs: readonly string[]): string {
  if (refs.length === 0) return "";
  if (refs.length === 1) return refs[0]!;
  const pos = refs.map(parseCellRef);
  const top = Math.min(...pos.map((p) => p.row));
  const bottom = Math.max(...pos.map((p) => p.row));
  const left = Math.min(...pos.map((p) => p.col));
  const right = Math.max(...pos.map((p) => p.col));
  return `${cellRef(top, left)}:${cellRef(bottom, right)}`;
}

function listText(cells: readonly ContentCell[]): string {
  const shown = cells.slice(0, MAX_LIST).map((c) => `${c.ref} ${c.raw}`);
  if (cells.length > MAX_LIST) shown.push(`…ほか ${cells.length - MAX_LIST} 件`);
  return shown.join("\n");
}

function isReferenceSheet(sheet: SheetModel): boolean {
  return sheet.state !== "visible";
}

export function diffWorkbooks(before: WorkbookModel, after: WorkbookModel, from: DiffSide, to: DiffSide): RegulatoryDiff[] {
  const out: RegulatoryDiff[] = [];
  const emit = (draft: DiffDraft) => out.push(buildDiff(from, to, draft));

  for (const [bName, aName] of matchSheets(
    before.sheets.map((s) => s.name),
    after.sheets.map((s) => s.name),
  )) {
    if (bName && !aName) {
      const sheet = before.sheet(bName);
      const cells = contentCells(sheet);
      emit({ kind: "DELETE", before: { locator: `シート「${bName}」`, text: listText(cells) }, after: null, label: `シート「${bName}」`, serviceTypes: [], count: cells.length, reviewReason: "改定後の様式にこのシートはありません。記載していた内容の扱いを確認してください。" });
      continue;
    }
    if (!bName && aName) {
      const sheet = after.sheet(aName);
      const cells = contentCells(sheet);
      emit({ kind: "ADD", before: null, after: { locator: `シート「${aName}」`, text: listText(cells) }, label: `シート「${aName}」`, serviceTypes: [], count: cells.length, reviewReason: "改定後の様式に追加されたシートです。記入が必要か確認してください。" });
      continue;
    }
    const b = before.sheet(bName!);
    const a = after.sheet(aName!);
    if (normalizeForCompare(bName!) !== normalizeForCompare(aName!)) {
      emit({ kind: "MODIFY", before: { locator: `シート「${bName}」`, text: bName! }, after: { locator: `シート「${aName}」`, text: aName! }, label: `シート名「${bName}」→「${aName}」`, serviceTypes: [], similarity: textSimilarity(bName!, aName!), reviewReason: "シート名（様式の区分）が変わっています。対応するシートか確認してください。" });
    } else if (bName !== aName) {
      emit({ kind: "FORMAT_ONLY", before: { locator: `シート「${bName}」`, text: bName! }, after: { locator: `シート「${aName}」`, text: aName! }, label: `シート名の表記`, serviceTypes: [] });
    }
    if (b.state !== a.state) {
      emit({ kind: "FORMAT_ONLY", before: { locator: `シート「${bName}」`, text: b.state }, after: { locator: `シート「${aName}」`, text: a.state }, label: `シート「${aName}」の表示状態`, serviceTypes: [] });
    }
    if (isReferenceSheet(b) && isReferenceSheet(a)) diffReferenceSheet(b, a, emit);
    else diffVisibleSheet(b, a, emit);
    diffFormulas(b, a, emit);
    diffValidations(b, a, emit);
  }
  return out;
}

// ── Visible sheets: labels and constants ─────────────────────────────

function diffVisibleSheet(b: SheetModel, a: SheetModel, emit: (d: DiffDraft) => void) {
  const loc = (sheet: SheetModel, ref: string) => `${sheet.name}!${ref}`;
  const oldCells = contentCells(b);
  const newCells = contentCells(a);
  const newByRef = new Map(newCells.map((c) => [c.ref, c]));
  const restOld: ContentCell[] = [];
  const matchedNew = new Set<string>();
  const formatOnly: Array<[ContentCell, ContentCell]> = [];
  for (const o of oldCells) {
    const n = newByRef.get(o.ref);
    if (n && n.norm === o.norm) {
      matchedNew.add(n.ref);
      if (n.raw.replace(/[\s　]+/g, "") !== o.raw.replace(/[\s　]+/g, "")) formatOnly.push([o, n]);
    } else {
      restOld.push(o);
    }
  }
  let restNew = newCells.filter((c) => !matchedNew.has(c.ref));

  // Identical text elsewhere → MOVE (pair unique texts first to learn the layout shift).
  const offsetFreq = new Map<string, number>();
  const moves: Array<[ContentCell, ContentCell]> = [];
  const byText = (cells: ContentCell[]) => {
    const m = new Map<string, ContentCell[]>();
    for (const c of cells) m.set(c.norm, [...(m.get(c.norm) ?? []), c]);
    return m;
  };
  const oldByText = byText(restOld);
  const newByText = byText(restNew);
  const usedOld = new Set<string>();
  const usedNew = new Set<string>();
  const offsetKey = (o: ContentCell, n: ContentCell) => `${n.row - o.row},${n.col - o.col}`;
  for (const [text, olds] of oldByText) {
    const news = newByText.get(text);
    if (olds.length === 1 && news?.length === 1) {
      moves.push([olds[0]!, news[0]!]);
      usedOld.add(olds[0]!.ref);
      usedNew.add(news[0]!.ref);
      const k = offsetKey(olds[0]!, news[0]!);
      offsetFreq.set(k, (offsetFreq.get(k) ?? 0) + 1);
    }
  }
  for (const [text, olds] of oldByText) {
    const news = (newByText.get(text) ?? []).filter((n) => !usedNew.has(n.ref));
    const candidates: Array<{ o: ContentCell; n: ContentCell; score: number }> = [];
    for (const o of olds.filter((x) => !usedOld.has(x.ref)).slice(0, 200)) {
      for (const n of news.slice(0, 200)) {
        candidates.push({ o, n, score: (offsetFreq.get(offsetKey(o, n)) ?? 0) * 1000 - (Math.abs(n.row - o.row) + Math.abs(n.col - o.col)) });
      }
    }
    candidates.sort((p, q) => q.score - p.score);
    for (const { o, n } of candidates) {
      if (usedOld.has(o.ref) || usedNew.has(n.ref)) continue;
      usedOld.add(o.ref);
      usedNew.add(n.ref);
      moves.push([o, n]);
    }
  }
  let rest = restOld.filter((c) => !usedOld.has(c.ref));
  restNew = restNew.filter((c) => !usedNew.has(c.ref));

  // Same position, different text.
  const changed: Array<{ o: ContentCell; n: ContentCell; kind: DiffDraft["kind"]; sim: number }> = [];
  const restNewByRef = new Map(restNew.map((c) => [c.ref, c]));
  const stillOld: ContentCell[] = [];
  for (const o of rest) {
    const n = restNewByRef.get(o.ref);
    if (!n) {
      stillOld.push(o);
      continue;
    }
    const change = classifyTextChange(o.raw, n.raw);
    if (change.kind === "NONE") continue;
    if (change.kind === "MODIFY" && change.similarity < 0.3) {
      stillOld.push(o);
      continue;
    }
    restNewByRef.delete(n.ref);
    changed.push({ o, n, kind: change.kind === "DELETE" ? "MODIFY" : change.kind, sim: change.similarity });
  }
  rest = stillOld;
  restNew = [...restNewByRef.values()];

  // Similar text elsewhere → MODIFY (moved and reworded) or UNKNOWN.
  if (rest.length * restNew.length <= PAIR_BUDGET) {
    const candidates: Array<{ o: ContentCell; n: ContentCell; sim: number }> = [];
    for (const o of rest) {
      if (/^-?\d+(\.\d+)?$/.test(o.norm)) continue;
      for (const n of restNew) {
        if (/^-?\d+(\.\d+)?$/.test(n.norm)) continue;
        const sim = textSimilarity(o.raw, n.raw);
        if (sim >= 0.5) candidates.push({ o, n, sim });
      }
    }
    candidates.sort((p, q) => q.sim - p.sim);
    const pairedOld = new Set<string>();
    const pairedNew = new Set<string>();
    for (const { o, n, sim } of candidates) {
      if (pairedOld.has(o.ref) || pairedNew.has(n.ref)) continue;
      pairedOld.add(o.ref);
      pairedNew.add(n.ref);
      const change = classifyTextChange(o.raw, n.raw);
      const kind = change.kind === "EFFECTIVE_DATE_CHANGE" || change.kind === "RENUMBER" ? change.kind : sim >= 0.75 ? "MODIFY" : "UNKNOWN";
      changed.push({ o, n, kind, sim });
    }
    rest = rest.filter((c) => !pairedOld.has(c.ref));
    restNew = restNew.filter((c) => !pairedNew.has(c.ref));
  }

  // ── emit (aggregated) ──
  if (formatOnly.length) {
    emit({
      kind: "FORMAT_ONLY",
      before: { locator: loc(b, summarizeRefs(formatOnly.map(([o]) => o.ref))), text: formatOnly.slice(0, MAX_LIST).map(([o]) => `${o.ref} ${o.raw}`).join("\n") },
      after: { locator: loc(a, summarizeRefs(formatOnly.map(([, n]) => n.ref))), text: formatOnly.slice(0, MAX_LIST).map(([, n]) => `${n.ref} ${n.raw}`).join("\n") },
      label: `${a.name}：表記ゆれのみ（全角・半角・空白・ダッシュ）`,
      serviceTypes: [],
      count: formatOnly.length,
    });
  }
  const moveGroups = new Map<string, Array<[ContentCell, ContentCell]>>();
  for (const pair of moves) {
    const k = offsetKey(pair[0], pair[1]);
    moveGroups.set(k, [...(moveGroups.get(k) ?? []), pair]);
  }
  const sortedMoves = [...moveGroups.values()].sort((p, q) => q.length - p.length);
  // Small sheets: every group. Re-designed sheets: the largest groups, the rest summarised.
  const majorMoves = sortedMoves.length <= MAX_MOVE_GROUPS ? sortedMoves : sortedMoves.filter((g, i) => i < MAX_MOVE_GROUPS && g.length >= 3);
  const minorMoves = sortedMoves.filter((g) => !majorMoves.includes(g)).flat();
  for (const group of majorMoves) {
    const [dRow, dCol] = [group[0]![1].row - group[0]![0].row, group[0]![1].col - group[0]![0].col];
    const shift = [dRow ? `${Math.abs(dRow)}行${dRow > 0 ? "下" : "上"}` : "", dCol ? `${Math.abs(dCol)}列${dCol > 0 ? "右" : "左"}` : ""].filter(Boolean).join("・");
    emit({
      kind: "MOVE",
      before: { locator: loc(b, summarizeRefs(group.map(([o]) => o.ref))), text: listText(group.map(([o]) => o)) },
      after: { locator: loc(a, summarizeRefs(group.map(([, n]) => n.ref))), text: listText(group.map(([, n]) => n)) },
      label: `${a.name}：同じ項目の位置移動（${shift}）`,
      serviceTypes: servicesIn(group.map(([, n]) => n.raw)),
      count: group.length,
      similarity: 1,
    });
  }
  if (minorMoves.length) {
    emit({
      kind: "MOVE",
      before: { locator: loc(b, summarizeRefs(minorMoves.map(([o]) => o.ref))), text: listText(minorMoves.map(([o]) => o)) },
      after: { locator: loc(a, summarizeRefs(minorMoves.map(([, n]) => n.ref))), text: listText(minorMoves.map(([, n]) => n)) },
      label: `${a.name}：その他の位置移動（同じ文言の項目 ${minorMoves.length} 件）`,
      serviceTypes: [],
      count: minorMoves.length,
      similarity: 1,
    });
  }
  const changeGroups = new Map<string, typeof changed>();
  for (const c of changed) {
    const k = `${c.kind}\u0000${c.o.norm}\u0000${c.n.norm}`;
    changeGroups.set(k, [...(changeGroups.get(k) ?? []), c]);
  }
  for (const group of changeGroups.values()) {
    const first = group[0]!;
    const moved = group.some((g) => g.o.ref !== g.n.ref);
    emit({
      kind: first.kind,
      before: { locator: loc(b, summarizeRefs(group.map((g) => g.o.ref))), text: first.o.raw },
      after: { locator: loc(a, summarizeRefs(group.map((g) => g.n.ref))), text: first.n.raw },
      label: `${a.name}：${first.n.raw.slice(0, 40)}`,
      serviceTypes: servicesIn([first.o.raw, first.n.raw]),
      count: group.length,
      similarity: first.sim,
      ...(first.kind === "UNKNOWN"
        ? { reviewReason: "似た項目が別の位置にあります。同じ項目の文言変更か、別の項目かを自動では断定しません。" }
        : moved && first.kind === "MODIFY"
          ? { reviewReason: "項目の位置と文言の両方が変わっています。意味の変化を確認してください。" }
          : {}),
    });
  }
  const addRemove = (cells: ContentCell[], kind: "ADD" | "DELETE") => {
    const sheet = kind === "ADD" ? a : b;
    // One entry per contiguous row region: a removed section or a new block of
    // inputs is reviewed as a unit, not label by label.
    const clusters: ContentCell[][] = [];
    for (const cell of [...cells].sort((x, y) => x.row - y.row || x.col - y.col)) {
      const last = clusters.at(-1);
      if (last && cell.row - Math.max(...last.map((c) => c.row)) <= CLUSTER_ROW_GAP) last.push(cell);
      else clusters.push([cell]);
    }
    for (const cluster of clusters) {
      const textual = cluster.filter((c) => !/^-?\d+(\.\d+)?$/.test(c.norm));
      const head = (textual[0] ?? cluster[0]!).raw.split("\n")[0]!.slice(0, 40);
      const side = { locator: loc(sheet, summarizeRefs(cluster.map((c) => c.ref))), text: cluster.length === 1 ? cluster[0]!.raw : listText(cluster) };
      emit({
        kind,
        before: kind === "DELETE" ? side : null,
        after: kind === "ADD" ? side : null,
        label: `${sheet.name}：${textual.length ? head : "数値セル（番号・定数）"}${cluster.length > 1 ? `（ほか ${cluster.length - 1} 件）` : ""}`,
        serviceTypes: servicesIn(textual.map((c) => c.raw)),
        count: cluster.length,
      });
    }
  };
  addRemove(rest, "DELETE");
  addRemove(restNew, "ADD");
}

// ── Formulas (never interpreted) ─────────────────────────────────────

function formulaOf(cell: CellModel | undefined): string | null {
  if (!cell?.formula) return null;
  return cell.formula.startsWith("<shared:") ? "<shared>" : cell.formula.replace(/\s+/g, "");
}

function diffFormulas(b: SheetModel, a: SheetModel, emit: (d: DiffDraft) => void) {
  const refs = new Set<string>();
  for (const c of b.cells.values()) if (c.formula) refs.add(c.ref);
  for (const c of a.cells.values()) if (c.formula) refs.add(c.ref);
  const changed: string[] = [];
  let sample: { ref: string; before: string | null; after: string | null } | null = null;
  for (const ref of refs) {
    const x = formulaOf(b.cells.get(ref));
    const y = formulaOf(a.cells.get(ref));
    if (x === y) continue;
    changed.push(ref);
    if (!sample && x && y && x !== "<shared>" && y !== "<shared>") sample = { ref, before: b.cells.get(ref)!.formula, after: a.cells.get(ref)!.formula };
  }
  if (!changed.length) return;
  const columns = [...new Set(changed.map((r) => columnLetters(parseCellRef(r).col)))];
  const colText = columns.slice(0, 12).join(", ") + (columns.length > 12 ? " …" : "");
  emit({
    kind: "UNKNOWN",
    before: { locator: `${b.name}!${summarizeRefs(changed)}`, text: sample ? `${sample.ref} =${sample.before}` : `数式 ${changed.length} 件` },
    after: { locator: `${a.name}!${summarizeRefs(changed)}`, text: sample ? `${sample.ref} =${sample.after}` : `数式 ${changed.length} 件` },
    label: `${a.name}：数式の変更 ${changed.length} 件（列 ${colText}）`,
    serviceTypes: [],
    count: changed.length,
    reviewReason: "公式様式の数式が変わっています。数式の意味は自動判定しません（書類の更新では数式に触れません）。",
  });
}

// ── Data validations (入力規則) ───────────────────────────────────────

function describeValidation(v: DataValidationModel): string {
  const type = v.type ?? "any";
  const label: Record<string, string> = { list: "リスト", textLength: "文字数", whole: "整数", decimal: "小数", date: "日付", custom: "ユーザー設定" };
  return `${label[type] ?? type}${v.formula1 ? `（${v.formula1}${v.formula2 ? `〜${v.formula2}` : ""}）` : ""}`;
}

function diffValidations(b: SheetModel, a: SheetModel, emit: (d: DiffDraft) => void) {
  const key = (v: DataValidationModel) => `${v.type}\u0000${v.formula1}\u0000${v.formula2}`;
  const before = new Map(b.validations.map((v) => [v.sqref, v]));
  const after = new Map(a.validations.map((v) => [v.sqref, v]));
  const removed: DataValidationModel[] = [];
  const added: DataValidationModel[] = [];
  for (const [sqref, v] of before) {
    const w = after.get(sqref);
    if (!w) removed.push(v);
    else if (key(v) !== key(w)) {
      emit({ kind: "MODIFY", before: { locator: `${b.name}!${sqref}`, text: `入力規則：${describeValidation(v)}` }, after: { locator: `${a.name}!${sqref}`, text: `入力規則：${describeValidation(w)}` }, label: `${a.name}：入力規則 ${sqref}`, serviceTypes: [], reviewReason: "入力欄の入力規則（選択肢・文字数等）が変わっています。既存の記入内容が新しい規則に合うか確認してください。" });
    }
  }
  for (const [sqref, w] of after) if (!before.has(sqref)) added.push(w);
  // Same rule at another range = the input area moved.
  for (const v of [...removed]) {
    const i = added.findIndex((w) => key(w) === key(v));
    if (i >= 0) {
      const w = added.splice(i, 1)[0]!;
      removed.splice(removed.indexOf(v), 1);
      emit({ kind: "MOVE", before: { locator: `${b.name}!${v.sqref}`, text: `入力規則：${describeValidation(v)}` }, after: { locator: `${a.name}!${w.sqref}`, text: `入力規則：${describeValidation(w)}` }, label: `${a.name}：入力規則の位置移動`, serviceTypes: [], similarity: 1 });
    }
  }
  for (const v of removed) emit({ kind: "DELETE", before: { locator: `${b.name}!${v.sqref}`, text: `入力規則：${describeValidation(v)}` }, after: null, label: `${b.name}：入力規則 ${v.sqref}`, serviceTypes: [] });
  for (const w of added) emit({ kind: "ADD", before: null, after: { locator: `${a.name}!${w.sqref}`, text: `入力規則：${describeValidation(w)}` }, label: `${a.name}：入力規則 ${w.sqref}`, serviceTypes: [], reviewReason: "新しい入力規則です。対応する入力欄と記入要否を確認してください。" });
}

// ── Hidden reference sheets ───────────────────────────────────────────

interface ServiceRow {
  service: string;
  table: string;
  tableNo: string;
  cells: Array<{ ref: string; header: string; value: string }>;
}

function cellText(sheet: SheetModel, row: number, col: number): string {
  const cell = sheet.cells.get(cellRef(row, col));
  if (cell && cell.value !== null && cell.value !== "") return String(cell.value).trim();
  const merged = sheet.merged.find((m) => row >= m.top && row <= m.bottom && col >= m.left && col <= m.right);
  if (!merged) return "";
  const anchor = sheet.cells.get(cellRef(merged.top, merged.left));
  return anchor && anchor.value !== null ? String(anchor.value).trim() : "";
}

function serviceRows(sheet: SheetModel): ServiceRow[] {
  const titles = [...sheet.cells.values()]
    .filter((c) => c.row === 1 && typeof c.value === "string" && /^表\s*[0-9０-９]+/.test(c.value.normalize("NFKC")))
    .sort((x, y) => x.col - y.col);
  const tableAt = (col: number) => {
    let found: CellModel | null = null;
    for (const t of titles) if (t.col <= col) found = t;
    const next = titles.find((t) => t.col > col);
    return { title: found, end: next ? next.col - 1 : Number.MAX_SAFE_INTEGER };
  };
  const names = new Set(KAIGO_SERVICE_NAMES);
  const serviceCells = [...sheet.cells.values()].filter((cell) => {
    if (typeof cell.value !== "string" || cell.formula) return false;
    return names.has(cell.value.normalize("NFKC").trim().replace(/･/g, "・"));
  });
  // The table's header rows end where its first service row begins.
  const firstRowOfTable = new Map<string, number>();
  for (const cell of serviceCells) {
    const { title } = tableAt(cell.col);
    if (!title) continue;
    firstRowOfTable.set(title.ref, Math.min(firstRowOfTable.get(title.ref) ?? Number.MAX_SAFE_INTEGER, cell.row));
  }
  const rows: ServiceRow[] = [];
  for (const cell of serviceCells) {
    const name = String(cell.value).normalize("NFKC").trim().replace(/･/g, "・");
    const { title, end } = tableAt(cell.col);
    if (!title) continue;
    const headerEnd = firstRowOfTable.get(title.ref)!;
    const cells: ServiceRow["cells"] = [];
    for (let col = cell.col + 1; col <= Math.min(end, cell.col + 40); col += 1) {
      const value = sheet.cells.get(cellRef(cell.row, col));
      if (!value || value.value === null || value.value === "" || value.formula) continue;
      const headers: string[] = [];
      for (let r = title.row + 1; r < headerEnd; r += 1) {
        const h = cellText(sheet, r, col);
        if (h && headers.at(-1) !== h) headers.push(h);
      }
      cells.push({ ref: value.ref, header: headers.join(" / ") || columnLetters(col), value: typeof value.value === "number" ? String(Number(value.value.toPrecision(10))) : String(value.value) });
    }
    if (!cells.length) continue;
    const tableTitle = String(title.value).trim();
    rows.push({ service: name, table: tableTitle, tableNo: normalizeForCompare(/^表\s*[0-9０-９]+/.exec(tableTitle.normalize("NFKC"))![0]), cells });
  }
  return rows;
}

function rowText(row: ServiceRow): string {
  return row.cells.map((c) => `${c.header}：${c.value}`).join("\n");
}

function diffReferenceSheet(b: SheetModel, a: SheetModel, emit: (d: DiffDraft) => void) {
  const before = serviceRows(b);
  const after = serviceRows(a);
  for (const y of after) {
    const x = before.find((r) => r.service === y.service && r.tableNo === y.tableNo);
    if (!x) continue;
    const xt = rowText(x);
    const yt = rowText(y);
    if (normalizeForCompare(xt) === normalizeForCompare(yt)) continue;
    emit({
      kind: "MODIFY",
      before: { locator: `${b.name}!${summarizeRefs(x.cells.map((c) => c.ref))}`, text: `${x.table}｜${x.service}\n${xt}` },
      after: { locator: `${a.name}!${summarizeRefs(y.cells.map((c) => c.ref))}`, text: `${y.table}｜${y.service}\n${yt}` },
      label: `${a.name}（非表示の参照表）${y.table}：${y.service}`,
      serviceTypes: [y.service],
      similarity: textSimilarity(xt, yt),
      reviewReason: "様式の計算に使われる参照表の値（加算率・区分等）が変わっています。通知の該当表と照合してください。",
    });
  }
  const oldCells = contentCells(b);
  const newCells = contentCells(a);
  const newSet = new Set(newCells.map((c) => `${c.ref}\u0000${c.norm}`));
  const oldSet = new Set(oldCells.map((c) => `${c.ref}\u0000${c.norm}`));
  const removed = oldCells.filter((c) => !newSet.has(`${c.ref}\u0000${c.norm}`)).length;
  const added = newCells.filter((c) => !oldSet.has(`${c.ref}\u0000${c.norm}`)).length;
  if (removed || added) {
    emit({
      kind: "UNKNOWN",
      before: { locator: `シート「${b.name}」`, text: `値・ラベル ${oldCells.length} 件` },
      after: { locator: `シート「${a.name}」`, text: `値・ラベル ${newCells.length} 件（位置または内容が異なるもの：追加 ${added} 件／削除 ${removed} 件）` },
      label: `${a.name}（非表示の参照用シート）：内容の入れ替え`,
      serviceTypes: [],
      count: added + removed,
      reviewReason: "非表示の参照用シートです。様式の計算・選択肢の元データであり、個別の意味付けは自動判定しません。サービス名で引ける行は別項目で表示しています。",
    });
  }
}
