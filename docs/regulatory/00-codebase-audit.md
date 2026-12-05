# REGULATORY PATCH — Phase 0 既存コードベース監査

監査日: 2026-12-05 / 対象: 本セッションで参照可能な Mimamori 関連 5 リポジトリ（すべて `main` 相当の状態）

## 1. 結論（要約）

| 判断 | 内容 |
|---|---|
| 実装先 | **`mimamori-care-ops` の `src/regulatory/`**（`src/framework/` と同じ「エンジンの横に置くモジュール」方式。ADR 0020 の前例に倣う） |
| 再利用するもの | `PrincipalAuthenticator`（認証）、`TenantMembershipDirectory` と `StaffRole`（テナント分離・RBAC）、`readBoundedJson`（入力上限）、`HttpRequestError` とエラー封筒、`outboundTimeoutMs`（外部通信の期限）、DOM ビルダー `h()` とフィールド UI のデザイントークン、デモ公開ゲート（CSP / シークレット検査）の考え方 |
| 追加しないもの | 新規ランタイム依存（0 のまま）、新規フレームワーク、グラフ DB、ベクトル DB、マイクロサービス、外部 LLM 呼び出し（ポートのみ用意） |
| 既存機能への影響 | `src/index.ts`（Case エンジンのルート export）は変更しない。既存 231 テストは全件そのまま通ること（ベースライン: pass 231 / skip 4 / fail 0） |

## 2. リポジトリ別の現状

### 2.1 `Takzin1/mimamori-care-ops`（中核・本 MVP の実装先）

- **技術スタック**: TypeScript 5.9.2（devDependency のみ・integrity 固定）、Node.js 24（ネイティブ型除去で `.ts` を直接実行）、`node --test`、**ランタイム依存ゼロ**。
- **構成**: `src/core`（純粋な Case 状態機械）、`access`（テナント所属と役割）、`identity`（Supabase Auth / LINE トークン認証）、`http`（Web Request/Response 境界）、`persistence` / `outbox`（PostgREST アダプタ、トランザクショナル outbox）、`framework`（マニュアル・研修・証跡モジュール、ADR 0020）、`console-web` / `framework/ui`（依存なし DOM レンダラ）。
- **認証・認可**: Bearer トークン → `PrincipalAuthenticator` → `tenantId + principalId` で `TenantMembership` を解決 → `actorId + roles`。呼び出し側は監査上の行為者 ID を指定できない（ADR 0003/0007/0009）。役割は `dispatcher / responder / supervisor / auditor`。
- **DB**: `db/*.sql`（Postgres/Supabase）。全テーブル RLS 有効、クライアントロールに権限なし、`service_role` は読み取りのみ、書き込みは SECURITY DEFINER RPC のみ（ADR 0016）。
- **テスト基盤**: `node --test tests/*.test.ts`、実 PostgreSQL 17 の統合テスト（CI のみ、`DATABASE_URL` 必須）、SQL 契約テスト、デモ公開ゲート。
- **クラウド構成**: Supabase（DB/Auth）+ 任意の HTTP ホスト。デモは静的 HF Space（`connect-src 'none'`）。
- **AI 推論基盤**: なし（明示的に AI を補助に限定する境界のみ定義）。
- **UI**: `src/framework/ui/` の依存なし・モバイルファースト UI（紺/ティール/金、18px 基準、48px 以上のタップ領域、`textContent` のみ、インライン style/handler 禁止）。
- **依存関係**: Framework → Case エンジン の一方向。Case エンジンは Framework を知らない。

### 2.2 `Takzin1/mimamori-kun`（LINE ミニアプリ PoC・本番系）

