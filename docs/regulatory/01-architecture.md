# REGULATORY PATCH — MVP アーキテクチャ設計

対象: `mimamori-care-ops` の `src/regulatory/`（ADR 0022）。
前提となる監査結果は [00-codebase-audit.md](00-codebase-audit.md)。

## 1. 何をするモジュールか

改定のたびに書類全体を見直すのではなく、**改定で変わった入力欄だけ**を、根拠資料つきの変更案として出し、
人が承認したものだけを公式様式に書き込む。

```
公式資料の取得 → 新旧比較 → 差分 → 書類項目の特定 → 最小変更案 → 人の確認・承認 → 更新済み書類の出力
 (Source Adapter)  (Diff Engine)     (Mapping Engine)  (Patch Engine)  (Review Workflow)  (Exporter)
        └──────────── Source Registry（原本・SHA-256） ／ Evidence Trail（ハッシュチェーン） ────────────┘
```

対象外（指示書 §1.1）: 安否確認、音声 LLM、介護記録・請求・給与、加算算定可否の確定、行政への自動申請、
法務相談、汎用チャット、大規模ダッシュボード、ブロックチェーン。

## 2. モジュール構成

ケースエンジン（`src/core` ほか）とは疎結合で、依存は `regulatory → access / identity / http / framework/ui` の一方向のみ。
ルート export（`src/index.ts`）は変更していない。

| 指示書のモジュール | 実装 | 主な責務 |
|---|---|---|
| Source Adapter | `sources/egov-adapter.ts`, `sources/mhlw-adapter.ts`, `sources/fetcher.ts`, `sources/catalog.ts`, `security/url-policy.ts` | e-Gov 法令API v2（`/laws`, `/law_revisions/{id}`, `/law_data/{id}` のみ）と厚労省公式ページ。許可ホスト・パスのみ、2 秒以上の間隔、条件付き GET（ETag/Last-Modified。部品として実装・テスト済み、取得スクリプトでの永続キャッシュは未使用）、再試行（5xx・通信エラーのみ）、タイムアウト、サイズ上限、リダイレクト毎の再検証 |
| Source Registry | `registry/source-registry.ts`, `registry/blob-store.ts`, `sources/ingest.ts` | 原本を SHA-256 で内容アドレス保存（不変）。同じ資料でハッシュが変われば旧版を置き換える新しい版（`supersedesRevisionId`）。読み出し時にハッシュ再検証 |
| Document Parser | `parsers/zip.ts`, `parsers/xml.ts`, `parsers/xlsx.ts`, `parsers/law-xml.ts`, `documents/formats.ts` | 依存なしの ZIP（件数・展開後サイズ・圧縮率・パス・暗号化の検査）、XML（DOCTYPE/ENTITY 拒否）、xlsx（セル・数式・入力規則・結合・非表示シート）、法令 XML（編〜号・別表・附則） |
| Regulatory Diff Engine | `diff/law-diff.ts`, `diff/form-diff.ts`, `diff/common.ts`, `diff/diff-engine.ts` | 構造単位の比較。ADD / MODIFY / DELETE / MOVE / RENUMBER / FORMAT_ONLY / EFFECTIVE_DATE_CHANGE / UNKNOWN。空白・改行・全半角のみの変化は誤検知しない。判定できないものは UNKNOWN（人が確認） |
| Regulatory Mapping Engine | `mapping/mapping-engine.ts`, `mapping/profiles/shogu-plan.ts`, `mapping/template-verify.ts`, `mapping/llm-assist.ts` | Source → Requirement → Template → Field → Patch。根拠と理由が必須、作成者と別の人が確認したものだけ有効、有効期間、全国／自治体の分離。LLM は候補提示のみ |
| Document Patch Engine | `patch/patch-engine.ts` | 公式様式（未記入）を第1版として、宣言された入力欄だけに書き込む。書き込み後に「他の値・数式・書式・部品が変わっていない」ことを検証。書くたびに新しい版。冪等・項目単位の取り消し |
| Review Workflow | `review/workflow.ts`, `service/regulatory-service.ts` | 状態遷移（§4）、役割（準備／決定／閲覧）、楽観的排他（`expectedUpdatedAt`） |
| Evidence Trail | `evidence/evidence-trail.ts` | 事業所ごとのハッシュチェーン＋共通（`_platform`）チェーン。改ざん検知 |
| Document Exporter | `export/exporter.ts`, HTTP の file 応答 | 更新済み xlsx、変更履歴 CSV（BOM・数式インジェクション無害化）／JSON、証跡 JSON |
| 画面・API | `http/regulatory-http-api.ts`, `ui/*`, `module.ts` | 3 画面の UI と `/api/regulatory/tenants/{t}/…` |
| 計測 | `metrics/measurement.ts` | 従来業務と MVP の作業時間・回数の記録、技術 KPI の再計算、仮説 H1〜H6 の観察記録 |

