import type { ProvisionNode, RegulatoryDiff } from "../types.ts";
import { normalizeForCompare, textSimilarity } from "../util/text.ts";
import { buildDiff, classifyTextChange, lcsPairs, servicesIn, type DiffDraft, type DiffSide } from "./common.ts";

/**
 * Structural diff of two revisions of a law (e-Gov XML → ProvisionNode).
 *
 * 1. Articles of the main provision and of each 附則 are aligned as sibling
 *    sequences by LCS over their whole-subtree content, so an inserted article
 *    shows up as one ADD and the following ones as RENUMBER — not as a cascade
 *    of MODIFY on every shifted number.
 * 2. Unaligned siblings in each gap are paired by similarity; a pair whose
 *    number and wording both changed is UNKNOWN (never guessed).
 * 3. Paired nodes recurse into 項 → 号 → 号の細分 the same way.
 * 4. 編・章・節 headings, 別表 and 附則 are matched by their own keys.
 */

interface TreeNode {
  node: ProvisionNode;
  children: TreeNode[];
  /** Normalized whole-subtree content (for alignment). */
  fingerprint: string;
  /** Whitespace-stripped raw subtree content (detects FORMAT_ONLY inside equal fingerprints). */
  raw: string;
  size: number;
}

const GAP_PAIR_LIMIT = 40_000;
const PAIR_THRESHOLD = 0.5;

function ownText(node: ProvisionNode): string {
  return node.kind === "article" ? (node.caption ?? "") : node.text;
}

function buildForest(nodes: readonly ProvisionNode[]) {
  const byParent = new Map<string, ProvisionNode[]>();
  const articleRoots = new Map<string, ProvisionNode[]>();
  const containers: ProvisionNode[] = [];
  const appendices: ProvisionNode[] = [];
  const supplLabels: ProvisionNode[] = [];
  let title: ProvisionNode | null = null;
  for (const node of nodes) {
    switch (node.kind) {
      case "law_title":
        title = node;
        break;
      case "part":
      case "chapter":
      case "section":
      case "subsection":
      case "division":
        containers.push(node);
        break;
      case "suppl_provision":
        supplLabels.push(node);
        break;
      case "appdx_table":
        appendices.push(node);
        break;
      case "article": {
        const root = node.key.slice(0, node.key.lastIndexOf("/art:"));
        articleRoots.set(root, [...(articleRoots.get(root) ?? []), node]);
        break;
      }
      default: {
        // Paragraphs directly under a root (laws without articles) hang off the root.
        const parent = node.kind === "paragraph" && !node.key.includes("/art:") ? node.key.slice(0, node.key.lastIndexOf("/para:")) : node.parentKey;
        if (parent === null) break;
        if (node.kind === "paragraph" && !node.key.includes("/art:")) {
          articleRoots.set(parent, [...(articleRoots.get(parent) ?? []), node]);
        } else {
          byParent.set(parent, [...(byParent.get(parent) ?? []), node]);
        }
      }
    }
  }
  const build = (node: ProvisionNode): TreeNode => {
    const children = (byParent.get(node.key) ?? []).sort((a, b) => a.order - b.order).map(build);
    const own = ownText(node);
    return {
      node,
      children,
      fingerprint: [normalizeForCompare(own), ...children.map((c) => c.fingerprint)].join("\u001e"),
      raw: [own.replace(/[\s　]+/g, ""), ...children.map((c) => c.raw)].join("\u001e"),
      size: 1 + children.reduce((sum, c) => sum + c.size, 0),
    };
  };
  const roots = new Map<string, TreeNode[]>();
  for (const [root, list] of articleRoots) roots.set(root, list.sort((a, b) => a.order - b.order).map(build));
  return { title, containers, appendices, supplLabels, roots };
}

function subtreeText(tree: TreeNode): string {
  const lines: string[] = [];
  const visit = (t: TreeNode) => {
    const own = t.node.kind === "article" ? [t.node.label, t.node.caption].filter(Boolean).join(" ") : `${t.node.label}　${t.node.text}`;
    lines.push(own);
    t.children.forEach(visit);
  };
  visit(tree);
  return lines.join("\n");
}

