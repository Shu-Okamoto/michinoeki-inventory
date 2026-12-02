import { google } from 'googleapis'
import { kvGet } from './db'
import { ORG } from './users'
import { importMail } from './mailimport'

// Gmailから未読メールを取り込む処理の本体。
// 定期実行（/api/cron/import-sales）と、画面からの手動実行（/api/mailimport の run）
// の両方から呼ばれる。
//
// ログインセッションに依存しないよう、設定画面で保存したリフレッシュトークンで
// Gmailにアクセスする。

export interface GmailSettings {
  autoImport?: boolean
  labelId?: string
  labelName?: string
  defaultSeller?: string
  sellerByEmail?: Record<string, string>
  ignoreSenders?: string[]        // 以後、未登録一覧に出さない送信元
  days?: number                   // 何日分さかのぼって見るか（既定14日）
  refreshToken?: string
  lastRunAt?: string
  updatedAt?: string
  updatedBy?: string
}

export interface ImportRunResult {
  ran: boolean
  reason?: string
  note?: string
  scopes?: string[]
  summary?: { imported: number; skipped: number; failed: number; ignored?: number; superseded?: number }
  query?: { labelId: string; labelName?: string; days: number; found: number }
  unknownSenders?: Array<{ addr: string; subject: string }>
  results?: Array<{ messageId: string; subject: string; seller?: string; status?: string; error?: string }>
}

// 「山田 <a@example.com>」から a@example.com を取り出す
function bareAddr(from: string): string {
  const m = from.match(/<([^>]+)>/)
  return (m ? m[1] : from).trim().toLowerCase()
}

// Gmail APIの「権限が足りない」エラーかどうか
function isPermissionError(e: any): boolean {
  const code = e?.code || e?.response?.status
  const msg = String(e?.message || '')
  return code === 403 || /insufficient permission|insufficientPermissions|ACCESS_TOKEN_SCOPE/i.test(msg)
}

// 保存したトークンに実際に付いている権限の一覧。調べられなければ null。
async function grantedScopes(auth: any): Promise<string[] | null> {
  try {
    const t = await auth.getAccessToken()
    const token = typeof t === 'string' ? t : t?.token
    if (!token) return null
    const info = await auth.getTokenInfo(token)
    return info?.scopes || null
  } catch {
    return null
  }
}

function decodeBody(raw: string): string {
  return Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8')
}

function extractBody(payload: any): string {
  if (!payload) return ''
  if (payload.body?.data) return decodeBody(payload.body.data)
  if (payload.parts) {
    for (const p of payload.parts) if (p.mimeType === 'text/plain' && p.body?.data) return decodeBody(p.body.data)
    for (const p of payload.parts) { const n = extractBody(p); if (n) return n }
  }
  return ''
}

// APIキーがないときの控え。「商品名 数量」程度の素直な書式だけを読む。
// 商品マスタにある名前と一致（または含む）行だけを拾い、関係のない行は捨てる。
function localParse(text: string, products: string[]): Array<{ product: string; qty: number }> {
  const out: Array<{ product: string; qty: number }> = []
  const patterns = [
    /^[・\-\*\s]*(.+?)[　\s：:]+(\d+(?:\.\d+)?)\s*(?:個|パック|袋|点|本|kg|KG|ｋｇ|ＫＧ)?\s*$/,
    /^[・\-\*\s]*(.+?)\s*[×x]\s*(\d+(?:\.\d+)?)\s*$/,
  ]
  for (let line of text.split('\n')) {
    line = line.trim()
    if (!line) continue
    for (const pat of patterns) {
      const m = line.match(pat)
      if (!m) continue
      const raw = m[1].replace(/^[・\-\*\s]+/, '').trim()
      const qty = Number(m[2])
      if (!raw || !(qty > 0)) break
      // 商品マスタと突き合わせる（マスタに無いものは拾わない）
      const hit = products.find(p => p === raw) || products.find(p => raw.includes(p))
      if (hit) out.push({ product: hit, qty })
      break
    }
  }
  return out
}

