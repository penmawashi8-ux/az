#!/usr/bin/env node
// Webオープン懸賞の自動応募ロボット（GitHub Actions から実行）
//
// data.json の webOpen な懸賞を1件ずつブラウザで開き、応募フォームを探して
// プロフィール（Secrets の KENSHO_PROFILE）で入力・アンケート回答・規約同意・送信まで行う。
// 結果は applied.json に記録し、同じ懸賞には二度応募しない。
//
// 安全のためのルール：
//  - 画像認証(CAPTCHA)・ログインが必要なページは応募しない
//  - 規約に「自動応募/ツール/プログラムによる応募は禁止・無効」とある懸賞は応募しない
//  - 必須項目が埋められないときは送信しない
//  - メルマガ購読のチェックには触れない
//  - KENSHO_SUBMIT=1 のときだけ実際に送信する（それ以外は入力までの試運転）
//  - ログには個人情報を出さない（懸賞ID・ドメイン・結果だけ）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { solveQuiz } from './quiz.mjs'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const DATA = process.env.KENSHO_DATA || 'data/data.json'
const APPLIED = process.env.KENSHO_APPLIED || 'data/applied.json'
const SUBMIT = process.env.KENSHO_SUBMIT === '1'
// テスト用：偽データで「確認」「次へ」ボタンだけ押し、確認画面の内容（エラー等）を見て止まる。最終送信はしない
const CONFIRM_ONLY = process.env.KENSHO_SUBMIT === 'confirm'
const MAX = Number(process.env.KENSHO_MAX_APPLY || 60)

let profile
try {
  profile = JSON.parse(process.env.KENSHO_PROFILE || '')
} catch {
  console.log('KENSHO_PROFILE が未設定のため自動応募はスキップ')
  process.exit(0)
}
if (!profile.email || !(profile.sei || profile.mei)) {
  console.log('KENSHO_PROFILE に名前とメールアドレスが必要です。自動応募はスキップ')
  process.exit(0)
}
profile.survey = 'on'

const filler = fs.readFileSync(path.join(DIR, 'filler.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '').trim().replace(/^;/, '')
const data = JSON.parse(fs.readFileSync(DATA, 'utf8'))
const applied = fs.existsSync(APPLIED) ? JSON.parse(fs.readFileSync(APPLIED, 'utf8')) : {}
// 再応募の指示（プロフィール修正時など）。before より前に送信済みのものを1回だけやり直す
const REAPPLY = fs.existsSync(path.join(DIR, 'reapply.json')) ? JSON.parse(fs.readFileSync(path.join(DIR, 'reapply.json'), 'utf8')) : null
const needsReapply = (a) =>
  !!REAPPLY && ['applied', 'unknown'].includes(a.status) && a.at < REAPPLY.before && !(a.reapplied || []).includes(REAPPLY.tag)
// 記録の手動訂正（例：実際は応募済みなのに失敗と記録された懸賞）。二重応募を防ぐため最初に反映する
const OVERRIDES = fs.existsSync(path.join(DIR, 'overrides.json')) ? JSON.parse(fs.readFileSync(path.join(DIR, 'overrides.json'), 'utf8')) : {}
for (const [id, ov] of Object.entries(OVERRIDES)) {
  if (id.startsWith('_')) continue
  if (!applied[id] || applied[id].overridden !== ov.v) applied[id] = { ...(applied[id] || {}), ...ov, overridden: ov.v }
}
// 懸賞ごとの回答メモ（Claudeが各ページを調べて決めた答え）。値の {sei} 等はプロフィールから埋める
const ANSWERS = fs.existsSync(path.join(DIR, 'answers.json')) ? JSON.parse(fs.readFileSync(path.join(DIR, 'answers.json'), 'utf8')) : {}
function placeholders() {
  const P = {}
  for (const [k, v] of Object.entries(profile)) P[k] = typeof v === 'string' ? v.normalize('NFKC').trim() : v
  const zip = (P.zip || '').replace(/\D/g, '')
  const tel = (P.tel || '').replace(/\D/g, '')
  const t3 = tel.length === 11 ? [tel.slice(0, 3), tel.slice(3, 7), tel.slice(7)] : [tel.slice(0, 2), tel.slice(2, 6), tel.slice(6)]
  const kata = (x) => (x || '').replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
  let age = P.age ? String(P.age) : ''
  if (!age && /^\d{4}-\d{1,2}-\d{1,2}$/.test(P.birth || '')) {
    const [y, m, d] = P.birth.split('-').map(Number)
    const now = new Date()
    age = String(now.getFullYear() - y - (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d) ? 1 : 0))
  }
  return {
    sei: P.sei, mei: P.mei, name: `${P.sei || ''}${P.mei || ''}`, seiKana: P.seiKana, meiKana: P.meiKana,
    seiKata: kata(P.seiKana), meiKata: kata(P.meiKana), email: P.email, zip, zip3: zip.slice(0, 3), zip4: zip.slice(3),
    tel, tel1: t3[0], tel2: t3[1], tel3: t3[2], pref: P.pref, city: P.city, addr: P.addr, cityAddr: `${P.city || ''}${P.addr || ''}`,
    bldg: P.bldg, gender: P.gender, genderShort: (P.gender || '').replace(/性$/, ''), age, ageDecade: age ? `${Math.floor(Number(age) / 10) * 10}代` : '', ageDecadeSai: age ? `${Math.floor(Number(age) / 10) * 10}歳代` : '',
    birthYear: (P.birth || '').slice(0, 4), birthMonth: String(Number((P.birth || '').split('-')[1] || '') || ''), birthDay: String(Number((P.birth || '').split('-')[2] || '') || ''), job: P.job || P.occupation || '会社員',
  }
}
const PH = placeholders()
const fillPH = (v) => String(v).replace(/\{(\w+)\}/g, (_, k) => PH[k] ?? '')

/** 回答メモの値をフォームに入れる（キーは name 属性。select は文言/値の一致、radio/checkbox は値や文言を含むものを選ぶ） */
async function applyAnswers(frame, set) {
  const res = await frame.evaluate((entries) => {
    let ok = 0
    const fire = (el) => ['input', 'change', 'blur'].forEach((t) => el.dispatchEvent(((t) => { const e = document.createEvent('Event'); e.initEvent(t, true, true); return e })(t)))
    const label = (el) => ((el.labels && el.labels[0]?.innerText) || el.parentElement?.innerText || '').trim()
    for (const [name, val] of entries) {
      if (val === '') continue
      // キーが # で始まるときは id 指定、css: で始まるときはセレクタ指定（name 属性のないフォーム用）
      const els = name.startsWith('css:') ? Array.from(document.querySelectorAll(name.slice(4))) : name.startsWith('#') ? Array.from(document.querySelectorAll(`#${CSS.escape(name.slice(1))}`)) : Array.from(document.querySelectorAll(`[name="${CSS.escape(name)}"]`))
      // 確認ページの hidden 欄（前のページの値の引き継ぎ）は書き換えない（「男」等の文字で上書きすると送信時に弾かれる）
      const vis = els.filter((e) => e.type !== 'hidden')
      if (!vis.length) continue
      els.length = 0; els.push(...vis)
      const el = els[0]
      if (el.tagName === 'SELECT') {
        const opt = Array.from(el.options).find((o) => o.value === val || o.text.trim() === val) || Array.from(el.options).find((o) => o.value && (o.text.includes(val) || o.value.includes(val)))
        if (opt) { el.value = opt.value; fire(el); ok++ }
      } else if (el.type === 'radio' || el.type === 'checkbox') {
        const vals = Array.isArray(val) ? val : [val]
        for (const v of vals) {
          const t = els.find((e) => (v === true && e.type === 'checkbox') || e.value === v || label(e) === v) || els.find((e) => typeof v === 'string' && (e.value.includes(v) || label(e).includes(v)))
          if (t && !t.checked) { t.click(); ok++ }
        }
      } else {
        const setter = Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')?.set
        setter ? setter.call(el, val) : (el.value = val)
        el.setAttribute('data-kensho-v', '1')
        fire(el); ok++
      }
    }
    return ok
  }, Object.entries(set).map(([k, v]) => [k, Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : x)) : typeof v === 'string' ? v : v]))
  return res
}

