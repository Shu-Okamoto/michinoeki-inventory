'use client'

import { useEffect, useState } from 'react'
import AppShell from '@/components/AppShell'

interface Item { product: string; qty: number }
interface Applied { product: string; qty: number; unallocated: number; allocations: any[] }
interface MailImport {
  messageId: string; date: string; seller: string; subject: string; fromAddr: string; body: string
  parsed: Item[]; applied: Applied[]; status: 'applied' | 'partial' | 'failed' | 'superseded'; error?: string; createdAt?: string
}
interface Settings {
  autoImport?: boolean; labelId?: string; labelName?: string
  defaultSeller?: string; sellerByEmail?: Record<string, string>
  days?: number; ignoreSenders?: string[]; hasRefreshToken?: boolean; lastRunAt?: string; updatedAt?: string; updatedBy?: string
}

const STATUS: Record<string, { label: string; color: string }> = {
  applied: { label: '取込済', color: '#16a34a' },
  partial: { label: '一部のみ', color: '#d97706' },
  failed: { label: '失敗', color: '#dc2626' },
  superseded: { label: '後のメールで置き換え', color: '#6b7280' },
}

export default function MailImportPage() {
  const [settings, setSettings] = useState<Settings>({})
  const [imports, setImports] = useState<MailImport[]>([])
  const [loading, setLoading] = useState(true)
  const [msg, setMsg] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState<Item[]>([])
  const [mapText, setMapText] = useState('')
  const [defaultSeller, setDefaultSeller] = useState('')
  const [labelId, setLabelId] = useState('')
  const [days, setDays] = useState('14')
  const [running, setRunning] = useState(false)
  const [scopes, setScopes] = useState<string[] | null>(null)
  const [unknown, setUnknown] = useState<Array<{ addr: string; subject: string }>>([])
  const [hasApiKey, setHasApiKey] = useState(true)
  const [labels, setLabels] = useState<Array<{ id: string; name: string; system: boolean }> | null>(null)

  const load = async () => {
    setLoading(true)
    const r = await fetch('/api/mailimport')
    if (r.ok) {
      const j = await r.json()
      setSettings(j.settings || {})
      setImports(j.imports || [])
      setHasApiKey(j.hasApiKey !== false)
      setDefaultSeller(j.settings?.defaultSeller || '')
      setLabelId(j.settings?.labelId || '')
      setDays(String(j.settings?.days || 14))
      setMapText(Object.entries(j.settings?.sellerByEmail || {}).map(([k, v]) => `${k} = ${v}`).join('\n'))
    } else {
      setMsg('読み込みに失敗しました（権限がない可能性があります）')
    }
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  const post = async (payload: any) => {
    const r = await fetch('/api/mailimport', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) {
      setMsg(j.error || '操作に失敗しました')
      if (j.scopes) setScopes(j.scopes)
      return null
    }
    if (j.scopes) setScopes(j.scopes)
    return j
  }

  const saveSettings = async () => {
    const sellerByEmail: Record<string, string> = {}
    mapText.split('\n').forEach(line => {
      const m = line.split('=')
      if (m.length >= 2) {
        const k = m[0].trim().toLowerCase()
        const v = m.slice(1).join('=').trim()
        if (k && v) sellerByEmail[k] = v
      }
    })
    const labelName = labels?.find(l => l.id === labelId)?.name
    const j = await post({ action: 'save_settings', sellerByEmail, defaultSeller, labelId, labelName, days: Number(days) || 14 })
    if (j) { setMsg('設定を保存しました'); setSettings(j.settings) }
  }

  const toggleAuto = async (on: boolean) => {
    const j = await post({ action: on ? 'enable' : 'disable' })
    if (j) { setMsg(on ? '自動取り込みを有効にしました' : '自動取り込みを停止しました'); setSettings(j.settings) }
  }

  // 今すぐ取り込む。cronは1日1回しか回らないので、必要なときはここから。
  const runNow = async () => {
    setRunning(true); setMsg('メールを取り込んでいます…')
    const j = await post({ action: 'run' })
    setRunning(false)
    if (j) {
      const s = j.run?.summary
      const base = j.run?.ran
        ? `取り込みが終わりました（新規 ${s?.imported ?? 0} 件 / 反映済みのため対象外 ${s?.skipped ?? 0} 件 / 失敗 ${s?.failed ?? 0} 件`
          + (s?.ignored ? ` / 対象外 ${s.ignored} 件` : '') + '）'
        : `取り込みを実行できませんでした: ${j.run?.reason || '原因不明'}`
      const q = j.run?.query
      const where = q ? `対象: ${q.labelName || q.labelId}（直近${q.days}日、${q.found}通）\n` : ''
      setMsg(where + (j.run?.note ? `${base}\n${j.run.note}` : base))
      setScopes(j.run?.scopes || null)
      setUnknown(j.run?.unknownSenders || [])
      if (j.settings) setSettings(j.settings)
      load()
    }
  }

  const startEdit = (rec: MailImport) => {
    setEditing(rec.messageId)
    setDraft(rec.parsed.length ? rec.parsed.map(i => ({ ...i })) : [{ product: '', qty: 0 }])
  }

  const saveCorrection = async (rec: MailImport) => {
    const items = draft.filter(i => i.product.trim() && Number(i.qty) > 0)
    const j = await post({ action: 'correct', messageId: rec.messageId, items })
    if (j) { setMsg('修正を反映しました'); setEditing(null); load() }
  }

  return (
    <AppShell>
      <div style={{ maxWidth: 980, margin: '0 auto', padding: 16 }}>
        <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>📧 メールからの売上自動取込</h1>
        <p style={{ fontSize: 13, color: '#666', marginBottom: 16 }}>
          店舗から届く販売数のメールを読み取り、取引の販売数へ自動で反映します。
          定期実行は1日1回（19:10頃）です。すぐに反映したいときは「今すぐ取り込む」を押してください。
          読み違いがあった場合は、下の履歴から数量を直せます（いったん取り消して入れ直します）。
          読み取れなかったメールも「手で入力して反映する」で登録できます。
          同じ日に同じ店舗から複数届いた場合は、一番遅い時間のメールだけを採用します。
        </p>

        {!hasApiKey && (
          <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: 10, marginBottom: 14, fontSize: 13, lineHeight: 1.7 }}>
            ⚠️ <b>ANTHROPIC_API_KEY が未設定です。</b>
            いまは「商品名 数量」のような素直な書式しか読み取れません（商品マスタにある名前と一致する行のみ）。
            Vercelの環境変数に <code>ANTHROPIC_API_KEY</code> を設定すると、文章まじりのメールでも読み取れるようになります。
          </div>
        )}

        {msg && (
          <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 8, padding: 10, marginBottom: 14, fontSize: 13, whiteSpace: 'pre-wrap' }}>
            {msg} <button onClick={() => setMsg('')} style={{ float: 'right', border: 'none', background: 'none', cursor: 'pointer' }}>✕</button>
          </div>
        )}

        {/* 「Insufficient Permission」の原因を確かめられるようにする */}
        {scopes && (
          <div style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: 8, padding: 10, marginBottom: 14, fontSize: 12 }}>
            <div style={{ fontWeight: 700, marginBottom: 4 }}>保存したトークンに付いている権限</div>
            <div>メールを読む（gmail.readonly / gmail.modify）：{scopes.some(x => /gmail\.(readonly|modify)$/.test(x)) ? '✅ あり' : '❌ なし'}</div>
            <div>メールを既読にする（gmail.modify）：{scopes.some(x => /gmail\.modify$/.test(x)) ? '✅ あり' : '❌ なし'}</div>
            <details style={{ marginTop: 6 }}>
              <summary style={{ cursor: 'pointer', color: '#666' }}>権限の一覧を見る</summary>
              <ul style={{ margin: '6px 0 0 18px' }}>{scopes.map(x => <li key={x}>{x}</li>)}</ul>
            </details>
          </div>
        )}

        {/* 設定 */}
        <section style={{ border: '1px solid #e5e7eb', borderRadius: 10, padding: 16, marginBottom: 20 }}>
          <h2 style={{ fontSize: 15, fontWeight: 700, marginBottom: 10 }}>設定</h2>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12, flexWrap: 'wrap' }}>
            <span style={{
              padding: '3px 10px', borderRadius: 999, fontSize: 12, fontWeight: 700, color: '#fff',
              background: settings.autoImport ? '#16a34a' : '#9ca3af',
            }}>
              {settings.autoImport ? '自動取り込み：有効' : '自動取り込み：停止中'}
            </span>
            {settings.autoImport
              ? <button onClick={() => toggleAuto(false)} style={btnGhost}>停止する</button>
              : <button onClick={() => toggleAuto(true)} style={btn}>有効にする</button>}
            <button onClick={runNow} disabled={running} style={{ ...btn, background: running ? '#9ca3af' : '#2563eb' }}>
              {running ? '取り込み中…' : '今すぐ取り込む'}
            </button>
            {settings.lastRunAt && (
              <span style={{ fontSize: 12, color: '#666' }}>
                最終実行：{new Date(settings.lastRunAt).toLocaleString('ja-JP')}
              </span>
            )}
            {!settings.hasRefreshToken && (
              <span style={{ fontSize: 12, color: '#dc2626' }}>
                ※ 有効にするには、Googleアカウントでログインした状態で操作してください
              </span>
            )}
          </div>

          <label style={lbl}>対象フォルダ（Gmailのラベル。空欄なら受信トレイ）</label>
          {labels ? (
            <select value={labelId} onChange={e => setLabelId(e.target.value)} style={inp}>
              <option value="">受信トレイ（すべて）</option>
              {labels.map(l => (
                <option key={l.id} value={l.id}>{l.name}{l.system ? '（標準）' : ''}</option>
              ))}
            </select>
          ) : (
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <input value={labelId} onChange={e => setLabelId(e.target.value)} placeholder="空欄＝受信トレイ / ラベル名でも可" style={{ ...inp, flex: 1 }} />
              <button
                onClick={async () => {
                  const j = await post({ action: 'labels' })
                  if (j) setLabels(j.labels || [])
                }}
                style={{ ...btnGhost, whiteSpace: 'nowrap' }}
              >
                一覧から選ぶ
              </button>
            </div>
          )}
          <p style={{ fontSize: 12, color: '#666', margin: '4px 0 0', lineHeight: 1.7 }}>
            ラベル名をそのまま書いても構いません（IDに読み替えます）。選んだあとは<b>「設定を保存」</b>を押してください。<br />
            <b>空欄だと受信トレイ全体が対象です。</b>Gmailはラベルを付けてもメールが受信トレイから外れないため、
            受信トレイを対象にするとほぼすべてのメールを見ることになります。
            店舗からのメール用のラベルを作って指定するのが確実です。
          </p>

          <label style={lbl}>さかのぼる日数（この日数より古いメールは見ません）</label>
          <input type="number" min="1" max="90" value={days} onChange={e => setDays(e.target.value)} style={inp} />

          <label style={lbl}>販売先が特定できないときの既定の販売先</label>
          <input value={defaultSeller} onChange={e => setDefaultSeller(e.target.value)} placeholder="（空欄なら取り込まない）" style={inp} />

          <label style={lbl}>送信元メールアドレス → 販売先（1行に1件、「アドレス = 販売先名」）</label>
          <textarea
            value={mapText} onChange={e => setMapText(e.target.value)} rows={5}
            placeholder={'nishi@example.com = みかわ 西店\nminami@example.com = みかわ 南店\n@example.com = みかわ 本部'}
            style={{ ...inp, fontFamily: 'monospace', fontSize: 13 }}
          />
          <p style={{ fontSize: 12, color: '#666', margin: '4px 0 10px' }}>
            「@ドメイン名」だけを書くと、そのドメインから届いたメールすべてに適用されます。
          </p>

          {unknown.length > 0 && (
            <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: 10, marginBottom: 12, fontSize: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <span style={{ fontWeight: 700, flex: 1 }}>販売先が未登録の送信元（{unknown.length}件）</span>
                <button onClick={() => setUnknown([])} style={btnGhost}>一覧を閉じる</button>
              </div>
              <p style={{ color: '#666', marginBottom: 8, lineHeight: 1.6 }}>
                店舗からの報告メールであれば「登録する」を押し、販売先名を入れて保存してください。
                関係のないメールはそのままで構いません（取り込みません）。
              </p>
              {unknown.map(u => (
                <div key={u.addr} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
                  <code style={{ fontSize: 12 }}>{u.addr}</code>
                  <span style={{ color: '#666', flex: 1, minWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {u.subject}
                  </span>
                  <button
                    onClick={() => {
                      if (mapText.includes(u.addr)) return
                      setMapText(mapText ? `${mapText}\n${u.addr} = ` : `${u.addr} = `)
                    }}
                    style={btnGhost}
                  >
                    登録する
                  </button>
                  <button
                    onClick={async () => {
                      const j = await post({ action: 'ignore_sender', addr: u.addr })
                      if (j) {
                        setUnknown(unknown.filter(x => x.addr !== u.addr))
                        if (j.settings) setSettings(j.settings)
                      }
                    }}
                    style={btnGhost}
                    title="以後この送信元は一覧に出しません"
                  >
                    以後無視
                  </button>
                </div>
              ))}
            </div>
          )}

          {!!settings.ignoreSenders?.length && (
            <details style={{ fontSize: 12, marginBottom: 12 }}>
              <summary style={{ cursor: 'pointer', color: '#666' }}>
                無視している送信元（{settings.ignoreSenders.length}件）
              </summary>
              <div style={{ marginTop: 6 }}>
                {settings.ignoreSenders.map(a => (
                  <div key={a} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                    <code style={{ flex: 1 }}>{a}</code>
                    <button
                      onClick={async () => {
                        const j = await post({ action: 'ignore_sender', addr: a, undo: true })
                        if (j?.settings) setSettings(j.settings)
                      }}
                      style={btnGhost}
                    >
                      無視をやめる
                    </button>
                  </div>
                ))}
              </div>
            </details>
          )}

          <button onClick={saveSettings} style={btn}>設定を保存</button>
        </section>

        {/* 取込履歴 */}
        <section>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
            <h2 style={{ fontSize: 15, fontWeight: 700, flex: 1 }}>取込履歴</h2>
            {imports.some(r => r.status === 'failed') && (
              <button
                onClick={async () => {
                  const j = await post({ action: 'delete_failed' })
                  if (j) { setMsg(`失敗した記録を ${j.deleted} 件消しました`); load() }
                }}
                style={btnGhost}
              >
                失敗した記録をまとめて消す
              </button>
            )}
          </div>
          {loading && <p style={{ fontSize: 13, color: '#666' }}>読み込み中…</p>}
          {!loading && imports.length === 0 && <p style={{ fontSize: 13, color: '#666' }}>まだ取り込んだメールはありません。</p>}

          {imports.map(rec => {
            const st = STATUS[rec.status] || STATUS.failed
            const isEdit = editing === rec.messageId
            return (
              <div key={rec.messageId} style={{ border: '1px solid #e5e7eb', borderRadius: 10, padding: 14, marginBottom: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{rec.subject}</div>
                    <div style={{ fontSize: 12, color: '#666' }}>
                      {rec.date}　{rec.seller || '（販売先不明）'}　{rec.fromAddr}
                    </div>
                  </div>
                  <span style={{ padding: '3px 10px', borderRadius: 999, fontSize: 12, fontWeight: 700, color: '#fff', background: st.color, height: 'fit-content' }}>
                    {st.label}
                  </span>
                </div>

                {rec.error && (
                  <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 6, padding: 8, margin: '8px 0', fontSize: 12 }}>
                    {rec.error}
                  </div>
                )}

                {!isEdit && rec.parsed.length > 0 && (
                  <table style={{ width: '100%', fontSize: 13, marginTop: 8, borderCollapse: 'collapse' }}>
                    <thead>
                      <tr style={{ background: '#f9fafb' }}>
                        <th style={th}>商品</th><th style={th}>読み取った販売数</th><th style={th}>反映できた数</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rec.parsed.map((p, i) => {
                        const a = rec.applied.find(x => x.product === p.product)
                        return (
                          <tr key={i}>
                            <td style={td}>{p.product}</td>
                            <td style={{ ...td, textAlign: 'right' }}>{p.qty}</td>
                            <td style={{ ...td, textAlign: 'right', color: a && a.unallocated > 0 ? '#d97706' : undefined }}>
                              {a ? a.qty : 0}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}

                {isEdit && (
                  <div style={{ marginTop: 10 }}>
                    {draft.map((d, i) => (
                      <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
                        <input
                          value={d.product} placeholder="商品名"
                          onChange={e => setDraft(draft.map((x, j) => j === i ? { ...x, product: e.target.value } : x))}
                          style={{ ...inp, margin: 0, flex: 2 }}
                        />
                        <input
                          type="number" step="0.1" min="0" value={d.qty} placeholder="販売数"
                          onChange={e => setDraft(draft.map((x, j) => j === i ? { ...x, qty: Number(e.target.value) } : x))}
                          style={{ ...inp, margin: 0, flex: 1 }}
                        />
                        <button onClick={() => setDraft(draft.filter((_, j) => j !== i))} style={btnGhost}>削除</button>
                      </div>
                    ))}
                    <button onClick={() => setDraft([...draft, { product: '', qty: 0 }])} style={btnGhost}>行を追加</button>
                  </div>
                )}

                <details style={{ marginTop: 8 }}>
                  <summary style={{ fontSize: 12, color: '#666', cursor: 'pointer' }}>メール本文を見る</summary>
                  <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, background: '#f9fafb', padding: 8, borderRadius: 6, marginTop: 6 }}>
                    {rec.body}
                  </pre>
                </details>

                <div style={{ marginTop: 10, display: 'flex', gap: 8 }}>
                  {isEdit ? (
                    <>
                      <button onClick={() => saveCorrection(rec)} style={btn}>この内容で入れ直す</button>
                      <button onClick={() => setEditing(null)} style={btnGhost}>やめる</button>
                    </>
                  ) : (
                    <>
                      <button onClick={() => startEdit(rec)} style={btnGhost}>
                        {rec.status === 'failed' ? '手で入力して反映する' : '読み取りを修正する'}
                      </button>
                      {rec.status === 'failed' && (
                        <button
                          onClick={async () => {
                            const j = await post({ action: 'delete_failed', messageId: rec.messageId })
                            if (j) { setMsg('記録を消しました'); load() }
                          }}
                          style={btnGhost}
                        >
                          この記録を消す
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            )
          })}
        </section>
      </div>
    </AppShell>
  )
}

const btn: any = { background: '#16a34a', color: '#fff', border: 'none', borderRadius: 6, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }
const btnGhost: any = { background: '#fff', color: '#374151', border: '1px solid #d1d5db', borderRadius: 6, padding: '8px 14px', fontSize: 13, cursor: 'pointer' }
const lbl: any = { display: 'block', fontSize: 12, fontWeight: 600, marginTop: 10, marginBottom: 4 }
const inp: any = { width: '100%', padding: '8px 10px', border: '1px solid #d1d5db', borderRadius: 6, fontSize: 14, marginBottom: 4, boxSizing: 'border-box' }
const th: any = { textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid #e5e7eb', fontSize: 12 }
const td: any = { padding: '6px 8px', borderBottom: '1px solid #f3f4f6' }
