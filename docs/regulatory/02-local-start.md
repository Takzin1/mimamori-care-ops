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

画面右上の「操作する人（検証用）」で、次の架空の人物を切り替えられます。

| 人物 | できること |
|---|---|
| 事務担当（架空） | 書類の登録、確認の開始、値の修正、保留 |
| 管理者（架空） | 上記に加えて、承認・却下・反映・取り消し |
| 監査担当（架空） | 閲覧と出力のみ |

### 安全のための制限（ローカル検証サーバー）

- `127.0.0.1` だけで待ち受け、`Host` ヘッダーが `127.0.0.1:<port>` か `localhost:<port>` 以外の要求は拒否します（DNS リバインディング対策）
- 画面は `default-src 'none'; script-src 'self'; …` の CSP で配信します
- 人物ごとのトークンは起動のたびにランダムに作られ、メモリにだけ置かれます（ブラウザにも保存しません）
- 書類の登録時に「架空のデータである」確認が必須です。**実在の利用者・職員の情報は入力しないでください**
- 本番では、既存の Supabase Auth と所属ディレクトリ（`PrincipalAuthenticator` / `TenantMembershipDirectory`）を使います

## やり直す

```bash
rm -rf .regulatory-data    # 原本・書類・証跡をすべて削除（次回は取得からやり直し）
```
