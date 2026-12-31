// 은행 거래 ↔ 가계부 거래 대조(리콘사일). 한 계좌의 은행 거래와 장부 거래를 1:1 로 짝짓고, 남는 것으로 원인을 찾습니다.
//   missing 은행에만 있음 → 가져오기 · extra 가계부에만 있음(중복 등) → 지우기 · amount 금액이 다름 → 고치기 · 남는 차이 → 기초잔액
// 계산만 합니다. 저장은 사용자가 고른 것만, 되돌리기용 이전 값과 함께 (화면: wealth.js 은행 탭).
import * as L from './ledger.js';
import * as I from './importer.js';
import { CONFIG, KEYS } from './config.js';
import { balanceHasPending } from './pending.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dn = (iso) => Math.round(Date.parse(String(iso).slice(0, 10) + 'T00:00:00Z') / 864e5);
const iso = (n) => new Date(n * 864e5).toISOString().slice(0, 10);
const cents = (n) => Math.round(L.num(n) * 100);
const r2 = (n) => Math.round(n * 100) / 100;
const live = (it) => it.ps.filter((p) => !L.truthy(p.deleted));

/** 은행에서 읽어 와야 할 기간: 기초잔액 다음 날(없으면 첫 거래)부터 오늘까지, 최대 2년 */
export function period(items, acct, today) {
  const mine = items.filter((it) => it.ps.some((p) => String(p.account_id) === String(acct)));
  const op = mine.filter((it) => it.desc.kind === 'OPENING').map((it) => it.txn.date).sort()[0];
  const first = mine.filter((it) => it.desc.kind !== 'OPENING').map((it) => it.txn.date).sort()[0];
  let start = op ? iso(dn(op) + 1) : first || iso(dn(today) - 365);
  if (dn(today) - dn(start) > 730) start = iso(dn(today) - 730);
  return { start: start > today ? today : start, end: today };
}

// 중복일 때 남길 쪽: 영수증 · 나눈 거래 · 이체(상대 계좌까지 적힌 것) · 메모가 있는 것이 더 자세함
const richness = (it) => (it.txn.receipt_id ? 4 : 0) + (it.desc.split ? 2 : 0) + (it.desc.kind === 'TRANSFER' || it.desc.kind === 'PASSTHROUGH' ? 1.5 : 0) + (it.txn.memo ? 0.5 : 0) + (String(it.desc.categoryId) === '9999' ? -1 : 0);

/**
 * bank = { lines(서버가 준 줄), balance, start } · ctx = { acct, flip, items, accMap, data, today, skips }
 * → { start, missing, extra, amount, links, matched, ledger, bank, … }
 */