// 規約で重複応募が禁止されている（＝再応募すると無効になりうる）
const NO_DUP = /(重複|複数回|二重|同一人物|同一の方)[^。]{0,25}(応募|エントリー)?[^。]{0,25}(無効|禁止|不可|できません|お断り|認め|対象外|取り消)|(お?一人様?|おひとり様?|1人|１人|お一人)\s*(につき)?\s*(1|１|一)\s*(回|口)(限り|まで|のみ)?/

// ロボットの版。上げると「フォームが見つからない」等でスキップした懸賞に再挑戦する
const BOT_VERSION = 14
const RETRYABLE = /フォームが見つからない|入力欄が個人情報フォームでない|必須項目が埋められない|クイズに答えられない/
const ENTRY_LINK = /応募フォーム|応募する|申し込む|申込む|申込み|お申し込み|エントリーする|[^要規方資条]?応募$|会場に応募|に応募|応募はこちら|ご応募はこちら|応募ページ|エントリー|参加する|アンケートに(回答|答え)|アンケートはこちら|今すぐ応募|応募画面|フォームへ|応募へ|^\s*応募\s*$|ENTRY|Entry|APPLY|Apply|応募受付|応募ボタン|プレゼントに応募|キャンペーンに参加|答えを送る|クイズに(答え|挑戦|回答|チャレンジ)|クイズへ|回答する|回答はこちら|回答フォーム/
const ENTRY_NG = /応募要項|応募規約(?!に同意)|応募方法|応募資格|応募条件|注意事項|当選発表|よくある|FAQ|プライバシー|試乗|来店予約|予約|資料請求|お問い?合わ?せ|購入|カート|会員登録|ログイン|ダウンロード|アプリ/
const FORM_HREF = /forms\.gle\/|docs\.google\.com\/forms|form\.run\/|formzu|questant\.jp|forms\.office\.com|tayori\.com\/form|formmailer|form-mailer\.jp|forms\.cloud\.microsoft|msgs\.jp\/webapp\/form|cuenote|smp\.ne\.jp\/regist|i-moni\.jp\/enquete|pro\.form-mailer|business\.form-mailer|\/(entry|apply|enquete|questionnaire|form)(\/|\.|\?|$)/i
const NO_AUTO = /(自動|機械的|プログラム|ツール|ボット|bot|スクリプト|代行)[^。]{0,30}(応募|エントリー|参加)[^。]{0,30}(禁止|無効|お断り|認め|できません|対象外|取り消)/i
const DONE = /応募(が|を)?(完了|受け付け|受付)|受け?付けました|受付(が|を)?完了|送信(が|を)?完了|ご応募(いただき|頂き)|ありがとうございました|ありがとうございます|エントリー(が|を)?完了|thank\s*you/i
const NG_BTN = /戻る|修正|キャンセル|リセット|クリア|ログイン|検索|シェア|閉じる|会員登録|新規登録/
const SUBMIT_BTN = /応募する|送信する|この内容で|^送信$|^応募$|確定|エントリーする|応募を確定|上記内容で|内容を送信|を送信$|送信$/
const NEXT_BTN = /確認|次へ|進む|すすむ|挑戦する|submit/i