## 3. データモデルと指示書の項目の対応

### 3.1 Source Registry（§4）

| 指示書 | 実装（`types.ts`） | 備考 |
|---|---|---|
| source_id / source_type / source_url / document_title / issuing_authority / document_number | `RegulatorySource.sourceId / sourceType / sourceUrl / documentTitle / issuingAuthority / documentNumber` | `legalForce` は `sourceType` から決まる（法令・告示・通知・Q&A・様式・参考を同列に扱わない） |
| published_at（公開日） | `SourceRevision.publishedAt` | Web 掲載日（HTTP Last-Modified 等） |
| （公布日） | `SourceRevision.promulgatedAt` | e-Gov の `amendment_promulgate_date` 等。推測しない |
| effective_at | `SourceRevision.effectiveAt` | e-Gov の `amendment_enforcement_date`。不明なら null |
| retrieved_at / revision_id / supersedes_revision_id / content_hash / original_file_path | `retrievedAt / revisionId / supersedesRevisionId / contentHash / originalFilePath` | `originalFilePath` は `sha256/xx/yy/<hash>` |
| extraction_status / source_verification_status | `extractionStatus`（`unsupported_format` を含む）/ `sourceVerificationStatus` | `.xls` は取得・保存するが「未対応」と明示 |

改定（`RegulatoryUpdate`）には、通知の発出日（公表日）と適用開始日を**根拠の文言つき**で持たせる
（例: 老発0313第６号 p.2「令和８年度の…届出から適用」）。

### 3.2 マッピング（§6.1）

`FieldMapping` に mapping_id, requirement_id, document_template_id, field_id, field_path, service_type,
source_reference, mapping_version, valid_from, valid_to, review_status, verified_by をすべて持つ。
加えて、旧様式の項目（`fromTemplateId / fromFieldId`）、移行方針 `carryPolicy`
（`carry`＝転記 / `review`＝旧値を参考表示して人が確定 / `manual_entry`＝新規入力）、`jurisdiction`、`rationale`（理由）を持つ。

### 3.3 Patch Operation（§7.3）

`PatchOperation` に patch_id, target_document_id, target_document_version（＋`targetDocumentHash`）, target_field,
operation, before_value, after_value, regulatory_diff_id, source_reference, effective_at, approval_status,
approved_by, approved_at を持つ。加えて状態 `status`、保留 `onHold`、確認が必要な理由 `reviewReasons`、
修正理由 `rationale`、判断メモ `decisionNote`、反映・取り消しの版と日時。

### 3.4 永続化

`store/types.ts` の `RegulatoryStore` ポートに集約（資料・版・差分・改定・要件・様式・マッピング・書類・版・
変更案・証跡・計測）。原本は `BlobStore` ポート。グラフ DB は使わない。

| 実装 | 用途 |
|---|---|
| `InMemoryRegulatoryStore` | テスト |
| `JsonFileRegulatoryStore` ＋ `FileSystemBlobStore` | ローカル検証サーバー（単一プロセス） |
| `PostgrestRegulatoryStore` ＋ `PostgrestBlobStore`（`db/regulatory_store.sql`） | 本番（Supabase PostgreSQL） |

`db/regulatory_store.sql` は既存の Framework ストアと同じ作法:

- 全国共通の表（資料・版・差分・改定・要件・様式・対応関係）と、テナント列を持つ表（書類・版・変更案・証跡・計測）。原本は `regulatory_blobs`（bytea）
- 各行はアプリの JSON（`doc`）と、型付きのキー列。キー列と JSON の一致は CHECK 制約で担保
- 全表 RLS 有効、`anon` / `authenticated` は権限なし、`service_role` は SELECT のみ。書き込みは SECURITY DEFINER の RPC（`regulatory_*`、`p_payload jsonb` → `jsonb`）だけで、競合は `{conflict}` で返す
- アプリに頼らない不変条件: 書類の版・変更案の集合・証跡・計測・原本は更新・削除不可、確認済みの対応関係は確認者が提案者と別で根拠がある、適用済みの変更案は承認者と適用版を持ち内容を変えられない、証跡はテナントごとに連番かつ直前のハッシュと連結、原本は内容の SHA-256 と一致
- 版の更新は比較交換（書類の版・変更案の `updatedAt`・対応関係の版）