// 本文から商品と販売数を読み取る。商品マスタの名称に寄せて解釈させる。
// APIキーがなければ正規表現での読み取りに切り替える（精度は落ちる）。
async function parseWithClaude(body: string, products: string[]): Promise<Array<{ product: string; qty: number }>> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) {
    const local = localParse(body, products)
    if (local.length === 0) {
      throw new Error('本文から商品と販売数を読み取れませんでした'
        + '（ANTHROPIC_API_KEY が未設定のため、簡易な読み取りのみ行っています。'
        + 'Vercelの環境変数に ANTHROPIC_API_KEY を設定すると精度が上がります）')
    }
    return local
  }
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const anthropic = new Anthropic({ apiKey })
  const list = products.length ? products.join('、') : '（商品マスタ未登録）'
  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-5',
    max_tokens: 2000,
    messages: [{
      role: 'user',
      content: '以下のメール本文から、売れた商品と販売数を抽出してください。\n'
        + '商品名は【商品マスタ】の表記に合わせてください。マスタに無い商品は含めないでください。\n'
        + '在庫数や入荷数が書かれている場合は含めないでください（販売数のみ）。\n'
        + `【商品マスタ】${list}\n【メール本文】\n${body}\n`
        + 'JSON配列のみ返答: [{"product":"商品名","qty":数量}]。該当がなければ []。',
    }],
  })
  const text = msg.content[0].type === 'text' ? msg.content[0].text : '[]'
  const parsed = JSON.parse(text.replace(/```json|```/g, '').trim())
  if (!Array.isArray(parsed)) return []
  return parsed
    .filter((x: any) => x && typeof x.product === 'string' && Number(x.qty) > 0)
    .map((x: any) => ({ product: String(x.product), qty: Number(x.qty) }))
}

// 送信元メールアドレスから販売先（店舗）を決める。
// 「@ドメイン名」の登録があればドメイン単位でも引き当てる。
function makeResolver(gs: GmailSettings) {
  const map: Record<string, string> = gs.sellerByEmail || {}
  return (fromAddr: string): string => {
    const addr = bareAddr(fromAddr)
    if (map[addr]) return map[addr]
    const domain = addr.split('@')[1] || ''
    return map['@' + domain] || gs.defaultSeller || ''
  }
}

