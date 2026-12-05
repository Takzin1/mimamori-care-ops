/**
 * Measurement base for comparing the conventional workflow with REGULATORY PATCH.
 *
 * Nothing here is a result until it is measured: a reduction is computed only
 * when both a baseline and an MVP observation exist for the same task, and the
 * technical targets are shown as targets, never as achievements.
 */
export const MEASURED_TASKS = [
  "research", // 改定情報の調査
  "compare", // 新旧比較
  "identify_documents", // 関連書類の特定
  "edit_transcribe", // 修正・転記
  "review", // 確認
  "evidence_lookup", // 根拠資料の確認
  "total", // 総作業
] as const;
export type MeasuredTask = (typeof MEASURED_TASKS)[number];

export const MEASURED_TASK_LABEL: Record<MeasuredTask, string> = {
  research: "改定情報の調査時間",
  compare: "新旧比較時間",
  identify_documents: "関連書類の特定時間",
  edit_transcribe: "修正・転記時間",
  review: "確認時間",
  evidence_lookup: "根拠資料の確認時間",
  total: "総作業時間",
};

export const COUNTERS = ["reviewRounds", "sendBacks", "missedFixes", "wrongFixes"] as const;
export type CounterName = (typeof COUNTERS)[number];
export const COUNTER_LABEL: Record<CounterName, string> = {
  reviewRounds: "確認作業の回数",
  sendBacks: "差し戻し回数",
  missedFixes: "修正漏れ件数",
  wrongFixes: "誤修正件数",
};

/** Customer/problem fit hypotheses (CPF/PSF) the MVP must test, not assume. */
export const HYPOTHESES = {
  H1: "改定箇所の特定に時間を要している",
  H2: "関連書類の特定に時間を要している",
  H3: "転記・書類更新・再確認が負担になっている",
  H4: "ピンポイントの変更によって負担を削減できる",
  H5: "根拠資料付きの差分表示に価値がある",
  H6: "介護事業者は当該機能に対して支払意思を持つ",
} as const;
export type HypothesisId = keyof typeof HYPOTHESES;

export type MeasurementRecord =
  | {
      kind: "task_timing";
      tenantId: string;
      recordId: string;
      sessionId: string;
      mode: "baseline" | "mvp";
      task: MeasuredTask;
      durationMs: number;
      counters: Partial<Record<CounterName, number>>;
      /** observed = a person timed real work; system = derived from usage logs. */
      source: "observed" | "system";
      actorId: string;
      recordedAt: string;
      note: string | null;
    }
  | {
      kind: "hypothesis_observation";
      tenantId: string;
      recordId: string;
      hypothesisId: HypothesisId;
      verdict: "supports" | "refutes" | "unclear";
      source: "interview" | "usage_log" | "observation";
      note: string;
      actorId: string;
      recordedAt: string;
    };

export interface TaskComparison {
  task: MeasuredTask;
  label: string;
  baseline: { n: number; meanMs: number } | null;
  mvp: { n: number; meanMs: number } | null;
  /** 0..1 reduction; null unless both sides were measured. */
  reduction: number | null;
  status: "measured" | "not_measured";
}

export interface TechnicalKpis {
  /** Detected / expected over human-verified expected changes (from the regression suite). */
  verifiedChangeRecall: { detected: number; expected: number } | null;
  unintendedFieldChanges: number;
  unapprovedAutoApplied: number;
  evidenceCoverage: { withEvidence: number; applied: number };
}

