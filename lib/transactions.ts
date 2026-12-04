// 産直/卸売 取引ワークフロー（Inc.1: データ層＋取引ライフサイクル）
// 設計: docs/SANCHOKU_WORKFLOW.md
// 取引(transaction)は 出荷→組合確認→販売者確認→成立→精算 の状態を持つ。
import { getSql, withRetry } from './db'

export type TxType = '産直' | '卸売'
export type TxStatus =
  | 'shipped'        // 出荷済（生産者が出荷数を入力）
  | 'confirmed'      // 組合確認済（納品数を確定）
  | 'sales_entered'  // 販売入力済（販売者が販売数を入力）
  | 'completed'      // 成立（販売者が確認OK）→ 精算対象
  | 'settled'        // 精算済（請求書発行済）
  | 'canceled'       // 取消

export interface Transaction {
  id: string
  type: TxType
  status: TxStatus
  date: string
  producer: string
  seller: string
  location: string
  product: string
  shipQty: number
  deliveryQty: number
  salesQty: number
  retrievedQty: number       // 引取依頼で生産者が引き取る数（産直の売れ残り回収）
  souzaiQty: number          // 惣菜利用（販売者が3割価格で買取）した数
  discountQty: number        // 割引販売した数（産直）
  discardQty: number         // 廃棄した数（無償・棚残から減算）
  gradeAQty: number          // 買取: A品数
  gradeAPrice: number        // 買取: A品単価
  gradeBQty: number          // 買取: B品数
  gradeBPrice: number        // 買取: B品単価（割引単価）
  confirmedQty: number       // 買取: 納品確認数（組合が確認した受領総数）
  producerConfirmed: boolean // 成立後、生産者が内容を確認したか（請求書作成の前提）
  producerConfirmedAt?: string
  discountUnitPrice: number  // 割引販売の単価（円・半額〜定価の範囲）
  unit: string               // 単位（袋/本/KG など・商品マスタからスナップショット）
  lastSalesDate?: string     // 直近に売上登録した日（YYYY-MM-DD）
  unitPrice: number
  commissionRate: number
  consignmentRate?: number   // 産直委託の掛け率（生産者マスタからスナップショット。未設定は1=満額）
  invoiceId?: string
  settledQty?: number      // 精算時に請求した数量（部分決算のスナップショット）
  carryFromId?: string     // 翌月繰越の元取引ID
  createdAt?: string
  updatedAt?: string
  // 算出値（読み取り時に付与）
  billingQty?: number
  retailAmount?: number    // 通常実売の金額
  discountAmount?: number  // 割引販売の金額
  souzaiAmount?: number    // 惣菜利用の金額（3割）
  amount?: number
  commission?: number
  producerAmount?: number
  sellerAmount?: number
}

export interface Invoice {
  id: string
  period: string          // 'YYYY-MM'
  kind: 'producer' | 'seller'
  party: string
  subtotal: number
  commission: number
  total: number
  status: string
  createdAt?: string
  transferred?: boolean
  transferredAt?: string
}

export const SOUZAI_RATE = 0.3   // 惣菜利用は単価の3割で買取
export const DISCOUNT_FLOOR = 0.5 // 割引販売の下限（半額まで）

// 請求基準数量・金額の算出（お金のルールの単一の真実）
//  産直: 実売(定価) ＋ 割引販売 ＋ 惣菜利用(3割) の合算で請求。引取は無償（請求対象外）。
//  卸売: 納品数 × 単価。
export function calcMoney(t: Pick<Transaction, 'type' | 'deliveryQty' | 'salesQty' | 'souzaiQty' | 'discountQty' | 'discountUnitPrice' | 'gradeAQty' | 'gradeAPrice' | 'gradeBQty' | 'gradeBPrice' | 'unitPrice' | 'commissionRate' | 'consignmentRate'>) {
  const up = Number(t.unitPrice) || 0
  const rate = Number(t.commissionRate) || 0
  let billingQty: number, retailAmount: number, discountAmount: number, souzaiAmount: number
  if (t.type === '卸売') {
    // 買取: A品・B品を等級別単価で計算。等級未入力（旧データ）は納品数×単価にフォールバック。
    const aq = Number(t.gradeAQty) || 0, ap = Number(t.gradeAPrice) || 0
    const bq = Number(t.gradeBQty) || 0, bp = Number(t.gradeBPrice) || 0
    if (aq + bq > 0) {
      billingQty = aq + bq
      retailAmount = aq * ap + bq * bp
    } else {
      billingQty = Number(t.deliveryQty) || 0
      retailAmount = billingQty * up
    }
    discountAmount = 0
    souzaiAmount = 0
  } else {
    const sales = Number(t.salesQty) || 0
    const disc = Number(t.discountQty) || 0
    const souzai = Number(t.souzaiQty) || 0
    billingQty = sales + disc + souzai
    retailAmount = sales * up
    discountAmount = disc * (Number(t.discountUnitPrice) || 0)
    souzaiAmount = Math.floor(souzai * up * SOUZAI_RATE)
  }
  const amount = retailAmount + discountAmount + souzaiAmount
  const commission = Math.floor(amount * rate / 100)
  // 産直委託は売価に掛け率を掛けた額が生産者の受取。買取は買い取り額そのもの。
  // 掛け率が未設定（旧データ・未登録）の場合は 1 として満額扱いにする。
  const cRate = t.type === '卸売' ? 1 : normConsignmentRate(t.consignmentRate)
  const producerAmount = cRate === 1 ? amount : Math.floor(amount * cRate)
  return {
    billingQty,
    retailAmount,
    discountAmount,
    souzaiAmount,
    amount,                            // 売価ベースの売上金額
    commission,                        // 組合手数料（売価×手数料率）
    consignmentRate: cRate,
    producerAmount,                    // 生産者の受取（産直=売価×掛け率 / 買取=買取額）
    sellerAmount: producerAmount + commission, // 販売者が組合へ支払う額
  }
}

// 委託掛け率の正規化。0より大きく1以下。未設定・不正値は1（満額）として扱う。
export function normConsignmentRate(v: any): number {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return 1
  return Math.min(1, Math.round(n * 1000) / 1000)
}

// スキーマのバージョン。DDLを変更したら +1 する。
const SCHEMA_VERSION = 4

