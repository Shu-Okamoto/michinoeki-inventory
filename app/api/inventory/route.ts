import { NextRequest, NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { authOptions } from '@/lib/auth'
import { kvGet, kvSet } from '@/lib/db'
import { listSales, addSales, deleteSale, clearSales, listShipments, addShipment, deleteShipment, renameRecordLocation } from '@/lib/records'
import { renameTransactionLocation } from '@/lib/transactions'
import { ORG, hashPassword, roleToView, isAdminRole, isPartnerRole, hasOperationalAccess } from '@/lib/users'
import { sendSalesDigest } from '@/lib/salesmail'

// コールドスタート時のDB起動待ちで504にならないよう関数の上限時間を延長
export const maxDuration = 30

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2) }

// 道の駅(locations)を {id, name, producer} に正規化（旧データの文字列にも対応）
function normLocations(list: any[]): any[] {
  return (list || []).map((l: any) => typeof l === 'string'
    ? { id: l, name: l, producer: '', rate: DEFAULT_RATE }
    : { id: l.id || l.name, name: l.name, producer: l.producer || '', rate: normRate(l.rate) })
}

// 掛け率（道の駅ごとの取り分）。0.7 なら売上の70%が収益になる。
// 未設定は 1（収益=売上）として扱う。
const DEFAULT_RATE = 1
function normRate(v: any): number {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_RATE
  return Math.min(1, Math.round(n * 1000) / 1000)
}

// 商品マスタの単価を引く（売上/出荷登録時に単価をスナップショットするため）
async function productPriceMap(): Promise<Record<string, number>> {
  const products: any[] = await kvGet(ORG, 'products') || []
  const map: Record<string, number> = {}
  for (const p of products) map[p.name] = Number(p.unitPrice) || 0
  return map
}
async function productPrice(name: string, producer?: string): Promise<number> {
  const products: any[] = await kvGet(ORG, 'products') || []
  // 生産者＋商品名で優先解決。なければ商品名一致。
  const hit = (producer && products.find((p: any) => p.name === name && (p.producer || '') === producer))
    || products.find((p: any) => p.name === name)
  return Number(hit?.unitPrice) || 0
}

const KEYS = ['locations', 'products', 'shipments', 'sales', 'gmail_settings', 'producers', 'announcements', 'settings']

// 自分用の商品・道の駅マスタを登録できるロール（登録した本人だけが使う）
const MASTER_ROLES = new Set(['生産者', '販売者'])

// 旧（ログインアカウントごと）データを共有領域へ一度だけ移行する
async function migrateLegacy(legacyUserId?: string | null) {
  if (!legacyUserId || legacyUserId === ORG) return
  if (await kvGet(ORG, '_migrated')) return
  for (const key of KEYS) {
    const orgVal = await kvGet(ORG, key)
    if (orgVal == null) {
      const legacy = await kvGet(legacyUserId, key)
      if (legacy != null) await kvSet(ORG, key, legacy)
    }
  }
  await kvSet(ORG, '_migrated', true)
}

// passwordHash を除いた安全な組合員一覧。住所・振込先は組合（admin/パートナー）以外には返さない。
function sanitizeProducers(list: any[], role: string): any[] {
  return (list || []).map(({ passwordHash, address, bankName, bankBranch, bankAccountType, bankAccountNumber, bankAccountHolder, consignmentRate, ...rest }: any) => {
    const base = { ...rest, hasLogin: !!rest.loginId }
    // 住所・振込先・委託掛け率は取引条件なので組合（admin/パートナー）以外には返さない。
    // 本人の掛け率は me.self で本人にだけ返している。
    return hasOperationalAccess(role)
      ? { ...base, address, bankName, bankBranch, bankAccountType, bankAccountNumber, bankAccountHolder, consignmentRate }
      : base
  })
}

