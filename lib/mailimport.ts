// メールから売上（販売数）を自動で取り込む処理。
//
// 流れ: Gmailの未読を取得 → Claudeで本文を解析 → 取引ワークフローの販売数へ反映
//       → 取込ログに記録 → メールを既読にする
//
// 二重計上の防止: Gmailのメッセージ単位で取込ログに記録し、既に取り込んだメールは
//                 処理しない（cronが何度走っても同じメールは1回だけ反映される）。
// 誤読の修正:     解析結果と反映先（取引ごとの数量）をログに残し、あとから数量を
//                 直せるようにする（いったん取り消して、直した数量で再反映する）。
import { getSql, withRetry, kvGet } from './db'
import { applySalesFifo, unapplySales, initTxTables, type SalesAllocation } from './transactions'

export interface MailImport {
  messageId: string
  date: string
  seller: string
  subject: string
  fromAddr: string
  body: string
  parsed: Array<{ product: string; qty: number }>
  applied: Array<{ product: string; qty: number; unallocated: number; allocations: SalesAllocation[] }>
  status: 'applied' | 'partial' | 'failed' | 'superseded'
  error?: string
  createdAt?: string
}

function rowToImport(r: any): MailImport {
  return {
    messageId: r.message_id, date: r.date || '', seller: r.seller || '',
    subject: r.subject || '', fromAddr: r.from_addr || '', body: r.body || '',
    parsed: r.parsed || [], applied: r.applied || [],
    status: r.status, error: r.error || undefined, createdAt: r.created_at,
  }
}

export async function listMailImports(org: string, limit = 100): Promise<MailImport[]> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`
      SELECT * FROM iwkagri_mail_imports WHERE org = ${org}
      ORDER BY created_at DESC LIMIT ${limit}
    `
    return rows.map(rowToImport)
  })
}

export async function getMailImport(org: string, messageId: string): Promise<MailImport | null> {
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`SELECT * FROM iwkagri_mail_imports WHERE org = ${org} AND message_id = ${messageId}`
    return rows.length ? rowToImport(rows[0]) : null
  })
}

// 既に販売数へ反映済みかどうか。
// 失敗した記録は反映していないので「未取込」とみなし、設定を直したあとに
// もう一度取り込めるようにする（二重計上になるのは反映済みのものだけ）。
export async function isImported(org: string, messageId: string): Promise<boolean> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const rows = await sql`
      SELECT 1 FROM iwkagri_mail_imports
      WHERE org = ${org} AND message_id = ${messageId} AND status <> 'failed'
    `
    return rows.length > 0
  })
}

async function saveImport(org: string, rec: MailImport): Promise<void> {
  await withRetry(async () => {
    const sql = getSql()
    await sql`
      INSERT INTO iwkagri_mail_imports
        (org, message_id, date, seller, subject, from_addr, body, parsed, applied, status, error, updated_at)
      VALUES (${org}, ${rec.messageId}, ${rec.date}, ${rec.seller}, ${rec.subject}, ${rec.fromAddr},
              ${rec.body}, ${sql.json(rec.parsed as any)}, ${sql.json(rec.applied as any)},
              ${rec.status}, ${rec.error || null}, NOW())
      ON CONFLICT (org, message_id) DO UPDATE SET
        date = ${rec.date}, seller = ${rec.seller}, parsed = ${sql.json(rec.parsed as any)},
        applied = ${sql.json(rec.applied as any)}, status = ${rec.status},
        error = ${rec.error || null}, updated_at = NOW()
    `
  })
}

// 解析された明細を取引ワークフローの販売数へ反映し、結果を返す
export async function applyParsedItems(
  org: string, seller: string, date: string, items: Array<{ product: string; qty: number }>,
): Promise<MailImport['applied']> {
  const applied: MailImport['applied'] = []
  for (const it of items) {
    const qty = Number(it.qty) || 0
    if (!it.product || qty <= 0) continue
    try {
      const r = await applySalesFifo(org, { seller, product: it.product, qty, date })
      applied.push({ product: it.product, qty: r.applied, unallocated: r.unallocated, allocations: r.allocations })
    } catch {
      applied.push({ product: it.product, qty: 0, unallocated: qty, allocations: [] })
    }
  }
  return applied
}

