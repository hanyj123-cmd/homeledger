// 은행 잔액 ↔ 가계부 잔액 비교, 카드·대출 결제일, 부채 설정(이율·한도) 채우기. 계산만 하고 저장·화면은 하지 않습니다.
import * as L from './ledger.js';
import * as M from './meta.js';
import { isNewRow } from './pending.js';

export const ACK_KEY = 'meta.bankack';   // { 장부 계좌 id: 알고 있다고 표시한 차이 }
const r2 = (n) => Math.round(n * 100) / 100;
export const dayBefore = (iso) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
const zero = (n) => Math.abs(n) < 0.005;

/** 오늘까지의 거래로 계산한 장부 잔액 (부채는 갚을 금액이 +) */
export function ledgerBalances(items, accMap, today) {
  const raw = new Map();
  items.forEach((it) => { if (String(it.txn.date) <= today) it.ps.forEach((p) => { const k = String(p.account_id); raw.set(k, (raw.get(k) || 0) + L.num(p.amount_cad)); }); });
  const out = new Map();
  raw.forEach((v, k) => { const a = accMap.get(k); out.set(k, r2(a && a.type === 'LIABILITY' ? -v : v)); });
  return out;
}

/**
 * 계좌마다 은행과 가계부를 비교합니다.
 * entries = [{ bankAccId, acct, name, balance: { current, currency }, waitingSum(확정 전, 나간 돈 +), rows: 미리보기 줄 }]
 * ctx = { items, accMap, overrides(평가로 덮어쓴 잔액), acks, today }
 * state: ok 맞음 · new 새 거래를 가져오면 맞음 · pending 은행 잔액에 확정 전 거래가 아직 안 들어 있음 · left 제외한 거래만큼 차이 · known 알고 있는 차이 · valued 평가액과 비교 · off 이유를 모름 · none 비교 못 함
 */
export function compare(entries, ctx) {
  const led = ledgerBalances(ctx.items, ctx.accMap, ctx.today);
  return entries.map((e) => {
    const a = ctx.accMap.get(String(e.acct));
    const out = { acct: String(e.acct), bankAccId: e.bankAccId, name: e.name, bank: null, ledger: null, diff: 0, rest: 0, newN: 0, newSum: 0, state: 'none', hint: null, maybeDup: false, pend: 0 };
    const b = e.balance;
    if (!a || !b || typeof b.current !== 'number' || (b.currency && b.currency !== 'CAD')) return out;
    const s = a.type === 'LIABILITY' ? 1 : -1;           // 나간 돈 1달러가 화면의 잔액을 얼마나 바꾸는지
    const valued = ctx.overrides && ctx.overrides.has(out.acct);
    out.bank = r2(b.current);
    out.ledger = r2(valued ? ctx.overrides.get(out.acct) : led.get(out.acct) || 0);
    out.diff = r2(out.bank - out.ledger);
    const rows = e.rows || [];
    const fresh = rows.filter(isNewRow);
    out.newN = fresh.length;
    out.newSum = r2(fresh.reduce((x, r) => x + (r.line.change ? s * r.line.change.delta : r.action === 'NEW' ? s * r.line.amount : 0), 0));
    const left = r2(rows.filter((r) => r.line.ignored).reduce((x, r) => x + s * r.line.amount, 0));
    const wait = r2(s * (Number(e.waitingSum) || 0));
    // 은행 잔액에 펜딩이 들어 있는지는 은행마다 다름. pend = 가계부에는 있고(또는 가져올 거고) 은행 잔액에는 아직 없을 수 있는 금액
    const pendLeft = r2(rows.filter((r) => r.line.ignored && r.line.pending).reduce((x, r) => x + s * r.line.amount, 0));
    const pend = r2(wait - pendLeft), hasRows = rows.some((r) => r.line.pending);
    const isPend = (v) => !zero(wait) && ((hasRows && !zero(pend) && zero(v + pend)) || (!hasRows && zero(v - wait)));
    out.pend = Math.abs(hasRows ? pend : wait);
    if (zero(out.diff)) { out.state = 'ok'; out.maybeDup = !zero(out.newSum) && !isPend(r2(-out.newSum)); return out; }
    if (valued) { out.state = 'valued'; out.rest = out.diff; return out; }
    out.rest = r2(out.diff - out.newSum);
    if (zero(out.rest)) out.state = 'new';
    else if (isPend(out.rest)) out.state = 'pending';
    else if (!zero(left) && (zero(out.rest - left) || zero(out.rest - (left - pendLeft) + pend))) out.state = 'left';
    else {
      const ack = ctx.acks && ctx.acks[out.acct];
      out.state = typeof ack === 'number' && zero(ack - out.rest) ? 'known' : 'off';
      out.hint = hintFor(out, a, ctx, fresh);
    }
    return out;
  });
}