export async function GET(req: NextRequest) {
  const session = await getServerSession(authOptions)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  await migrateLegacy(session.user?.email)

  const [locations, products, shipments, sales, gmailSettings, producers, announcements, settings] = await Promise.all([
    kvGet(ORG, 'locations'),
    kvGet(ORG, 'products'),
    listShipments(ORG),
    listSales(ORG),
    kvGet(ORG, 'gmail_settings'),
    kvGet(ORG, 'producers'),
    kvGet(ORG, 'announcements'),
    kvGet(ORG, 'settings'),
  ])

  const role = (session.user as any)?.role || 'guest'
  const myName = session.user?.name || ''
  // 商品・道の駅は登録した本人のものだけを扱う（共通マスタは持たない）。
  // 組合（admin/パートナー）は承認・精算のため全件を参照する。
  const allLocations = normLocations(locations as any[])
  const allProducts = (products as any[]) || []
  const myLocations = hasOperationalAccess(role)
    ? allLocations
    : allLocations.filter((l: any) => (l.producer || '') === myName)
  const myProducts = hasOperationalAccess(role)
    ? allProducts
    : allProducts.filter((p: any) => (p.producer || '') === myName || p.proposedBy === myName)
  // 納品・売上の閲覧範囲：生産者は自分が納品したもの、販売者は自分の道の駅のもの
  const myLocationNames = new Set(myLocations.map((l: any) => l.name))
  const scopeRecords = (list: any[]) => {
    if (hasOperationalAccess(role)) return list
    if (role === '生産者') return list.filter((x: any) => x.producer === myName)
    if (role === '販売者') return list.filter((x: any) => myLocationNames.has(x.location))
    return []
  }
  const shp = scopeRecords((shipments as any[]) || [])
  // 掛け率が未設定の旧データは、現在の道の駅の掛け率を当てて収益を出す
  const rateOfLocation = (locName: string, producerName: string): number => {
    const hit = allLocations.find((l: any) => l.name === locName && (l.producer || '') === producerName)
      || allLocations.find((l: any) => l.name === locName)
    return normRate(hit?.rate)
  }
  const sls = scopeRecords((sales as any[]) || []).map((x: any) => {
    if (x.rate != null) return x
    const rate = rateOfLocation(x.location || '', x.producer || '')
    return { ...x, rate, revenue: Math.round((Number(x.amount) || 0) * rate), rateEstimated: true }
  })
  // 自分自身のマスタ情報（住所・振込先を含む）。請求書の発行者欄に自分の情報を表示するため本人にのみ返す
  const selfRaw = (producers as any[] || []).find((p: any) => p.name === myName)
  const self = selfRaw ? (({ passwordHash, ...rest }: any) => rest)(selfRaw) : undefined
  return NextResponse.json({
    locations: myLocations,
    products: myProducts,
    shipments: shp,
    sales: sls,
    gmailSettings: gmailSettings || { labelId: '', labelName: '', autoFetch: false },
    producers: sanitizeProducers(producers as any[], role),
    announcements: announcements || [],
    settings: settings || { kyohaiUrl: '' },
    me: { name: myName, role, view: roleToView(role), email: session.user?.email || '', self },
  })
}