export interface MeasurementReport {
  comparisons: TaskComparison[];
  counters: Array<{ counter: CounterName; label: string; baseline: number | null; mvp: number | null }>;
  hypotheses: Array<{ id: HypothesisId; statement: string; supports: number; refutes: number; unclear: number }>;
  targets: Array<{ label: string; target: string; actual: string; status: "met" | "not_met" | "not_measured" }>;
  disclaimer: string;
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function buildMeasurementReport(records: readonly MeasurementRecord[], kpis: TechnicalKpis): MeasurementReport {
  const timings = records.filter((r): r is Extract<MeasurementRecord, { kind: "task_timing" }> => r.kind === "task_timing");
  const comparisons: TaskComparison[] = MEASURED_TASKS.map((task) => {
    const side = (mode: "baseline" | "mvp") => {
      const xs = timings.filter((r) => r.task === task && r.mode === mode).map((r) => r.durationMs);
      return xs.length ? { n: xs.length, meanMs: mean(xs) } : null;
    };
    const baseline = side("baseline");
    const mvp = side("mvp");
    const reduction = baseline && mvp && baseline.meanMs > 0 ? 1 - mvp.meanMs / baseline.meanMs : null;
    return { task, label: MEASURED_TASK_LABEL[task], baseline, mvp, reduction, status: reduction === null ? "not_measured" : "measured" };
  });
  const counters = COUNTERS.map((counter) => {
    const sum = (mode: "baseline" | "mvp") => {
      const xs = timings.filter((r) => r.mode === mode && r.counters[counter] !== undefined);
      return xs.length ? xs.reduce((a, r) => a + (r.counters[counter] ?? 0), 0) : null;
    };
    return { counter, label: COUNTER_LABEL[counter], baseline: sum("baseline"), mvp: sum("mvp") };
  });
  const observations = records.filter((r): r is Extract<MeasurementRecord, { kind: "hypothesis_observation" }> => r.kind === "hypothesis_observation");
  const hypotheses = (Object.keys(HYPOTHESES) as HypothesisId[]).map((id) => ({
    id,
    statement: HYPOTHESES[id],
    supports: observations.filter((o) => o.hypothesisId === id && o.verdict === "supports").length,
    refutes: observations.filter((o) => o.hypothesisId === id && o.verdict === "refutes").length,
    unclear: observations.filter((o) => o.hypothesisId === id && o.verdict === "unclear").length,
  }));
  const total = comparisons.find((c) => c.task === "total")!;
  const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
  const targets: MeasurementReport["targets"] = [
    {
      label: "対象ユースケースの総作業時間",
      target: "70%以上削減",
      actual: total.reduction === null ? "未計測" : `${pct(total.reduction)} 削減（baseline n=${total.baseline!.n}, MVP n=${total.mvp!.n}）`,
      status: total.reduction === null ? "not_measured" : total.reduction >= 0.7 ? "met" : "not_met",
    },
    {
      label: "検証済み項目の変更検知 Recall",
      target: "100%",
      actual: kpis.verifiedChangeRecall ? `${kpis.verifiedChangeRecall.detected}/${kpis.verifiedChangeRecall.expected}` : "未計測",
      status: !kpis.verifiedChangeRecall
        ? "not_measured"
        : kpis.verifiedChangeRecall.detected === kpis.verifiedChangeRecall.expected
          ? "met"
          : "not_met",
    },
    {
      label: "変更対象外項目の意図しない変更",
      target: "0件",
      actual: `${kpis.unintendedFieldChanges}件`,
      status: kpis.unintendedFieldChanges === 0 ? "met" : "not_met",
    },
    {
      label: "未承認変更の自動適用",
      target: "0件",
      actual: `${kpis.unapprovedAutoApplied}件`,
      status: kpis.unapprovedAutoApplied === 0 ? "met" : "not_met",
    },
    {
      label: "書類変更に対する根拠資料付与率",
      target: "100%",
      actual: kpis.evidenceCoverage.applied === 0 ? "適用実績なし" : `${kpis.evidenceCoverage.withEvidence}/${kpis.evidenceCoverage.applied}`,
      status: kpis.evidenceCoverage.applied === 0 ? "not_measured" : kpis.evidenceCoverage.withEvidence === kpis.evidenceCoverage.applied ? "met" : "not_met",
    },
  ];
  return {
    comparisons,
    counters,
    hypotheses,
    targets,
    disclaimer: "数値は記録された計測のみから算出しています。未計測の項目は削減効果として表示しません。目標値は検証目標であり実績ではありません。",
  };
}