function rank(it) {
  const a = applied[it.id]
  if (ANSWERS[it.id] && (!a || a.ans !== ANSWERS[it.id].v)) return 0 // 回答メモを用意した懸賞を最優先
  if (!a) return 1
  if (needsReapply(a)) return 0
  if (a.status === 'fail') return 2
  return 3
}
const targets = data.items
  .filter((it) => {
    // Claude が主催者の応募フォームを直接調べて URL を指定した懸賞（チャンスイット等のリンクは使わない）も対象にする
    if ((!it.webOpen || !it.entryUrl) && !(ANSWERS[it.id]?.url && ANSWERS[it.id]?.force)) return false
    const a = applied[it.id]
    if (!a) return true
    // 回答メモが追加・更新された懸賞は、送信済みでなければもう一度挑戦
    const A = ANSWERS[it.id]
    if (A && a.ans !== A.v && (!['applied', 'unknown'].includes(a.status) || A.retryUnknown)) return true
    if (needsReapply(a)) return true
    if (a.status === 'fail') return (a.tries || 1) < 3 || (a.v || 1) < BOT_VERSION
    if (a.status === 'skip') return RETRYABLE.test(a.reason || '') && (a.v || 1) < BOT_VERSION
    return false
  })
  // 優先順：再応募 → 未挑戦 → 入力エラー等の失敗 → 「見つからない」等の再確認
  .sort((a, b) => rank(a) - rank(b) || b.score - a.score)
  .slice(0, MAX)

console.log(`mode=${SUBMIT ? 'SUBMIT' : 'DRY-RUN'} targets=${targets.length} already=${Object.keys(applied).length}`)
if (!targets.length) process.exit(0)

const browser = await chromium.launch()
const ctx = await browser.newContext({
  locale: 'ja-JP',
  timezoneId: 'Asia/Tokyo',
  viewport: { width: 1280, height: 900 },
})
ctx.setDefaultTimeout(15000)
ctx.setDefaultNavigationTimeout(30000)

/** 入力欄が一番多いフレーム（Googleフォーム等の埋め込みにも対応） */
async function bestFrame(page) {
  let best = null
  let bestN = 0
  for (const f of page.frames()) {
    const n = await f
      .evaluate(() =>
        Array.from(document.querySelectorAll('input, textarea, select, [role=radiogroup]')).filter((e) => {
          const t = (e.getAttribute('type') || '').toLowerCase()
          // 見た目のために隠したラジオ・チェックボックス（ラベルだけ見える）も数える
          const lab = (e.labels && e.labels[0]) || null
          return !['hidden', 'submit', 'button', 'search', 'image'].includes(t) && ((e.offsetWidth || e.offsetHeight) || (['radio', 'checkbox'].includes(t) && lab && (lab.offsetWidth || lab.offsetHeight)))
        }).length,
      )
      .catch(() => 0)
    if (n > bestN) [best, bestN] = [f, n]
  }
  return { frame: best, inputs: bestN }
}

async function pageText(page) {
  const parts = await Promise.all(page.frames().map((f) => f.evaluate(() => document.body?.innerText || '').catch(() => '')))
  return parts.join('\n')
}