let initPromise: Promise<void> | null = null
export function initTxTables(): Promise<void> {
  if (!initPromise) {
    initPromise = withRetry(async () => {
      const sql = getSql()
      // 初期化DDLは1往復にまとめる（プーラー越しの往復遅延を避けるため）。
      // 移行済みかどうかを iwkagri_schema_version で判定し、済んでいれば
      // DDLを一切実行しない（ALTER TABLE は空振りでも ACCESS EXCLUSIVE ロックを
      // 取るため、コールドスタート毎に実行すると取引テーブルがロック待ちで詰まる）。
      await sql.unsafe(`
        CREATE TABLE IF NOT EXISTS iwkagri_schema_version (
          id INT PRIMARY KEY,
          version INT NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW()
        );
        DO $iwk$
        BEGIN
          -- 移行済みなら何もしない（安価なSELECTのみ・ロックを取らない）
          IF EXISTS (SELECT 1 FROM iwkagri_schema_version WHERE id = 1 AND version >= ${SCHEMA_VERSION}) THEN
            RETURN;
          END IF;
          -- 複数インスタンスが同時にコールドスタートしても移行は1つだけ実行する
          PERFORM pg_advisory_xact_lock(918273645);
          IF EXISTS (SELECT 1 FROM iwkagri_schema_version WHERE id = 1 AND version >= ${SCHEMA_VERSION}) THEN
            RETURN;
          END IF;

          CREATE TABLE IF NOT EXISTS iwkagri_transactions (
            id TEXT PRIMARY KEY,
            org TEXT NOT NULL,
            type TEXT NOT NULL DEFAULT '産直',
            status TEXT NOT NULL DEFAULT 'shipped',
            date TEXT NOT NULL DEFAULT '',
            producer TEXT NOT NULL DEFAULT '',
            seller TEXT NOT NULL DEFAULT '',
            location TEXT NOT NULL DEFAULT '',
            product TEXT NOT NULL DEFAULT '',
            ship_qty INTEGER NOT NULL DEFAULT 0,
            delivery_qty INTEGER NOT NULL DEFAULT 0,
            sales_qty INTEGER NOT NULL DEFAULT 0,
            unit_price INTEGER NOT NULL DEFAULT 0,
            commission_rate NUMERIC NOT NULL DEFAULT 0,
            invoice_id TEXT,
            created_at TIMESTAMP DEFAULT NOW(),
            updated_at TIMESTAMP DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS idx_iwkagri_tx_org_status ON iwkagri_transactions (org, status);
          CREATE INDEX IF NOT EXISTS idx_iwkagri_tx_org_date ON iwkagri_transactions (org, date);
          CREATE INDEX IF NOT EXISTS idx_iwkagri_tx_invoice ON iwkagri_transactions (invoice_id);
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS settled_qty INTEGER;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS carry_from_id TEXT;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS retrieved_qty INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS souzai_qty INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS discount_qty INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS discount_unit_price INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS discard_qty INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS grade_a_qty INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS grade_a_price INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS grade_b_qty INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS grade_b_price INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS confirmed_qty INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS producer_confirmed BOOLEAN NOT NULL DEFAULT false;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS producer_confirmed_at TEXT;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS unit TEXT;
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS last_sales_date TEXT;
          -- 産直委託の掛け率。取引ごとにスナップショットし、後から生産者マスタを
          -- 変更しても精算済みの金額が変わらないようにする（未設定は1＝満額）
          ALTER TABLE iwkagri_transactions ADD COLUMN IF NOT EXISTS consignment_rate NUMERIC;

          -- 数量カラムは小数(kg等)を扱うため NUMERIC。まだ INTEGER のものだけ変換する
          -- （変換は全行書き換えを伴うので、既に NUMERIC なら実行しない）
          DECLARE
            col TEXT;
          BEGIN
            FOREACH col IN ARRAY ARRAY[
              'ship_qty','delivery_qty','confirmed_qty','grade_a_qty','grade_b_qty',
              'sales_qty','retrieved_qty','souzai_qty','discount_qty','discard_qty','settled_qty'
            ] LOOP
              IF EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = current_schema()
                  AND table_name = 'iwkagri_transactions'
                  AND column_name = col
                  AND data_type <> 'numeric'
              ) THEN
                EXECUTE format(
                  'ALTER TABLE iwkagri_transactions ALTER COLUMN %I TYPE NUMERIC USING %I::NUMERIC',
                  col, col);
              END IF;
            END LOOP;
          END;

          CREATE TABLE IF NOT EXISTS iwkagri_invoices (
            id TEXT PRIMARY KEY,
            org TEXT NOT NULL,
            period TEXT NOT NULL,
            kind TEXT NOT NULL,
            party TEXT NOT NULL DEFAULT '',
            subtotal INTEGER NOT NULL DEFAULT 0,
            commission INTEGER NOT NULL DEFAULT 0,
            total INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'issued',
            created_at TIMESTAMP DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS idx_iwkagri_invoices_org_period ON iwkagri_invoices (org, period);
          ALTER TABLE iwkagri_invoices ADD COLUMN IF NOT EXISTS transferred BOOLEAN NOT NULL DEFAULT false;
          ALTER TABLE iwkagri_invoices ADD COLUMN IF NOT EXISTS transferred_at TEXT;

          -- メールからの売上自動取り込みの記録。同じメールを二重に取り込まないための
          -- 重複防止と、誤読を修正するための元データ・反映先を保持する。
          CREATE TABLE IF NOT EXISTS iwkagri_mail_imports (
            org TEXT NOT NULL,
            message_id TEXT NOT NULL,
            date TEXT NOT NULL DEFAULT '',
            seller TEXT NOT NULL DEFAULT '',
            subject TEXT NOT NULL DEFAULT '',
            from_addr TEXT NOT NULL DEFAULT '',
            body TEXT NOT NULL DEFAULT '',
            parsed JSONB,
            applied JSONB,
            status TEXT NOT NULL DEFAULT 'applied',
            error TEXT,
            created_at TIMESTAMP DEFAULT NOW(),
            updated_at TIMESTAMP DEFAULT NOW(),
            PRIMARY KEY (org, message_id)
          );
          CREATE INDEX IF NOT EXISTS idx_iwkagri_mail_imports_org_date
            ON iwkagri_mail_imports (org, created_at DESC);

          INSERT INTO iwkagri_schema_version (id, version, updated_at)
          VALUES (1, ${SCHEMA_VERSION}, NOW())
          ON CONFLICT (id) DO UPDATE SET version = ${SCHEMA_VERSION}, updated_at = NOW();
        END
        $iwk$;
      `)
    }).catch(err => { initPromise = null; throw err })
  }
  return initPromise
}

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2) }