// 同じ日・同じ販売先で先に取り込んだメールを取り消す。
// 店舗から1日に複数回メールが来る場合、最後のメールが最新の状態なので、
// 先のメールの分は戻してから最後のものを入れる（足し算にならないように）。
export async function supersedeSameDay(
  org: string, seller: string, date: string, keepMessageId: string,
): Promise<number> {
  await initTxTables()
  const rows = await withRetry(async () => {
    const sql = getSql()
    return sql`
      SELECT * FROM iwkagri_mail_imports
      WHERE org = ${org} AND seller = ${seller} AND date = ${date}
        AND message_id <> ${keepMessageId} AND status IN ('applied', 'partial')
    `
  })
  for (const r of rows) {
    const rec = rowToImport(r)
    for (const a of rec.applied) await unapplySales(org, a.allocations)
    await saveImport(org, {
      ...rec, applied: [], status: 'superseded',
      error: '同じ日の後のメールで置き換えられました。',
    })
  }
  return rows.length
}

// 1通のメールを取り込む。既に取り込んだメールは何もしない（二重計上の防止）。
export async function importMail(
  org: string,
  mail: { messageId: string; subject: string; fromAddr: string; body: string },
  parse: (body: string, products: string[]) => Promise<Array<{ product: string; qty: number }>>,
  resolveSeller: (fromAddr: string, subject: string, body: string) => string,
  date: string,
): Promise<{ skipped: boolean; record?: MailImport }> {
  if (await isImported(org, mail.messageId)) return { skipped: true }

  const products: Array<{ name: string }> = await kvGet(org, 'products') || []
  const seller = resolveSeller(mail.fromAddr, mail.subject, mail.body)

  const rec: MailImport = {
    messageId: mail.messageId, date, seller,
    subject: mail.subject, fromAddr: mail.fromAddr, body: mail.body.slice(0, 4000),
    parsed: [], applied: [], status: 'applied',
  }

  if (!seller) {
    rec.status = 'failed'
    rec.error = '送信元から販売先（店舗）を特定できませんでした。設定でメールアドレスと店舗の対応を登録してください。'
    await saveImport(org, rec)
    return { skipped: false, record: rec }
  }

  try {
    rec.parsed = await parse(mail.body, products.map(p => p.name))
  } catch (e: any) {
    rec.status = 'failed'
    rec.error = `本文の解析に失敗しました: ${e?.message || e}`
    await saveImport(org, rec)
    return { skipped: false, record: rec }
  }

  if (rec.parsed.length === 0) {
    rec.status = 'failed'
    rec.error = '本文から商品と数量を読み取れませんでした。'
    await saveImport(org, rec)
    return { skipped: false, record: rec }
  }

  // 同じ日・同じ販売先で先に取り込んだ分は取り消してから入れ直す
  await supersedeSameDay(org, seller, date, mail.messageId)

  rec.applied = await applyParsedItems(org, seller, date, rec.parsed)
  const leftover = rec.applied.reduce((a, x) => a + x.unallocated, 0)
  if (leftover > 0) {
    rec.status = 'partial'
    rec.error = `棚残が足りないため ${Math.round(leftover * 10) / 10} 件分を反映できませんでした。先に出荷・納品の登録が必要な可能性があります。`
  }
  await saveImport(org, rec)
  return { skipped: false, record: rec }
}

// 誤読の修正。反映済みの数量を取り消し、直した数量で入れ直す。
export async function correctMailImport(
  org: string, messageId: string, items: Array<{ product: string; qty: number }>, date?: string,
): Promise<MailImport> {
  const cur = await getMailImport(org, messageId)
  if (!cur) throw new Error('取込記録が見つかりません')

  // いったん元に戻す（精算済みの取引は対象外）
  for (const a of cur.applied) await unapplySales(org, a.allocations)

  const useDate = date || cur.date
  const parsed = items.filter(i => i.product && Number(i.qty) > 0).map(i => ({ product: i.product, qty: Number(i.qty) }))
  const applied = await applyParsedItems(org, cur.seller, useDate, parsed)
  const leftover = applied.reduce((a, x) => a + x.unallocated, 0)

  const rec: MailImport = {
    ...cur, date: useDate, parsed, applied,
    status: leftover > 0 ? 'partial' : 'applied',
    error: leftover > 0
      ? `棚残が足りないため ${Math.round(leftover * 10) / 10} 件分を反映できませんでした。`
      : undefined,
  }
  await saveImport(org, rec)
  return rec
}

// 失敗した取込記録を消す。失敗した記録は販売数を反映していないので、
// 消しても数量には影響しない（関係のないメールを誤って拾ったときの掃除用）。
export async function deleteFailedImports(org: string, messageId?: string): Promise<number> {
  await initTxTables()
  return withRetry(async () => {
    const sql = getSql()
    const r = messageId
      ? await sql`DELETE FROM iwkagri_mail_imports WHERE org = ${org} AND message_id = ${messageId} AND status = 'failed'`
      : await sql`DELETE FROM iwkagri_mail_imports WHERE org = ${org} AND status = 'failed'`
    return r.count || 0
  })
}