- Next.js 16 / React 19 / Supabase / LIFF / Vercel、AWS SAM（Lambda + API Gateway + EventBridge + SQS）。
- **既存の AI 推論基盤はここにある**: `aws/normalizer/index.mjs` が Amazon Bedrock `Converse` を HMAC 署名付き API 経由で呼び、**JSON Schema で出力を制約**、**入力を「信頼できないデータ」と明示**、AI 停止時は原文保持の決定論フォールバック（`src/lib/aws-normalizer.ts`）。
- → REGULATORY PATCH の LLM 方針（構造化出力・スキーマ検証・根拠照合・フォールバック）はこの設計を踏襲する。ただし MVP では外部 LLM を**呼ばない**（`LlmAssistPort` と決定論的な実装のみ）。

### 2.3 `Takzin1/mimamori-platform`（Vite + React の公式サイト／スタンドアロン・デモ）

- LLM 呼び出しなし。業務ロジックなし。リポジトリ直下に `mimamori-platform (1).zip`（ソースの複製）と拡張子なしの `download`（JSX ソース）が混在。**本 MVP からは参照しない**。

### 2.4 `Takzin1/Mimamori_Platform`（Core Engine の正規移管先・宣言のみ）

- README のみ。「Core は帳票・請求・マニュアル・LLM 実行を扱わない」と明記。→ 規制対応モジュールを Core に入れるのは方針違反。**Core の外側の独立モジュール**として作るのが正しい。

### 2.5 `Takzin1/MimamoriPlatform_rolechanges`

- `README.md` のみ（コードなし）。

## 3. 日本語 UI 資産（yomiyasu）

5 リポジトリと GitHub コード検索（`user:Takzin1`）で `yomiyasu` は**見つからなかった**。代わりに `src/framework/ui/labels.ts`（平易な日本語の失敗メッセージ、役割名の言い換え）と同 UI の文字サイズ・タップ領域基準を再利用する。yomiyasu が別所にある場合は `src/regulatory/ui/labels.ts` に差し込める構造にしておく。

## 4. セキュリティ所見

| # | 所見 | 重大度 | 対応 |
|---|---|---|---|
| S1 | 5 リポジトリに実シークレット・JWT・秘密鍵のコミットは**検出されず**（`eyJ…`/`sk-`/`AKIA`/`PRIVATE KEY` 走査。ヒットはテスト内のダミーのみ） | — | 継続監視 |
| S2 | `mimamori-platform` にソースの zip と拡張子なしファイルがコミットされている | 低 | 本 MVP 外。整理を残存課題に記載 |
| S3 | 本セッション環境の既定ネットワーク方針では `laws.e-gov.go.jp` / `www.mhlw.go.jp` に到達できなかった | 運用 | 環境の許可ホストに 2 ホストを追加して解消（本番では同等の外向き許可リストが必要） |
| S4 | care-ops は外部 URL を取得する機能を持たない（SSRF 面なし）。本 MVP で初めて外向き取得を追加する | 中（新規） | **API から URL を受け付けない**。取得先はコード上のカタログ＋許可ホストの公式ページから抽出したリンクのみ。https/443/ホスト許可リスト/IP リテラル拒否/リダイレクト再検証 |
| S5 | care-ops に XML/ZIP パーサはない（新規攻撃面） | 中（新規） | DOCTYPE/ENTITY を拒否する自前の最小 XML パーサ（XXE 不可能）、ZIP は件数・展開後サイズ・圧縮率・パストラバーサル・暗号化・重複を検査 |

## 5. 公式データソースの確認結果（2026-12-05 時点で実際に取得）

### 5.1 e-Gov 法令 API Version 2

- 仕様: `https://laws.e-gov.go.jp/api/2/swagger-ui/lawapi-v2.yaml`（OpenAPI 3.0.3, `info.version: 2.1.139`, SHA-256 `342e2760…6fdc`）
- 実装に使うエンドポイント（すべて仕様書に存在することを確認済み）:
  - `GET /laws`（`law_title`, `response_format`, `omit_current_revision_info` 等）
  - `GET /law_revisions/{law_id_or_num}`（版一覧。新しい順）
  - `GET /law_data/{law_id_or_num_or_revision_id}`（`response_format=xml&law_full_text_format=xml` で本文 XML）
