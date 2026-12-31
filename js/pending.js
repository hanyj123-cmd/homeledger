// 은행의 "확정 전(펜딩)" 거래가 확정·변경·취소될 때의 처리. 계산만 하고 저장·화면은 하지 않습니다.
//  · 펜딩은 확정되면 번호가 다른 새 거래로 옵니다 → pendingId 로 잇고, 없으면 금액·이름·날짜로 찾습니다.
//  · 금액이 그대로면 조용히 잇기만 하고(장부 금액은 안 바뀜), 달라졌거나 사라졌으면 사용자에게 물어봅니다.
import * as L from './ledger.js';

export const GONE_DAYS = 4;    // 은행 목록에서 없어진 뒤 확정본이 늦게 올 수 있어, 거래일에서 이만큼 지나야 "사라졌다"고 봄
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayNum = (iso) => Math.round(Date.parse(iso + 'T00:00:00Z') / 864e5);
const cents = (n) => Math.round(L.num(n) * 100);
export const isPending = (s) => !!s && String(s.bank_pending || '') === 'Y' && !L.truthy(s.deleted);

/** 새로 확인할 줄인지: 처음 보는 거래이거나, 확정되면서 금액이 바뀐 거래 */
export const isNewRow = (r) => !!r.line.change || (!r.line.dup && !r.line.ignored);

/**
 * 은행 줄 ↔ 전에 가져온 펜딩 명세서 줄 잇기. ln.settles = 그 명세서 줄.
 * lines = 이번에 읽은 은행 줄, mine = 이 계좌의 명세서 줄, sim(a, b) = 이름 비슷한 정도
 */
export function linkPending(lines, mine, sim) {
  const open = mine.filter((s) => isPending(s) && s.bank_txn_id);
  if (!open.length) return;
  const byId = new Map(open.map((s) => [String(s.bank_txn_id), s]));
  const known = new Set(mine.flatMap((s) => [String(s.bank_txn_id || ''), String(s.bank_prev_id || '')]));
  const here = new Set(lines.map((l) => l.bankId));
  const done = new Set();
  lines.forEach((ln) => {
    const s = ln.pendingId && byId.get(ln.pendingId);
    if (s && !known.has(ln.bankId) && !done.has(s)) { ln.settles = s; done.add(s); }
  });
  // 은행이 연결해 주지 않은 것: 목록에서 없어진 펜딩과 새 줄을 맞춰 봅니다 (같은 금액 먼저, 그다음 금액이 조금 바뀐 것)
  const lost = open.filter((s) => !done.has(s) && !here.has(String(s.bank_txn_id)) && DAY.test(String(s.date)));
  const free = () => lines.filter((ln) => !ln.settles && ln.bankId && !known.has(ln.bankId) && !ln.pendingId);
  const pass = (ok, max) => {
    const c = [];
    lost.forEach((s) => { if (done.has(s)) return; free().forEach((ln) => {
      const d = dayNum(ln.date) - dayNum(String(s.date));
      if (d < -1 || d > max) return;
      const n = sim(ln.description, s.description_raw);
      if (ok(s, ln, d, n)) c.push({ s, ln, n, d });
    }); });
    c.sort((a, b) => b.n - a.n || Math.abs(a.d) - Math.abs(b.d)).forEach((x) => { if (!done.has(x.s) && !x.ln.settles) { x.ln.settles = x.s; done.add(x.s); } });
  };
  pass((s, ln, d, n) => cents(s.amount) === cents(ln.amount) && (n > 0.3 || d <= 5), 14);
  pass((s, ln, d, n) => { const a = L.num(s.amount), b = ln.amount; return n >= 0.6 && a * b > 0 && Math.abs(b) <= Math.abs(a) * 1.5 && Math.abs(b) >= Math.abs(a) * 0.5; }, 7);
}

/** 확정된 금액이 장부에 적힌 금액과 다르면 { from, to, delta, editable, item }. 같거나 장부 거래가 없으면 null */
export function changeOf(ln, accountId, itemById) {
  if (!ln.settles || ln.pending) return null;
  const item = itemById.get(String(ln.settles.matched_txn_id));
  if (!item || L.truthy(item.txn.deleted)) return null;
  const live = item.ps.filter((p) => !L.truthy(p.deleted));
  const now = -live.filter((p) => String(p.account_id) === String(accountId)).reduce((s, p) => s + L.num(p.amount_cad), 0);   // 나간 돈 +
  const delta = L.round(ln.amount - now, 2);
  if (Math.abs(delta) < 0.005) return null;
  const editable = live.length === 2 && now * ln.amount > 0 && !item.txn.receipt_id && String(item.txn.currency || 'CAD') === 'CAD' && live.every((p) => Math.abs(Math.abs(L.num(p.amount_cad)) - Math.abs(now)) < 0.005);
  return { from: L.round(now, 2), to: ln.amount, delta, editable, item };
}