/** 応募フォームが見つからなければ「応募はこちら」系のリンクを最大2回たどる */
async function findForm(page, minInputs = 2) {
  for (let hop = 0; hop < 3; hop++) {
    const { frame, inputs } = await bestFrame(page)
    if (frame && inputs >= minInputs) return { page, frame }
    // 遅れて描画されるフォーム（form.run 等）を待ってもう一度
    await page.waitForTimeout(4000)
    {
      const again = await bestFrame(page)
      if (again.frame && again.inputs >= minInputs) return { page, frame: again.frame }
    }
    if (hop === 2) break
    // 遅延読み込みの部分も出すため最後までスクロール
    await page.evaluate(async () => {
      for (let y = 0; y < document.body.scrollHeight; y += 800) {
        window.scrollTo(0, y)
        await new Promise((r) => setTimeout(r, 120))
      }
    }).catch(() => {})
    const link = await page.evaluate(
      ([src, ngSrc, formSrc]) => {
        const re = new RegExp(src)
        const ng = new RegExp(ngSrc)
        const formRe = new RegExp(formSrc, 'i')
        const here = location.href.split('#')[0]
        const els = Array.from(document.querySelectorAll('a[href], button, [role=button], input[type=button], input[type=image]'))
        const label = (e) =>
          ((e.textContent || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.value || '') + ' ' +
            Array.from(e.querySelectorAll('img')).map((i) => i.alt).join(' ')).replace(/\s+/g, ' ').trim()
        const ok = (e) => {
          if (e.tagName === 'A' && (!e.href || e.href.split('#')[0] === here)) return false
          const t = label(e)
          return t.length <= 40 && re.test(t) && !ng.test(t)
        }
        // 1) フォームサービスへの直リンク 2) 応募ボタン（表示中を優先）
        // 1) 文言が応募ボタンらしいもの（表示中優先） 2) 文言が問題ない、フォームサービスへの直リンク
        // （「試乗予約」等のフォームに誤って入らないよう、URLだけでは選ばない）
        let el = els.find((e) => ok(e) && (e.offsetWidth || e.offsetHeight)) || els.find((e) => ok(e) && e.tagName === 'A')
        if (!el) el = els.find((e) => e.tagName === 'A' && formRe.test(e.href) && e.href.split('#')[0] !== here && !ng.test(label(e)))
        if (!el) return null
        return el.tagName === 'A' ? { href: el.href } : { click: true, idx: els.indexOf(el) }
      },
      [ENTRY_LINK.source, ENTRY_NG.source, FORM_HREF.source],
    )
    if (!link) break
    if (link.href) {
      if (/^(mailto|tel|javascript):/.test(link.href)) break
      if (/(x|twitter|instagram|line|tiktok|facebook)\.(com|me)\//.test(link.href)) return { page, frame: null, sns: true }
      await page.goto(link.href, { waitUntil: 'domcontentloaded' })
    } else {
      const popup = page.context().waitForEvent('page', { timeout: 5000 }).catch(() => null)
      await page.locator('a[href], button, [role=button], input[type=button], input[type=image]').nth(link.idx).click()
      const p2 = await popup
      if (p2) {
        await p2.waitForLoadState('domcontentloaded').catch(() => {})
        page = p2
      }
    }
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
  }
  return { page, frame: null }
}

/** 入力した文字欄を、人がキーボードで打つのと同じ方法で入れ直す（JSの仕組みで値を管理するフォームが、直接書き込んだ値を空扱いするため） */
async function retype(frame) {
  const hs = await frame.$$('input[data-kensho-v]:not([type=checkbox]):not([type=radio]), textarea[data-kensho-v]').catch(() => [])
  const before = await Promise.all(hs.map((h) => h.inputValue().catch(() => '')))
  for (const h of hs) {
    try {
      if (!(await h.isVisible())) continue
      const v = await h.inputValue()
      if (!v) continue
      await h.fill('', { timeout: 3000 })
      await h.fill(v, { timeout: 3000 })
      await h.evaluate((el) => el.dispatchEvent(((t) => { const e = document.createEvent('Event'); e.initEvent(t, true, true); return e })('blur')))
    } catch {}
  }
  // フリガナ自動入力（名前の入力に合わせてフリガナ欄を書き換える仕組み）などで消えた値を元に戻す
  await new Promise((r) => setTimeout(r, 300))
  for (let i = 0; i < hs.length; i++) {
    try {
      const now = await hs[i].inputValue()
      if (before[i] && now !== before[i]) await hs[i].fill(before[i], { timeout: 3000 })
    } catch {}
  }
}

async function clickSubmit(frame) {
  return frame.evaluate(
    ([okSrc, nextSrc, ngSrc]) => {
      const ok = new RegExp(okSrc)
      const next = new RegExp(nextSrc, 'i')
      const ng = new RegExp(ngSrc)
      const txt = (b) => (b.value || b.getAttribute('aria-label') || b.textContent || b.alt || '').replace(/[\s\u3000⇒→>＞»]+/g, '')
      const btns = Array.from(document.querySelectorAll('button, input[type=submit], input[type=image], input[type=button], a[role=button], [role=button]')).filter(
        (b) => (b.offsetWidth || b.offsetHeight) && !b.disabled && !ng.test(txt(b)),
      )
      // フォームを JS で送る文字リンク（<a href="javascript:…submit()">質問回答完了</a> 等）も候補にする
      const jsLinks = Array.from(document.querySelectorAll('a[href^="javascript:" i], a[href="#"], a[onclick]')).filter((a) => (a.offsetWidth || a.offsetHeight) && !ng.test(txt(a)) && (/submit/i.test(`${a.getAttribute('href')} ${a.getAttribute('onclick') || ''}`) || ok.test(txt(a)) || (next.test(txt(a)) && txt(a).length < 12)))
      jsLinks.sort((x, y) => Number(ok.test(txt(y))) - Number(ok.test(txt(x))))
      const b = btns.find((b) => ok.test(txt(b))) || btns.find((b) => next.test(txt(b))) || btns.find((b) => b.type === 'submit' || b.type === 'image') || jsLinks[0]
      if (!b) return null
      b.click()
      return txt(b).slice(0, 20)
    },
    [SUBMIT_BTN.source, NEXT_BTN.source, NG_BTN.source],
  )
}

// ログ・記録に個人情報が残らないよう、プロフィールの値を伏せる
// プロフィールの値と、その表記ゆれ（全角半角・ひらがな/カタカナ・空白なし）をログから消す
const toKata = (x) => x.replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
const toHira = (x) => x.replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
const SECRETS = [...new Set(Object.values(profile).filter((v) => typeof v === 'string' && v.length >= 2).flatMap((v) => {
  const n = v.normalize('NFKC').trim()
  return [v, n, n.replace(/\D/g, ''), n.replace(/\s+/g, ''), toKata(n), toHira(n), toKata(n).replace(/\s+/g, '')]
}))].filter((x) => x.length >= 2).sort((a, b) => b.length - a.length)
function mask(t) {
  let out = (t || '').normalize('NFKC')
  for (const v of SECRETS) out = out.split(v).join('***')
  // ラベルの直後に出る氏名・フリガナは念のため丸ごと伏せる
  out = out.replace(/(氏名|お名前|名前|フリガナ|ふりがな|カナ|セイ|メイ)(\s*[:：]?\s*)([\u3040-\u30ff\u4e00-\u9fff々ー]+(\s+[\u3040-\u30ff\u4e00-\u9fff々ー]+)?)/g, (m, a, b, c) => (/^\*+$/.test(c) || /入力|カタカナ|ひらがな|全角|半角|形式|必須|選択|ください/.test(c) ? m : `${a}${b}***`))
  return out.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '***@***').replace(/\d{2,4}-?\d{2,4}-?\d{3,4}/g, '***')
}
// 既存の記録も伏せ直す（以前の伏せ方ではフリガナが残っていた）
for (const r of Object.values(applied)) {
  if (Array.isArray(r.trace)) r.trace = r.trace.map(mask)
  if (typeof r.reason === 'string') r.reason = mask(r.reason)
}
// 自分の情報では答えられない項目（出産予定日・会員番号・希望店舗など）→ 応募資格がない可能性
const UNFILLABLE = /予定日|お子様|子ども|子供|学年|学校名|会員番号|会員ID|お客様番号|店舗|店名|シリアル|コード|レシート|購入日|購入店|expected|due_?date|member_?(no|id)|shop|store|serial|receipt|child|kids/i