// opts.ignoreDisabled: 画面からの手動実行では、自動取り込みが停止中でも動かす
export async function runGmailImport(opts: { ignoreDisabled?: boolean; max?: number } = {}): Promise<ImportRunResult> {
  const gs: GmailSettings = (await kvGet(ORG, 'gmail_settings')) || {}

  if (!gs.autoImport && !opts.ignoreDisabled) {
    return { ran: false, reason: '自動取り込みが無効です（設定で有効にしてください）' }
  }
  if (!gs.refreshToken) {
    return { ran: false, reason: 'Gmailのリフレッシュトークンが未保存です（設定で有効化し直してください）' }
  }

  const resolveSeller = makeResolver(gs)
  const auth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET)
  auth.setCredentials({ refresh_token: gs.refreshToken })

  // 保存したトークンに実際に付いている権限を調べる。
  // Gmailの権限は同意画面で個別に外せるため、「Insufficient Permission」の
  // 原因を画面で確かめられるようにしておく。
  const scopes = await grantedScopes(auth)
  const canRead = scopes === null || scopes.some(s => s.endsWith('/gmail.readonly') || s.endsWith('/gmail.modify'))
  const canModify = scopes === null || scopes.some(s => s.endsWith('/gmail.modify'))

  if (scopes && !canRead) {
    return {
      ran: false, scopes,
      reason: 'Gmailを読み取る権限が付いていません（Insufficient Permission）。'
        + 'いったんログアウトし、Googleで再度ログインする際に Gmail の確認項目すべてにチェックを入れて許可してください。',
    }
  }

  const gmail = google.gmail({ version: 'v1', auth })

  // 設定にラベル名が入っていてもIDへ読み替える
  const labelId = await resolveLabelId(gmail, gs.labelId)
  if (!labelId) {
    return {
      ran: false,
      reason: `対象フォルダ「${gs.labelId}」が Gmail に見つかりませんでした。`
        + '「一覧から選ぶ」で選び直して保存してください。',
    }
  }

  // 未読だけを対象にすると、人が先に開いたメールや、以前の実行で既読に
  // したメールを拾えない。既読・未読に頼らず、直近の期間で絞って取りに行き、
  // 二重計上は取込ログで防ぐ（反映済みのメールは飛ばす）。
  const days = Number(gs.days) > 0 ? Number(gs.days) : 14
  let messages: Array<{ id?: string | null }> = []
  let found = 0
  try {
    const list = await gmail.users.messages.list({
      userId: 'me',
      labelIds: [labelId],
      q: `newer_than:${days}d`,
      maxResults: opts.max || 50,
    })
    messages = list.data.messages || []
    found = messages.length
  } catch (e: any) {
    if (isPermissionError(e)) {
      return {
        ran: false, scopes: scopes || undefined,
        reason: 'Gmailの読み取りを拒否されました（Insufficient Permission）。'
          + 'いったんログアウトし、Googleで再度ログインする際に Gmail の確認項目すべてにチェックを入れて許可してください。',
      }
    }
    if (/invalid_grant/i.test(String(e?.message || ''))) {
      return {
        ran: false,
        reason: '保存したGoogleのトークンが無効になっています（パスワード変更やアクセス取り消しなど）。'
          + 'Googleでログインし直し、設定で「有効にする」を押してトークンを入れ直してください。',
      }
    }
    throw e
  }

  const ignoreSet = new Set((gs.ignoreSenders || []).map(a => a.trim().toLowerCase()))
  const results: ImportRunResult['results'] = []
  const unknownSenders = new Map<string, string>()   // アドレス → 件名の例
  let imported = 0, skipped = 0, failed = 0, markFailed = 0, ignored = 0

  // まず中身を取り、販売先と売上日を決める
  interface Mail { id: string; subject: string; fromAddr: string; body: string; seller: string; date: string; ts: number }
  const mails: Mail[] = []

  for (const m of messages) {
    if (!m.id) continue
    const detail = await gmail.users.messages.get({ userId: 'me', id: m.id })
    const headers = detail.data.payload?.headers || []
    const subject = headers.find(h => h.name === 'Subject')?.value || '（件名なし）'
    const fromAddr = headers.find(h => h.name === 'From')?.value || ''

    // 販売先が特定できないメールは、店舗からの報告ではない（受信トレイの
    // ふつうのメール）とみなして手を付けない。本文の解析もしないので、
    // 関係のないメールが履歴を埋めることも、解析が無駄に走ることもない。
    if (!resolveSeller(fromAddr)) {
      ignored++
      const addr = bareAddr(fromAddr)
      // 「以後無視する」と指定された送信元は一覧にも出さない
      if (!ignoreSet.has(addr) && unknownSenders.size < 20) unknownSenders.set(addr, subject)
      continue
    }

    // メールの受信日を売上日に使う（取得できなければ当日）。日本時間で判定する。
    const ts = Number(detail.data.internalDate)
    const date = Number.isFinite(ts) && ts > 0
      ? new Date(ts + 9 * 3600 * 1000).toISOString().slice(0, 10)
      : new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10)

    mails.push({
      id: m.id, subject, fromAddr,
      body: extractBody(detail.data.payload),
      seller: resolveSeller(fromAddr), date,
      ts: Number.isFinite(ts) ? ts : 0,
    })
  }

  // 同じ日・同じ販売先のメールが複数あれば、一番遅い時間のものだけを採用する。
  // 店舗は1日に何度か送ってくることがあり、最後のものが最新の状態になる。
  const latest = new Map<string, Mail>()
  let superseded = 0
  for (const mail of mails) {
    const key = `${mail.seller}\u0000${mail.date}`
    const cur = latest.get(key)
    if (!cur) { latest.set(key, mail); continue }
    superseded++
    if (mail.ts > cur.ts) latest.set(key, mail)
  }

  for (const mail of Array.from(latest.values())) {
    const m = { id: mail.id }
    const { subject, fromAddr, body, date } = mail

    const r = await importMail(
      ORG, { messageId: mail.id, subject, fromAddr, body },
      parseWithClaude, () => mail.seller, date,
    )
    if (r.skipped) { skipped++; continue }
    if (r.record?.status === 'failed') failed++; else imported++
    results.push({ messageId: m.id, subject, seller: r.record?.seller, status: r.record?.status, error: r.record?.error })

    // 取り込めたメールは既読にして次回の対象から外す。
    // 失敗したメールは未読のまま残し、設定を直したあと再試行できるようにする。
    // 既読にできなくても取込自体は成立している（同じメールは取込ログで
    // 二度反映されない）ので、ここでの失敗で全体を止めない。
    if (r.record?.status !== 'failed' && canModify) {
      try {
        await gmail.users.messages.modify({ userId: 'me', id: m.id, requestBody: { removeLabelIds: ['UNREAD'] } })
      } catch (e: any) {
        markFailed++
        if (!isPermissionError(e)) throw e
      }
    } else if (r.record?.status !== 'failed' && !canModify) {
      markFailed++
    }
  }

  const notes: string[] = []
  if (markFailed > 0) {
    notes.push(
      `${markFailed} 件のメールを既読にできませんでした（メールを変更する権限がありません）。`
      + '取込自体は完了しており、同じメールが二重に反映されることはありません。'
      + 'メールを既読にしたい場合は、ログアウトして Googleで再度ログインする際に Gmail の確認項目すべてにチェックを入れて許可してください。')
  }
  if (failed > 0) {
    // 失敗の理由をまとめて知らせる（履歴を開かなくても見当がつくように）
    const reasons = Array.from(new Set(results.filter(r => r.status === 'failed').map(r => r.error || '原因不明')))
    notes.push(`失敗 ${failed} 件の理由: ` + reasons.join(' / '))
  }
  if (ignored > 0) {
    notes.push(
      `${ignored} 件は販売先が分からないため、手を付けませんでした。`
      + '店舗からの報告メールであれば、下の「送信元メールアドレス → 販売先」に登録してから、もう一度取り込んでください。')
  }

  if (labelId === 'INBOX') {
    notes.push('対象フォルダが未指定のため、受信トレイ全体を見ています。'
      + 'Gmailはラベルを付けても受信トレイから外れないため、これはほぼすべてのメールが対象になります。'
      + '店舗からのメール用のラベルを作って指定し、「設定を保存」を押してください。')
  }
  if (superseded > 0) {
    notes.push(`同じ日に同じ送信元から複数届いていた ${superseded} 通は、一番遅い時間のものだけを採用しました。`)
  }
  if (found === 0) {
    notes.push(`対象フォルダに直近${days}日のメールが見つかりませんでした。`
      + 'フォルダの指定（ラベル）と、さかのぼる日数をご確認ください。')
  }

  return {
    ran: true,
    query: { labelId, labelName: gs.labelName, days, found },
    summary: { imported, skipped, failed, ignored, superseded },
    results, scopes: scopes || undefined,
    note: notes.length ? notes.join('\n') : undefined,
    unknownSenders: Array.from(unknownSenders, ([addr, subject]) => ({ addr, subject })),
  }
}