/** 은행에서 사라졌는데 확정본도 없는 펜딩: [{ stmt, item }] (start = 이번에 읽은 기간의 첫날) */
export function goneLines(rows, stmtLines, accountId, itemById, opts) {
  const seen = new Set();
  rows.forEach((r) => { if (r.line.bankId) seen.add(r.line.bankId); if (r.line.settles) seen.add(String(r.line.settles.bank_txn_id)); });
  return (stmtLines || []).filter((s) => isPending(s) && String(s.account_id) === String(accountId) && s.bank_txn_id && !seen.has(String(s.bank_txn_id)) &&
    DAY.test(String(s.date)) && s.date >= opts.start && dayNum(opts.today) - dayNum(s.date) >= GONE_DAYS)
    .map((s) => ({ stmt: s, item: itemById.get(String(s.matched_txn_id)) || null, action: 'WAIT' }));
}

// 확정된 은행 줄의 내용으로 명세서 줄을 갱신 (나중에 CSV 를 올려도 같은 거래로 알아보도록 날짜·금액·키도 확정본으로)
function settledLine(ln, now) {
  return Object.assign({}, ln.settles, { date: ln.date, amount: ln.amount, description_raw: ln.description, dedupe_key: ln.altKey, bank_txn_id: ln.bankId, bank_pending: ln.pending ? 'Y' : '', bank_prev_id: String(ln.settles.bank_txn_id || ''), updated_at: now });
}

/** 금액이 그대로 확정된 것들 → 저장할 행 (장부 금액은 안 바뀜). 없으면 null */
export function settleRecords(rows, itemById, now) {
  const mine = rows.filter((r) => r.line.settles && !r.line.change);
  if (!mine.length) return null;
  const puts = { StatementLines: [], Transactions: [] };
  mine.forEach((r) => {
    puts.StatementLines.push(settledLine(r.line, now));
    const it = itemById.get(String(r.line.settles.matched_txn_id));
    if (it && !r.line.pending) puts.Transactions.push(Object.assign({}, it.txn, { posted_date: r.line.date, updated_at: now }));
  });
  return puts;
}

/**
 * 사용자가 정한 처리 → 저장할 행과 건수.
 * 금액이 바뀐 줄: UPDATE 새 금액으로 · KEEP 적어 둔 금액 그대로 · SKIP 나중에
 * 사라진 펜딩:    DELETE 가계부에서 지우기 · KEEP 그대로 두기 · WAIT 나중에
 */
export function decide(rows, gone, now) {
  const puts = { StatementLines: [], Transactions: [], Postings: [] };
  const counts = { updated: 0, removed: 0, kept: 0 };
  rows.filter((r) => r.line.change && (r.action === 'UPDATE' || r.action === 'KEEP')).forEach((r) => {
    const c = r.line.change;
    puts.StatementLines.push(settledLine(r.line, now));
    const t = Object.assign({}, c.item.txn, { posted_date: r.line.date, updated_at: now });
    if (r.action === 'UPDATE' && c.editable) {
      const abs = Math.abs(c.to), sg = L.num(t.total_cad) < 0 ? -1 : 1;
      Object.assign(t, { total_orig: sg * abs, subtotal_orig: sg * abs, total_cad: sg * abs });
      c.item.ps.filter((p) => !L.truthy(p.deleted)).forEach((p) => { const v = (L.num(p.amount_cad) < 0 ? -1 : 1) * abs; puts.Postings.push(Object.assign({}, p, { amount_cad: v, amount_orig: v, updated_at: now })); });
      counts.updated++;
    } else counts.kept++;
    puts.Transactions.push(t);
  });
  gone.forEach((g) => {
    if (g.action === 'KEEP') { puts.StatementLines.push(Object.assign({}, g.stmt, { bank_pending: '', updated_at: now })); counts.kept++; }
    if (g.action === 'DELETE') {
      puts.StatementLines.push(Object.assign({}, g.stmt, { bank_pending: '', deleted: true, updated_at: now }));
      if (g.item) {
        puts.Transactions.push(Object.assign({}, g.item.txn, { deleted: true, updated_at: now }));
        g.item.ps.forEach((p) => puts.Postings.push(Object.assign({}, p, { deleted: true, updated_at: now })));
      }
      counts.removed++;
    }
  });
  return { puts, counts };
}

/** 은행의 현재 잔액에 펜딩이 이미 들어 있는지 (사용 가능 금액으로 짐작). 모르면 false: 보통은 안 들어 있음 */
export function balanceHasPending(balance, waitingSum, type) {
  const b = balance || {}, n = (v) => typeof v === 'number';
  if (!n(b.current) || !n(b.available) || Math.abs(waitingSum) < 0.005) return false;
  const gap = type === 'LIABILITY' ? (n(b.limit) ? b.limit - b.current - b.available : NaN) : b.current - b.available;
  return Math.abs(gap) < 0.005;
}
