import { append, clear, h } from "../../framework/ui/dom.ts";
import {
  MAPPING_ACTION_LABEL,
  PATCH_ACTION_LABEL,
  type DiffView,
  type DocumentView,
  type FormChangesView,
  type MappingActionName,
  type MappingFieldView,
  type MappingReviewView,
  type MeView,
  type PatchActionName,
  type PatchItemView,
  type PatchSetView,
  type SourceLinkView,
  type UpdateSummaryView,
} from "../service/views.ts";
import type { FieldValue } from "../types.ts";
import { RegulatoryClientError, type DownloadedFile, type RegulatoryHttpClient } from "./client.ts";

/**
 * REGULATORY PATCH UI — three screens:
 *   1. 改定情報        (#/)                 what changed, from when, which documents need action
 *   2. 変更箇所の確認  (#/sets/{id})        only the changed fields, why, and the official basis
 *   3. 承認・出力      (#/sets/{id}/output) apply approved changes, download documents and records
 * and, for the platform reviewer (監修者, tenant `_platform`):
 *   対応関係の確認    (#/mappings)         verify national field mappings against the official basis
 * Text is inserted as text nodes only; no inline script or style (strict CSP).
 */

export const TAGLINE = "書類のすべてではなく、変わったところだけ。";

export interface PersonaOption {
  id: string;
  label: string;
  roleLabel: string;
}

export interface RegulatoryAppOptions {
  client: RegulatoryHttpClient;
  personas?: PersonaOption[];
  currentPersona?: () => string | null;
  onPersonaChange?: (id: string) => void;
}

type Route = { screen: "updates" } | { screen: "review"; patchSetId: string } | { screen: "output"; patchSetId: string } | { screen: "mappings" };

function parseRoute(hash: string): Route {
  if (hash === "#/mappings") return { screen: "mappings" };
  const m = /^#\/sets\/([A-Za-z0-9._:-]{1,128})(\/output)?$/.exec(hash);
  if (m) return m[2] ? { screen: "output", patchSetId: m[1]! } : { screen: "review", patchSetId: m[1]! };
  return { screen: "updates" };
}

function shown(value: FieldValue): string | null {
  if (value === null || value === "") return null;
  return typeof value === "number" ? value.toLocaleString("ja-JP") : value;
}