## 4. 人の確認（§9）

```
DETECTED ─┐                      ┌─修正─┐
MAPPED  ──┴─(確認済みマッピング)─▶ REVIEW_REQUIRED ─▶ PATCH_PROPOSED ─承認─▶ APPROVED ─反映─▶ APPLIED ─取消─▶ ROLLED_BACK
                                         │                    │                │
                                         └──── 却下 ──────────┴───────▶ REJECTED ─再検討─▶ REVIEW_REQUIRED
APPROVED ──(書類が承認後に変わった／マッピング取り消し)──▶ REVIEW_REQUIRED（自動では書かない）
保留: どの未完了状態にも付けられるフラグ。保留中は承認・反映しない。
```

| 操作 | できる役割 | 既存の `StaffRole` |
|---|---|---|
| 閲覧・根拠資料の確認・出力 | 全員 | dispatcher, responder, supervisor, auditor |
| 書類登録・確認開始・修正・保留 | 準備 | dispatcher, supervisor |
| 承認・却下・反映・取り消し | 決定 | supervisor |
| マッピングの確認（全国共通） | 監修者: テナント `_platform` の所属（`supervisor`＝確認・却下・取り消し、`auditor`＝閲覧） | 事業所の役割では不可（403）。監修者は事業所の書類を見られない |

対応関係の状態は 確認待ち（candidate）→ 確認済み（verified）／却下（rejected）。確認済みは「確認を取り消す」で確認待ちに戻る。
確認できるのは提案者と別の人で、根拠（`sourceReference`）がある場合だけ。操作のたびに `mappingVersion` が上がり、
要求には `expectedVersion` が必要（古い版での操作は 409）。確認の取り消し後、その対応関係に基づく承認済みの変更案は
反映時に「確認が必要」に戻る。確認待ちの項目は変更案を作らず、確認後に「変更案を作り直す」（`patch-sets/{id}/migration`）で作り直す。

承認と反映は別操作。反映時に、基準の版・ハッシュ・マッピングの状態・現在値を再確認し、
変わっていれば記録を残して「再確認が必要」に戻す（最新の版に付け替えるので、再承認すれば反映できる）。

## 5. LLM の扱い（§8）

MVP は外部 LLM を呼ばない。`mapping/llm-assist.ts` は、将来 LLM を差し込むためのポートと、
決定論的な見出し一致による候補提示だけを持つ。LLM の出力は

- JSON スキーマ検証 → 根拠（公式資料の本文）との照合 → 存在する項目か → 決定・算定の言い回しを含まないか

を通ったものだけが**未確認の候補**になる。候補は書類を書き換えない（人が確認して初めて有効）。
外部資料中の命令文は `detectEmbeddedInstructions` で検出し、データとして扱う（指示として実行しない）。

## 6. セキュリティ（§13）

| 項目 | 対応 |
|---|---|
| 認証・認可 | 既存の `PrincipalAuthenticator`（Bearer）＋ `TenantMembershipDirectory`。行為者 ID は所属から決まり、要求からは受け取らない |
| テナント分離 | すべての書類・変更案・証跡がテナント ID で分離。他テナントは 403/404 |
| SSRF | API は URL を受け取らない。取得先はコード上のカタログと公式ページ内のリンクのみ。https/443/許可ホスト・パス/IP リテラル拒否/リダイレクト毎の再検証 |
| ZIP Bomb | エントリ数 5,000、1 エントリ 64MB、合計 256MB、圧縮率 200 倍、アーカイブ 50MB の上限 |
| XXE | 自前 XML パーサが DOCTYPE/ENTITY を拒否（外部実体を解決する経路がない） |
| ファイル検証・サイズ | 書類ファイル 15MB（ローカルサーバーの受信は 16MB）、API の JSON 本文 32KB、JSON 書類の深さ 64、xlsx は公式様式のプロファイル（見出しセルの位置）と一致しなければ登録しない |
| 数式インジェクション | 書類にはセル型 `inlineStr` の文字列として書く（`=` で始まっても数式にならない）。CSV は先頭（空白を除く）が `=+-@`（全角を含む）のセルを `'` で無害化 |
| 原本保護 | 原本は内容アドレスで不変。読み出し時にハッシュ再検証。書類の旧版も不変 |
| ログ | 書類の中身・トークンをログに出さない（ローカルサーバーもエラー名のみ） |
| 個人情報 | 検証は架空データのみ。登録時に「架空データである」確認を必須にしている |
| プロンプトインジェクション | 外部文書はデータ。埋め込み命令の検出と、LLM 出力の根拠照合 |