const SCAM_TEXT = /当選確定|必ず当たる|あなたが選ばれ|おめでとうございます[^。]{0,10}当選|送料(を|は)?(ご)?負担|手数料[^。]{0,10}(お支払|振込|必要)|代引き|事務手数料/
// 個人情報が協賛企業・第三者に渡り、営業連絡が来るタイプ（リード獲得型）の懸賞
const LEADGEN = /タイムシェア|バケーション・?オーナーシップ|第三者(へ|に)?の?提供に同意|協賛企業[^。]{0,15}(提供|連絡|ご案内|お知らせ)|提携企業[^。]{0,15}(提供|連絡|ご案内)|スポンサー企業[^。]{0,15}(提供|連絡)/
const SENSITIVE_FIELD = /card|cvv|cvc|security.?code|有効期限|カード番号|口座|bank|account.?number|暗証|pin\b|マイナンバー|my.?number|個人番号|password|パスワード/i
async function checkRisk(p, frame, text) {
  const url = frame.url()
  if (!url.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url)) return '暗号化されていないページ' // localhost はテスト用
  if (SCAM_TEXT.test(text)) return '金銭要求・詐欺的な文言'
  const formText = await frame.evaluate(() => document.body?.innerText || '').catch(() => '')
  if (LEADGEN.test(`${text}\n${formText}`)) return '個人情報が協賛企業に提供され営業連絡が来るタイプ'
  const sens = await frame
    .evaluate((src) => {
      const re = new RegExp(src, 'i')
      return Array.from(document.querySelectorAll('input, select, textarea')).some((e) =>
        re.test(`${e.name} ${e.id} ${e.placeholder || ''} ${e.getAttribute('autocomplete') || ''} ${(e.labels && e.labels[0]?.innerText) || ''}`),
      )
    }, SENSITIVE_FIELD.source)
    .catch(() => false)
  if (sens) return 'カード・口座・パスワード等の入力欄'
  // 送信先が別ドメインでかつ http の場合も危険
  const insecurePost = await frame.evaluate(() => Array.from(document.forms).some((f) => typeof f.action === 'string' && f.action.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(f.action))).catch(() => false)
  if (insecurePost) return '暗号化されない送信先'
  return ''
}