function rowToTx(r: any): Transaction {
  const t: Transaction = {
    id: r.id,
    type: r.type,
    status: r.status,
    date: r.date,
    producer: r.producer,
    seller: r.seller,
    location: r.location,
    product: r.product,
    shipQty: Number(r.ship_qty) || 0,
    deliveryQty: Number(r.delivery_qty) || 0,
    salesQty: Number(r.sales_qty) || 0,
    retrievedQty: Number(r.retrieved_qty) || 0,
    souzaiQty: Number(r.souzai_qty) || 0,
    discountQty: Number(r.discount_qty) || 0,
    discardQty: Number(r.discard_qty) || 0,
    gradeAQty: Number(r.grade_a_qty) || 0,
    gradeAPrice: Number(r.grade_a_price) || 0,
    gradeBQty: Number(r.grade_b_qty) || 0,
    gradeBPrice: Number(r.grade_b_price) || 0,
    confirmedQty: Number(r.confirmed_qty) || 0,
    producerConfirmed: r.producer_confirmed === true,
    producerConfirmedAt: r.producer_confirmed_at || undefined,
    discountUnitPrice: Number(r.discount_unit_price) || 0,
    unit: r.unit || '',
    lastSalesDate: r.last_sales_date || undefined,
    unitPrice: Number(r.unit_price) || 0,
    commissionRate: Number(r.commission_rate) || 0,
    consignmentRate: r.consignment_rate == null ? undefined : Number(r.consignment_rate),
    invoiceId: r.invoice_id ?? undefined,
    settledQty: r.settled_qty != null ? Number(r.settled_qty) : undefined,
    carryFromId: r.carry_from_id ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
  return { ...t, ...calcMoney(t) }
}

// ---- 取引 ----
export interface CreateTxInput {
  type?: TxType
  date: string
  producer: string
  seller?: string
  location?: string
  product: string
  shipQty: number
  unit?: string
  unitPrice?: number
  commissionRate?: number
  consignmentRate?: number   // 産直委託の掛け率（生産者マスタから渡す）
}

export async function createTransaction(org: string, input: CreateTxInput): Promise<string> {
  await initTxTables()
  const id = uid()
  await withRetry(async () => {
    const sql = getSql()
    await sql`
      INSERT INTO iwkagri_transactions
        (id, org, type, status, date, producer, seller, location, product, ship_qty, unit, unit_price, commission_rate, consignment_rate)
      VALUES
        (${id}, ${org}, ${input.type || '産直'}, 'shipped', ${input.date || ''}, ${input.producer || ''},
         ${input.seller || ''}, ${input.location || ''}, ${input.product || ''}, ${Number(input.shipQty) || 0},
         ${input.unit || ''}, ${Number(input.unitPrice) || 0}, ${Number(input.commissionRate) || 0},
         ${input.consignmentRate != null ? normConsignmentRate(input.consignmentRate) : null})
    `
  })
  return id
}

// 売上登録（その日の販売数を加算）。残数を超えない範囲で累積し、完売で自動成立。
// 残数があれば sales_entered のまま＝翌日も進行中として表示される。
export async function addSales(org: string, id: string, addQty: number, date?: string): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    const rows = await sql`SELECT type, delivery_qty, sales_qty, retrieved_qty, souzai_qty, discount_qty, discard_qty FROM iwkagri_transactions WHERE org = ${org} AND id = ${id}`
    if (!rows.length) return
    const r = rows[0]
    const dq = Number(r.delivery_qty) || 0
    const used = (Number(r.sales_qty) || 0) + (Number(r.retrieved_qty) || 0) + (Number(r.souzai_qty) || 0) + (Number(r.discount_qty) || 0) + (Number(r.discard_qty) || 0)
    const shelf = dq - used // 棚残
    let add = Number(addQty) || 0
    if (add < 0) add = 0
    if (r.type !== '卸売' && dq > 0 && add > shelf) add = Math.max(0, shelf) // 棚残を超えない
    const newSales = (Number(r.sales_qty) || 0) + add
    const soldOut = r.type !== '卸売' && dq > 0 && (used + add) >= dq
    await sql`
      UPDATE iwkagri_transactions
      SET sales_qty = ${newSales}, last_sales_date = ${date || new Date().toISOString().slice(0, 10)},
          status = ${soldOut ? 'completed' : 'sales_entered'}, updated_at = NOW()
      WHERE org = ${org} AND id = ${id} AND status IN ('confirmed','sales_entered')
    `
  })
}

// 買取(卸売): 組合の検品。A品/B品(等級別単価)・廃棄数を入力。
// complete=true で検品確定＝成立(completed)。false は途中保存(検品中)。
export async function gradeTransaction(org: string, id: string, f: { aQty: number; aPrice: number; bQty: number; bPrice: number; discardQty?: number; confirmedQty?: number; deliveryQty?: number; commissionRate?: number; consignmentRate?: number; complete?: boolean }): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    await sql`
      UPDATE iwkagri_transactions SET
        delivery_qty = COALESCE(${f.deliveryQty ?? null}, delivery_qty),
        confirmed_qty = ${Number(f.confirmedQty) || 0},
        grade_a_qty = ${Number(f.aQty) || 0}, grade_a_price = ${Number(f.aPrice) || 0},
        grade_b_qty = ${Number(f.bQty) || 0}, grade_b_price = ${Number(f.bPrice) || 0},
        discard_qty = ${Number(f.discardQty) || 0},
        commission_rate = COALESCE(${f.commissionRate ?? null}, commission_rate),
        consignment_rate = COALESCE(${f.consignmentRate ?? null}, consignment_rate),
        status = ${f.complete ? 'completed' : 'confirmed'}, updated_at = NOW()
      WHERE org = ${org} AND id = ${id} AND type = '卸売' AND status IN ('shipped','confirmed')
    `
  })
}

// 組合: 納品数を確定・単価/手数料率を調整して confirmed へ
export async function confirmTransaction(org: string, id: string, fields: { deliveryQty: number; unitPrice?: number; commissionRate?: number; consignmentRate?: number; location?: string }): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    await sql`
      UPDATE iwkagri_transactions SET
        delivery_qty = ${Number(fields.deliveryQty) || 0},
        unit_price = COALESCE(${fields.unitPrice ?? null}, unit_price),
        commission_rate = COALESCE(${fields.commissionRate ?? null}, commission_rate),
        consignment_rate = COALESCE(${fields.consignmentRate ?? null}, consignment_rate),
        location = COALESCE(${fields.location ?? null}, location),
        status = 'confirmed',
        updated_at = NOW()
      WHERE org = ${org} AND id = ${id} AND status IN ('shipped','confirmed')
    `
  })
}

// 販売者: 販売数（レジ通過の累積）を入力。
// 産直は完売（販売数 ≧ 納品数）で自動的に成立(completed)。卸売は sales_entered のまま。
export async function enterSales(org: string, id: string, salesQty: number): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    const rows = await sql`SELECT type, delivery_qty, retrieved_qty, souzai_qty, discount_qty, discard_qty FROM iwkagri_transactions WHERE org = ${org} AND id = ${id}`
    if (!rows.length) return
    const type = rows[0].type
    const dq = Number(rows[0].delivery_qty) || 0
    const other = (Number(rows[0].retrieved_qty) || 0) + (Number(rows[0].souzai_qty) || 0) + (Number(rows[0].discount_qty) || 0) + (Number(rows[0].discard_qty) || 0)
    let q = Number(salesQty) || 0
    if (q < 0) q = 0
    // 産直は「納品数 −（引取＋惣菜＋割引）」を超えて販売できない（棚残を負にしない）
    if (type !== '卸売' && dq > 0 && q > dq - other) q = Math.max(0, dq - other)
    // 完売（実売＋他チャネルが納品数に到達）で自動成立
    const soldOut = type !== '卸売' && dq > 0 && (q + other) >= dq
    const newStatus = soldOut ? 'completed' : 'sales_entered'
    await sql`
      UPDATE iwkagri_transactions SET sales_qty = ${q}, status = ${newStatus}, updated_at = NOW()
      WHERE org = ${org} AND id = ${id} AND status IN ('confirmed','sales_entered')
    `
  })
}

// 販売者: 確認OK → completed（成立）
export async function completeTransaction(org: string, id: string): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    await sql`
      UPDATE iwkagri_transactions SET status = 'completed', updated_at = NOW()
      WHERE org = ${org} AND id = ${id} AND status IN ('sales_entered','confirmed')
    `
  })
}

// 棚残チャネル（引取・惣菜・割引）の共通更新。産直のみ。
// 対象チャネルの数量を絶対値で更新し、棚残を負にしないよう上限を掛け、
// 全チャネル合計が納品数に達したら completed。
// 棚残チャネル（引取・惣菜・割引・廃棄）の入力結果。
// 棚残に収まらず切り詰めた場合に呼び出し側へ知らせる（黙って捨てないため）。
export interface ChannelResult {
  requested: number
  applied: number
  clamped: boolean
  shelf: number
  reason: 'ok' | 'shelf' | 'not-applicable'
}