function dateText(iso: string | null): string {
  if (!iso) return "記載なし";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${Number(m[1])}年${Number(m[2])}月${Number(m[3])}日` : iso;
}

function dateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const STATE_TEXT: Record<UpdateSummaryView["documents"][number]["state"], [string, string]> = {
  not_started: ["未着手", "fw-badge-gold"],
  in_review: ["確認中", "fw-badge-teal"],
  ready_to_apply: ["反映待ち", "fw-badge-navy"],
  done: ["完了", "fw-badge-ok"],
};

const ROLE_TEXT: Record<SourceLinkView["legalForce"], string> = {
  law: "fw-badge-navy",
  public_notice: "fw-badge-navy",
  administrative_guidance: "fw-badge-teal",
  interpretive_qa: "fw-badge-teal",
  procedural_form: "fw-badge-muted",
  reference: "fw-badge-muted",
};

function badge(text: string, tone: string) {
  return h("span", { class: `fw-badge ${tone}` }, text);
}

function external(link: SourceLinkView, text?: string) {
  return h("a", { attrs: { href: link.href, target: "_blank", rel: "noopener noreferrer" } }, text ?? link.title);
}

function saveFile(file: DownloadedFile) {
  const url = URL.createObjectURL(file.blob);
  const a = h("a", { attrs: { href: url, download: file.fileName } });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function mountRegulatoryApp(root: HTMLElement, options: RegulatoryAppOptions) {
  const { client } = options;
  let me: MeView | null = null;
  let lastPatchSetId: string | null = null;
  let filter: "attention" | "all" = "attention";
  let mappingFilter: "candidate" | "all" = "candidate";

  const main = h("main", { class: "fw-main fw-stack", attrs: { id: "main", tabindex: -1 } });
  const toast = h("div", { class: "fw-toast", attrs: { role: "status", "aria-live": "polite" } });
  const nav = h("nav", { class: "rp-nav", attrs: { "aria-label": "画面" } });

  function showToast(message: string) {
    toast.textContent = message;
    toast.classList.add("is-visible");
    setTimeout(() => toast.classList.remove("is-visible"), 3200);
  }

  function errorBox(failure: unknown) {
    const message = failure instanceof RegulatoryClientError ? failure.message : "処理できませんでした。もう一度お試しください。";
    return h("p", { class: "fw-inline-error", attrs: { role: "alert" } }, message);
  }

  /** Runs an action, shows its error next to `holder`, then re-renders. */
  async function run(holder: HTMLElement, button: HTMLButtonElement | null, task: () => Promise<string | void>) {
    holder.querySelector(".fw-inline-error")?.remove();
    if (button) button.disabled = true;
    try {
      const message = await task();
      if (message) showToast(message);
      await render();
    } catch (failure) {
      holder.appendChild(errorBox(failure));
      if (button) button.disabled = false;
    }
  }

  function header() {
    const personaSelect = options.personas?.length
      ? h(
          "div",
          { class: "rp-persona" },
          h("label", { attrs: { for: "rp-persona" } }, "操作する人（検証用）"),
          (() => {
            const select = h(
              "select",
              { attrs: { id: "rp-persona" }, on: { change: () => options.onPersonaChange?.(select.value) } },
              ...options.personas!.map((p) => h("option", { attrs: { value: p.id, selected: options.currentPersona?.() === p.id } }, `${p.label}｜${p.roleLabel}`)),
            );
            return select;
          })(),
        )
      : null;
    return h(
      "header",
      { class: "fw-header" },
      h("div", { class: "fw-header-row" }, h("a", { class: "fw-brand", attrs: { href: "#/" } }, "REGULATORY PATCH"), h("span", {}, "見守りくん 書類改定"), personaSelect),
      h("p", { class: "rp-tagline" }, TAGLINE),
      nav,
    );
  }

  function renderNav(route: Route) {
    clear(nav);
    const item = (href: string | null, text: string, active: boolean) =>
      h("a", { class: active ? "is-active" : undefined, attrs: { href: href ?? "#/", "aria-current": active ? "page" : null, "aria-disabled": href ? null : "true" } }, text);
    if (route.screen === "mappings") {
      nav.appendChild(item("#/mappings", "対応関係の確認（全国共通）", true));
      return;
    }
    const target = route.screen === "updates" ? lastPatchSetId : route.patchSetId;
    append(nav, [
      item("#/", "1. 改定情報", route.screen === "updates"),
      item(target ? `#/sets/${target}` : null, "2. 変更箇所の確認", route.screen === "review"),
      item(target ? `#/sets/${target}/output` : null, "3. 承認・出力", route.screen === "output"),
    ]);
  }

  // ── screen 1 ───────────────────────────────────────────────────────

  async function renderUpdates(target: DocumentFragment) {
    const updates = await client.updates();
    append(target, [
      h("h1", { class: "fw-h1", attrs: { tabindex: -1 } }, "改定情報"),
      h("p", { class: "fw-lead" }, "公式資料から見つかった改定と、対応が必要な書類です。"),
    ]);
    if (!updates.length) append(target, [h("p", { class: "fw-empty" }, "登録されている改定情報はありません。")]);
    for (const update of updates) target.appendChild(updateCard(update));
  }

  function updateCard(update: UpdateSummaryView) {
    const card = h("section", { class: "fw-card fw-stack", attrs: { "aria-labelledby": `u-${update.updateId}` } });
    append(card, [
      h("h2", { class: "fw-h2", attrs: { id: `u-${update.updateId}` } }, update.title),
      h(
        "dl",
        { class: "fw-dl" },
        h("dt", {}, "公表日"),
        h("dd", {}, dateText(update.publishedAt), update.publishedAtBasis ? h("span", { class: "fw-hint" }, ` ${update.publishedAtBasis}`) : null),
        h("dt", {}, "適用開始日"),
        h("dd", {}, dateText(update.effectiveAt), update.effectiveAtBasis ? h("span", { class: "fw-hint" }, ` ${update.effectiveAtBasis}`) : null),
        h("dt", {}, "対象サービス"),
        h("dd", {}, update.serviceTypes.join("、") || "—"),
        h("dt", {}, "対応が必要な書類"),
        h("dd", {}, `${update.documents.filter((d) => d.state !== "done").length} 件（未着手 ${update.documentsNotStarted} 件）`),
        h("dt", {}, "未確認の項目"),
        h("dd", {}, h("strong", {}, `${update.unreviewedCount} 件`)),
        h("dt", {}, "様式の変更"),
        h("dd", {}, `${update.diffCount} 件を検出（うち人の確認が必要 ${update.diffsRequiringReview} 件）`),
      ),
      h("p", { class: "fw-lead" }, update.summary),
    ]);

    const sources = h("ul", { class: "fw-hits" });
    for (const s of update.sources) {
      const role = s.role === "new_form" ? "新しい様式" : s.role === "old_form" ? "以前の様式" : "根拠資料";
      const download = h("button", { class: "fw-btn rp-btn-plain", attrs: { type: "button" } }, "保存した原本を取得");
      download.addEventListener("click", () => void run(card, download, async () => saveFile(await client.sourceOriginal(s.revisionId))));
      sources.appendChild(
        h(
          "li",
          { class: "fw-hit" },
          h("p", { class: "fw-hit-meta" }, badge(role, "fw-badge-navy"), badge(s.legalForceLabel, ROLE_TEXT[s.legalForce])),
          h("span", { class: "fw-hit-title" }, external(s)),
          h("span", { class: "rp-hash" }, `取得 ${dateTime(s.retrievedAt)}・SHA-256 ${s.contentHash.slice(0, 16)}…`),
          h("div", { class: "rp-actions" }, download),
        ),
      );
    }
    append(card, [h("h3", { class: "fw-h3" }, "公式資料"), sources]);

    const docs = h("ul", { class: "fw-hits" });
    for (const d of update.documents) {
      const [label, tone] = STATE_TEXT[d.state];
      const actions = h("div", { class: "rp-actions" });
      if (d.patchSetId) {
        actions.appendChild(h("a", { class: "fw-btn fw-btn-primary", attrs: { href: `#/sets/${d.patchSetId}` } }, "変更箇所を確認する"));
      } else if (me?.can.prepare) {
        const start = h("button", { class: "fw-btn fw-btn-primary", attrs: { type: "button" } }, "変更箇所を確認する");
        start.addEventListener("click", () =>
          void run(card, start, async () => {
            const set = await client.startMigration({ updateId: update.updateId, sourceDocumentId: d.documentId, serviceType: update.serviceTypes[0] ?? "" });
            lastPatchSetId = set.patchSetId;
            location.hash = `#/sets/${set.patchSetId}`;
          }),
        );
        actions.appendChild(start);
      }
      docs.appendChild(
        h(
          "li",
          { class: "fw-hit" },
          h("p", { class: "fw-hit-meta" }, badge(label, tone), d.synthetic ? badge("架空データ", "fw-badge-gold") : null),
          h("span", { class: "fw-hit-title" }, d.title),
          h("span", { class: "fw-hit-summary" }, d.patchSetId ? `未確認 ${d.openItems} 件・反映待ち ${d.approvedNotApplied} 件・反映済み ${d.appliedItems} 件` : "まだ確認を始めていません。"),
          actions,
        ),
      );
    }
    append(card, [h("h3", { class: "fw-h3" }, "この改定の対象になる書類"), update.documents.length ? docs : h("p", { class: "fw-empty" }, "対象の書類はまだ登録されていません。")]);
    if (me?.can.prepare && update.affectedTemplates.length) card.appendChild(uploadForm(update, card));
    return card;
  }

  function uploadForm(update: UpdateSummaryView, card: HTMLElement) {
    const id = (s: string) => `${s}-${update.updateId.replace(/[^A-Za-z0-9-]/g, "")}`;
    const template = h("select", { class: "fw-input", attrs: { id: id("tpl") } }, ...update.affectedTemplates.map((t) => h("option", { attrs: { value: t.templateId } }, t.title)));
    const title = h("input", { class: "fw-input", attrs: { id: id("title"), maxlength: 200, required: true, autocomplete: "off" } });
    const jurisdiction = h("input", { class: "fw-input", attrs: { id: id("jur"), inputmode: "numeric", pattern: "[0-9]{6}", placeholder: "例：131016", autocomplete: "off" } });
    const fileInput = h("input", { class: "fw-input", attrs: { id: id("file"), type: "file", accept: ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", required: true } });
    const confirm = h("input", { attrs: { id: id("ok"), type: "checkbox" } });
    const submit = h("button", { class: "fw-btn fw-btn-primary", attrs: { type: "submit" } }, "書類を登録する");
    const form = h(
      "form",
      { class: "rp-form" },
      h("h3", { class: "fw-h3" }, "記入済みの書類を登録する"),
      h("div", { class: "fw-field" }, h("label", { class: "fw-label", attrs: { for: id("tpl") } }, "書類の様式"), template),
      h("div", { class: "fw-field" }, h("label", { class: "fw-label", attrs: { for: id("title") } }, "書類名"), title),
      h(
        "div",
        { class: "fw-field" },
        h("label", { class: "fw-label", attrs: { for: id("jur") } }, "提出先の自治体（地方公共団体コード6桁・わからなければ空欄）"),
        jurisdiction,
        h("p", { class: "fw-hint" }, "空欄の場合、自治体ごとの取扱いがある項目は保留になります。"),
      ),
      h("div", { class: "fw-field" }, h("label", { class: "fw-label", attrs: { for: id("file") } }, "Excel ファイル（.xlsx）"), fileInput),
      h("label", { class: "fw-choice", attrs: { for: id("ok") } }, confirm, h("span", {}, "実在の利用者・職員の情報を含まない架空のデータです（検証版のため）。")),
      h("div", { class: "fw-actions" }, submit),
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const file = fileInput.files?.[0];
      void run(form, submit, async () => {
        if (!file) throw new RegulatoryClientError(400, "INPUT", "ファイルを選んでください。", null);
        if (!confirm.checked) throw new RegulatoryClientError(400, "INPUT", "架空のデータであることを確認してください。", null);
        const code = jurisdiction.value.trim();
        await client.upload(file, { templateId: template.value, title: title.value.trim(), jurisdiction: code ? `local:${code}` : "unknown" });
        return "書類を登録しました。";
      });
    });
    void card;
    return form;
  }

  // ── screen 2 ───────────────────────────────────────────────────────

  function valueRow(label: string, value: FieldValue, tone: string) {
    const text = shown(value);
    return [h("dt", {}, label), h("dd", { class: text === null ? "rp-empty" : tone }, text ?? "（空欄）")];
  }

  function basis(item: PatchItemView) {
    const box = h("div", { class: "rp-basis" });
    if (item.source) {
      append(box, [
        h("p", { class: "fw-hit-meta" }, h("span", {}, "根拠"), badge(item.source.legalForceLabel, ROLE_TEXT[item.source.legalForce])),
        h("p", { class: "fw-note" }, external(item.source, `${item.source.title}`), item.source.locator ? `　${item.source.locator}` : ""),
      ]);
    } else {
      box.appendChild(h("p", { class: "fw-note" }, "根拠資料が対応付けられていません。"));
    }
    if (item.mapping) {
      box.appendChild(
        h("p", { class: "fw-meta" }, item.mapping.reviewStatus === "verified" ? `対応関係：確認済み（${item.mapping.verifiedBy}・${dateTime(item.mapping.verifiedAt)}）` : "対応関係：未確認の候補（書き換えには使いません）"),
      );
    }
    return box;
  }

  function changeBlock(diff: DiffView, open = false) {
    return h(
      "details",
      { class: `rp-change${diff.requiresHumanReview ? " is-review" : ""}`, attrs: { open } },
      h("summary", {}, `${diff.kindLabel}：${diff.label}`),
      diff.beforeText ? h("p", { class: "rp-pre rp-del" }, diff.beforeText) : null,
      diff.afterText ? h("p", { class: "rp-pre rp-ins" }, diff.afterText) : null,
      diff.reviewReason ? h("p", { class: "fw-note" }, `確認が必要な理由：${diff.reviewReason}`) : null,
      h("p", { class: "fw-meta" }, "根拠：", external(diff.source, `${diff.source.title}（${diff.source.legalForceLabel}）`), diff.after ? `　${diff.after}` : ""),
    );
  }

  function actionForm(item: PatchItemView, action: PatchActionName, holder: HTMLElement) {
    const p = item.patch;
    const form = h("form", { class: "rp-form" });
    let valueInput: HTMLInputElement | HTMLSelectElement | null = null;
    const fid = `${action}-${p.patchId}`;
    if (action === "modify") {
      const current = shown(p.afterValue ?? p.suggestedValue) ?? "";
      valueInput = item.choices.length
        ? h("select", { class: "fw-input", attrs: { id: fid } }, h("option", { attrs: { value: "" } }, "選んでください"), ...item.choices.map((c) => h("option", { attrs: { value: c, selected: c === current } }, c)))
        : h("input", { class: "fw-input", attrs: { id: fid, value: typeof (p.afterValue ?? p.suggestedValue) === "number" ? String(p.afterValue ?? p.suggestedValue) : current, autocomplete: "off", maxlength: 1000 } });
      append(form, [h("div", { class: "fw-field" }, h("label", { class: "fw-label", attrs: { for: fid } }, `「${p.targetField.label}」に入れる値`), valueInput)]);
    }
    const needsReason = action === "reject" || action === "hold" || action === "reopen" || action === "rollback" || action === "modify";
    const reason = needsReason ? h("textarea", { class: "fw-input", attrs: { id: `${fid}-r`, maxlength: 1000 } }) : null;
    if (reason) append(form, [h("div", { class: "fw-field" }, h("label", { class: "fw-label", attrs: { for: `${fid}-r` } }, action === "modify" ? "修正の理由（任意）" : "理由"), reason)]);
    const submit = h("button", { class: "fw-btn fw-btn-primary", attrs: { type: "submit" } }, `${PATCH_ACTION_LABEL[action]}する`);
    const cancel = h("button", { class: "fw-btn rp-btn-plain", attrs: { type: "button" } }, "やめる");
    cancel.addEventListener("click", () => form.remove());
    append(form, [h("div", { class: "fw-actions" }, submit, cancel)]);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void run(form, submit, async () => {
        let value: FieldValue | undefined;
        if (valueInput) {
          const raw = valueInput.value.trim();
          value = raw === "" ? null : p.targetField && /^-?[0-9,]+(\.[0-9]+)?$/.test(raw) && typeof (p.suggestedValue ?? p.afterValue) === "number" ? Number(raw.replace(/,/g, "")) : raw;
        }
        await client.act(p.patchId, action, { expectedUpdatedAt: p.updatedAt, ...(value !== undefined ? { value } : {}), ...(reason?.value.trim() ? { reason: reason.value.trim() } : {}) });
        return `${PATCH_ACTION_LABEL[action]}しました。`;
      });
    });
    holder.querySelector(".rp-form")?.remove();
    holder.appendChild(form);
    (valueInput ?? reason)?.focus();
  }

  function itemCard(item: PatchItemView, tag: "li" | "div" = "li") {
    const p = item.patch;
    const attention = p.status === "REVIEW_REQUIRED" || p.status === "DETECTED" || p.status === "MAPPED" || p.onHold;
    const done = p.status === "APPLIED" || p.status === "REJECTED" || p.status === "ROLLED_BACK";
    const card = h(tag, { class: `rp-item${attention ? " is-attention" : ""}${done ? " is-done" : ""}` });
    const tone = p.status === "APPLIED" ? "fw-badge-ok" : p.status === "REJECTED" ? "fw-badge-muted" : attention ? "fw-badge-gold" : "fw-badge-teal";
    append(card, [
      h("div", { class: "rp-item-head" }, h("h3", { class: "rp-item-title" }, p.targetField.label), badge(item.statusLabel, tone), item.policyLabel ? badge(item.policyLabel, "fw-badge-navy") : null),
      h("p", { class: "rp-path" }, p.targetField.fieldPath),
      h(
        "dl",
        { class: "rp-diff" },
        ...valueRow("旧様式の記入内容", p.suggestedValue, "rp-ref"),
        ...valueRow("新様式の現在の値", p.beforeValue, p.afterValue !== null ? "rp-del" : "rp-ref"),
        ...valueRow(p.status === "APPLIED" ? "新様式に入れた値" : "新様式に入れる値", p.afterValue, "rp-ins"),
      ),
      h("p", { class: "fw-note" }, `説明：${p.rationale}`),
      p.reviewReasons.length ? h("ul", { class: "rp-reasons" }, ...p.reviewReasons.map((r) => h("li", {}, r))) : null,
      p.decisionNote ? h("p", { class: "fw-meta" }, `判断メモ：${p.decisionNote}`) : null,
      p.approvedBy ? h("p", { class: "fw-meta" }, `承認：${p.approvedBy}（${dateTime(p.approvedAt)}）`) : null,
      basis(item),
      item.diff ? changeBlock(item.diff) : null,
    ]);
    if (item.allowedActions.length) {
      const actions = h("div", { class: "rp-actions" });
      for (const action of item.allowedActions) {
        const cls = action === "approve" ? "rp-btn-approve" : action === "reject" || action === "rollback" ? "rp-btn-reject" : "rp-btn-plain";
        const button = h("button", { class: `fw-btn ${cls}`, attrs: { type: "button" } }, PATCH_ACTION_LABEL[action]);
        button.addEventListener("click", () => {
          if (action === "approve" || action === "release") {
            void run(card, button, async () => {
              await client.act(p.patchId, action, { expectedUpdatedAt: p.updatedAt });
              return `${PATCH_ACTION_LABEL[action]}しました。`;
            });
          } else actionForm(item, action, card);
        });
        actions.appendChild(button);
      }
      card.appendChild(actions);
    }
    return card;
  }

  function counts(view: PatchSetView) {
    const c = view.counts;
    const entries: Array<[string, number]> = [
      ["変更案（承認待ち）", c.PATCH_PROPOSED],
      ["入力・確認が必要", c.REVIEW_REQUIRED + c.DETECTED + c.MAPPED],
      ["承認済み（未反映）", c.APPROVED],
      ["反映済み", c.APPLIED],
      ["却下", c.REJECTED],
      ["保留中", view.heldCount],
    ];
    return h("ul", { class: "rp-counts" }, ...entries.map(([label, n]) => h("li", {}, label, h("strong", {}, String(n)))));
  }

  function formChanges(changes: FormChangesView, service: string) {
    const section = h("section", { class: "fw-stack", attrs: { "aria-labelledby": "form-changes" } });
    append(section, [
      h("h2", { class: "fw-h2", attrs: { id: "form-changes" } }, "様式の変更点（参考）"),
      h("p", { class: "fw-note" }, `この書類で使うシートの変更と、「${service}」に関係する変更だけを表示しています。赤は以前の様式、緑は新しい様式です。`),
      ...changes.related.map((d) => changeBlock(d, d.serviceTypes.includes(service))),
    ]);
    if (changes.otherCount) {
      section.appendChild(
        h(
          "details",
          {},
          h("summary", {}, `その他の変更 ${changes.otherCount} 件（記入しない計算用シート等）`),
          h("ul", {}, ...changes.others.map((o) => h("li", {}, `${o.group}：${o.count} 件`))),
        ),
      );
    }
    if (changes.otherServiceCount) section.appendChild(h("p", { class: "fw-meta" }, `他のサービスだけに関係する変更 ${changes.otherServiceCount} 件は表示していません。`));
    return section;
  }

  /** Items held because their national mapping is not verified yet; re-proposing picks up new verifications. */
  function waitingOnMappings(view: PatchSetView) {
    const waiting = view.items.filter((i) => i.patch.status === "MAPPED" || i.patch.status === "DETECTED").length;
    if (!waiting) return null;
    const box = h(
      "div",
      { class: "fw-card fw-stack" },
      h("p", { class: "fw-warning" }, `対応関係が確認されていない項目が ${waiting} 件あります。全国共通の対応関係が確認されるまで、これらの項目は書き換えません。`),
    );
    if (me?.can.prepare && view.sourceDocument) {
      const source = view.sourceDocument;
      const refresh = h("button", { class: "fw-btn rp-btn-plain", attrs: { type: "button" } }, "最新の確認状況で変更案を作り直す");
      refresh.addEventListener("click", () =>
        void run(box, refresh, async () => {
          const next = await client.startMigration({ updateId: view.updateId, sourceDocumentId: source.documentId, serviceType: view.serviceType });
          const still = next.items.filter((i) => i.patch.status === "MAPPED" || i.patch.status === "DETECTED").length;
          return still < waiting ? `${waiting - still} 件の変更案を作り直しました。` : "新しく確認された対応関係はありません。";
        }),
      );
      box.appendChild(refresh);
    }
    return box;
  }

  async function renderReview(target: DocumentFragment, patchSetId: string) {
    const view = await client.patchSet(patchSetId);
    lastPatchSetId = view.patchSetId;
    const visible = filter === "attention" ? view.items.filter((i) => i.allowedActions.length || ["REVIEW_REQUIRED", "DETECTED", "MAPPED", "PATCH_PROPOSED", "APPROVED"].includes(i.patch.status)) : view.items;
    const chip = (key: typeof filter, text: string) => {
      const b = h("button", { class: `fw-chip${filter === key ? " is-active" : ""}`, attrs: { type: "button", "aria-pressed": filter === key } }, text);
      b.addEventListener("click", () => {
        filter = key;
        void render();
      });
      return b;
    };
    append(target, [
      h("h1", { class: "fw-h1", attrs: { tabindex: -1 } }, "変更箇所の確認"),
      h("p", { class: "rp-message" }, TAGLINE),
      h(
        "dl",
        { class: "fw-dl" },
        h("dt", {}, "改定"),
        h("dd", {}, view.updateTitle),
        h("dt", {}, "適用開始日"),
        h("dd", {}, dateText(view.effectiveAt)),
        h("dt", {}, "対象の書類"),
        h("dd", {}, view.sourceDocument?.title ?? "—"),
        h("dt", {}, "作成する書類"),
        h("dd", {}, `${view.targetDocument.templateTitle}（公式様式に移行）`),
        h("dt", {}, "サービス"),
        h("dd", {}, view.serviceType),
      ),
      counts(view),
      waitingOnMappings(view),
      h("p", { class: "fw-note" }, "承認しただけでは書類は変わりません。「3. 承認・出力」で反映すると、新しい版の書類が作られます。"),
      h("div", { class: "fw-chips" }, chip("attention", "対応が必要な項目"), chip("all", `すべて（${view.items.length}）`)),
      visible.length ? h("ul", { class: "fw-hits" }, ...visible.map((item) => itemCard(item))) : h("p", { class: "fw-empty" }, "対応が必要な項目はありません。"),
      h("a", { class: "fw-btn fw-btn-secondary fw-btn-block", attrs: { href: `#/sets/${view.patchSetId}/output` } }, "承認・出力へ進む"),
      formChanges(view.formChanges, view.serviceType),
    ]);
  }

  // ── screen 3 ───────────────────────────────────────────────────────

  function downloadButton(label: string, holder: HTMLElement, get: () => Promise<DownloadedFile>) {
    const button = h("button", { class: "fw-btn rp-btn-plain fw-btn-block", attrs: { type: "button" } }, label);
    button.addEventListener("click", () => void run(holder, button, async () => saveFile(await get())));
    return button;
  }

  function versionsTable(doc: DocumentView, holder: HTMLElement) {
    return h(
      "table",
      { class: "rp-table" },
      h("thead", {}, h("tr", {}, h("th", {}, "版"), h("th", {}, "内容"), h("th", {}, "作成者・日時"), h("th", {}, "SHA-256"), h("th", {}, ""))),
      h(
        "tbody",
        {},
        ...doc.versions
          .slice()
          .reverse()
          .map((v) =>
            h(
              "tr",
              {},
              h("td", {}, `第${v.version}版`),
              h("td", {}, v.reasonLabel, v.patchIds.length ? `（${v.patchIds.length}項目）` : ""),
              h("td", {}, `${v.createdBy}`, h("br"), dateTime(v.createdAt)),
              h("td", { class: "rp-hash" }, `${v.contentHash.slice(0, 16)}…`),
              h("td", {}, downloadButton("取得", holder, () => client.documentFile(doc.documentId, v.version))),
            ),
          ),
      ),
    );
  }

  async function renderOutput(screen: DocumentFragment, patchSetId: string) {
    const [view, report] = await Promise.all([client.patchSet(patchSetId), client.report()]);
    lastPatchSetId = view.patchSetId;
    const section = h("section", { class: "fw-stack" });
    append(screen, [h("h1", { class: "fw-h1", attrs: { tabindex: -1 } }, "承認・出力"), counts(view), section]);

    const applyBox = h("div", { class: "fw-card fw-stack" });
    append(applyBox, [
      h("h2", { class: "fw-h2" }, "書類に反映する"),
      h("p", { class: "fw-note" }, "承認済みで保留していない項目だけを書き込みます。書き込んだ欄以外（数式・書式・他のシート）が変わらないことを確認してから、新しい版として保存します。前の版はそのまま残ります。"),
    ]);
    if (me?.can.decide && view.readyToApply > 0) {
      const apply = h("button", { class: "fw-btn fw-btn-primary fw-btn-block", attrs: { type: "button" } }, `承認済みの ${view.readyToApply} 件を書類に反映する`);
      apply.addEventListener("click", () =>
        void run(applyBox, apply, async () => {
          const result = await client.apply(view.patchSetId);
          const reopened = result.skipped.filter((s) => s.reason === "reopened").length;
          return result.version ? `第${result.version}版を作成しました（${result.applied}項目）。${reopened ? `${reopened}項目は再確認に戻りました。` : ""}` : `反映できる項目はありませんでした。${reopened ? `${reopened}項目は再確認に戻りました。` : ""}`;
        }),
      );
      applyBox.appendChild(apply);
    } else {
      applyBox.appendChild(h("p", { class: "fw-empty" }, me?.can.decide ? "反映待ちの項目はありません。" : "反映は承認者（管理者）が行います。"));
    }
    if (view.counts.REVIEW_REQUIRED + view.counts.DETECTED + view.counts.MAPPED + view.counts.PATCH_PROPOSED > 0) {
      applyBox.appendChild(h("p", { class: "fw-warning" }, `まだ確認が終わっていない項目が ${view.counts.REVIEW_REQUIRED + view.counts.DETECTED + view.counts.MAPPED + view.counts.PATCH_PROPOSED} 件あります。`));
    }
    section.appendChild(applyBox);

    const target = view.targetDocument;
    const downloads = h("div", { class: "fw-card fw-stack" });
    append(downloads, [
      h("h2", { class: "fw-h2" }, "出力"),
      h(
        "div",
        { class: "rp-downloads" },
        downloadButton(`更新後の書類（第${target.currentVersion}版・Excel）`, downloads, () => client.documentFile(target.documentId, "current")),
        downloadButton("公式様式（記入前・第1版）", downloads, () => client.documentFile(target.documentId, 1)),
        view.sourceDocument ? downloadButton("更新前の書類（以前の様式）", downloads, () => client.documentFile(view.sourceDocument!.documentId, "current")) : null,
        downloadButton("変更履歴（CSV）", downloads, () => client.exportFile(view.patchSetId, "history.csv")),
        downloadButton("変更履歴（JSON）", downloads, () => client.exportFile(view.patchSetId, "history.json")),
        downloadButton("証跡（JSON）", downloads, () => client.exportFile(view.patchSetId, "evidence.json")),
      ),
      h("p", { class: "fw-note" }, "公式様式の内容（見出し・数式・書式）は変更していません。入力欄に値を入れただけの書類です。証跡は監査対応を支援するもので、法令への適合を保証するものではありません。"),
      h("h3", { class: "fw-h3" }, "書類の版"),
      versionsTable(target, downloads),
    ]);
    section.appendChild(downloads);

    const applied = view.items.filter((i) => i.patch.status === "APPLIED" || i.patch.status === "ROLLED_BACK");
    if (applied.length) {
      // One line per item; opening it shows the details and 「取り消す」.
      const list = h(
        "ul",
        { class: "rp-applied" },
        ...applied.map((item) => h("li", {}, h("details", {}, h("summary", {}, h("span", {}, item.patch.targetField.label), h("span", { class: "rp-applied-value" }, shown(item.patch.afterValue) ?? "（空欄）")), itemCard(item, "div")))),
      );
      append(section, [h("h2", { class: "fw-h2" }, `反映した項目（${applied.length}項目・開くと根拠の確認と取り消しができます）`), list]);
    }

    const r = report.report as { targets: Array<{ label: string; target: string; actual: string; status: string }>; disclaimer: string };
    const statusText: Record<string, string> = { met: "達成", not_met: "未達", not_measured: "未計測" };
    append(section, [
      h(
        "section",
        { class: "fw-card fw-stack" },
        h("h2", { class: "fw-h2" }, "検証指標（実測のみ）"),
        h(
          "table",
          { class: "rp-table" },
          h("thead", {}, h("tr", {}, h("th", {}, "指標"), h("th", {}, "目標"), h("th", {}, "結果"), h("th", {}, "状態"))),
          h("tbody", {}, ...r.targets.map((t) => h("tr", {}, h("td", {}, t.label), h("td", {}, t.target), h("td", {}, t.actual), h("td", {}, statusText[t.status] ?? t.status)))),
        ),
        h("p", { class: "fw-note" }, r.disclaimer),
        h("p", { class: "fw-note" }, report.recallBasis),
      ),
    ]);
  }

  // ── platform: 対応関係の確認（監修者） ─────────────────────────────

  function fieldText(field: MappingFieldView) {
    return `${field.label}（${field.fieldPath}）`;
  }

  function officialLabels(field: MappingFieldView) {
    return field.officialLabels.length ? field.officialLabels.map((l) => `${l.ref}「${l.text}」`).join("　") : "—";
  }

  function mappingActionForm(view: MappingReviewView, action: MappingActionName, holder: HTMLElement) {
    const form = h("form", { class: "rp-form" });
    const fid = `${action}-${view.mappingId}`;
    let confirm: HTMLInputElement | null = null;
    let text: HTMLTextAreaElement;
    if (action === "verify") {
      confirm = h("input", { attrs: { type: "checkbox", id: `${fid}-c`, required: true } });
      text = h("textarea", { class: "fw-input", attrs: { id: `${fid}-r`, maxlength: 1000 } });
      append(form, [
        h(
          "div",
          { class: "fw-field rp-check" },
          confirm,
          h("label", { attrs: { for: `${fid}-c` } }, "旧様式・新様式の公式ファイルの該当欄と、根拠資料の該当箇所を確認し、この対応関係で記入内容を移してよいと判断しました。"),
        ),
        h("div", { class: "fw-field" }, h("label", { class: "fw-label", attrs: { for: `${fid}-r` } }, "確認メモ（任意）"), text),
      ]);
    } else {
      text = h("textarea", { class: "fw-input", attrs: { id: `${fid}-r`, maxlength: 1000, required: true } });
      append(form, [h("div", { class: "fw-field" }, h("label", { class: "fw-label", attrs: { for: `${fid}-r` } }, action === "reject" ? "却下の理由" : "取り消しの理由"), text)]);
    }
    const submit = h("button", { class: `fw-btn ${action === "verify" ? "rp-btn-approve" : "rp-btn-reject"}`, attrs: { type: "submit" } }, action === "verify" ? "確認済みにする" : `${MAPPING_ACTION_LABEL[action]}する`);
    const cancel = h("button", { class: "fw-btn rp-btn-plain", attrs: { type: "button" } }, "やめる");
    cancel.addEventListener("click", () => form.remove());
    append(form, [h("div", { class: "fw-actions" }, submit, cancel)]);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void run(form, submit, async () => {
        const value = text.value.trim();
        if (confirm && !confirm.checked) throw new RegulatoryClientError(400, "CONFIRM_REQUIRED", "確認した内容にチェックを入れてください。", null);
        if (action !== "verify" && !value) throw new RegulatoryClientError(400, "REASON_REQUIRED", "理由を入力してください。", null);
        await client.reviewMapping(view.mappingId, action, { expectedVersion: view.mappingVersion, ...(action === "verify" ? (value ? { note: value } : {}) : { reason: value }) });
        return action === "verify" ? "確認済みにしました。" : `${MAPPING_ACTION_LABEL[action]}しました。`;
      });
    });
    holder.querySelector(".rp-form")?.remove();
    holder.appendChild(form);
    (confirm ?? text).focus();
  }

  function mappingCard(view: MappingReviewView) {
    const attention = view.reviewStatus === "candidate";
    const card = h("li", { class: `rp-item${attention ? " is-attention" : ""}${view.reviewStatus === "rejected" ? " is-done" : ""}` });
    const tone = view.reviewStatus === "verified" ? "fw-badge-ok" : view.reviewStatus === "rejected" ? "fw-badge-muted" : "fw-badge-gold";
    const noteLabel = view.reviewStatus === "verified" ? "確認メモ" : view.reviewStatus === "rejected" ? "却下の理由" : "前回の確認を取り消した理由";
    const scope = view.jurisdiction === "national" ? "全国共通" : `自治体（${view.jurisdiction.replace(/^local:/, "")}）`;
    append(card, [
      h("div", { class: "rp-item-head" }, h("h3", { class: "rp-item-title" }, view.target.label), badge(view.statusLabel, tone), badge(view.policyLabel, "fw-badge-navy")),
      h("p", { class: "rp-path" }, `${view.target.templateTitle}　${view.target.fieldPath}`),
      h(
        "dl",
        { class: "rp-diff" },
        h("dt", {}, "旧様式の項目"),
        h("dd", { class: view.from ? "rp-ref" : "rp-empty" }, view.from ? fieldText(view.from) : "（旧様式になし・新設の項目）"),
        h("dt", {}, "新様式の項目"),
        h("dd", { class: "rp-ins" }, fieldText(view.target)),
        view.from ? h("dt", {}, "旧様式の見出し") : null,
        view.from ? h("dd", {}, officialLabels(view.from)) : null,
        h("dt", {}, "新様式の見出し"),
        h("dd", {}, officialLabels(view.target)),
      ),
      h("p", { class: "fw-note" }, `理由：${view.rationale}`),
      view.target.note ? h("p", { class: "fw-note" }, `記入上の注意：${view.target.note}`) : null,
      view.requirement ? h("p", { class: "fw-note" }, `根拠の要件：${view.requirement.summary}（${view.requirement.locator}）`) : null,
      view.source
        ? h("div", { class: "rp-basis" }, h("p", { class: "fw-hit-meta" }, h("span", {}, "根拠"), badge(view.source.legalForceLabel, ROLE_TEXT[view.source.legalForce])), h("p", { class: "fw-note" }, external(view.source), view.source.locator ? `　${view.source.locator}` : ""))
        : h("div", { class: "rp-basis" }, h("p", { class: "fw-note" }, "根拠資料が対応付けられていません。")),
      h(
        "p",
        { class: "fw-meta" },
        `適用：${scope}${view.serviceType ? `・${view.serviceType}` : ""}・${view.validFrom ? dateText(view.validFrom) : "期限なし"}〜${view.validTo ? dateText(view.validTo) : ""}`,
        h("br"),
        `提案：${view.proposedBy}`,
        view.verifiedBy ? `　${view.reviewStatus === "rejected" ? "却下" : "確認"}：${view.verifiedBy}（${dateTime(view.verifiedAt)}）` : "",
      ),
      view.reviewNote ? h("p", { class: "fw-meta" }, `${noteLabel}：${view.reviewNote}`) : null,
      view.diff ? changeBlock(view.diff) : null,
      view.blockedReason ? h("p", { class: "fw-note" }, view.blockedReason) : null,
    ]);
    if (view.allowedActions.length) {
      const actions = h("div", { class: "rp-actions" });
      for (const action of view.allowedActions) {
        const button = h("button", { class: `fw-btn ${action === "verify" ? "rp-btn-approve" : action === "reject" ? "rp-btn-reject" : "rp-btn-plain"}`, attrs: { type: "button" } }, MAPPING_ACTION_LABEL[action]);
        button.addEventListener("click", () => mappingActionForm(view, action, card));
        actions.appendChild(button);
      }
      card.appendChild(actions);
    }
    return card;
  }

  async function renderMappings(target: DocumentFragment) {
    const list = await client.mappings();
    const visible = mappingFilter === "candidate" ? list.mappings.filter((m) => m.reviewStatus === "candidate") : list.mappings;
    const chip = (key: typeof mappingFilter, text: string) => {
      const b = h("button", { class: `fw-chip${mappingFilter === key ? " is-active" : ""}`, attrs: { type: "button", "aria-pressed": mappingFilter === key } }, text);
      b.addEventListener("click", () => {
        mappingFilter = key;
        void render();
      });
      return b;
    };
    append(target, [
      h("h1", { class: "fw-h1", attrs: { tabindex: -1 } }, "対応関係の確認（全国共通）"),
      h(
        "p",
        { class: "fw-lead" },
        "以前の様式の項目と新しい様式の項目の対応関係と、その根拠です。確認済みの対応関係だけが、事業所の書類の書き換えに使われます。提案者本人は確認済みにできません。",
      ),
      h(
        "ul",
        { class: "rp-counts" },
        h("li", {}, "確認待ち", h("strong", {}, String(list.counts.candidate))),
        h("li", {}, "確認済み", h("strong", {}, String(list.counts.verified))),
        h("li", {}, "却下", h("strong", {}, String(list.counts.rejected))),
      ),
      me?.can.reviewMappings ? null : h("p", { class: "fw-note" }, "閲覧のみです。確認・却下は確認者が行います。"),
      h("p", { class: "fw-note" }, "確認・却下・取り消しは、全国共通の証跡に記録されます。確認済みを取り消すと、その対応関係を使う項目は事業所での再確認に戻ります。"),
      h("div", { class: "fw-chips" }, chip("candidate", `確認待ち（${list.counts.candidate}）`), chip("all", `すべて（${list.mappings.length}）`)),
      visible.length ? h("ul", { class: "fw-hits" }, ...visible.map((m) => mappingCard(m))) : h("p", { class: "fw-empty" }, mappingFilter === "candidate" ? "確認待ちの対応関係はありません。" : "対応関係は登録されていません。"),
    ]);
  }

  // ── shell ──────────────────────────────────────────────────────────

  /**
   * Builds the screen off-DOM and swaps it in only if no newer render has
   * started meanwhile (a hash change and an action's re-render can overlap).
   * Re-rendering the same screen keeps the current content until the new one
   * is ready, so the page does not jump after each decision.
   */
  let generation = 0;
  let shownRoute = "";
  async function render() {
    const mine = ++generation;
    let route = parseRoute(location.hash);
    renderNav(route);
    const next = document.createDocumentFragment();
    let routeKey = JSON.stringify(route);
    try {
      me = await client.me();
      if (mine !== generation) return;
      // The platform reviewer only has the mapping screen; office staff never see it.
      const wanted: Route = me.scope === "platform" ? { screen: "mappings" } : route.screen === "mappings" ? { screen: "updates" } : route;
      if (wanted.screen !== route.screen) {
        route = wanted;
        history.replaceState(null, "", route.screen === "mappings" ? "#/mappings" : "#/");
        renderNav(route);
      }
      routeKey = JSON.stringify(route);
      if (routeKey !== shownRoute) {
        clear(main);
        main.appendChild(h("p", { class: "fw-loading" }, "読み込み中…"));
      }
      if (route.screen === "updates") await renderUpdates(next);
      else if (route.screen === "review") await renderReview(next, route.patchSetId);
      else if (route.screen === "output") await renderOutput(next, route.patchSetId);
      else await renderMappings(next);
    } catch (failure) {
      if (mine !== generation) return;
      clear(main);
      append(main, [h("h1", { class: "fw-h1" }, "表示できませんでした"), errorBox(failure), h("a", { class: "fw-btn fw-btn-secondary", attrs: { href: "#/" } }, "最初の画面に戻る")]);
      shownRoute = "";
      return;
    }
    if (mine !== generation) return;
    clear(main);
    main.appendChild(next);
    renderNav(route);
    if (routeKey !== shownRoute) {
      shownRoute = routeKey;
      main.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }

  clear(root);
  root.classList.add("rp-app", "fw-app");
  append(root, [
    h("a", { class: "fw-skip", attrs: { href: "#main" } }, "本文へ移動"),
    header(),
    h("p", { class: "fw-banner fw-banner-demo" }, "検証版：架空の事業所データと公式資料だけで動作します。実在の利用者・職員の情報は入力しないでください。書類の内容と提出の判断は、事業所で確認してください。"),
    main,
    h("footer", { class: "fw-footer" }, "出典：厚生労働省ウェブサイト、e-Gov法令検索（デジタル庁）。公式資料は取得したまま保存し、改変していません。"),
    toast,
  ]);
  window.addEventListener("hashchange", () => void render());
  void render();
  return { render };
}
