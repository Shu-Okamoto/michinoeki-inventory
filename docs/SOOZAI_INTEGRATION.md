# 惣菜システム連携（漬物部の発送 → 道の駅の納品入力）

漬物部の発送処理を保存したときに、惣菜システムからこのポータルへ送信すると、
在庫管理ツールの**納品入力**として登録されます。登録されると、売上入力・在庫状況・
履歴の対象になります。

産直・卸売の取引ワークフロー（月末締め・請求書）には入りません。

## 1. 準備

### 認証キー
ポータルの `⚙️ 設定` で外部連携APIキーを登録するか、Vercelの環境変数
`EXTERNAL_API_KEY` を設定します。送信時は HTTP ヘッダ `X-API-KEY` に入れてください。

### 名称を合わせる
ポータルの商品と道の駅（納品先）は**登録した本人のものだけ**を扱います。
漬物部の名義で、商品と納品先をあらかじめ登録しておいてください。

名称の一覧は次のAPIで取れます。惣菜システム側の商品名・発送先と突き合わせるのに使います。

```
GET /api/external/delivery?producer=漬物部
X-API-KEY: <キー>
```

```json
{
  "producer": "漬物部",
  "products": [
    { "product": "白菜漬け", "unit": "パック", "unitPrice": 300 },
    { "product": "きゅうり漬け", "unit": "パック", "unitPrice": 250 }
  ],
  "locations": [
    { "location": "みかわ 西店" },
    { "location": "みかわ 南店" }
  ]
}
```

## 2. 発送を送る

```
POST /api/external/delivery
X-API-KEY: <キー>
Content-Type: application/json
```

```json
{
  "producer": "漬物部",
  "date": "2026-12-12",
  "location": "みかわ 西店",
  "items": [
    { "sourceId": "ship-10234-1", "product": "白菜漬け",     "qty": 12 },
    { "sourceId": "ship-10234-2", "product": "きゅうり漬け", "qty": 8 },
    { "sourceId": "ship-10234-3", "product": "白菜漬け",     "qty": 6, "location": "みかわ 南店" }
  ]
}
```

| 項目 | 必須 | 説明 |
| --- | --- | --- |
| `producer` | ○ | ポータルに登録した生産者名（漬物部） |
| `date` | | 納品日。省略すると当日（日本時間） |
| `location` | | 納品先。明細に指定がなければこれを使う |
| `items[].sourceId` | ○ | **惣菜システム側の発送明細の識別子。** 二重登録を防ぐために使う |
| `items[].product` | ○ | 商品名。漬物部の商品として登録済みのもの |
| `items[].qty` | ○ | 納品数。小数は四捨五入（納品数は整数で保持しています） |
| `items[].location` | | 明細ごとに納品先が違う場合に指定 |
| `items[].unitPrice` | | 単価。省略すると商品マスタの売価を使う |

明細が1件だけなら `items` を使わず `{ producer, sourceId, product, qty, location }` の形でも送れます。

### 返り値

```json
{
  "ok": true,
  "producer": "漬物部",
  "date": "2026-12-12",
  "summary": { "added": 2, "updated": 1, "unchanged": 0, "failed": 0 },
  "results": [
    { "sourceId": "ship-10234-1", "product": "白菜漬け", "location": "みかわ 西店", "qty": 12, "status": "added" },
    { "sourceId": "ship-10234-3", "product": "白菜漬け", "location": "みかわ 南店", "qty": 6, "status": "updated",
      "before": { "qty": 4, "location": "みかわ 南店" } }
  ]
}
```

`status` の意味：

| status | 意味 |
| --- | --- |
| `added` | 新しく納品として登録した |
| `updated` | 既に取り込んだ発送の訂正として上書きした |
| `unchanged` | 既に同じ内容で取り込んでいたため何もしなかった |

## 3. 二重登録と訂正

**`sourceId` で突き合わせます。** 同じ `sourceId` を何度送っても納品は増えません。
通信が途切れて再送した場合も安全です。

発送を訂正した場合は、**同じ `sourceId` で新しい数量を送ってください。** 納品数を
上書きします。発送を取り消した場合は、ポータルの納品入力の画面から該当の納品を
削除してください（APIからの削除は用意していません）。

`sourceId` のない明細は突き合わせができないため、エラーにして登録しません。
惣菜システム側で発送明細ごとに一意な値（発送番号＋行番号など）を付けてください。

## 4. エラー

明細ごとに `results[].error` で理由を返します。1件でも登録できたものがあれば
HTTP 200、全件失敗なら 400 を返します。

| エラー | 対処 |
| --- | --- |
| `Unauthorized` | `X-API-KEY` が設定と一致していない |
| `生産者「〇〇」が登録されていません` | ポータルのユーザーマスタに登録する |
| `商品「〇〇」が 漬物部 の商品として登録されていません` | 商品名の表記を合わせる、または漬物部の商品として登録する |
| `納品先「〇〇」が 漬物部 の道の駅として登録されていません` | 納品先の表記を合わせる、または漬物部の道の駅として登録する |
| `sourceId が必要です` | 発送明細の識別子を付けて送る |

## 5. curl での確認

```bash
# 名称の確認
curl -s 'https://<ドメイン>/api/external/delivery?producer=漬物部' \
  -H 'X-API-KEY: <キー>'

# 発送の送信
curl -s -X POST 'https://<ドメイン>/api/external/delivery' \
  -H 'X-API-KEY: <キー>' -H 'Content-Type: application/json' \
  -d '{"producer":"漬物部","location":"みかわ 西店","items":[{"sourceId":"test-1","product":"白菜漬け","qty":3}]}'
```

同じコマンドを2回実行すると、2回目は `unchanged` になります。これで二重登録が
防げていることを確認できます。

## 6. 日報連携との関係

日報連携（`/api/external/stock`）は**産直・卸売の取引**に対する在庫報告で、
こちらは**在庫管理ツールの納品**です。別の仕組みなので、同じ商品を両方に
流さないでください。