## 7. HTTP API

`/api/regulatory/tenants/{tenantId}/` 配下（Bearer 必須、GET/POST のみ、パス要素は `^[A-Za-z0-9._:@-]{1,160}$`）。

| メソッド | パス | 用途 |
|---|---|---|
| GET | `me` | 役割と操作可否 |
| GET | `updates`, `updates/{id}?service=` | 画面1：改定情報 |
| GET / POST | `documents` | 書類一覧／架空データの書類登録（xlsx 本体、`synthetic=confirmed` 必須） |
| GET | `documents/{id}/versions/{n\|current}/file` | 各版の書類 |
| GET | `sources/{revisionId}/original` | 改定に紐づく公式資料の原本 |
| GET / POST | `patch-sets`, `patch-sets/{id}` | 画面2：確認の開始と変更案 |
| POST | `patches/{id}/{approve\|reject\|hold\|release\|modify\|reopen\|rollback}` | 項目ごとの判断 |
| POST | `patch-sets/{id}/apply` | 画面3：反映 |
| GET | `patch-sets/{id}/exports/{history.csv\|history.json\|evidence.json}` | 出力 |
| GET / POST | `measurements/report`, `measurements/timings`, `measurements/observations` | 計測（作業時間・回数、仮説 H1〜H6 の観察） |
| GET | `mappings`（テナント `_platform` のみ） | 対応関係の確認：旧様式・新様式の項目、公式の欄名、根拠、様式の変更点、できる操作 |
| POST | `mappings/{id}/{verify\|reject\|revoke}`（テナント `_platform` のみ） | 確認済みにする（`note` 任意）／却下（`reason` 必須）／確認の取り消し（`reason` 必須）。`expectedVersion` 必須 |

本番では `CARE_OPS_REGULATORY_ENABLED=true` のとき `SupabaseCareOpsRuntime` が `/api/regulatory/` をマウントする
（既存の受付制御 → Supabase Auth → `care_tenant_memberships` → サービス → service-role の RPC）。利用者のトークンは PostgREST に渡さない。

ファイル応答は `content-disposition: attachment`、`content-security-policy: default-src 'none'; sandbox`、`nosniff`、`no-store`。

## 8. 画面（§11）

依存なし DOM（既存フィールド UI の `h()`・デザイントークン・48px 以上のタップ領域）で 3 画面。

1. **改定情報**: 名称、公表日（根拠つき）、適用開始日（根拠つき）、対象サービス、対応が必要な書類、未確認の件数、公式資料（法的な位置づけ・取得日時・SHA-256・保存した原本）
2. **変更箇所の確認**: 「書類のすべてではなく、変わったところだけ。」。項目ごとに 旧様式の記入内容／新様式の現在の値／新様式に入れる値、理由、確認が必要な理由、根拠資料（PDF のページへのリンク）、関連する様式の変更。他サービスだけの変更は件数のみ
3. **承認・出力**: 反映、更新後の書類・公式様式（未記入）・更新前の書類・変更履歴・証跡の取得、版の一覧、項目ごとの取り消し、検証指標（実測のみ）

監修者には別の画面「対応関係の確認」だけを出す（確認待ち／すべて の絞り込み、1 件ずつ根拠と様式の変更点を表示、
確認済みにするには「公式ファイルの該当欄と根拠資料の該当箇所を確認した」チェックが必須）。

## 9. 検証ユースケース（§14）

第一候補の体制届は、令和８年度版が `.xls`（旧形式）のみの公開のため対象外とし（取得・保存し「未対応」と表示）、
第二候補 **処遇改善計画書（別紙様式２）令和６年度 → 令和８年度、訪問介護** を End-to-End の対象にした（理由は監査 §6）。
`usecases/shogu-r8.ts` が、様式プロファイル・要件・確認済みマッピング・改定情報（日付と根拠）を登録する。
