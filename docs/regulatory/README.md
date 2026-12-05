# REGULATORY PATCH

介護保険法・通知・様式の改定に伴う書類修正を、「書類のすべてではなく、変わったところだけ。」にする MVP。
見守りくん（`mimamori-care-ops`）の独立モジュール `src/regulatory/` として実装（ADR [0022](../adr/0022-regulatory-patch-module.md)）。

```bash
npm ci && npm test
NODE_USE_ENV_PROXY=1 npm run regulatory:e2e    # 実在の改定で 取得→差分→承認→Excel出力 を実行（--offline-fixtures でネットワークなし）
npm run regulatory:demo                        # 画面: http://127.0.0.1:8787/
```

## 成果物（指示書 §18）

| # | 成果物 | 場所 |
|---|---|---|
| 1 | 既存コードベース監査結果 | [00-codebase-audit.md](00-codebase-audit.md) |
| 2 | MVP アーキテクチャ設計書 | [01-architecture.md](01-architecture.md)、[ADR 0022](../adr/0022-regulatory-patch-module.md) |
| 3 | 公式データ取得モジュール | `src/regulatory/sources/`（e-Gov 法令API v2・厚労省）、`src/regulatory/security/url-policy.ts`、`scripts/regulatory-fetch.ts` |
| 4 | Regulatory Source Registry | `src/regulatory/registry/` |
| 5 | Regulatory Diff Engine | `src/regulatory/diff/`、`src/regulatory/parsers/` |
| 6 | Regulatory Mapping Engine | `src/regulatory/mapping/` |
| 7 | Document Patch Engine | `src/regulatory/patch/patch-engine.ts`、`src/regulatory/documents/formats.ts` |
| 8 | Human-in-the-Loop 承認機能 | `src/regulatory/review/workflow.ts`、`src/regulatory/service/`（事業所の承認）、`src/regulatory/mapping/mapping-engine.ts` と画面「対応関係の確認」（全国共通の対応関係の確認） |
| 9 | Evidence Trail | `src/regulatory/evidence/evidence-trail.ts`（PostgreSQL ではハッシュ連結を DB でも検証） |
| 10 | Excel 出力機能 | `src/regulatory/export/exporter.ts`、HTTP のファイル応答 |
| 11 | MVP 用 UI | `src/regulatory/ui/`、`scripts/regulatory-server.ts` |
| — | 永続化・本番組み込み | `db/regulatory_store.sql`、`src/regulatory/store/postgrest-regulatory-store.ts`、`CARE_OPS_REGULATORY_ENABLED`（[deployment-environment.md](../deployment-environment.md)） |
| 12 | 実際の公式資料を利用した検証用データ | `tests/fixtures/regulatory/official/`（取得したままの公式資料と SHA-256 の記録）、`src/regulatory/usecases/shogu-r8.ts`（架空の事業所データ） |
| 13 | 自動テスト | `tests/regulatory-*.test.ts`（下記） |
| 14 | ローカル起動手順 | [02-local-start.md](02-local-start.md) |
| 15 | デモシナリオ | [03-demo-scenario.md](03-demo-scenario.md) |
| 16 | 実測結果 | [04-measured-results.md](04-measured-results.md)、`scripts/regulatory-e2e.ts` |
| 17 | 残存課題一覧 | [05-remaining-issues.md](05-remaining-issues.md) |
| 18 | README | 本ファイル、リポジトリの [README.md](../../README.md#regulatory-patch) |

## テスト

`node --test tests/regulatory-*.test.ts tests/deployment-regulatory.test.ts`（59 件。うち PostgreSQL の結合テスト 1 件は `DATABASE_URL` があるときだけ実行: `DATABASE_URL=postgresql://… npm run test:postgres`）。公式資料は `tests/fixtures/regulatory/official/` の記録（SHA-256 固定）を使い、ネットワークに依存しない。

| 指示書 §15 | テスト |
|---|---|
| API 取得成功・失敗・タイムアウト | `regulatory-sources`: fetch success / failures（404 は再試行しない、503 は再試行）/ timeout |
| 同一資料の重複取得・同一 URL での差し替え | `regulatory-sources`: duplicates are idempotent, a replaced file … becomes a superseding revision |
| 取得資料の破損 | `regulatory-sources`: corrupted originals are detected on read、`regulatory-diff`: unsupported and corrupt originals |
| 外部 URL を利用した攻撃（SSRF） | `regulatory-sources`: URL policy、redirects re-validated、size limits、`regulatory-http`: URL を受け付けない |
| 追加・削除・変更・移動・番号変更・書式のみ・施行日変更・判定不能 | `regulatory-diff`: law diff covers ADD … UNKNOWN、form diff、text change classification never guesses |
| 実際の公式改定資料での回帰 | `regulatory-diff`: 処遇改善計画書 R6 → R8、R8 v1 → v4（内容同一）、e-Gov 居宅サービス基準の段階施行 |
| 対象項目のみ更新・対象外の値の維持・数式の維持 | `regulatory-patch`: apply writes only approved cells: formulas, styles and every other package part stay identical |
| 不正なマッピングを拒否 | `regulatory-patch`: unverified mappings never write、mapping engine: rationale and an official basis are required |
| 未承認 Patch を拒否 | `regulatory-patch`: unapproved items are not written, even when requested by ID |
| 古いバージョンへの Patch を拒否 | `regulatory-patch`: stale document, revoked mapping and concurrent edits send the item back to review |
| 二重適用の防止・ロールバック | `regulatory-patch`: apply（冪等）、rollback undoes one item in a new version |
| 未認証アクセス・テナント間アクセス | `regulatory-http`: authentication, tenant isolation and roles、`regulatory-patch`: tenants are isolated |
| 不正ファイル | `regulatory-patch`: bad files are refused before anything is stored（壊れたファイル・別様式・マクロ・サイズ）、`regulatory-http`: corrupt zip / wrong type / size |
| ZIP Bomb・XXE | `regulatory-parsers`: 圧縮率・申告サイズの偽装・パストラバーサル・件数・暗号化・重複、DOCTYPE/ENTITY（xlsx 内の XXE を含む） |
| 悪意ある文書内命令・数式インジェクション | `regulatory-patch`: document content is data、LLM assist output is only a candidate |
| 対応関係の確認（四つの目・取り消し） | `regulatory-mapping-review`: 提案者本人は確認できない、根拠のない対応関係は確認できない、古い版での操作は 409、確認の取り消しで承認済みの変更案は適用時に差し戻し、事業所の利用者は確認できない（403） |
| PostgreSQL での永続化と DB 側の不変条件 | `regulatory-postgres.integration`: 通しの流れ、同時承認（200 と 409）、別プロセスからの再読込、テナント分離、版・証跡・原本・適用済み履歴の変更拒否、クライアントロールの権限なし。`regulatory-store-contract`: RPC と権限の対応、base64、アダプタの要求形式と障害時の 503 |
| 本番ランタイムへの組み込み | `deployment-regulatory`: 既定では無効（404・データに触れない）、Supabase Auth の検証前にデータへアクセスしない、利用者のトークンは PostgREST に渡らない、監修者と事業所の権限の分離、ストア障害は 503 |

## 原則（抜粋）

- 公式資料だけを一次情報にする。存在しない API は使わない（e-Gov は `/laws`・`/law_revisions`・`/law_data` のみ）
- 原本は SHA-256 で不変に保存。公布日・公開日・施行日・取得日を区別し、推測しない
- 判定できない差分は UNKNOWN。確認されていない対応関係では書き換えない
- 公式様式を作り直さない。入力欄だけに書き、それ以外が変わっていないことを書き込み後に確かめる
- 承認と反映は別。承認後に書類が変わっていれば自動では書かない
- 実在の利用者・職員の情報は使わない。実測前に削減効果を表示しない