async function applyOne(it, reapply = false) {
  const trace = []
  let hasEmail = false
  const page = await ctx.newPage()
  page.on('dialog', (d) => d.accept().catch(() => {}))
  try {
    const ans = ANSWERS[it.id]
    if (ans?.skip) return { status: 'skip', reason: ans.skip }
    await page.goto(ans?.url || it.entryUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
    const landing = await pageText(page) // クイズの答え探し用（キャンペーン本文）
    // 回答メモで応募フォームのURLを直接指定した懸賞は、入力欄が1つ（クイズだけのページ等）でもフォームとみなす
    const found = await findForm(page, ans?.url ? 1 : 2)
    if (found.sns) return { status: 'skip', reason: 'SNS応募' }
    if (!found.frame) {
      // 改善用の手がかり（ボタン/リンクの文言とURLのパスだけ。個人情報は含まない）
      const hints = await found.page
        .evaluate(() =>
          Array.from(document.querySelectorAll('a[href], button'))
            .map((e) => ({ t: (e.textContent || Array.from(e.querySelectorAll('img')).map((i) => i.alt).join(' ')).replace(/\s+/g, ' ').trim().slice(0, 24), h: e.href ? new URL(e.href).pathname.slice(0, 40) : 'button' }))
            .filter((x) => /応募|キャンペーン|参加|アンケート|フォーム|entry|form|apply|こちら/i.test(x.t + x.h))
            .slice(0, 8),
        )
        .catch(() => [])
      console.log('   hints', JSON.stringify(hints))
      return { status: 'skip', reason: 'フォームが見つからない' }
    }
    let { page: p, frame } = found
    // 問い合わせフォーム・検索フォーム等に誤って送信しない
    const where = `${frame.url()} ${await p.title().catch(() => '')}`
    if (/お?問い?合わ?せ|contact|inquiry|toiawase|support|ログイン|login|会員登録|signup|register/i.test(where))
      return { status: 'skip', reason: '応募フォームではない（問い合わせ/会員登録等）' }
    const text = await pageText(p)
    if (NO_AUTO.test(text)) return { status: 'skip', reason: '規約で自動応募禁止' }
    if (/試乗(予約|いただ|された|して)|来店(予約|いただ|された)|ご来場いただいた方/.test(`${landing}\n${text}`))
      return { status: 'skip', reason: '試乗・来店などが条件' }
    // 怪しい懸賞・危険なフォームには個人情報を入れない
    const risk = await checkRisk(p, frame, `${landing}\n${text}`)
    if (risk) return { status: 'skip', reason: `安全のため応募せず(${risk})` }
    if (reapply && NO_DUP.test(`${landing}\n${text}`)) return { status: 'keep', reason: '規約で重複応募禁止のため再応募せず' }

    if (process.env.KENSHO_DUMP) {
      // 調査用：フォームの項目（名前・種類・ラベル・選択肢）と本文を出力（値は出さない）
      const fields = await frame.evaluate(() =>
        Array.from(document.querySelectorAll('input, select, textarea'))
          .filter((e) => !['hidden', 'submit', 'button', 'image'].includes(e.type) && (e.offsetWidth || e.offsetHeight))
          .map((e) => {
            const box = e.closest('tr, dl, li, fieldset, p, .form-group, div')
            return {
              n: e.name || e.id,
              t: e.tagName === 'SELECT' ? 'select' : e.type,
              req: e.required || e.getAttribute('aria-required') === 'true',
              v: e.type === 'radio' || e.type === 'checkbox' ? e.value : undefined,
              lab: ((e.labels && e.labels[0]?.innerText) || box?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 90),
              opts: e.tagName === 'SELECT' ? Array.from(e.options).map((o) => `${o.value}=${o.text.trim()}`).slice(0, 12) : undefined,
            }
          }),
      )
      console.log('   url', frame.url())
      console.log('   fields', JSON.stringify(fields, null, 0))
      console.log('   text', `${landing}\n${text}`.replace(/\s+/g, ' ').slice(0, 2500))
    }
    let quizNote = ''
    for (let round = 0; round < 8; round++) {
      // 回答メモは毎ページ入れる（複数ページのフォームでは、2ページ目以降にも回答メモの欄がある）
      if (ans?.set) {
        const set = Object.fromEntries(Object.entries(ans.set).map(([k, v]) => [k, typeof v === 'string' ? fillPH(v) : v]))
        const n = await applyAnswers(frame, set)
        // 回答に応じて出し入れされる欄（「はい」のときだけ出る質問など）が反映されるのを待つ
        await frame.waitForTimeout(800).catch(() => {})
        if (round === 0) quizNote += `・回答メモ${n}項目`
      }
      if (round === 0 && !ans?.quizDone) {
        const qz = await solveQuiz(frame, `${landing}\n${text}`)
        if (qz.asked) {
          quizNote += `・クイズ${qz.answered}/${qz.asked}(${qz.via})`
          if (qz.answered < qz.asked) return { status: 'skip', reason: `クイズに答えられない(${qz.answered}/${qz.asked})` }
        }
      }
      const r = await frame.evaluate(`(${filler})(${JSON.stringify(profile)})`)
      await retype(frame)
      // setAfter: ほかの欄をすべて入れたあとでないと押せない確認用チェック等
      if (ans?.setAfter) {
        await applyAnswers(frame, ans.setAfter)
        r.missing = r.missing.filter((m) => !Object.keys(ans.setAfter).some((n) => m.startsWith(n)))
      }
      if (r.login) return { status: 'skip', reason: 'ログインが必要' }
      if (r.captcha) return { status: 'skip', reason: '画像認証あり' }
      if (round === 0 && r.filled === 0 && !(ans?.set && /回答メモ[1-9]/.test(quizNote))) return { status: 'skip', reason: '入力欄が個人情報フォームでない' }
      if (round === 0) {
        const info = await frame.evaluate((src) => {
          const re = new RegExp(src)
          const vis = (e) => !!(e.offsetWidth || e.offsetHeight)
          const lab = (e) => `${e.name} ${e.id} ${e.placeholder || ''} ${(e.labels && e.labels[0]?.innerText) || ''} ${(e.closest('tr, dl, li, .form-group, label')?.innerText || e.parentElement?.innerText || '').slice(0, 40)}`
          const fields = Array.from(document.querySelectorAll('input[type=text], input:not([type]), input[type=date], input[type=number], textarea')).filter(vis)
          return {
            email: !!document.querySelector('input[type=email], input[name*=mail i], input[id*=mail i]'),
            blank: fields.filter((e) => !e.value && re.test(lab(e))).map((e) => (e.name || e.id).slice(0, 20)),
          }
        }, UNFILLABLE.source)
        hasEmail = info.email
        // allowBlank: 任意の会員番号欄など、空欄のままでよいと Claude が確認した懸賞
        if (info.blank.length && !ans?.allowBlank) return { status: 'skip', reason: `答えられない項目あり(${info.blank.slice(0, 3).join(',')})` }
      }
      // ignoreMissing: 条件付きで隠れる欄など、Claude が確認して空欄でよいと分かっている欄
      if (ans?.ignoreMissing) r.missing = r.missing.filter((m) => !ans.ignoreMissing.some((n) => m.startsWith(n)))
      if (r.missing.length) return { status: 'skip', reason: `必須項目が埋められない(${r.missing.slice(0, 3).join(',')})` }
      if (CONFIRM_ONLY) {
        const fn = () => Array.from(document.querySelectorAll('input, select, textarea')).filter((e) => e.name && !['hidden', 'submit', 'button', 'image'].includes(e.type)).map((e) => e.name)
        const namesB = new Set(await frame.evaluate(fn).catch(() => []))
        const nb = await frame.evaluate(([okSrc, nextSrc]) => {
          const ok = new RegExp(okSrc), next = new RegExp(nextSrc, 'i')
          const txt = (b) => (b.value || b.textContent || b.alt || '').replace(/\s+/g, '')
          // 文字の入力欄がないページ（クイズだけのページ等）は個人情報を送りようがないので「応募する」も押してよい
          const noText = !document.querySelector('input[type=text], input[type=email], input[type=tel], input:not([type]), textarea')
          const b = Array.from(document.querySelectorAll('form button, form input[type=submit], form input[type=button], form input[type=image], form a[href^="javascript:" i]')).find((b) => (b.offsetWidth || b.offsetHeight) && (next.test(txt(b)) || noText) && !/戻る|修正|キャンセル/.test(txt(b)) && (noText || !ok.test(txt(b))) && txt(b).length < 20)
          if (!b) return null
          b.click(); return txt(b)
        }, [SUBMIT_BTN.source, /確認|次へ|進む|すすむ|挑戦する/.source]).catch(() => null)
        if (!nb) return { status: 'dry-ok', reason: `確認ボタンなし（最終送信の可能性があるため押さない）${round ? `・${round}ページ進んだ` : ''}` }
        await p.waitForLoadState('load').catch(() => {}); await p.waitForTimeout(2500)
        // 次の設問ページ（新しい入力欄がある）なら、そのページも入力して進む（最終送信はしない）
        {
          const nx = await bestFrame(p)
          const namesA = nx.frame ? await nx.frame.evaluate(fn).catch(() => []) : []
          if (namesA.some((n) => !namesB.has(n))) {
            frame = nx.frame
            continue
          }
        }
        // エラー表示の要素と、その欄の見出し（どの欄で止まったかを知るため）
        const errFields = await Promise.all(p.frames().map((f) => f.evaluate(() => Array.from(document.querySelectorAll('[class*=err], [class*=Err], .alert, .invalid-feedback')).filter((e) => (e.innerText || '').trim()).map((e) => { const row = e.closest('tr, dl, li, fieldset, .form-group, div'); const head = (row?.querySelector('th, dt, label, .title, .label')?.innerText || '').replace(/\s+/g, ' ').slice(0, 30); const nm = row?.querySelector('input, select, textarea')?.name || ''; return `${nm}:${head}:${e.innerText.replace(/\s+/g, ' ').slice(0, 30)}` })).catch(() => []))).then((a) => a.flat().slice(0, 10))
        if (errFields.length) console.log('   errFields', JSON.stringify(errFields))
        const t = (await pageText(p)).replace(/\s+/g, ' ')
        const errs = t.match(/.{0,40}(必須|入力してください|未入力|誤り|エラー|正しく|一致しません|選択してください).{0,40}/g) || []
        return { status: 'dry-ok', reason: `確認[${nb}]→ ${mask(errs.slice(0, 8).join(' / ')).slice(0, 600) || 'エラー表示なし'}` }
      }
      if (!SUBMIT) return { status: 'dry-ok', reason: `入力${r.filled}・アンケート${r.survey}・同意${r.consent}${quizNote}` }

      const before = p.url()
      const beforeText = await pageText(p)
      const namesBefore = new Set(await frame.evaluate(() => Array.from(document.querySelectorAll('input, select, textarea')).filter((e) => e.name && !['hidden', 'submit', 'button', 'image'].includes(e.type)).map((e) => e.name)).catch(() => []))
      let btn = await clickSubmit(frame)
      // フレームで組まれた確認画面などは、入力欄のないフレームにボタンがあるので全フレームを探す
      if (!btn) for (const f of p.frames()) if (f !== frame && (btn = await clickSubmit(f).catch(() => null))) { frame = f; break }
      if (!btn) {
        // 改善用の手がかり（ボタンの文言・種類とページのパスだけ。個人情報は含まない）
        const bh = await frame
          .evaluate(() => Array.from(document.querySelectorAll('button, input[type=submit], input[type=image], input[type=button], a[role=button], [role=button]')).map((b) => `${b.tagName}:${b.type || ''}:${(b.value || b.textContent || b.alt || '').replace(/\s+/g, '').slice(0, 15)}:${b.offsetWidth}x${b.offsetHeight}:${b.disabled ? 'dis' : ''}`).slice(0, 10))
          .catch((e) => [String(e).slice(0, 60)])
        console.log('   buttons', new URL(frame.url()).pathname, JSON.stringify(bh))
        // 2回目以降（＝1回は送信済み）なら、二重送信を防ぐため「送信済み・完了未確認」として記録し再挑戦しない
        if (round > 0) return { status: 'unknown', reason: '送信後の画面で完了を確認できず', trace }
        return { status: 'fail', reason: '送信ボタンが見つからない' }
      }
      await p.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {})
      await p.waitForTimeout(1500)
      const after = await pageText(p)
      // 送信後に新しく現れた文言だけで完了を判定（ページに元々ある「応募完了」等の宣伝文に反応しない）
      const seen = new Set(beforeText.split('\n').map((l) => l.trim()))
      const fresh = after.split('\n').map((l) => l.trim()).filter((l) => l && !seen.has(l)).join('\n')
      trace.push(`${round}:${btn}→${new URL(p.url()).pathname.slice(0, 40)} ${mask(fresh).replace(/\s+/g, ' ').slice(0, 120)}`)
      // 確認画面（「内容をご確認ください」「お間違いがなければ〜確定」）は、未入力の任意項目が「未入力」と表示されていてもエラーではない
      const confirmUrl = /confirm|kakunin|check\b|preview/i.test(new URL(p.url()).pathname)
      const notYet = /まだ.{0,10}送信されて(い|お)?(ません|りません)|送信は(まだ)?完了していません|まだ応募は完了していません/.test(fresh)
      const isConfirm = confirmUrl || notYet || /お間違いがなければ|内容をご?確認(の上|いただき|ください)|確認画面|以下の内容で|この内容で(よろしければ|送信|応募)|(応募|送信)を確定/.test(fresh.slice(0, 1500))
      // 完了ページ（thanks/complete 等への遷移＋お礼の文言）は、「メールで確認」等の文言があっても完了とみなす
      const doneUrl = /thank|complete|finish|done|kanryo|end\.(php|html)/i.test(new URL(p.url()).pathname) && p.url() !== before
      // 確認画面のURL（/confirm 等）では「ご入力ありがとうございます」等があっても完了扱いしない
      if (!notYet && (doneUrl || (DONE.test(fresh) && !confirmUrl)) && !/(入力してください|入力されていません|正しく入力|不備|エラーが発生)/.test(fresh.slice(0, 800))) {
        return { status: 'applied', reason: (/メール.{0,10}(確認|認証|届|送信)/.test(fresh) ? '確認メールあり' : '') + quizNote + (hasEmail ? '' : '・メール欄なし'), trace }
      }
      // 複数ページのフォーム（クイズ→設問→個人情報 等）：前と違う入力欄が並ぶ新しいページに進んだら、エラーではなく次のページとして続ける
      if (!isConfirm && !doneUrl) {
        const nx = await bestFrame(p)
        const namesAfter = nx.frame ? await nx.frame.evaluate(() => Array.from(document.querySelectorAll('input, select, textarea')).filter((e) => e.name && !['hidden', 'submit', 'button', 'image'].includes(e.type)).map((e) => e.name)).catch(() => []) : []
        const fresh2 = namesAfter.filter((n) => !namesBefore.has(n))
        // 入力エラーで戻されたページは同じ入力欄が並ぶので、新しい入力欄が出たら次のページと判断する（見出しの「入力してください」等はエラーではない）
        if (fresh2.length) {
          frame = nx.frame
          continue
        }
      }
      if (!isConfirm && /(必須|入力してください|正しく入力|エラー|不正|不備|入力されていません|選択されていません|未入力|未選択|選択してください|入力しないでください|チェックを入れ)/.test(fresh.slice(0, 1500))) return { status: 'fail', reason: '送信時に入力エラー', trace }
      if (DONE.test(fresh) && !confirmUrl && !notYet) {
        return { status: 'applied', reason: (/メール.{0,10}(確認|認証|届|送信)/.test(fresh) ? '確認メールあり' : '') + quizNote + (hasEmail ? '' : '・メール欄なし'), trace }
      }
      // 画面が変わらなければ二重送信しないよう、ここで止める
      if (p.url() === before && !fresh.trim()) break
      // 確認画面など：次のフレームを探してもう一度
      const nf = await bestFrame(p)
      frame = nf.frame || p.mainFrame()
    }
    return { status: 'unknown', reason: '完了画面を確認できず', trace }
  } catch (e) {
    return { status: 'fail', reason: String(e.message || e).split('\n')[0].slice(0, 80) }
  } finally {
    await page.context().pages().forEach((pg) => pg !== page && pg.close().catch(() => {}))
    await page.close().catch(() => {})
  }
}