async function setChannelQty(
  org: string, id: string,
  channel: 'retrieved_qty' | 'souzai_qty' | 'discount_qty' | 'discard_qty',
  qty: number,
  extra?: { discountUnitPrice?: number; floorPrice?: boolean },
): Promise<ChannelResult> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`SELECT type, delivery_qty, sales_qty, retrieved_qty, souzai_qty, discount_qty, discard_qty, unit_price FROM iwkagri_transactions WHERE org = ${org} AND id = ${id}`
    if (!rows.length || rows[0].type === '卸売') {
      return { requested: Number(qty) || 0, applied: 0, clamped: true, shelf: 0, reason: 'not-applicable' as const }
    }
    const dq = Number(rows[0].delivery_qty) || 0
    const others = ['retrieved_qty', 'souzai_qty', 'discount_qty', 'discard_qty']
      .filter(c => c !== channel)
      .reduce((a, c) => a + (Number((rows[0] as any)[c]) || 0), 0) + (Number(rows[0].sales_qty) || 0)
    let q = Number(qty) || 0
    if (q < 0) q = 0
    if (dq > 0 && q > dq - others) q = Math.max(0, dq - others) // 棚残を負にしない
    const done = dq > 0 && (q + others) >= dq

    // 割引販売は単価を 半額〜定価 にクランプ
    let dup = Number(extra?.discountUnitPrice) || 0
    if (channel === 'discount_qty') {
      const up = Number(rows[0].unit_price) || 0
      const floor = Math.ceil(up * DISCOUNT_FLOOR)
      if (dup > up) dup = up
      if (dup < floor) dup = floor
    }

    const status = done ? 'completed' : 'sales_entered'
    if (channel === 'retrieved_qty') {
      await sql`UPDATE iwkagri_transactions SET retrieved_qty = ${q}, status = ${status}, updated_at = NOW() WHERE org = ${org} AND id = ${id} AND status IN ('confirmed','sales_entered')`
    } else if (channel === 'souzai_qty') {
      await sql`UPDATE iwkagri_transactions SET souzai_qty = ${q}, status = ${status}, updated_at = NOW() WHERE org = ${org} AND id = ${id} AND status IN ('confirmed','sales_entered')`
    } else if (channel === 'discard_qty') {
      await sql`UPDATE iwkagri_transactions SET discard_qty = ${q}, status = ${status}, updated_at = NOW() WHERE org = ${org} AND id = ${id} AND status IN ('confirmed','sales_entered')`
    } else {
      await sql`UPDATE iwkagri_transactions SET discount_qty = ${q}, discount_unit_price = ${dup}, status = ${status}, updated_at = NOW() WHERE org = ${org} AND id = ${id} AND status IN ('confirmed','sales_entered')`
    }
    const requested = Math.max(0, Number(qty) || 0)
    return {
      requested, applied: q, clamped: q !== requested,
      shelf: Math.round(Math.max(0, dq - (q + others)) * 10) / 10,
      reason: q !== requested ? ('shelf' as const) : ('ok' as const),
    }
  })
}

// 引取依頼: 生産者が引き取る数を確定（産直のみ）
export async function retrieveTransaction(org: string, id: string, retrievedQty: number): Promise<ChannelResult> {
  return setChannelQty(org, id, 'retrieved_qty', retrievedQty)
}

// 廃棄: 売れ残りの廃棄数を記録（無償・棚残から減算・産直のみ）
export async function discardTransaction(org: string, id: string, discardQty: number): Promise<ChannelResult> {
  return setChannelQty(org, id, 'discard_qty', discardQty)
}

// 組合宛て出荷の検品・分配（産直委託）:
// 組合が検品し、複数の販売先へ納品先・納品数を割り当てて「販売中」にする。
// 最初の割当は元取引を更新し、2件目以降は元取引を複製して作成（carry_from_id で紐付け）。
export interface Allocation { seller: string; location?: string; qty: number }
export async function distributeTransaction(org: string, id: string, allocations: Allocation[]): Promise<{ count: number }> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`SELECT * FROM iwkagri_transactions WHERE org = ${org} AND id = ${id}`
    if (!rows.length) return { count: 0 }
    const t = rowToTx(rows[0])
    if (t.type === '卸売' || !['shipped', 'confirmed'].includes(t.status)) return { count: 0 }
    const allocs = (allocations || []).map(a => ({ seller: a.seller || '', location: a.location || '', qty: Number(a.qty) || 0 }))
      .filter(a => a.seller && a.qty > 0)
    if (allocs.length === 0) return { count: 0 }

    // 1件目: 元取引を更新して販売中へ
    const first = allocs[0]
    await sql`
      UPDATE iwkagri_transactions
      SET seller = ${first.seller}, location = ${first.location}, delivery_qty = ${first.qty},
          status = 'confirmed', updated_at = NOW()
      WHERE org = ${org} AND id = ${id}
    `
    // 2件目以降: 複製して作成
    for (const a of allocs.slice(1)) {
      const nid = uid()
      await sql`INSERT INTO iwkagri_transactions
        (id, org, type, status, date, producer, seller, location, product, ship_qty, delivery_qty, sales_qty, unit, unit_price, commission_rate, consignment_rate, carry_from_id)
        VALUES (${nid}, ${org}, ${t.type}, 'confirmed', ${t.date}, ${t.producer}, ${a.seller}, ${a.location}, ${t.product},
                ${a.qty}, ${a.qty}, 0, ${t.unit || ''}, ${t.unitPrice}, ${t.commissionRate}, ${t.consignmentRate ?? null}, ${t.id})`
    }
    return { count: allocs.length }
  })
}

// 惣菜利用: 販売者が3割価格で買い取る数を記録（産直のみ）
export async function souzaiTransaction(org: string, id: string, souzaiQty: number): Promise<ChannelResult> {
  return setChannelQty(org, id, 'souzai_qty', souzaiQty)
}

// 割引販売: 販売者が割引価格（半額〜定価）で売った数を記録（産直のみ）
export async function discountSaleTransaction(org: string, id: string, discountQty: number, discountUnitPrice: number): Promise<ChannelResult> {
  return setChannelQty(org, id, 'discount_qty', discountQty, { discountUnitPrice })
}

// 生産者（または組合）が成立内容を確認 → 請求書作成の対象になる
export async function confirmProducer(org: string, id: string, date?: string): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    await sql`
      UPDATE iwkagri_transactions
      SET producer_confirmed = true, producer_confirmed_at = ${date || new Date().toISOString().slice(0, 10)}, updated_at = NOW()
      WHERE org = ${org} AND id = ${id} AND status NOT IN ('settled','canceled')
    `
  })
}

// 成立(completed)を差し戻して進行中へ戻す。生産者確認も解除し、数量等を再編集できるようにする。
//  - 卸売は confirmed（検品やり直し）へ、産直は sales_entered（販売入力やり直し）へ戻す
//  - 精算済(settled)・取消(canceled)は対象外
export async function reopenTransaction(org: string, id: string): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    await sql`
      UPDATE iwkagri_transactions
      SET status = CASE WHEN type = '卸売' THEN 'confirmed' ELSE 'sales_entered' END,
          producer_confirmed = false, producer_confirmed_at = NULL, updated_at = NOW()
      WHERE org = ${org} AND id = ${id} AND status = 'completed'
    `
  })
}