export function reconcile(bank, ctx) {
  const acct = String(ctx.acct), A = ctx.accMap.get(acct), s = A.type === 'LIABILITY' ? 1 : -1;
  const parsed = I.linesFromBank(bank.lines, { flip: ctx.flip });
  const rows = I.buildPreview(parsed.lines, { accountId: acct, accMap: ctx.accMap, accounts: ctx.data.accounts, rules: ctx.data.rules, items: ctx.items, stmtLines: ctx.data.stmtLines, bank: true, ignored: ctx.skips });
  const B = rows.map((r) => ({ r, ln: r.line, c: cents(r.line.amount), d: dn(r.line.date), e: null }));
  // 은행이 준 가장 이른 거래보다 앞은 비교할 수 없음
  const minBank = B.reduce((m, b) => (b.ln.date < m ? b.ln.date : m), '9999');
  const start = B.length && minBank > bank.start ? minBank : bank.start;

  const slByTxn = new Map(), slOfBank = new Map(), txnById = new Map(ctx.data.txns.map((t) => [String(t.txn_id), t]));
  (ctx.data.stmtLines || []).filter((x) => !L.truthy(x.deleted) && String(x.account_id) === acct).forEach((x) => {
    if (x.matched_txn_id) slByTxn.set(String(x.matched_txn_id), x);
    [x.bank_txn_id, x.bank_prev_id].filter(Boolean).forEach((id) => slOfBank.set(String(id), x));
  });
  const E = [];
  ctx.items.forEach((it) => {
    if (it.desc.kind === 'OPENING' || String(it.txn.date) > ctx.today) return;
    const v = live(it).filter((p) => String(p.account_id) === acct).reduce((x, p) => x + L.num(p.amount_cad), 0);
    if (Math.abs(v) < 0.005) return;
    const sl = slByTxn.get(String(it.txn.txn_id));
    const when = sl && DAY.test(String(sl.date)) ? sl.date : it.txn.date;
    E.push({ it, c: Math.round(-v * 100), d: dn(when), sl, b: null, name: (sl && sl.description_raw) || it.txn.merchant_raw || it.txn.merchant || it.txn.memo || '' });
  });
  const eById = new Map(E.map((e) => [String(e.it.txn.txn_id), e]));
  const pair = (b, e) => { b.e = e; e.b = b; };

  // 1) 이미 이어져 있는 것 (은행 거래 번호)
  B.forEach((b) => {
    const sl = slOfBank.get(b.ln.bankId) || b.ln.settles;
    const e = sl && eById.get(String(sl.matched_txn_id));
    if (e && !e.b) pair(b, e);
  });
  // 2) 금액이 같고 날짜가 가까운 것. 같은 금액이 여러 개면 가까운 날짜 · 비슷한 이름 · 더 자세한 쪽 먼저
  const link = (win) => {
    const byC = new Map();
    E.forEach((e) => { if (!e.b) { if (!byC.has(e.c)) byC.set(e.c, []); byC.get(e.c).push(e); } });
    const c = [];
    B.forEach((b) => { if (!b.e) (byC.get(b.c) || []).forEach((e) => { const gap = Math.abs(b.d - e.d); if (gap <= win) c.push({ b, e, k: gap - 2 * I.nameSim(b.ln.description, e.name) - 0.4 * richness(e.it) }); }); });
    c.sort((x, y) => x.k - y.k).forEach((x) => { if (!x.b.e && !x.e.b) pair(x.b, x.e); });
  };
  link(3); link(7); link(14);
  // 두 번 들어간 것이면 더 자세한 쪽(영수증 · 이체)을 짝으로 남김
  E.filter((e) => !e.b).sort((x, y) => richness(y.it) - richness(x.it)).forEach((e) => {
    const o = E.filter((q) => q.b && q.c === e.c && Math.abs(q.d - e.d) <= 7 && richness(q.it) < richness(e.it)).sort((x, y) => richness(x.it) - richness(y.it) || Math.abs(x.d - e.d) - Math.abs(y.d - e.d))[0];
    if (o) { const b = o.b; o.b = null; pair(b, e); }
  });
  // 3) 이름과 날짜는 맞는데 금액이 다른 것
  const am = [];
  B.forEach((b) => { if (!b.e) E.forEach((e) => {
    if (e.b || e.c * b.c <= 0 || Math.abs(b.d - e.d) > 5) return;
    const q = Math.abs(b.c / e.c), n = I.nameSim(b.ln.description, e.name);
    if (n >= 0.6 && q >= 0.5 && q <= 2) am.push({ b, e, k: Math.abs(b.d - e.d) - 3 * n + Math.abs(Math.log(q)) });
  }); });
  const amount = [];
  am.sort((x, y) => x.k - y.k).forEach((x) => { if (!x.b.e && !x.e.b) pair(x.b, x.e); });
  B.forEach((b) => {
    if (!b.e || b.c === b.e.c) return;
    const ps = live(b.e.it), t = b.e.it.txn;
    const editable = ps.length === 2 && b.c * b.e.c > 0 && !t.receipt_id && String(t.currency || 'CAD') === 'CAD' && !b.ln.pending;
    if (b.ln.pending) return;                                            // 확정 전 금액은 아직 바뀔 수 있음
    amount.push({ kind: 'amount', id: 'a' + t.txn_id, item: b.e.it, b, from: b.e.c / 100, to: b.c / 100, editable, on: editable, effect: r2(s * (b.c - b.e.c) / 100) });
  });

  // 은행에만 있는 것
  const others = ctx.items.filter((it) => it.desc.kind !== 'OPENING' && !it.ps.some((p) => String(p.account_id) === acct));
  const byAmt = new Map();
  others.forEach((it) => live(it).forEach((p) => { const a = ctx.accMap.get(String(p.account_id)); if (L.isMoneyAccount(a)) { const k = Math.round(-L.num(p.amount_cad) * 100); if (!byAmt.has(k)) byAmt.set(k, []); byAmt.get(k).push({ it, a }); } }));
  const missing = B.filter((b) => !b.e && b.ln.date >= start).map((b) => {
    const sl = slOfBank.get(b.ln.bankId), was = sl && txnById.get(String(sl.matched_txn_id));
    const near = (byAmt.get(b.c) || []).find((x) => Math.abs(dn(x.it.txn.date) - b.d) <= 2 && I.nameSim(b.ln.description, x.it.txn.merchant || '') >= 0.6);
    const why = b.ln.ignored ? 'ignored' : was && L.truthy(was.deleted) ? 'deleted' : near ? 'elsewhere' : '';
    return { kind: 'missing', id: 'm' + b.ln.bankId, b, why, near: near ? near.a : null, sl, on: !why, effect: r2(s * b.c / 100) };
  });

  // 가계부에만 있는 것
  const twinOf = (e) => E.filter((o) => o !== e && o.b && o.c === e.c && Math.abs(o.d - e.d) <= 7).sort((x, y) => (I.nameSim(y.name, e.name) - I.nameSim(x.name, e.name)) || Math.abs(x.d - e.d) - Math.abs(y.d - e.d))[0] || null;
  // 비교 기간의 첫 며칠은 은행 쪽 짝이 기간 밖일 수 있어, 두 번 들어간 것이 분명할 때만
  const extra = E.filter((e) => !e.b && (e.d >= dn(start) + 3 || (e.d >= dn(start) - 3 && twinOf(e)))).map((e) => {
    const fresh = dn(ctx.today) - e.d < 5;                               // 최근 것은 은행에 아직 안 떴을 수 있음
    const twin = twinOf(e);
    const money = (it) => live(it).map((p) => String(p.account_id)).filter((id) => id !== acct && L.isMoneyAccount(ctx.accMap.get(id)));
    const cross = money(e.it);                                           // 지우면 잔액이 같이 바뀌는 다른 계좌
    const sameCross = !cross.length || (twin && cross.every((id) => money(twin.it).indexOf(id) >= 0));
    const safe = !!twin && !e.it.txn.receipt_id && !e.it.desc.split && sameCross;
    return { kind: 'extra', id: 'x' + e.it.txn.txn_id, item: e.it, sl: e.sl || null, twin: twin ? twin.it : null, twinSl: twin ? twin.sl || null : null, cross: cross.map((id) => ctx.accMap.get(id)), recent: fresh && !twin, on: safe && !fresh, effect: r2(-s * e.c / 100) };
  });

  // 짝은 맞지만 은행 번호가 아직 안 이어진 것 (고칠 때 같이 이어 두면 "새 거래"로 또 뜨지 않음)
  const links = B.filter((b) => b.e && !b.ln.settles && !slOfBank.has(b.ln.bankId)).map((b) => ({ b, item: b.e.it, sl: b.e.sl || null }));

  const ledger = r2(E.reduce((x, e) => x + s * e.c / 100, 0) + ctx.items.filter((it) => it.desc.kind === 'OPENING' && String(it.txn.date) <= ctx.today).reduce((x, it) => x + live(it).filter((p) => String(p.account_id) === acct).reduce((y, p) => y - s * L.num(p.amount_cad), 0), 0));
  const bal = bank.balance && typeof bank.balance.current === 'number' && bank.balance.currency === 'CAD' ? bank.balance.current : null;
  const pendSum = B.filter((b) => b.ln.pending).reduce((x, b) => x + b.c / 100, 0);
  return { acct, type: A.type, start, end: ctx.today, matched: B.filter((b) => b.e).length, bankN: B.length, missing, extra, amount, links, ledger, bank: bal, pendAll: balanceHasPending(bank.balance, pendSum, A.type), B, skippedN: parsed.skipped.length };
}