// リフレッシュトークンに付いている権限の一覧。調べられなければ null。
// 「有効にする」ときに、Gmailの権限がないトークンを保存しないための確認に使う。
export async function tokenScopes(refreshToken?: string): Promise<string[] | null> {
  if (!refreshToken) return null
  const auth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET)
  auth.setCredentials({ refresh_token: refreshToken })
  return grantedScopes(auth)
}

// 保存したトークンでGmailのラベル（フォルダ）一覧を取る。
// 画面でラベルを選べるようにするため。IDを手で調べる必要をなくす。
export async function listGmailLabels(): Promise<Array<{ id: string; name: string; system: boolean }>> {
  const gs: GmailSettings = (await kvGet(ORG, 'gmail_settings')) || {}
  if (!gs.refreshToken) throw new Error('Gmailのリフレッシュトークンが未保存です（設定で「有効にする」を押してください）')
  const auth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET)
  auth.setCredentials({ refresh_token: gs.refreshToken })
  const gmail = google.gmail({ version: 'v1', auth })
  const res = await gmail.users.labels.list({ userId: 'me' })
  return (res.data.labels || [])
    .filter(l => l.id && l.name)
    .map(l => ({ id: l.id as string, name: l.name as string, system: l.type === 'system' }))
    .sort((a, b) => (a.system === b.system ? a.name.localeCompare(b.name, 'ja') : a.system ? 1 : -1))
}

// 設定のラベル欄にラベル名が入っていてもIDへ読み替える。
// （IDでなければならない、という制約をなくすため）
export async function resolveLabelId(gmail: any, given?: string): Promise<string | null> {
  const v = (given || '').trim()
  if (!v) return 'INBOX'
  // システムラベルとラベルIDはそのまま使える
  if (/^(INBOX|UNREAD|STARRED|IMPORTANT|SENT|DRAFT|SPAM|TRASH|CATEGORY_[A-Z]+)$/.test(v)) return v
  if (/^Label_/.test(v)) return v
  try {
    const res = await gmail.users.labels.list({ userId: 'me' })
    const hit = (res.data.labels || []).find((l: any) => l.name === v)
      || (res.data.labels || []).find((l: any) => String(l.name || '').toLowerCase() === v.toLowerCase())
    if (hit?.id) return hit.id
    // 指定がIDとしても名前としても見つからない。受信トレイへ落とすと
    // 「指定したのに全部拾う」ことになるので、見つからないことを知らせる。
    return null
  } catch {}
  return v
}