export async function cancelTransaction(org: string, id: string): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    await sql`
      UPDATE iwkagri_transactions SET status = 'canceled', updated_at = NOW()
      WHERE org = ${org} AND id = ${id} AND status <> 'settled'
    `
  })
}

// 組合: 任意フィールドの調整（成立前）
export async function patchTransaction(org: string, id: string, f: Partial<Pick<Transaction, 'type' | 'date' | 'producer' | 'seller' | 'location' | 'product' | 'shipQty' | 'deliveryQty' | 'salesQty' | 'unitPrice' | 'commissionRate' | 'consignmentRate'>>): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    await sql`
      UPDATE iwkagri_transactions SET
        type = COALESCE(${f.type ?? null}, type),
        date = COALESCE(${f.date ?? null}, date),
        producer = COALESCE(${f.producer ?? null}, producer),
        seller = COALESCE(${f.seller ?? null}, seller),
        location = COALESCE(${f.location ?? null}, location),
        product = COALESCE(${f.product ?? null}, product),
        ship_qty = COALESCE(${f.shipQty ?? null}, ship_qty),
        delivery_qty = COALESCE(${f.deliveryQty ?? null}, delivery_qty),
        sales_qty = COALESCE(${f.salesQty ?? null}, sales_qty),
        unit_price = COALESCE(${f.unitPrice ?? null}, unit_price),
        commission_rate = COALESCE(${f.commissionRate ?? null}, commission_rate),
        consignment_rate = COALESCE(${f.consignmentRate ?? null}, consignment_rate),
        updated_at = NOW()
      WHERE org = ${org} AND id = ${id} AND status <> 'settled'
    `
  })
}

export async function deleteTransaction(org: string, id: string): Promise<void> {
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    await sql`DELETE FROM iwkagri_transactions WHERE org = ${org} AND id = ${id} AND status <> 'settled'`
  })
}

export interface ListTxFilter { status?: TxStatus; period?: string; producer?: string; seller?: string; product?: string }
export async function listTransactions(org: string, filter: ListTxFilter = {}): Promise<Transaction[]> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`
      SELECT * FROM iwkagri_transactions
      WHERE org = ${org}
        AND (${filter.status ?? null}::text IS NULL OR status = ${filter.status ?? null})
        AND (${filter.period ?? null}::text IS NULL OR date LIKE ${(filter.period ?? '') + '%'})
        AND (${filter.producer ?? null}::text IS NULL OR producer = ${filter.producer ?? null})
        AND (${filter.seller ?? null}::text IS NULL OR seller = ${filter.seller ?? null})
        AND (${filter.product ?? null}::text IS NULL OR product = ${filter.product ?? null})
      ORDER BY created_at DESC, id DESC
    `
    return rows.map(rowToTx)
  })
}

export async function getTransaction(org: string, id: string): Promise<Transaction | null> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`SELECT * FROM iwkagri_transactions WHERE org = ${org} AND id = ${id}`
    return rows.length ? rowToTx(rows[0]) : null
  })
}

// 期間(YYYY-MM)の翌月1日(YYYY-MM-01)を返す
function nextMonthFirst(period: string): string {
  const [y, m] = period.split('-').map(Number)
  // m は1始まり。Date.UTC の月インデックス m は「翌月」を指す。
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
}

// ---- 月次精算・請求書 ----
// 指定期間(YYYY-MM)の精算対象（確認済み以降・未精算）を一括決算する。
//  - 産直: 実売数で部分決算し、売れ残り(納品数−実売数)は翌月1日付の新規取引(販売待ち)へ繰越
//  - 卸売: 納品数で全額決算（繰越なし）
// 生産者請求=満額 / 販売者請求=満額＋手数料 で集計して請求書を発行する。
// 請求書を作る。差し戻してから再発行した場合など、同じ期間・区分・相手の
// 請求書が既にあるときは、新しく作らずにその請求書へ足し込む
// （同じ相手の請求書が二重に並ぶのを防ぐ）。
async function upsertInvoice(
  sql: any, org: string, period: string, kind: 'producer' | 'seller',
  party: string, subtotal: number, commission: number,
): Promise<Invoice> {
  const cur = await sql`
    SELECT * FROM iwkagri_invoices
    WHERE org = ${org} AND period = ${period} AND kind = ${kind} AND party = ${party}
  `
  if (cur.length > 0) {
    const c = cur[0]
    const nextSubtotal = (Number(c.subtotal) || 0) + subtotal
    const nextCommission = (Number(c.commission) || 0) + commission
    const total = nextSubtotal + nextCommission
    await sql`UPDATE iwkagri_invoices
      SET subtotal = ${nextSubtotal}, commission = ${nextCommission}, total = ${total}
      WHERE org = ${org} AND id = ${c.id}`
    return { id: c.id, period, kind, party, subtotal: nextSubtotal, commission: nextCommission, total, status: c.status, transferred: c.transferred }
  }
  const inv: Invoice = { id: uid(), period, kind, party, subtotal, commission, total: subtotal + commission, status: 'issued' }
  await sql`INSERT INTO iwkagri_invoices (id, org, period, kind, party, subtotal, commission, total, status)
    VALUES (${inv.id}, ${org}, ${period}, ${kind}, ${party}, ${subtotal}, ${commission}, ${inv.total}, 'issued')`
  return inv
}