/** 지금 고른 것을 고치면 어떻게 되는지: { after, target, rest, n } (rest = 그래도 남는 차이) */
export function outcome(rec) {
  const s = rec.type === 'LIABILITY' ? 1 : -1;
  const on = rec.missing.concat(rec.extra, rec.amount).filter((x) => x.on);
  const after = r2(rec.ledger + on.reduce((x, y) => x + y.effect, 0));
  if (rec.bank === null) return { after, target: null, rest: 0, n: on.length };
  // 고친 뒤 가계부에 들어 있을 펜딩. 은행 잔액에는 보통 아직 안 들어 있음
  const pend = rec.B.filter((b) => b.ln.pending && (b.e || rec.missing.some((m) => m.b === b && m.on))).reduce((x, b) => x + s * b.c / 100, 0);
  const a = r2(rec.bank + pend), b = r2(rec.bank);
  const target = rec.pendAll || (Math.abs(b - after) < 0.005 && Math.abs(a - after) >= 0.005) ? b : a;
  return { after, target, rest: r2(target - after), n: on.length };
}

/** 고른 것 → 저장할 행. opening = true 면 남는 차이를 기초잔액에 반영 */
export function fix(rec, ctx, opts) {
  const now = opts.now, puts = { Postings: [], Transactions: [], StatementLines: [] };
  const push = (p) => Object.keys(puts).forEach((k) => puts[k].push(...((p && p[k]) || [])));
  const byId = new Map((ctx.data.accounts || []).map((a) => [String(a.account_id), a]));
  const buildCtx = { accountId: rec.acct, accMap: ctx.accMap || byId, rules: ctx.data.rules, profile: null, now };
  // 빠진 거래 가져오기
  const add = rec.missing.filter((m) => m.on);
  if (add.length) {
    push(I.buildRecords(add.map((m) => Object.assign({}, m.b.r, { action: 'NEW', touched: false })), buildCtx).puts);
    add.forEach((m) => { if (m.sl) puts.StatementLines.push(Object.assign({}, m.sl, { deleted: true, updated_at: now })); });   // 전에 지운 거래의 흔적
  }
  // 금액 고치기
  const settle = (b, item, sl) => Object.assign({}, sl || {}, { date: b.ln.date, amount: b.ln.amount, bank_txn_id: b.ln.bankId, bank_pending: b.ln.pending ? 'Y' : '', updated_at: now });
  rec.amount.filter((x) => x.on && x.editable).forEach((x) => {
    const abs = Math.abs(x.to), t = x.item.txn, sg = L.num(t.total_cad) < 0 ? -1 : 1;
    puts.Transactions.push(Object.assign({}, t, { total_orig: sg * abs, subtotal_orig: sg * abs, total_cad: sg * abs, updated_at: now }));
    live(x.item).forEach((p) => { const v = (L.num(p.amount_cad) < 0 ? -1 : 1) * abs; puts.Postings.push(Object.assign({}, p, { amount_cad: v, amount_orig: v, updated_at: now })); });
    const sl = x.b.e.sl;
    if (sl) puts.StatementLines.push(settle(x.b, x.item, sl));
  });
  // 중복 지우기. 명세서와의 연결은 남기는 거래로 옮김
  const gone = new Set();
  rec.extra.filter((x) => x.on).forEach((x) => {
    gone.add(String(x.item.txn.txn_id));
    puts.Transactions.push(Object.assign({}, x.item.txn, { deleted: true, updated_at: now }));
    live(x.item).forEach((p) => puts.Postings.push(Object.assign({}, p, { deleted: true, updated_at: now })));
    if (x.sl && x.twin && !x.twinSl) {
      puts.StatementLines.push(Object.assign({}, x.sl, { matched_txn_id: String(x.twin.txn.txn_id), updated_at: now }));
      if (!puts.Transactions.some((t) => t.txn_id === x.twin.txn.txn_id)) puts.Transactions.push(Object.assign({}, x.twin.txn, { statement_line_id: x.twin.txn.statement_line_id || x.sl.stmt_line_id, updated_at: now }));
    }
  });
  // 짝이 맞는 것에 은행 번호 이어 두기 (금액은 그대로)
  const done = new Set(puts.StatementLines.map((x) => String(x.stmt_line_id)));
  const newLinks = [];
  rec.links.forEach((k) => {
    const am = rec.amount.find((x) => x.item === k.item);
    if (gone.has(String(k.item.txn.txn_id)) || (am && (!am.on || !am.editable))) return;
    if (k.sl) { if (!done.has(String(k.sl.stmt_line_id))) { done.add(String(k.sl.stmt_line_id)); puts.StatementLines.push(Object.assign({}, k.sl, { bank_txn_id: k.b.ln.bankId, updated_at: now }, k.b.ln.pending ? { bank_pending: 'Y' } : {})); } }
    else if (!k.b.ln.dup && !k.b.ln.ignored) newLinks.push(k);
  });
  newLinks.forEach((k) => {
    const old = puts.Transactions.findIndex((t) => t.txn_id === k.item.txn.txn_id);
    const p = I.buildRecords([Object.assign({}, k.b.r, { action: 'MATCH', match: { item: old >= 0 ? Object.assign({}, k.item, { txn: puts.Transactions[old] }) : k.item, score: 1 } })], buildCtx).puts;
    if (old >= 0) { puts.Transactions[old] = p.Transactions[0]; puts.StatementLines.push(...p.StatementLines); } else push(p);
  });
  // 남는 차이는 비교 기간보다 앞선 것이므로 기초잔액에
  if (opts.opening) {
    const rest = outcome(rec).rest;
    if (Math.abs(rest) >= 0.005) {
      const o = ctx.items.find((it) => it.desc.kind === 'OPENING' && it.ps.some((p) => String(p.account_id) === rec.acct));
      const s = rec.type === 'LIABILITY' ? 1 : -1;
      const cur = o ? live(o).filter((p) => String(p.account_id) === rec.acct).reduce((x, p) => x - s * L.num(p.amount_cad), 0) : 0;
      const next = r2(cur + rest);
      if (Math.abs(next) < 0.005) {
        if (o) { puts.Transactions.push(Object.assign({}, o.txn, { deleted: true, updated_at: now })); live(o).forEach((p) => puts.Postings.push(Object.assign({}, p, { deleted: true, updated_at: now }))); }
      } else {
        const first = ctx.items.filter((it) => it.ps.some((p) => String(p.account_id) === rec.acct)).map((it) => it.txn.date).concat(rec.start).sort()[0];
        const f = L.newForm({ kind: 'OPENING', date: o ? o.txn.date : iso(dn(first) - 1), amountText: String(next), accountId: rec.acct, memo: o ? o.txn.memo || '' : 'Set from the bank balance (은행 잔액에 맞춤)', owner: o ? o.txn.owner : 'Joint' });
        const r = L.makeRecords(f, { accMap: ctx.accMap, existing: o || null, now });
        if (r.error) throw new Error(r.error);
        puts.Transactions.push(r.txn); puts.Postings.push(...r.postings);
      }
    }
  }
  // 같은 행이 두 번 들어 있으면 마지막 것만
  Object.keys(puts).forEach((k) => { puts[k] = Array.from(new Map(puts[k].map((r) => [String(r[KEYS[k]]), r])).values()); });
  return puts;
}