const tally = {}
for (const it of targets) {
  const prev = applied[it.id]
  const reapply = !!prev && needsReapply(prev)
  const res = await applyOne(it, reapply)
  const host = (() => {
    try {
      return new URL(it.entryUrl).host
    } catch {
      return '?'
    }
  })()
  console.log(`[${res.status}]${reapply ? '(再応募)' : ''} ${it.id} ${host} ${res.reason}`)
  if (reapply) {
    // 再応募は1回だけ。送信できなかった/しなかった場合も前回の記録は残す
    const tags = [...(prev.reapplied || []), REAPPLY.tag]
    if (['applied', 'unknown'].includes(res.status)) {
      applied[it.id] = { ...prev, ...res, at: new Date().toISOString(), v: BOT_VERSION, reapplied: tags }
    } else {
      applied[it.id] = { ...prev, reapplied: tags, reapplyNote: res.reason }
    }
    tally[res.status] = (tally[res.status] || 0) + 1
    continue
  }
  tally[res.status] = (tally[res.status] || 0) + 1
  // 試運転の結果は記録しない（本番で改めて応募する）。失敗は次回再挑戦せず記録。
  if (res.status !== 'dry-ok')
    applied[it.id] = {
      ...res,
      host,
      at: new Date().toISOString(),
      v: BOT_VERSION,
      ans: ANSWERS[it.id]?.v,
      tries: (applied[it.id]?.tries || 0) + 1,
      // 手動訂正を反映済みの印を引き継ぐ（なくすと次の実行で訂正が再適用され、新しい結果が上書きされる）
      overridden: applied[it.id]?.overridden,
      // 履歴表示用（締切後に一覧から消えても残るように）
      title: it.title,
      prize: it.prizeShort || (it.prize || '').slice(0, 60),
      url: it.url,
      entryUrl: it.entryUrl,
      deadline: it.deadline,
      image: it.image || null,
    }
}
await browser.close()
fs.writeFileSync(APPLIED, JSON.stringify(applied, null, 1) + '\n')
console.log('summary', JSON.stringify(tally))