export async function generateInvoices(org: string, period: string): Promise<{ producer: Invoice[]; seller: Invoice[]; count: number; carried: number }> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`
      SELECT * FROM iwkagri_transactions
      WHERE org = ${org} AND invoice_id IS NULL AND date LIKE ${period + '%'}
        AND ( status IN ('confirmed','sales_entered')
              OR (status = 'completed' AND producer_confirmed = true) )
    `
    const txs = rows.map(rowToTx)
    if (txs.length === 0) return { producer: [], seller: [], count: 0, carried: 0 }

    const carryDate = nextMonthFirst(period)
    let carried = 0
    const billed: Transaction[] = []

    for (const t of txs) {
      const isWholesale = t.type === '卸売'
      // 請求数量：買取=A品＋B品(無ければ納品) / 産直=実売＋割引＋惣菜（引取・廃棄は無償・対象外）
      const buyoutQty = ((t.gradeAQty || 0) + (t.gradeBQty || 0)) || (t.deliveryQty || 0)
      const billQty = isWholesale ? buyoutQty : ((t.salesQty || 0) + (t.discountQty || 0) + (t.souzaiQty || 0))
      // 取引を精算済に（請求数量をスナップショット）
      await sql`UPDATE iwkagri_transactions
        SET status = 'settled', settled_qty = ${billQty}, invoice_id = ${period}, updated_at = NOW()
        WHERE org = ${org} AND id = ${t.id}`
      billed.push(t)
      // 産直の棚残（納品−実売−引取−惣菜−割引−廃棄）は翌月へ繰越（新規取引・販売待ち）
      if (!isWholesale) {
        const remainder = (t.deliveryQty || 0) - (t.salesQty || 0) - (t.retrievedQty || 0) - (t.souzaiQty || 0) - (t.discountQty || 0) - (t.discardQty || 0)
        if (remainder > 0) {
          const nid = uid()
          await sql`INSERT INTO iwkagri_transactions
            (id, org, type, status, date, producer, seller, location, product, ship_qty, delivery_qty, sales_qty, unit, unit_price, commission_rate, consignment_rate, carry_from_id)
            VALUES (${nid}, ${org}, ${t.type}, 'confirmed', ${carryDate}, ${t.producer}, ${t.seller}, ${t.location}, ${t.product},
                    ${remainder}, ${remainder}, 0, ${t.unit || ''}, ${t.unitPrice}, ${t.commissionRate}, ${t.consignmentRate ?? null}, ${t.id})`
          carried++
        }
      }
    }

    // 請求数量が0のもの（その期間に1個も請求対象がなかった産直）は請求書に計上しない
    const billable = billed.filter(t => (t.type === '卸売'
      ? (((t.gradeAQty || 0) + (t.gradeBQty || 0)) || (t.deliveryQty || 0))
      : ((t.salesQty || 0) + (t.discountQty || 0) + (t.souzaiQty || 0))) > 0)

    const byProducer = new Map<string, Transaction[]>()
    const bySeller = new Map<string, Transaction[]>()
    for (const t of billable) {
      const pk = t.producer || '（未割当）'
      const sk = t.seller || '（未割当）'
      if (!byProducer.has(pk)) byProducer.set(pk, [])
      byProducer.get(pk)!.push(t)
      if (!bySeller.has(sk)) bySeller.set(sk, [])
      bySeller.get(sk)!.push(t)
    }

    const producerInvoices: Invoice[] = []
    const sellerInvoices: Invoice[] = []

    for (const [party, list] of byProducer) {
      const subtotal = list.reduce((a, t) => a + (t.producerAmount || 0), 0)
      const inv = await upsertInvoice(sql, org, period, 'producer', party, subtotal, 0)
      producerInvoices.push(inv)
    }

    for (const [party, list] of bySeller) {
      // 販売者（道の駅）が組合へ支払う額 = 生産者の受取（売価×掛け率）＋ 組合手数料。
      // 売価との差額が道の駅の取り分として店側に残る。
      const subtotal = list.reduce((a, t) => a + (t.producerAmount || 0), 0)
      const commission = list.reduce((a, t) => a + (t.commission || 0), 0)
      const inv = await upsertInvoice(sql, org, period, 'seller', party, subtotal, commission)
      sellerInvoices.push(inv)
    }

    return { producer: producerInvoices, seller: sellerInvoices, count: billed.length, carried }
  })
}

export async function listInvoices(org: string, period?: string): Promise<Invoice[]> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = period
      ? await sql`SELECT * FROM iwkagri_invoices WHERE org = ${org} AND period = ${period} ORDER BY kind, party`
      : await sql`SELECT * FROM iwkagri_invoices WHERE org = ${org} ORDER BY period DESC, kind, party`
    return rows.map((r: any) => ({
      id: r.id, period: r.period, kind: r.kind, party: r.party,
      subtotal: Number(r.subtotal) || 0, commission: Number(r.commission) || 0, total: Number(r.total) || 0,
      status: r.status, createdAt: r.created_at,
      transferred: r.transferred === true, transferredAt: r.transferred_at || undefined,
    }))
  })
}

// 生産者請求書の振込状態を更新（振込管理用）
export async function setInvoiceTransferred(org: string, id: string, transferred: boolean, date?: string): Promise<void> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    await sql`UPDATE iwkagri_invoices
      SET transferred = ${transferred}, transferred_at = ${transferred ? (date || new Date().toISOString().slice(0, 10)) : null}
      WHERE org = ${org} AND id = ${id}`
  })
}

// 発行済み請求書を差し戻す（取消＋再発行手続き）。
//  - 振込済みの請求書は差し戻し不可
//  - 紐づく取引を精算前の状態（confirmed）に戻し、数量・単価を編集可能にする
//  - 同じ取引から生成された対になる請求書（生産者⇔販売者）がある場合は、その分の金額を差し引いて整合性を保つ
export async function cancelInvoice(org: string, id: string): Promise<void> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const invRows = await sql`SELECT * FROM iwkagri_invoices WHERE org = ${org} AND id = ${id}`
    if (invRows.length === 0) throw new Error('請求書が見つかりません')
    const inv = invRows[0]
    if (inv.transferred) throw new Error('振込済みの請求書は差し戻せません')

    const txRows = inv.kind === 'producer'
      ? await sql`SELECT * FROM iwkagri_transactions WHERE org = ${org} AND invoice_id = ${inv.period} AND status = 'settled' AND producer = ${inv.party}`
      : await sql`SELECT * FROM iwkagri_transactions WHERE org = ${org} AND invoice_id = ${inv.period} AND status = 'settled' AND seller = ${inv.party}`
    const txs = txRows.map(rowToTx)

    // 対になる請求書（このinvoiceとは逆側のkind）から、差し戻す取引分の金額を差し引く
    const counterKind = inv.kind === 'producer' ? 'seller' : 'producer'
    const deduct = new Map<string, { subtotal: number; commission: number }>()
    for (const t of txs) {
      const counterParty = (counterKind === 'producer' ? t.producer : t.seller) || '（未割当）'
      const d = deduct.get(counterParty) || { subtotal: 0, commission: 0 }
      if (counterKind === 'producer') {
        d.subtotal += t.producerAmount || 0
      } else {
        d.subtotal += t.amount || 0
        d.commission += t.commission || 0
      }
      deduct.set(counterParty, d)
    }
    for (const [party, d] of deduct) {
      const counterRows = await sql`SELECT * FROM iwkagri_invoices WHERE org = ${org} AND period = ${inv.period} AND kind = ${counterKind} AND party = ${party}`
      if (counterRows.length === 0) continue
      const c = counterRows[0]
      const newSubtotal = Math.max(0, (Number(c.subtotal) || 0) - d.subtotal)
      const newCommission = Math.max(0, (Number(c.commission) || 0) - d.commission)
      const newTotal = newSubtotal + newCommission
      if (newSubtotal === 0 && newCommission === 0) {
        await sql`DELETE FROM iwkagri_invoices WHERE org = ${org} AND id = ${c.id}`
      } else {
        await sql`UPDATE iwkagri_invoices SET subtotal = ${newSubtotal}, commission = ${newCommission}, total = ${newTotal} WHERE org = ${org} AND id = ${c.id}`
      }
    }

    // 月末締めのときに作った翌月への繰越を取り消す。
    // 残したまま再発行すると、繰越が二重にできてしまう。
    // ただし繰越先で既に売上などが入っている場合は消さない（入力を失わないため）。
    for (const t of txs) {
      await sql`
        DELETE FROM iwkagri_transactions
        WHERE org = ${org} AND carry_from_id = ${t.id}
          AND status = 'confirmed' AND invoice_id IS NULL
          AND COALESCE(sales_qty,0) = 0 AND COALESCE(retrieved_qty,0) = 0
          AND COALESCE(souzai_qty,0) = 0 AND COALESCE(discount_qty,0) = 0
          AND COALESCE(discard_qty,0) = 0
      `
    }

    // 取引を精算前（confirmed）に戻し、数量・単価を編集可能にする
    for (const t of txs) {
      await sql`UPDATE iwkagri_transactions
        SET status = 'confirmed', settled_qty = NULL, invoice_id = NULL, producer_confirmed = false, producer_confirmed_at = NULL, updated_at = NOW()
        WHERE org = ${org} AND id = ${t.id}`
    }

    await sql`DELETE FROM iwkagri_invoices WHERE org = ${org} AND id = ${id}`
  })
}