// 이유를 모르는 차이의 실마리: 기초잔액이 없는 계좌이거나, 명세서와 짝이 없는 거래 하나의 금액과 똑같은 경우
function hintFor(o, a, ctx, fresh) {
  const mine = ctx.items.filter((it) => it.ps.some((p) => String(p.account_id) === o.acct));
  const one = mine.filter((it) => it.desc.kind !== 'OPENING' && !it.txn.statement_line_id && String(it.txn.date) <= ctx.today).find((it) => {
    const v = it.ps.filter((p) => String(p.account_id) === o.acct).reduce((x, p) => x + L.num(p.amount_cad), 0);
    return zero((a.type === 'LIABILITY' ? -v : v) + o.rest);   // 이 거래를 빼면 맞음
  });
  if (one) return { kind: 'extra', id: String(one.txn.txn_id), date: one.txn.date, merchant: one.txn.merchant || one.txn.memo || '' };
  if (!mine.some((it) => it.desc.kind === 'OPENING')) return { kind: 'opening', amount: o.rest, first: mine.map((it) => String(it.txn.date)).concat(fresh.map((r) => String(r.line.date || ctx.today))).sort()[0] || ctx.today };
  return null;
}

export const readAcks = (settings) => { const v = M.readJson(settings, ACK_KEY, {}); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; };
/** 차이를 "알고 있음"으로 표시 (amount 가 null 이면 표시를 지움). 차이가 달라지면 다시 알립니다 */
export function ackRow(settings, acct, amount, now) {
  const v = readAcks(settings);
  if (amount === null) delete v[acct]; else v[acct] = amount;
  return M.metaRow(settings, ACK_KEY, v, 'bank', now);
}

const days = (from, to) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 864e5);
/** 다가오는 카드·대출 결제일 (가까운 순). loans = [{ acct, due, min, stmt, stmtDate, paid, paidDate, overdue }] */
export function dues(loans, today) {
  return (loans || []).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x.due || ''))).map((x) => {
    const need = Number(x.min) || 0;
    const done = !!(x.paidDate && x.stmtDate && x.paidDate >= x.stmtDate && Number(x.paid) >= Math.max(need, 0.01)) || (x.stmt !== null && x.stmt !== undefined && Number(x.stmt) <= 0);
    return Object.assign({}, x, { days: days(today, x.due), done });
  }).filter((x) => x.days >= -10 && (x.days >= 0 || !x.done)).sort((a, b) => a.days - b.days);
}

/** 은행이 준 이율·한도·최소 결제액 중 부채 설정과 다른 것. loanIds = 상환표가 있는 대출 (최소 결제액은 상환표를 씀) */
export function debtChanges(loans, limits, debts, loanIds) {
  const by = new Map();
  (loans || []).forEach((x) => by.set(String(x.acct), { apr: x.apr, min: loanIds && loanIds.has(String(x.acct)) ? null : x.min }));
  (limits || []).forEach((x) => by.set(String(x.acct), Object.assign({}, by.get(String(x.acct)), { limit: x.limit })));
  const out = [];
  by.forEach((v, acct) => {
    const cur = (debts || {})[acct] || {}, to = {};
    ['apr', 'limit', 'min'].forEach((k) => { const n = Number(v[k]); if (n > 0 && !zero(n - (Number(cur[k]) || 0))) to[k] = Math.round(n * 1000) / 1000; });
    if (Object.keys(to).length) out.push({ acct, from: cur, to });
  });
  return out;
}
