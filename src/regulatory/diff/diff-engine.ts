import { RegulatoryNotFoundError, RegulatoryValidationError, UnsafeDocumentError } from "../errors.ts";
import { PLATFORM_TENANT, type EvidenceTrail } from "../evidence/evidence-trail.ts";
import { parseLawProvisions } from "../parsers/law-xml.ts";
import { openWorkbook, type WorkbookModel } from "../parsers/xlsx.ts";
import type { SourceRegistry } from "../registry/source-registry.ts";
import { parseLawDataXml } from "../sources/egov-adapter.ts";
import type { RegulatoryStore } from "../store/types.ts";
import type { DiffKind, ProvisionNode, RegulatoryDiff, SourceRevision } from "../types.ts";
import type { DiffSide } from "./common.ts";
import { diffWorkbooks } from "./form-diff.ts";
import { diffLawProvisions } from "./law-diff.ts";

export const XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

type Parsed = { format: "xlsx"; workbook: WorkbookModel } | { format: "law_xml"; provisions: ProvisionNode[] };

export interface DiffRun {
  fromRevisionId: string;
  toRevisionId: string;
  diffs: RegulatoryDiff[];
  counts: Record<DiffKind, number>;
}

/**
 * Regulatory Diff Engine: reads two immutable originals from the registry
 * (hash re-verified), parses them with the format's parser and stores the
 * deterministic structural diff. Formats the MVP cannot structure are marked
 * on the revision instead of being guessed at.
 */
export class RegulatoryDiffEngine {
  private readonly registry: SourceRegistry;
  private readonly store: RegulatoryStore;
  private readonly evidence: EvidenceTrail;

  constructor(options: { registry: SourceRegistry; store: RegulatoryStore; evidence: EvidenceTrail }) {
    this.registry = options.registry;
    this.store = options.store;
    this.evidence = options.evidence;
  }

  async parseRevision(revision: SourceRevision): Promise<Parsed> {
    if (revision.extractionStatus === "unsupported_format") {
      throw new RegulatoryValidationError(revision.extractionNote ?? "この形式は MVP の構造化対象外です。");
    }
    const bytes = await this.registry.readOriginal(revision.revisionId);
    try {
      let parsed: Parsed;
      if (revision.mediaType === XLSX_MEDIA_TYPE || /\.xlsx$/i.test(new URL(revision.retrievedFrom).pathname)) {
        parsed = { format: "xlsx", workbook: openWorkbook(bytes) };
      } else if (/xml/.test(revision.mediaType) && revision.retrievedFrom.startsWith("https://laws.e-gov.go.jp/api/2/law_data/")) {
        parsed = { format: "law_xml", provisions: parseLawProvisions(parseLawDataXml(bytes).law) };
      } else {
        await this.registry.setExtraction(revision.revisionId, "unsupported_format", `構造化に対応していない形式です（${revision.mediaType}）。`);
        throw new RegulatoryValidationError("この形式は MVP の構造化対象外です。");
      }
      if (revision.extractionStatus !== "extracted") await this.registry.setExtraction(revision.revisionId, "extracted", null);
      return parsed;
    } catch (failure) {
      if (failure instanceof RegulatoryValidationError) throw failure;
      const reason = failure instanceof UnsafeDocumentError ? failure.reason : "parse_error";
      await this.registry.setExtraction(revision.revisionId, "failed", `ファイルを安全に読み取れませんでした（${reason}）。原本は保存されています。`);
      throw new RegulatoryValidationError(`ファイルを安全に読み取れませんでした（${reason}）。`);
    }
  }

  async diffRevisions(fromRevisionId: string, toRevisionId: string, actorId = "system:diff-engine"): Promise<DiffRun> {
    if (fromRevisionId === toRevisionId) throw new RegulatoryValidationError("同じ版どうしは比較できません。");
    const from = await this.side(fromRevisionId);
    const to = await this.side(toRevisionId);
    const before = await this.parseRevision(from.revision);
    const after = await this.parseRevision(to.revision);
    let diffs: RegulatoryDiff[];
    if (before.format === "xlsx" && after.format === "xlsx") diffs = diffWorkbooks(before.workbook, after.workbook, from, to);
    else if (before.format === "law_xml" && after.format === "law_xml") diffs = diffLawProvisions(before.provisions, after.provisions, from, to);
    else throw new RegulatoryValidationError("形式の異なる資料どうしは比較できません。");

    const existing = await this.store.listDiffs({ fromRevisionId, toRevisionId });
    const counts = Object.fromEntries(["ADD", "MODIFY", "DELETE", "MOVE", "RENUMBER", "FORMAT_ONLY", "EFFECTIVE_DATE_CHANGE", "UNKNOWN"].map((k) => [k, 0])) as Record<DiffKind, number>;
    for (const diff of diffs) counts[diff.kind] += 1;
    if (existing.length === 0) {
      await this.store.putDiffs(diffs);
      await this.evidence.record(PLATFORM_TENANT, "diff_detected", actorId, `${fromRevisionId}..${toRevisionId}`, {
        fromRevisionId,
        toRevisionId,
        fromHash: from.revision.contentHash,
        toHash: to.revision.contentHash,
        total: diffs.length,
        counts,
      });
    }
    return { fromRevisionId, toRevisionId, diffs, counts };
  }

  private async side(revisionId: string): Promise<DiffSide> {
    const revision = await this.registry.require(revisionId);
    const source = await this.store.getSource(revision.sourceId);
    if (!source) throw new RegulatoryNotFoundError("source not found");
    return { source, revision };
  }
}