export const openingOf = (items, acct, type) => {
  const o = items.find((it) => it.desc.kind === 'OPENING' && it.ps.some((p) => String(p.account_id) === String(acct)));
  return o ? r2(live(o).filter((p) => String(p.account_id) === String(acct)).reduce((x, p) => x + (type === 'LIABILITY' ? -1 : 1) * L.num(p.amount_cad), 0)) : 0;
};

// ───────── 되돌리기 ─────────
const TABLE = { Transactions: 'txns', Postings: 'postings', StatementLines: 'stmtLines' };
/** 저장하기 직전의 값. puts 와 같은 행들의 이전 모습 (새로 만든 행은 before = null) */
export function snapshot(puts, data, info) {
  const rows = [];
  Object.keys(puts).forEach((k) => {
    const key = KEYS[k], old = new Map((data[TABLE[k]] || []).map((r) => [String(r[key]), r]));
    puts[k].forEach((r) => rows.push({ sheet: k, id: String(r[key]), txn: String(r.txn_id || r.matched_txn_id || ''), before: old.get(String(r[key])) || null, stamp: r.updated_at, row: old.has(String(r[key])) ? null : r }));
  });
  return Object.assign({ rows }, info);
}
/** 되돌릴 행. 그 뒤에 사용자가 다시 고친 거래는 건드리지 않음 → { puts, skipped } */
export function undo(snap, data, now) {
  const puts = { Transactions: [], Postings: [], StatementLines: [] };
  const cur = {};
  Object.keys(TABLE).forEach((k) => { cur[k] = new Map((data[TABLE[k]] || []).map((r) => [String(r[KEYS[k]]), r])); });
  const touched = new Set();
  snap.rows.forEach((x) => { const c = cur[x.sheet].get(x.id); if (x.txn && x.sheet !== 'StatementLines' && c && String(c.updated_at) !== String(x.stamp)) touched.add(x.txn); });
  snap.rows.forEach((x) => {
    if (touched.has(x.txn)) return;
    const c = cur[x.sheet].get(x.id);
    if (x.before) puts[x.sheet].push(Object.assign({}, x.before, { updated_at: now }));
    else if (c) puts[x.sheet].push(Object.assign({}, c, { deleted: true, updated_at: now }));
  });
  return { puts, skipped: touched.size };
}