// 管理者のみ許可されるアクション
const ADMIN_ACTIONS = new Set([
  'add_product', 'remove_product', 'update_product',
  'approve_product', 'reject_product',
  'add_producer', 'update_producer', 'remove_producer',
  'add_announcement', 'remove_announcement',
  'save_settings', 'save_gmail_settings', 'clear_sales', 'send_sales_mail',
])

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const role = (session.user as any)?.role || 'guest'

  const body = await req.json()
  const { action, payload } = body

  if (ADMIN_ACTIONS.has(action) && !isAdminRole(role)) {
    return NextResponse.json({ error: '権限がありません' }, { status: 403 })
  }

  switch (action) {
    case 'add_location': {
      // 道の駅の登録。登録した本人だけが使う個別マスタ（共通の道の駅はない）。
      if (!MASTER_ROLES.has(role) && !hasOperationalAccess(role)) return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      if (!payload.name) return NextResponse.json({ error: '名称が必要です' }, { status: 400 })
      const list = normLocations(await kvGet(ORG, 'locations') || [])
      // 組合は対象の組合員を指定して登録できる。それ以外は自分名義。
      const producer = hasOperationalAccess(role) ? (payload.producer || '') : (session.user?.name || '')
      if (!producer) return NextResponse.json({ error: '利用する組合員が必要です' }, { status: 400 })
      if (!list.find((l: any) => l.name === payload.name && (l.producer || '') === producer)) {
        list.push({ id: uid(), name: payload.name, producer, rate: normRate(payload.rate) })
      }
      await kvSet(ORG, 'locations', list)
      return NextResponse.json({ ok: true })
    }
    case 'update_location': {
      // 道の駅の名称・掛け率の変更。名称を変えた場合は過去の納品・売上・取引の納品先名も追従させる。
      if (!MASTER_ROLES.has(role) && !hasOperationalAccess(role)) return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      const me = session.user?.name || ''
      const list = normLocations(await kvGet(ORG, 'locations') || [])
      const target = list.find((l: any) => payload.id ? l.id === payload.id : l.name === payload.oldName)
      if (!target) return NextResponse.json({ error: '道の駅が見つかりません' }, { status: 404 })
      // 自分の道の駅のみ変更可（組合は全件可）
      const owner = target.producer || ''
      if (!hasOperationalAccess(role) && owner !== me) return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      // 掛け率のみの変更も受け付ける
      if (payload.rate !== undefined) target.rate = normRate(payload.rate)
      const oldName = target.name
      const newName = payload.name !== undefined ? String(payload.name).trim() : oldName
      if (!newName) return NextResponse.json({ error: '名称が必要です' }, { status: 400 })
      if (oldName === newName) {
        await kvSet(ORG, 'locations', list)
        return NextResponse.json({ ok: true })
      }
      // 同じ組合員が同名の道の駅を持たないようにする
      if (list.find((l: any) => l !== target && l.name === newName && (l.producer || '') === owner)) {
        return NextResponse.json({ error: '同じ名前の道の駅が既にあります' }, { status: 400 })
      }
      target.name = newName
      await kvSet(ORG, 'locations', list)
      // 過去データの納品先名を追従（所有者の記録だけを対象にし、同名の他人の道の駅は変更しない）
      const [rec, tx] = await Promise.all([
        renameRecordLocation(ORG, owner, oldName, newName),
        renameTransactionLocation(ORG, owner, oldName, newName),
      ])
      return NextResponse.json({ ok: true, updated: { shipments: rec.shipments, sales: rec.sales, transactions: tx } })
    }
    case 'remove_location': {
      if (!MASTER_ROLES.has(role) && !hasOperationalAccess(role)) return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      const me = session.user?.name || ''
      const list = normLocations(await kvGet(ORG, 'locations') || [])
      const filtered = list.filter((l: any) => {
        const hit = payload.id ? l.id === payload.id : l.name === payload.name
        if (!hit) return true
        // 自分の道の駅のみ削除可（組合は全件可）
        if (!hasOperationalAccess(role) && (l.producer || '') !== me) return true
        return false
      })
      await kvSet(ORG, 'locations', filtered)
      return NextResponse.json({ ok: true })
    }
    case 'add_producer': {
      const list: any[] = await kvGet(ORG, 'producers') || []
      const rec: any = {
        id: uid(), name: payload.name, role: payload.role || '生産者', company: payload.company || '', email: payload.email || '', phone: payload.phone || '', note: payload.note || '', loginId: payload.loginId || '',
        address: payload.address || '', bankName: payload.bankName || '', bankBranch: payload.bankBranch || '', bankAccountType: payload.bankAccountType || '', bankAccountNumber: payload.bankAccountNumber || '', bankAccountHolder: payload.bankAccountHolder || '',
      }
      if (payload.consignmentRate != null && payload.consignmentRate !== '') {
        rec.consignmentRate = Number(payload.consignmentRate)
      }
      if (payload.password) rec.passwordHash = hashPassword(payload.password)
      list.push(rec)
      await kvSet(ORG, 'producers', list)
      return NextResponse.json({ ok: true })
    }
    case 'update_producer': {
      const list: any[] = await kvGet(ORG, 'producers') || []
      await kvSet(ORG, 'producers', list.map((p: any) => {
        if (p.id !== payload.id) return p
        const { password, ...rest } = payload
        const merged = { ...p, ...rest }
        if (password) merged.passwordHash = hashPassword(password)
        return merged
      }))
      return NextResponse.json({ ok: true })
    }
    case 'remove_producer': {
      const list: any[] = await kvGet(ORG, 'producers') || []
      await kvSet(ORG, 'producers', list.filter((p: any) => p.id !== payload.id))
      return NextResponse.json({ ok: true })
    }
    case 'save_settings': {
      const cur: any = await kvGet(ORG, 'settings') || {}
      await kvSet(ORG, 'settings', { ...cur, ...payload })
      return NextResponse.json({ ok: true })
    }
    case 'add_announcement': {
      const list: any[] = await kvGet(ORG, 'announcements') || []
      list.push({ id: uid(), date: payload.date || new Date().toISOString().slice(0, 10), title: payload.title, body: payload.body || '', pinned: !!payload.pinned })
      await kvSet(ORG, 'announcements', list)
      return NextResponse.json({ ok: true })
    }
    case 'remove_announcement': {
      const list: any[] = await kvGet(ORG, 'announcements') || []
      await kvSet(ORG, 'announcements', list.filter((a: any) => a.id !== payload.id))
      return NextResponse.json({ ok: true })
    }
    case 'add_reply': {
      if (role === 'guest') return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      if (!payload.body) return NextResponse.json({ error: '本文が空です' }, { status: 400 })
      const author = session.user?.name || session.user?.email || '匿名'
      const reply = { id: uid(), author, role, body: payload.body, date: new Date().toISOString().slice(0, 10) }
      const list: any[] = await kvGet(ORG, 'announcements') || []
      await kvSet(ORG, 'announcements', list.map((a: any) =>
        a.id === payload.announcementId ? { ...a, replies: [...(a.replies || []), reply] } : a))
      return NextResponse.json({ ok: true })
    }
    case 'remove_reply': {
      const list: any[] = await kvGet(ORG, 'announcements') || []
      const author = session.user?.name || session.user?.email || ''
      await kvSet(ORG, 'announcements', list.map((a: any) => {
        if (a.id !== payload.announcementId) return a
        const replies = (a.replies || []).filter((r: any) =>
          r.id !== payload.replyId || (!hasOperationalAccess(role) && r.author !== author))
        return { ...a, replies }
      }))
      return NextResponse.json({ ok: true })
    }
    case 'add_product': {
      // 組合管理者が新規登録（承認済み）。同名でも生産者が違えば別商品として登録可。
      const list: any[] = await kvGet(ORG, 'products') || []
      const unitPrice = Number(payload.unitPrice) || 0
      const dup = list.find((p: any) => p.name === payload.name && (p.producer || '') === (payload.producer || ''))
      if (dup) {
        // 同一生産者・同名は更新（単価・単位）
        if (payload.unit !== undefined) dup.unit = payload.unit || ''
        dup.unitPrice = unitPrice
        dup.status = 'approved'
      } else {
        list.push({ id: uid(), name: payload.name, producer: payload.producer || '', unit: payload.unit || '', unitPrice, status: 'approved' })
      }
      await kvSet(ORG, 'products', list)
      return NextResponse.json({ ok: true })
    }
    case 'update_product': {
      // 既存商品の編集（idで特定。旧データはnameで特定）
      const list: any[] = await kvGet(ORG, 'products') || []
      const p = list.find((x: any) => payload.id ? x.id === payload.id : x.name === payload.name)
      if (p) {
        if (!p.id) p.id = uid()
        if (payload.name !== undefined) p.name = payload.name
        if (payload.producer !== undefined) p.producer = payload.producer || ''
        if (payload.unit !== undefined) p.unit = payload.unit || ''
        if (payload.unitPrice !== undefined) p.unitPrice = Number(payload.unitPrice) || 0
      }
      await kvSet(ORG, 'products', list)
      return NextResponse.json({ ok: true })
    }
    case 'propose_product': {
      // 生産者 / 組合パートナー / admin が商品を申請。生産者の申請は「承認待ち」
      if (role !== '生産者' && !hasOperationalAccess(role)) return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      if (!payload.name) return NextResponse.json({ error: '商品名が必要です' }, { status: 400 })
      const list: any[] = await kvGet(ORG, 'products') || []
      // 生産者の申請は自分を生産者に。組合は指定可。
      const producer = role === '生産者' ? (session.user?.name || '') : (payload.producer || '')
      // 同名でも生産者が違えばOK。同一生産者・同名のみ拒否。
      if (list.find((p: any) => p.name === payload.name && (p.producer || '') === producer)) {
        return NextResponse.json({ error: 'この生産者の同名商品が既にあります' }, { status: 400 })
      }
      const status = hasOperationalAccess(role) ? 'approved' : 'pending'
      list.push({
        id: uid(),
        name: payload.name,
        producer,
        unit: payload.unit || '',
        unitPrice: Number(payload.unitPrice) || 0,
        status,
        proposedBy: session.user?.name || '',
      })
      await kvSet(ORG, 'products', list)
      return NextResponse.json({ ok: true, status })
    }
    case 'approve_product': {
      const list: any[] = await kvGet(ORG, 'products') || []
      const p = list.find((x: any) => payload.id ? x.id === payload.id : x.name === payload.name)
      if (p) {
        p.status = 'approved'
        if (!p.id) p.id = uid()
        if (payload.unitPrice !== undefined) p.unitPrice = Number(payload.unitPrice) || 0
        if (payload.unit !== undefined) p.unit = payload.unit || ''
        if (payload.producer !== undefined) p.producer = payload.producer || ''
      }
      await kvSet(ORG, 'products', list)
      return NextResponse.json({ ok: true })
    }
    case 'reject_product': {
      // 承認待ちの申請を却下（削除）
      const list: any[] = await kvGet(ORG, 'products') || []
      await kvSet(ORG, 'products', list.filter((p: any) => {
        const hit = payload.id ? p.id === payload.id : p.name === payload.name
        return !(hit && (p.status || 'approved') === 'pending')
      }))
      return NextResponse.json({ ok: true })
    }
    case 'remove_product': {
      const list: any[] = await kvGet(ORG, 'products') || []
      await kvSet(ORG, 'products', list.filter((p: any) => payload.id ? p.id !== payload.id : p.name !== payload.name))
      return NextResponse.json({ ok: true })
    }
    case 'add_shipment': {
      // 納品＝生産者または管理者
      if (role === '販売者') return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      // 納品はログインしている本人名義で登録する（画面に生産者の選択はない）
      const shpProducer = session.user?.name || ''
      const unitPrice = payload.unitPrice !== undefined ? Number(payload.unitPrice) || 0 : await productPrice(payload.product, shpProducer)
      await addShipment(ORG, { id: uid(), date: payload.date, location: payload.location, producer: shpProducer, product: payload.product, qty: Number(payload.qty) || 0, unitPrice })
      return NextResponse.json({ ok: true })
    }
    case 'delete_shipment': {
      if (role === '販売者') return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      await deleteShipment(ORG, payload.id)
      return NextResponse.json({ ok: true })
    }
    case 'add_sales': {
      // 売上(レジ通過)＝販売者・組合・生産者(自分名義のみ)
      if (role === 'guest') return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      const priceMap = await productPriceMap()
      // 掛け率は登録時にスナップショットする（後で道の駅の掛け率を変えても過去の収益は変わらない）
      const locList = normLocations(await kvGet(ORG, 'locations') || [])
      const rateOf = (locName: string, producerName: string): number => {
        const hit = locList.find((l: any) => l.name === locName && (l.producer || '') === producerName)
          || locList.find((l: any) => l.name === locName)
        return normRate(hit?.rate)
      }
      // 納品実績から選ぶ画面では、明細ごとに納品先・生産者が異なりうる。
      // 明細に指定がなければ従来どおり payload の値を使う。
      const recs = (payload.items || []).map((item: any) => {
        const location = item.location || payload.location || ''
        const producerName = role === '生産者'
          ? (session.user?.name || '')
          : (item.producer || payload.producer || '')
        return {
          id: uid(), date: payload.date, location, producer: producerName,
          product: item.product, qty: Number(item.qty) || 0, method: payload.method || '手動',
          unitPrice: item.unitPrice !== undefined ? Number(item.unitPrice) || 0 : (priceMap[item.product] || 0),
          rate: rateOf(location, producerName),
        }
      })
      await addSales(ORG, recs)
      return NextResponse.json({ ok: true })
    }
    case 'save_gmail_settings': {
      await kvSet(ORG, 'gmail_settings', payload)
      return NextResponse.json({ ok: true })
    }
    case 'delete_sale': {
      if (role === '生産者') return NextResponse.json({ error: '権限がありません' }, { status: 403 })
      await deleteSale(ORG, payload.id)
      return NextResponse.json({ ok: true })
    }
    case 'clear_sales': {
      await clearSales(ORG)
      return NextResponse.json({ ok: true })
    }
    case 'send_sales_mail': {
      const summary = await sendSalesDigest(payload?.date)
      return NextResponse.json({ ok: true, summary })
    }
    default:
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  }
}
