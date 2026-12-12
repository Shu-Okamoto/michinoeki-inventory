import { NextRequest, NextResponse } from 'next/server'
import { getSql, kvGet, withRetry } from '@/lib/db'
import { ORG } from '@/lib/users'
import { addShipment } from '@/lib/records'

// 惣菜システム連携用API（漬物部の発送処理を「納品入力」として取り込む）。
//
// 在庫管理ツールの納品入力（iwkagri_shipments）に登録する。
// 登録されると、売上入力・在庫状況・履歴の対象になる。
// 産直・卸売の取引ワークフロー（月末締め・請求書）には入らない。
//
// 認証: ヘッダ X-API-KEY が EXTERNAL_API_KEY（環境変数）または settings.externalApiKey と一致すること。
//
// GET  /api/external/delivery?producer=漬物部
//   その生産者が登録している商品（単価・単位）と納品先を返す。
//   惣菜システム側の商品名・発送先をポータルの名称に合わせるために使う。
//
// POST /api/external/delivery
//   {
//     producer: '漬物部',
//     date?: '2026-12-12',                       // 省略時は当日（日本時間）
//     location?: 'みかわ 西店',                   // 明細に指定がなければこれを使う
//     items: [
//       { sourceId: 'ship-1234-1', product: '白菜漬け', qty: 12, location?: '…', unitPrice?: 300 }
//     ]
//   }
//
// 二重登録の防止: 明細ごとの sourceId（惣菜システム側の発送明細の識別子）で
//   記録を突き合わせる。同じ sourceId を何度送っても増えない。
//   数量が変わっていれば訂正として上書きする（発送の修正に追従できる）。
//   sourceId がない明細は突き合わせができないため、エラーにして登録しない。
export const maxDuration = 30
export const dynamic = 'force-dynamic'

async function authorized(req: NextRequest): Promise<boolean> {
  const key = req.headers.get('x-api-key') || ''
  if (!key) return false
  if (process.env.EXTERNAL_API_KEY && key === process.env.EXTERNAL_API_KEY) return true
  const settings: any = await kvGet(ORG, 'settings') || {}
  return !!settings.externalApiKey && key === settings.externalApiKey
}

// 惣菜システムから来た発送明細の識別子を、納品記録のIDに写す。
// 他の経路で作られた記録と混ざらないように接頭辞を付ける。
const recordId = (sourceId: string) => `soozai:${sourceId}`

function todayJst(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10)
}

