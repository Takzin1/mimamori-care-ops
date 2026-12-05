# REGULATORY PATCH — ローカル起動手順

## 必要なもの

- Node.js 24 以上（TypeScript をそのまま実行します）
- `npm ci`（開発用の依存は TypeScript だけです。実行時の依存はありません）
- 公式資料をその場で取得する場合：`www.mhlw.go.jp` と `laws.e-gov.go.jp` への HTTPS 接続
- 任意：LibreOffice（E2E で「更新後の Excel が開けて、他シートの数式が再計算されるか」を確かめます）

```bash
npm ci
npm run typecheck
npm test
```

## 1. 公式資料を取得する

```bash
npm run regulatory:fetch
# HTTPS プロキシの内側では:
NODE_USE_ENV_PROXY=1 npm run regulatory:fetch
```

`.regulatory-data/` に保存されます（Git 管理外）。

| パス | 中身 |
|---|---|
| `.regulatory-data/registry.json` | 資料・版・差分・対応関係・書類・変更案・証跡（ローカル用の JSON ストア） |
| `.regulatory-data/blobs/sha256/xx/yy/<hash>` | 取得した原本（SHA-256 で保存、変更しない） |
| `.regulatory-data/samples/` | アップロード用の架空の記入済み書類（令和６年度様式） |
| `.regulatory-data/e2e/<実行ID>/` | E2E の出力とレポート |

取得は 1 ホストあたり 2 秒以上の間隔を空けます。毎回ファイル全体を取得して SHA-256 で比べ、
中身が変わっていれば新しい版として追加します（古い版は消えません）。中身が同じなら「変更なし」です。
（ETag / Last-Modified による条件付き取得は取得部品にありますが、スクリプトはまだ実行をまたぐキャッシュを使っていません。）

## 2. End-to-End を実行する

```bash
NODE_USE_ENV_PROXY=1 npm run regulatory:e2e          # 公式サイトから取得して実行
npm run regulatory:e2e -- --offline-fixtures         # ネットワークなし（記録済みの公式資料を使用）
npm run regulatory:e2e -- --no-fetch                 # 取得済みの資料だけで実行
npm run regulatory:e2e -- --no-libreoffice           # LibreOffice の確認を省略
```

資料取得 → 新旧比較 → 架空データの旧様式の登録 → 移行案 → 入力・承認 → 反映 → 出力 → 検証 を、
画面と同じ HTTP API を通して行います。すべての確認が通れば終了コード 0、1 つでも失敗すれば 1 です。
結果は `.regulatory-data/e2e/<実行ID>/report.md` に出ます（[04-measured-results.md](04-measured-results.md) はこの記録から作成）。

## 3. 画面で操作する

```bash
npm run regulatory:demo
# → http://127.0.0.1:8787/
```

`regulatory:demo` は、資料が未取得なら記録済みの公式資料を読み込み、架空の記入済み書類を 1 件登録した状態で起動します。
公式サイトから取得済みの資料で起動するには `npm run regulatory:server`（未取得なら案内を表示して終了）。

| オプション | 既定 | 内容 |
|---|---|---|
| `--port` | 8787 | 待ち受けポート（1024〜65535） |
| `--data` | `.regulatory-data` | データの保存先 |
| `--offline-fixtures` | なし | 資料が未取得なら記録済みの公式資料を読み込む |
| `--seed-document` | なし | 書類が 0 件なら架空の記入済み書類を 1 件登録する |
| `--unverified-mappings` | なし | 初めて改定情報を登録するとき、対応関係を「確認待ち」のまま残す（監修者の確認から試す場合）。指定しなければ架空の監修者が確認済みにした状態で起動する |

画面右上の「操作する人（検証用）」で、次の架空の人物を切り替えられます。

| 人物 | 所属 | できること |
|---|---|---|
| 事務担当（架空） | 架空の事業所 | 書類の登録、確認の開始、値の修正、保留 |
| 管理者（架空） | 架空の事業所 | 上記に加えて、承認・却下・反映・取り消し |
| 監査担当（架空） | 架空の事業所 | 閲覧と出力のみ |
| 監修者（架空） | 全国共通（`_platform`） | 画面「対応関係の確認」で、旧様式の項目と新様式の項目の対応関係を確認済みにする・却下する・確認を取り消す。事業所の書類は見られない |

対応関係が確認済みになるまで、その項目の変更案は作られません（画面2に「対応関係の確認待ち」と表示され、
確認後に「変更案を作り直す」で作り直せます）。提案した本人は確認できません。

### 安全のための制限（ローカル検証サーバー）

- `127.0.0.1` だけで待ち受け、`Host` ヘッダーが `127.0.0.1:<port>` か `localhost:<port>` 以外の要求は拒否します（DNS リバインディング対策）
- 画面は `default-src 'none'; script-src 'self'; …` の CSP で配信します
- 人物ごとのトークンは起動のたびにランダムに作られ、メモリにだけ置かれます（ブラウザにも保存しません）
- 書類の登録時に「架空のデータである」確認が必須です。**実在の利用者・職員の情報は入力しないでください**
- 本番では、既存の Supabase Auth と所属ディレクトリ（`PrincipalAuthenticator` / `TenantMembershipDirectory`）を使います（次の節）

## 4. 本番の構成で動かす（API）

1. Supabase の SQL エディタなどで `db/regulatory_store.sql` を適用します（何度実行しても同じ結果になります）
2. 公式資料と改定情報を投入します。対応関係は「確認待ち」で登録され、ここでは確認済みにしません

   ```bash
   SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… NODE_USE_ENV_PROXY=1 \
     node scripts/regulatory-fetch.ts --postgrest --install-use-case
   ```

3. 監修者（実在の確認者）に、所属 `_platform` の `supervisor` 権限を付与します（既存の所属管理と同じ手順）
4. API サーバーの環境変数に `CARE_OPS_REGULATORY_ENABLED=true` を設定します。
   `/api/regulatory/` は Case API と同じ受付制御・Supabase Auth・所属の権限で動きます（[deployment-environment.md](../deployment-environment.md)）

本番用の画面の配信（Supabase Auth でのログイン）は未実装です（[05-remaining-issues.md](05-remaining-issues.md) T12）。

### PostgreSQL での結合テスト

```bash
DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres npm run test:postgres
```

テストごとに使い捨てのデータベースを作り、`db/regulatory_store.sql` を適用して、取得から出力までを実際の PostgreSQL で通します。

## やり直す

```bash
rm -rf .regulatory-data    # 原本・書類・証跡をすべて削除（次回は取得からやり直し）
```