- 応答項目（仕様の `law_info` / `revision_info`）: `law_id`, `law_num`, `promulgation_date`（公布日）, `law_revision_id`, `amendment_promulgate_date`（改正法令公布日）, `amendment_enforcement_date`（施行期日）, `amendment_scheduled_enforcement_date`（擬似的な施行期日：実際の施行期日とは限らない）, `amendment_law_num`, `current_revision_status`（`CurrentEnforced/UnEnforced/PreviousEnforced/Repeal`）, `repeal_status` ほか。
- 実データ確認:
  - 介護保険法 `409AC0000000123`、施行令 `410CO0000000412`、施行規則 `411M50000100036`（最新版 `…_20261112_508M60000100153`）
  - 指定居宅サービス等の事業の人員、設備及び運営に関する基準 `411M50000100037`（9 版。R6 改定は `…_20240401_506M60000100016` と `…_20240601_506M60000100016` の段階施行）
  - 施行規則には令和 8 年の改正（令和八年厚生労働省令第七十六号・第百五号、いずれも 2026-08-01 施行）が反映済み

### 5.2 厚生労働省

| 資料 | URL | 形式 | 備考 |
|---|---|---|---|
| 令和8年度介護報酬改定ページ | `/stf/seisakunitsuite/bunya/0000188411_00073.html` | HTML | 告示第87号、留意事項通知、体制届の留意点、処遇改善加算の通知・様式 |
| 体制届 別紙様式（R8） | `/content/12404000/001675986.xls` | **.xls（BIFF8, 2.3MB）** | **MVP の対象形式（JSON / .xlsx）外** |
| 体制届 別紙一式（R6・6月版） | `/content/12300000/001314820.xlsx` | .xlsx | 別紙1-1-2 等 75 シート |
| 処遇改善計画書 R8（別紙様式2） | `/content/12404000/001683104.xlsx` | .xlsx | Last-Modified 2026-03-30 |
| 処遇改善計画書 R8 v4 | `/shogu-kaizen/download/13_entry_style2_kasan_plan_v4.xlsx` | .xlsx | Last-Modified 2026-10-26。**バイト列は異なるがセル内容は同一**（v1→v4 の差し替え） |
| 処遇改善計画書 R6（別紙様式2） | `/content/12300000/001263866.xlsx` | .xlsx | R8 の改定前様式 |

robots.txt は `/content/` と `/stf/` を禁止していない。取得は 1 リクエスト/2 秒以上の間隔で行った。

## 6. 検証ユースケースの決定

指示書の第一候補（体制届）は、**令和 8 年度版の様式が `.xls`（旧バイナリ形式）でのみ公開**されている。MVP の書類更新対象は「構造化 JSON と .xlsx に限定」であり、`.xls` を変換して出力すると「公式様式を独自に改変して正規様式のように出力しない」原則にも抵触する。

そのため **第二候補「介護職員等処遇改善加算 計画書（別紙様式2）」の 令和6年度版 → 令和8年度版** を End-to-End の検証対象にする。両方とも公式の `.xlsx` で、

- 基本情報入力シートの入力欄が**移動**（例: 法人名フリガナ 行37 → 行15、列もずれる）
- **新設項目**（法人番号、13 桁の入力規則つき）
- **意味が変わった項目**（「一月あたり処遇改善加算、特定加算及びベースアップ等加算単位数」→「一月あたり処遇改善加算の加算単位数」）
- **シートの削除**（別紙様式2-4）、数千の数式・入力規則・非表示シート

を含み、「変わったところだけ」「数式を壊さない」「意味が変わった項目は人が確認」を実データで検証できる。体制届 `.xls` は取得・登録・ハッシュ記録まで行い、抽出状態を `unsupported_format` として**画面に未対応であることを明示**する（黙って無視しない）。

対象サービスは **訪問介護** に限定する（架空の事業所 1 件）。