export async function GET(req: NextRequest) {
  if (!await authorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const producer = new URL(req.url).searchParams.get('producer') || ''
  if (!producer) return NextResponse.json({ error: 'producer is required' }, { status: 400 })

  const [products, locations, producers] = await Promise.all([
    kvGet(ORG, 'products') as Promise<any[]>,
    kvGet(ORG, 'locations') as Promise<any[]>,
    kvGet(ORG, 'producers') as Promise<any[]>,
  ])

  if (!(producers || []).some((p: any) => p?.name === producer)) {
    return NextResponse.json({ error: `生産者「${producer}」が登録されていません` }, { status: 400 })
  }

  // 商品・納品先は登録した本人のものだけ（共通マスタは持たない）
  const own = (list: any[]) => (list || []).filter((x: any) => (x?.producer || '') === producer)

  return NextResponse.json({
    producer,
    products: own(products).map((p: any) => ({
      product: p.name, unit: p.unit || '', unitPrice: Number(p.unitPrice) || 0,
    })),
    locations: own(locations).map((l: any) => ({
      location: typeof l === 'string' ? l : l.name,
    })),
  })
}

export async function POST(req: NextRequest) {
  if (!await authorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json().catch(() => null)
  if (!body) return NextResponse.json({ error: 'invalid JSON' }, { status: 400 })

  const producer = String(body.producer || '')
  if (!producer) return NextResponse.json({ error: 'producer is required' }, { status: 400 })

  const date = String(body.date || todayJst())
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return NextResponse.json({ error: 'date は YYYY-MM-DD 形式で指定してください' }, { status: 400 })
  }

  // 1件だけ送る形（{ sourceId, product, qty }）も受け付ける
  const items: any[] = Array.isArray(body.items)
    ? body.items
    : (body.product != null ? [{ sourceId: body.sourceId, product: body.product, qty: body.qty, location: body.location, unitPrice: body.unitPrice }] : [])
  if (items.length === 0) return NextResponse.json({ error: 'items is required' }, { status: 400 })

  const [products, locations, producers] = await Promise.all([
    kvGet(ORG, 'products') as Promise<any[]>,
    kvGet(ORG, 'locations') as Promise<any[]>,
    kvGet(ORG, 'producers') as Promise<any[]>,
  ])

  if (!(producers || []).some((p: any) => p?.name === producer)) {
    return NextResponse.json({ error: `生産者「${producer}」が登録されていません` }, { status: 400 })
  }

  const ownProducts = (products || []).filter((p: any) => (p?.producer || '') === producer)
  const ownLocationNames = (locations || [])
    .filter((l: any) => (typeof l === 'string' ? '' : (l?.producer || '')) === producer)
    .map((l: any) => (typeof l === 'string' ? l : l.name))

  const results: any[] = []
  let added = 0, updated = 0, unchanged = 0, failed = 0

  for (const it of items) {
    const sourceId = String(it?.sourceId ?? '').trim()
    const product = String(it?.product ?? '').trim()
    const location = String(it?.location ?? body.location ?? '').trim()
    const qtyRaw = Number(it?.qty)
    const line: any = { sourceId, product, location }

    if (!sourceId) {
      line.error = 'sourceId が必要です（同じ発送を二重に登録しないための識別子）'
    } else if (!product) {
      line.error = 'product が必要です'
    } else if (!Number.isFinite(qtyRaw) || qtyRaw <= 0) {
      line.error = 'qty は0より大きい数で指定してください'
    } else if (!ownProducts.some((p: any) => p.name === product)) {
      line.error = `商品「${product}」が ${producer} の商品として登録されていません`
    } else if (!location) {
      line.error = 'location（納品先）が必要です'
    } else if (!ownLocationNames.includes(location)) {
      line.error = `納品先「${location}」が ${producer} の道の駅として登録されていません`
    }

    if (line.error) { failed++; results.push(line); continue }

    // 納品数は整数で保持している（個・パック単位）。小数は四捨五入する。
    const qty = Math.round(qtyRaw)
    const master = ownProducts.find((p: any) => p.name === product)
    const unitPrice = it?.unitPrice !== undefined ? Number(it.unitPrice) || 0 : Number(master?.unitPrice) || 0
    const id = recordId(sourceId)

    // 既に取り込んだ発送かどうかを見る。数量や納品先が変わっていれば訂正として直す。
    const cur = await withRetry(async () => {
      const sql = getSql()
      return sql`SELECT * FROM iwkagri_shipments WHERE org = ${ORG} AND id = ${id}`
    })

    if (cur.length === 0) {
      await addShipment(ORG, { id, date, location, producer, product, qty, unitPrice })
      added++
      results.push({ ...line, qty, status: 'added' })
      continue
    }

    const c = cur[0] as any
    const same = Number(c.qty) === qty && (c.location || '') === location
      && (c.product || '') === product && (c.date || '') === date
      && Number(c.unit_price) === unitPrice
    if (same) {
      unchanged++
      results.push({ ...line, qty, status: 'unchanged' })
      continue
    }

    await withRetry(async () => {
      const sql = getSql()
      await sql`
        UPDATE iwkagri_shipments
        SET date = ${date}, location = ${location}, product = ${product},
            qty = ${qty}, unit_price = ${unitPrice}
        WHERE org = ${ORG} AND id = ${id}
      `
    })
    updated++
    results.push({ ...line, qty, status: 'updated', before: { qty: Number(c.qty), location: c.location } })
  }

  return NextResponse.json({
    ok: failed === 0,
    producer, date,
    summary: { added, updated, unchanged, failed },
    results,
  }, { status: failed > 0 && added === 0 && updated === 0 ? 400 : 200 })
}