// 発行済み請求書の金額を訂正（誤入力・後日修正用）。合計は販売金額＋手数料で再計算する。
export async function updateInvoice(org: string, id: string, fields: { subtotal?: number; commission?: number }): Promise<void> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`SELECT * FROM iwkagri_invoices WHERE org = ${org} AND id = ${id}`
    if (rows.length === 0) throw new Error('請求書が見つかりません')
    const cur = rows[0]
    const subtotal = fields.subtotal != null ? Number(fields.subtotal) : Number(cur.subtotal) || 0
    const commission = fields.commission != null ? Number(fields.commission) : Number(cur.commission) || 0
    const total = subtotal + commission
    await sql`UPDATE iwkagri_invoices
      SET subtotal = ${subtotal}, commission = ${commission}, total = ${total}
      WHERE org = ${org} AND id = ${id}`
  })
}

// 道の駅の名称変更に伴い、取引の納品先名を追従させる。
// 同名の道の駅を別の組合員が持つ場合があるため、所有者が関わる取引だけを対象にする。
export async function renameTransactionLocation(
  org: string, owner: string, oldName: string, newName: string,
): Promise<number> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const res = await sql`
      UPDATE iwkagri_transactions SET location = ${newName}, updated_at = NOW()
      WHERE org = ${org} AND location = ${oldName}
        AND (producer = ${owner} OR seller = ${owner})
    `
    return res.count ?? 0
  })
}

// ---- 日報システム連携：店舗から報告された「在庫（棚残）」から販売数を算出する ----
//
// 日報には店舗×商品ごとの残数が記載される。販売数は
//   販売数 = 納品数 −（引取・惣菜・割引・廃棄）− 報告された在庫
// として求める。在庫は「その時点の状態」なので、同じ日報を何度送っても結果は同じになる。
//
// 同じ商品が複数回に分けて納品されている場合は、古い納品から売れたものとみなして
// 販売数を割り当て、残った在庫は新しい納品に残す（FIFO）。
// 買取（卸売）は店舗が買い取ったもので棚残の管理対象ではないため、対象外とする。

export interface StockReportLine {
  transactionId: string
  date: string
  deliveryQty: number
  sellable: number      // 納品数から引取・惣菜・割引・廃棄を除いた、売れうる数
  salesQtyBefore: number
  salesQtyAfter: number
  stockAfter: number    // この取引に残る在庫
  soldOut: boolean
}

export interface StockReportResult {
  seller: string
  product: string
  producer?: string
  location?: string
  date: string
  reportedStock: number   // 日報に書かれていた在庫
  acceptedStock: number   // 実際に反映した在庫（売れうる数を超える分は頭打ち）
  totalSellable: number
  totalSalesBefore: number
  totalSalesAfter: number
  clamped: boolean
  lines: StockReportLine[]
}

export async function applyStockReport(
  org: string,
  q: { seller: string; product: string; producer?: string; location?: string; date: string; stock: number },
): Promise<StockReportResult> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    // 対象：この店舗・この商品の販売中の産直取引を、古い納品から順に
    const rows = await sql`
      SELECT id, date, location, delivery_qty, sales_qty, retrieved_qty, souzai_qty, discount_qty, discard_qty, last_sales_date
      FROM iwkagri_transactions
      WHERE org = ${org} AND seller = ${q.seller} AND product = ${q.product}
        AND (${q.producer || null}::text IS NULL OR producer = ${q.producer || null})
        AND (${q.location || null}::text IS NULL OR location = ${q.location || null})
        AND type <> '卸売'
        AND status IN ('confirmed', 'sales_entered')
      ORDER BY date ASC, id ASC
    `
    if (!rows.length) throw new Error('該当する販売中の納品が見つかりません（先に出荷・納品の登録が必要です）')

    // 店舗（納品先）が複数にまたがる場合、指定がないと在庫を合算してしまうため拒否する。
    // 例: みかわ西店とみかわ南店の在庫を1つの数字で受け取ってしまうのを防ぐ。
    if (!q.location) {
      const locs = Array.from(new Set(rows.map((r: any) => r.location || '').filter(Boolean)))
      if (locs.length > 1) {
        throw new Error(`この商品は複数の店舗に納品されています（${locs.join(' / ')}）。location で店舗を指定してください`)
      }
    }

    // 日報が古い日付に戻っている場合は反映しない（新しい報告を上書きしてしまうため）
    const newer = rows.find((r: any) => (r.last_sales_date || '') > q.date)
    if (newer) {
      throw new Error(`${newer.last_sales_date} までの報告が反映済みのため、${q.date} の在庫は反映できません`)
    }

    interface Plan { id: string; deliveryQty: number; sellable: number; salesBefore: number; assign: number }
    const plan: Plan[] = rows.map((r: any) => {
      const dq = Number(r.delivery_qty) || 0
      const reserved = (Number(r.retrieved_qty) || 0) + (Number(r.souzai_qty) || 0)
        + (Number(r.discount_qty) || 0) + (Number(r.discard_qty) || 0)
      return {
        id: r.id as string,
        deliveryQty: dq,
        sellable: Math.max(0, Math.round((dq - reserved) * 10) / 10),
        salesBefore: Number(r.sales_qty) || 0,
        assign: 0,
      }
    })

    const totalSellable = Math.round(plan.reduce((a, p) => a + p.sellable, 0) * 10) / 10
    const reportedStock = Math.max(0, Number(q.stock) || 0)
    const acceptedStock = Math.min(reportedStock, totalSellable)
    let toSell = Math.round((totalSellable - acceptedStock) * 10) / 10

    // 古い納品から売れたものとみなして販売数を割り当てる
    for (const p of plan) {
      if (toSell <= 0) break
      const take = Math.min(toSell, p.sellable)
      p.assign = Math.round(take * 10) / 10
      toSell = Math.round((toSell - take) * 10) / 10
    }

    const lines: StockReportLine[] = []
    for (const p of plan) {
      const stockAfter = Math.round((p.sellable - p.assign) * 10) / 10
      const soldOut = p.deliveryQty > 0 && stockAfter <= 0
      if (p.assign !== p.salesBefore) {
        await sql`
          UPDATE iwkagri_transactions
          SET sales_qty = ${p.assign}, last_sales_date = ${q.date},
              status = ${soldOut ? 'completed' : 'sales_entered'}, updated_at = NOW()
          WHERE org = ${org} AND id = ${p.id} AND status IN ('confirmed','sales_entered')
        `
      }
      lines.push({
        transactionId: p.id, date: q.date, deliveryQty: p.deliveryQty, sellable: p.sellable,
        salesQtyBefore: p.salesBefore, salesQtyAfter: p.assign, stockAfter, soldOut,
      })
    }

    return {
      seller: q.seller, product: q.product, producer: q.producer,
      location: q.location || (rows[0] as any).location || undefined,
      date: q.date,
      reportedStock, acceptedStock, totalSellable,
      totalSalesBefore: Math.round(plan.reduce((a, p) => a + p.salesBefore, 0) * 10) / 10,
      totalSalesAfter: Math.round(plan.reduce((a, p) => a + p.assign, 0) * 10) / 10,
      clamped: acceptedStock !== reportedStock,
      lines,
    }
  })
}