export function diffLawProvisions(before: readonly ProvisionNode[], after: readonly ProvisionNode[], from: DiffSide, to: DiffSide): RegulatoryDiff[] {
  const out: RegulatoryDiff[] = [];
  const b = buildForest(before);
  const a = buildForest(after);
  const emit = (draft: DiffDraft) => out.push(buildDiff(from, to, draft));
  const services = (node: ProvisionNode) => servicesIn(node.headingPath);
  const isSuppl = (node: ProvisionNode) => node.key.startsWith("suppl:");
  const supplReason = "附則（施行期日・経過措置）の変更です。適用時期と経過措置を原文で確認してください。";

  const added = (t: TreeNode) =>
    emit({
      kind: "ADD",
      before: null,
      after: { locator: t.node.label, text: subtreeText(t) },
      label: t.node.label,
      serviceTypes: services(t.node),
      count: t.size,
      ...(isSuppl(t.node) ? { reviewReason: supplReason } : {}),
    });
  const removed = (t: TreeNode, afterNode: ProvisionNode | null = null) =>
    emit({
      kind: "DELETE",
      before: { locator: t.node.label, text: subtreeText(t) },
      after: afterNode ? { locator: afterNode.label, text: afterNode.text } : null,
      label: t.node.label,
      serviceTypes: services(t.node),
      count: t.size,
      ...(isSuppl(t.node) ? { reviewReason: supplReason } : {}),
    });

  const matched = (x: TreeNode, y: TreeNode) => {
    if (x.node.num !== y.node.num) {
      emit({
        kind: "RENUMBER",
        before: { locator: x.node.label, text: subtreeText(x) },
        after: { locator: y.node.label, text: subtreeText(y) },
        label: `${x.node.label} → ${y.node.label}`,
        serviceTypes: services(y.node),
        count: x.size,
        similarity: 1,
        ...(isSuppl(y.node) ? { reviewReason: supplReason } : {}),
      });
    }
    if (x.node.kind === "article" && x.node.headingPath.join("/") !== y.node.headingPath.join("/")) {
      emit({
        kind: "MOVE",
        before: { locator: `${x.node.headingPath.join(" ")} ${x.node.label}`.trim(), text: subtreeText(x) },
        after: { locator: `${y.node.headingPath.join(" ")} ${y.node.label}`.trim(), text: subtreeText(y) },
        label: `${y.node.label}（所属の章・節が変更）`,
        serviceTypes: servicesIn([...x.node.headingPath, ...y.node.headingPath]),
        count: x.size,
        similarity: 1,
        forceReview: true,
        reviewReason: "条文の所属（章・節）が変わっています。対象サービスの変更有無を確認してください。",
      });
    }
    // Equal normalized content: only presentation can differ inside.
    if (x.raw !== y.raw) compare(x, y, false);
  };

  const compare = (x: TreeNode, y: TreeNode, renumbered: boolean) => {
    const change = classifyTextChange(ownText(x.node), ownText(y.node));
    if (change.kind === "DELETE") {
      removed(x, y.node);
      return;
    }
    if (renumbered) {
      const sameWording = change.kind === "NONE" || change.kind === "FORMAT_ONLY";
      emit({
        kind: sameWording ? "RENUMBER" : "UNKNOWN",
        before: { locator: x.node.label, text: ownText(x.node) },
        after: { locator: y.node.label, text: ownText(y.node) },
        label: `${x.node.label} → ${y.node.label}`,
        serviceTypes: services(y.node),
        similarity: change.similarity,
        ...(sameWording ? {} : { reviewReason: "番号の変更と文言の変更が同時に起きている可能性があります。自動では対応関係を断定しません。" }),
        ...(isSuppl(y.node) ? { forceReview: true, reviewReason: supplReason } : {}),
      });
    } else if (change.kind !== "NONE") {
      emit({
        kind: change.kind,
        before: { locator: x.node.label, text: ownText(x.node) },
        after: { locator: y.node.label, text: ownText(y.node) },
        label: y.node.label,
        serviceTypes: services(y.node),
        similarity: change.similarity,
        ...(isSuppl(y.node) && change.kind !== "FORMAT_ONLY" ? { reviewReason: supplReason } : {}),
      });
    }
    align(x.children, y.children);
  };

  /** Pairs unaligned siblings (same number first, then wording similarity); returns j → i. */
  const pairUnaligned = (xs: TreeNode[], ys: TreeNode[]): Map<number, number> => {
    const candidates: Array<{ i: number; j: number; score: number }> = [];
    if (xs.length * ys.length <= GAP_PAIR_LIMIT) {
      const xt = xs.map(subtreeText);
      const yt = ys.map(subtreeText);
      for (const [i, x] of xs.entries()) {
        for (const [j, y] of ys.entries()) {
          if (x.node.kind !== y.node.kind) continue;
          const sameNum = x.node.num === y.node.num;
          const sim = textSimilarity(xt[i]!, yt[j]!);
          if (sim >= PAIR_THRESHOLD || sameNum) candidates.push({ i, j, score: sim + (sameNum ? 0.2 : 0) });
        }
      }
    } else {
      // Too large to compare all pairs: fall back to same-number pairing only.
      for (const [i, x] of xs.entries()) {
        const j = ys.findIndex((y) => y.node.kind === x.node.kind && y.node.num === x.node.num);
        if (j >= 0) candidates.push({ i, j, score: 1 });
      }
    }
    candidates.sort((p, q) => q.score - p.score || p.i - q.i);
    const usedX = new Set<number>();
    const pairOf = new Map<number, number>();
    for (const { i, j } of candidates) {
      if (usedX.has(i) || pairOf.has(j)) continue;
      usedX.add(i);
      pairOf.set(j, i);
    }
    return pairOf;
  };

  /**
   * Sibling alignment: LCS over whole-subtree content keeps unchanged runs
   * fixed; everything else is paired across the whole sibling list (a moved
   * sibling can make the LCS cross a changed one), then emitted in the reading
   * order of the revised text.
   */
  const align = (xs: TreeNode[], ys: TreeNode[]) => {
    const lcs = lcsPairs(
      xs.map((x) => `${x.node.kind}\u001f${x.fingerprint}`),
      ys.map((y) => `${y.node.kind}\u001f${y.fingerprint}`),
    );
    const lcsX = new Map(lcs.map(([i, j]) => [i, j]));
    const lcsY = new Map(lcs.map(([i, j]) => [j, i]));
    const restX = xs.map((_, i) => i).filter((i) => !lcsX.has(i));
    const restY = ys.map((_, j) => j).filter((j) => !lcsY.has(j));
    const local = pairUnaligned(restX.map((i) => xs[i]!), restY.map((j) => ys[j]!));
    const pairY = new Map<number, number>();
    for (const [lj, li] of local) pairY.set(restY[lj]!, restX[li]!);
    const pairedX = new Set(pairY.values());

    const xToY = new Map<number, number>([...lcsX, ...[...pairY].map(([j, i]) => [i, j] as [number, number])]);
    const events: Array<{ key: number; run: () => void }> = [];
    ys.forEach((y, j) => {
      const i = lcsY.get(j);
      if (i !== undefined) events.push({ key: j, run: () => matched(xs[i]!, y) });
      else if (pairY.has(j)) {
        const x = xs[pairY.get(j)!]!;
        events.push({ key: j, run: () => compare(x, y, x.node.num !== y.node.num) });
      } else events.push({ key: j, run: () => added(y) });
    });
    xs.forEach((x, i) => {
      if (lcsX.has(i) || pairedX.has(i)) return;
      let anchor = -1;
      for (let k = i - 1; k >= 0; k -= 1) {
        if (xToY.has(k)) {
          anchor = xToY.get(k)!;
          break;
        }
      }
      events.push({ key: anchor + 0.5, run: () => removed(x) });
    });
    events.sort((p, q) => p.key - q.key);
    for (const event of events) event.run();
  };

  // 題名
  if (b.title && a.title) {
    const change = classifyTextChange(b.title.text, a.title.text);
    if (change.kind !== "NONE") emit({ kind: change.kind === "DELETE" ? "MODIFY" : change.kind, before: { locator: "題名", text: b.title.text }, after: { locator: "題名", text: a.title.text }, label: "題名", serviceTypes: [], similarity: change.similarity });
  }

  // 編・章・節・款・目 headings (keyed; a chapter emptied to 「削除」 is a DELETE).
  const containerDiff = (xs: ProvisionNode[], ys: ProvisionNode[]) => {
    const byKey = new Map(ys.map((n) => [n.key, n]));
    const seen = new Set<string>();
    for (const x of xs) {
      const y = byKey.get(x.key);
      if (!y) {
        emit({ kind: "DELETE", before: { locator: x.label, text: x.text }, after: null, label: x.label, serviceTypes: servicesIn([...x.headingPath, x.text]) });
        continue;
      }
      seen.add(y.key);
      const change = classifyTextChange(x.text, y.text);
      const deletedHeading = /^\S+\s*削除$/.test(y.text.replace(/　/g, " ")) && !/削除$/.test(x.text);
      if (deletedHeading) emit({ kind: "DELETE", before: { locator: x.label, text: x.text }, after: { locator: y.label, text: y.text }, label: x.label, serviceTypes: servicesIn([x.text]) });
      else if (change.kind !== "NONE") emit({ kind: change.kind === "DELETE" ? "MODIFY" : change.kind, before: { locator: x.label, text: x.text }, after: { locator: y.label, text: y.text }, label: y.label, serviceTypes: servicesIn([...y.headingPath, x.text, y.text]), similarity: change.similarity });
    }
    for (const y of ys) {
      if (!seen.has(y.key)) emit({ kind: "ADD", before: null, after: { locator: y.label, text: y.text }, label: y.label, serviceTypes: servicesIn([...y.headingPath, y.text]) });
    }
  };
  containerDiff(b.containers, a.containers);

  // 本則 and each 附則 (附則 identity = the amending law number).
  const rootKeys = [...new Set([...b.roots.keys(), ...a.roots.keys()])];
  for (const root of rootKeys) {
    const xs = b.roots.get(root) ?? [];
    const ys = a.roots.get(root) ?? [];
    if (xs.length === 0 && ys.length > 0 && root.startsWith("suppl:")) {
      const label = a.supplLabels.find((s) => s.key === root)?.label ?? root;
      const text = ys.map(subtreeText).join("\n");
      emit({ kind: "ADD", before: null, after: { locator: label, text }, label, serviceTypes: [], count: ys.reduce((n, y) => n + y.size, 0), reviewReason: supplReason });
      continue;
    }
    if (ys.length === 0 && xs.length > 0 && root.startsWith("suppl:")) {
      const label = b.supplLabels.find((s) => s.key === root)?.label ?? root;
      emit({ kind: "DELETE", before: { locator: label, text: xs.map(subtreeText).join("\n") }, after: null, label, serviceTypes: [], count: xs.reduce((n, x) => n + x.size, 0), reviewReason: supplReason });
      continue;
    }
    align(xs, ys);
  }

  // 別表・様式 (keyed by number / title).
  const appendixAfter = new Map(a.appendices.map((n) => [n.key, n]));
  const appendixSeen = new Set<string>();
  for (const x of b.appendices) {
    const y = appendixAfter.get(x.key);
    if (!y) {
      emit({ kind: "DELETE", before: { locator: x.label, text: x.text }, after: null, label: x.label, serviceTypes: servicesIn([x.text]) });
      continue;
    }
    appendixSeen.add(y.key);
    const change = classifyTextChange(x.text, y.text);
    if (change.kind !== "NONE") emit({ kind: change.kind === "DELETE" ? "MODIFY" : change.kind, before: { locator: x.label, text: x.text }, after: { locator: y.label, text: y.text }, label: y.label, serviceTypes: servicesIn([y.text]), similarity: change.similarity });
  }
  for (const y of a.appendices) {
    if (!appendixSeen.has(y.key)) emit({ kind: "ADD", before: null, after: { locator: y.label, text: y.text }, label: y.label, serviceTypes: servicesIn([y.text]) });
  }
  return out;
}