// 生産者マスタの委託掛け率を、未精算の産直取引にまとめて反映する。
// 掛け率を後から登録した場合に、進行中の取引へ適用するための操作。
// 精算済み（settled）は金額が確定しているため対象外。
export async function applyConsignmentRates(
  org: string, rates: Record<string, number>,
): Promise<{ updated: number; skipped: string[] }> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`
      SELECT id, producer FROM iwkagri_transactions
      WHERE org = ${org} AND type <> '卸売'
        AND status IN ('shipped', 'confirmed', 'sales_entered', 'completed')
    `
    let updated = 0
    const skipped = new Set<string>()
    for (const r of rows as any[]) {
      const rate = rates[r.producer]
      if (!(Number(rate) > 0)) { skipped.add(r.producer || '（未割当）'); continue }
      await sql`
        UPDATE iwkagri_transactions SET consignment_rate = ${normConsignmentRate(rate)}, updated_at = NOW()
        WHERE org = ${org} AND id = ${r.id}
      `
      updated++
    }
    return { updated, skipped: Array.from(skipped) }
  })
}

// ---- メール／外部連携からの「販売数」の反映（古い納品から順に充当） ----
export interface SalesAllocation { transactionId: string; qty: number }

const shelfOf = (r: any) => Math.max(0,
  (Number(r.delivery_qty) || 0) - (Number(r.sales_qty) || 0) - (Number(r.retrieved_qty) || 0)
  - (Number(r.souzai_qty) || 0) - (Number(r.discount_qty) || 0) - (Number(r.discard_qty) || 0))

// 指定の販売者・商品の「販売中」取引へ、販売数を古い順に充当する。
// 棚残を超える分は充当しきれないため unallocated として返す（黙って捨てない）。
export async function applySalesFifo(
  org: string,
  q: { seller: string; product: string; producer?: string; location?: string; qty: number; date?: string },
): Promise<{ allocations: SalesAllocation[]; applied: number; unallocated: number }> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`
      SELECT id, delivery_qty, sales_qty, retrieved_qty, souzai_qty, discount_qty, discard_qty
      FROM iwkagri_transactions
      WHERE org = ${org} AND seller = ${q.seller} AND product = ${q.product}
        AND (${q.producer || null}::text IS NULL OR producer = ${q.producer || null})
        AND (${q.location || null}::text IS NULL OR location = ${q.location || null})
        AND type <> '卸売' AND status IN ('confirmed', 'sales_entered')
      ORDER BY date ASC, id ASC
    `
    const allocations: SalesAllocation[] = []
    let left = Math.max(0, Math.round((Number(q.qty) || 0) * 10) / 10)
    for (const r of rows as any[]) {
      if (left <= 0) break
      const take = Math.min(left, shelfOf(r))
      if (take <= 0) continue
      const add = Math.round(take * 10) / 10
      const next = Math.round(((Number(r.sales_qty) || 0) + add) * 10) / 10
      const soldOut = shelfOf(r) - add <= 0
      await sql`
        UPDATE iwkagri_transactions
        SET sales_qty = ${next}, last_sales_date = ${q.date || null},
            status = ${soldOut ? 'completed' : 'sales_entered'}, updated_at = NOW()
        WHERE org = ${org} AND id = ${r.id} AND status IN ('confirmed','sales_entered')
      `
      allocations.push({ transactionId: r.id, qty: add })
      left = Math.round((left - add) * 10) / 10
    }
    const applied = Math.round(allocations.reduce((a, x) => a + x.qty, 0) * 10) / 10
    return { allocations, applied, unallocated: left }
  })
}

// 反映済みの販売数を取り消す（誤読の修正で、いったん元に戻すために使う）。
export async function unapplySales(org: string, allocations: SalesAllocation[]): Promise<void> {
  if (!allocations?.length) return
  await initTxTables()
  await withRetry(async () => {
    const sql = getSql()
    for (const a of allocations) {
      const rows = await sql`SELECT sales_qty, status FROM iwkagri_transactions WHERE org = ${org} AND id = ${a.transactionId}`
      if (!rows.length) continue
      // 精算済みは金額が確定しているので戻さない
      if ((rows[0] as any).status === 'settled') continue
      const next = Math.max(0, Math.round(((Number((rows[0] as any).sales_qty) || 0) - (Number(a.qty) || 0)) * 10) / 10)
      await sql`
        UPDATE iwkagri_transactions
        SET sales_qty = ${next}, status = 'sales_entered', updated_at = NOW()
        WHERE org = ${org} AND id = ${a.transactionId} AND status <> 'settled'
      `
    }
  })
}


// 委託掛け率の変更を取引へ反映する。請求書の発行前でも発行後でも使える。
//
// 発行前: その期間（指定がなければ未精算すべて）の産直取引の掛け率を入れ替える。
// 発行後: その期間のその生産者の請求書を差し戻してから掛け率を入れ替え、
//         月末締めをやり直して請求書を作り直す。対になる販売者の請求書も
//         差し戻しのときに減算され、再発行で入れ直される。
//
// 振込済みの請求書は差し戻せないので、その場合は何もせず理由を返す。
export async function changeConsignmentRate(
  org: string,
  opts: { producer: string; rate: number; period?: string },
): Promise<{ ok: boolean; reason?: string; reverted: boolean; updated: number; reissued: number }> {
  await initTxTables()
  const producer = opts.producer
  const rate = normConsignmentRate(opts.rate)
  const period = (opts.period || '').trim()

  if (!producer) return { ok: false, reason: '生産者を指定してください', reverted: false, updated: 0, reissued: 0 }
  if (!(Number(opts.rate) > 0)) {
    return { ok: false, reason: '掛け率は0より大きい値を指定してください', reverted: false, updated: 0, reissued: 0 }
  }

  // 発行済みの請求書があれば差し戻す（その期間・その生産者のものだけ）
  let reverted = false
  if (period) {
    const invRows = await withRetry(async () => {
      const sql = getSql()
      return sql`
        SELECT * FROM iwkagri_invoices
        WHERE org = ${org} AND period = ${period} AND kind = 'producer' AND party = ${producer}
      `
    })
    if (invRows.length > 0) {
      const inv = invRows[0] as any
      if (inv.transferred) {
        return {
          ok: false,
          reason: `${period} の ${producer} の請求書は振込済みのため差し戻せません。`
            + '金額の訂正が必要な場合は、請求書の「金額を修正」をお使いください。',
          reverted: false, updated: 0, reissued: 0,
        }
      }
      await cancelInvoice(org, inv.id)
      reverted = true
    }
  }

  // 未精算の産直取引の掛け率を入れ替える
  const updated = await withRetry(async () => {
    const sql = getSql()
    const r = await sql`
      UPDATE iwkagri_transactions
      SET consignment_rate = ${rate}, updated_at = NOW()
      WHERE org = ${org} AND producer = ${producer} AND type <> '卸売'
        AND invoice_id IS NULL
        AND status IN ('shipped', 'confirmed', 'sales_entered', 'completed')
        AND (${period || null}::text IS NULL OR date LIKE ${period + '%'})
    `
    return r.count || 0
  })

  // 差し戻した場合は、同じ期間の月末締めをやり直して請求書を作り直す
  let reissued = 0
  if (reverted && period) {
    const g = await generateInvoices(org, period)
    reissued = g.producer.length + g.seller.length
  }

  return { ok: true, reverted, updated, reissued }
}
