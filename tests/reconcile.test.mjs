// 은행 대조(리콘사일): 일부러 망가뜨린 장부에서 원인을 찾고, 고치고, 되돌리는지.  실행: node tests/reconcile.test.mjs
import * as L from '../js/ledger.js';
import * as R from '../js/reconcile.js';
import * as BC from '../js/bankcheck.js';
let n = 0, bad = 0;
const ok = (c, m) => { n++; if (!c) { bad++; console.log('FAIL', m); } };
const NOW = '2026-12-31T20:00:00Z', today = '2026-12-31';
const acc = (id, type, sub) => ({ account_id: id, name: 'A' + id, type, subtype: sub || '', is_active: true, currency: 'CAD', deleted: false });
const accounts = [acc('1010', 'ASSET', 'CHEQUING'), acc('2010', 'LIABILITY', 'CREDIT_CARD'), acc('2020', 'LIABILITY', 'CREDIT_CARD'), acc('5010', 'EXPENSE'), acc('9999', 'EXPENSE'), acc('3010', 'EQUITY')];
const accMap = L.makeAccMap(accounts);
function world() {
  const d = { accounts, rules: [], txns: [], postings: [], stmtLines: [] };
  let k = 0;
  d.add = (date, name, amt, from, to, o) => {   // from 계좌에서 amt 가 나감
    const id = 't' + (++k);
    d.txns.push(Object.assign({ txn_id: id, date, merchant: name, memo: '', currency: 'CAD', total_cad: amt, total_orig: amt, receipt_id: '', statement_line_id: '', owner: 'Joint', updated_at: 'x', deleted: false }, o));
    d.postings.push({ posting_id: id + 'a', txn_id: id, account_id: to, amount_cad: amt, amount_orig: amt, updated_at: 'x', deleted: false }, { posting_id: id + 'b', txn_id: id, account_id: from, amount_cad: -amt, amount_orig: -amt, updated_at: 'x', deleted: false });
    return id;
  };
  d.items = () => { const by = new Map(); d.postings.filter((p) => !p.deleted).forEach((p) => { if (!by.has(p.txn_id)) by.set(p.txn_id, []); by.get(p.txn_id).push(p); }); return d.txns.filter((t) => !t.deleted).map((t) => ({ txn: t, ps: by.get(t.txn_id) || [], desc: L.describeTxn(t, by.get(t.txn_id) || [], accMap) })); };
  d.save = (puts) => { [['Transactions', 'txns', 'txn_id'], ['Postings', 'postings', 'posting_id'], ['StatementLines', 'stmtLines', 'stmt_line_id']].forEach(([s, l, id]) => (puts[s] || []).forEach((r) => { const i = d[l].findIndex((x) => x[id] === r[id]); if (i >= 0) d[l][i] = r; else d[l].push(r); })); };
  d.bal = (id) => BC.ledgerBalances(d.items(), accMap, today).get(id) || 0;
  d.ctx = (acct, o) => Object.assign({ acct, flip: false, items: d.items(), accMap, data: d, today, skips: new Set() }, o);
  return d;
}
const bl = (id, date, amount, description, o) => Object.assign({ id, date, amount, description, currency: 'CAD', pending: false, pendingId: '' }, o);
const bank = (lines, current, start) => ({ lines, start: start || '2026-01-02', balance: { current, currency: 'CAD', available: null, limit: null } });

let d = world();
d.add('2026-01-01', '', 1000, '3010', '1010');              // 기초잔액
d.add('2026-02-03', 'LOBLAWS', 50, '1010', '5010');
d.add('2026-02-03', 'Loblaws', 50, '1010', '5010', { memo: 'by hand' });   // 두 번 들어감
d.add('2026-02-10', 'TIM HORTONS', 5, '1010', '5010');
d.add('2026-02-10', 'TIM HORTONS', 5, '1010', '5010');       // 진짜로 두 번 산 커피
d.add('2026-03-01', 'KINTON RAMEN', 40, '1010', '5010');     // 은행은 48
d.add('2026-03-20', 'CASH GIFT', 70, '1010', '5010');        // 은행에 없음
d.add('2026-12-30', 'UBER', 12, '1010', '5010');             // 아직 은행에 안 뜬 최근 것
const lines = [bl('b1', '2026-02-05', 50, 'LOBLAWS 1029'), bl('b2', '2026-02-10', 5, 'TIM HORTONS #1'), bl('b3', '2026-02-11', 5, 'TIM HORTONS #1'), bl('b4', '2026-03-02', 48, 'KINTON RAMEN TORONTO'), bl('b5', '2026-04-01', 33, 'ESSO'), bl('b6', '2026-04-02', -200, 'PAYROLL'), bl('b0', '2026-01-02', 1, 'FEE')];
// 은행: 1000 - 50 -5 -5 -48 -33 +200 -1 + 7(그 이전 차이) = 1065
const b1 = bank(lines, 1065);
ok(R.period(d.items(), '1010', today).start === '2026-01-02', 'starts the day after the opening balance');
let rec = R.reconcile(b1, d.ctx('1010'));
ok(rec.missing.map((m) => m.b.ln.bankId).sort().join() === 'b0,b5,b6' && rec.missing.every((m) => m.on), 'three only at the bank');
const dupX = rec.extra.find((x) => x.twin), gift = rec.extra.find((x) => x.item.txn.merchant === 'CASH GIFT'), uber = rec.extra.find((x) => x.item.txn.merchant === 'UBER');
ok(rec.extra.length === 3 && dupX.on && /LOBLAWS/i.test(dupX.item.txn.merchant), 'the doubled one is found and ticked; two real coffees are not touched');
ok(gift && !gift.on && !gift.twin && uber && uber.recent && !uber.on, 'not at the bank / too recent: shown, never ticked for the user');
ok(rec.amount.length === 1 && rec.amount[0].from === 40 && rec.amount[0].to === 48 && rec.amount[0].on, 'different amount');
gift.on = true; uber.on = true;
ok(R.outcome(rec).rest === 7, 'what is left comes from before: ' + R.outcome(rec).rest);
const before = d.bal('1010');
let puts = R.fix(rec, d.ctx('1010'), { now: NOW, opening: true });
const snap = R.snapshot(puts, d, {});
d.save(puts);
ok(d.bal('1010') === 1065, 'after the fix the ledger equals the bank: ' + d.bal('1010'));
ok(d.items().every((it) => Math.abs(it.ps.reduce((s, p) => s + p.amount_cad, 0)) < 0.005), 'every entry still balances');
let again = R.reconcile(b1, d.ctx('1010'));
ok(!again.missing.length && !again.extra.length && !again.amount.length && !again.links.length, 'second look finds nothing');
let u = R.undo(snap, d, '2026-12-31T21:00:00Z'); d.save(u.puts);
ok(d.bal('1010') === before && u.skipped === 0, 'undo puts everything back');
ok(R.reconcile(b1, d.ctx('1010')).missing.every((m) => m.why !== 'deleted' || !m.on), 'after an undo nothing is lost');
// 고친 뒤 사용자가 손댄 거래는 되돌리지 않음
puts = R.fix(rec, d.ctx('1010'), { now: NOW, opening: false }); const s2 = R.snapshot(puts, d, {}); d.save(puts);
const ram = d.txns.find((t) => t.merchant === 'KINTON RAMEN'); d.save({ Transactions: [Object.assign({}, ram, { memo: 'mine', updated_at: 'later' })] });
u = R.undo(s2, d, NOW); d.save(u.puts);
ok(u.skipped === 1 && d.txns.find((t) => t.merchant === 'KINTON RAMEN').memo === 'mine' && d.items().every((it) => Math.abs(it.ps.reduce((s, p) => s + p.amount_cad, 0)) < 0.005), 'an entry changed since is left alone and still balances');

// 카드 대금: 이체로 적은 것과 명세서 줄이 겹치면 더 자세한 이체를 남김
d = world();
d.add('2026-01-01', '', 1000, '3010', '1010');
const xf = d.add('2026-02-01', 'Transfer (이체)', 300, '1010', '2010');
const st = d.add('2026-02-01', 'SCOTIA VISA J3', 300, '1010', '9999', { statement_line_id: 's1' });
d.stmtLines.push({ stmt_line_id: 's1', account_id: '1010', date: '2026-02-02', amount: 300, description_raw: 'SCOTIA VISA J3', dedupe_key: '1010|2026-02-02|30000|1', matched_txn_id: st, deleted: false });
const b2 = bank([bl('c1', '2026-02-02', 300, 'SCOTIA VISA J3')], 700);
rec = R.reconcile(b2, d.ctx('1010'));
ok(rec.extra.length === 1 && rec.extra[0].item.txn.txn_id === st && rec.extra[0].on && !rec.missing.length, 'keeps the transfer, drops the statement copy');
d.save(R.fix(rec, d.ctx('1010'), { now: NOW }));
ok(d.bal('1010') === 700 && d.bal('2010') === -300 && d.stmtLines.find((s) => s.stmt_line_id === 's1').matched_txn_id === xf, 'the card side is unchanged and the statement line now points to the transfer');
// 지우면 다른 계좌도 바뀌는 것은 미리 체크하지 않음
d = world(); d.add('2026-01-01', '', 500, '3010', '1010');
d.add('2026-02-01', 'PAY VISA', 300, '1010', '2010'); d.add('2026-02-01', 'PAY MC', 300, '1010', '2020');
rec = R.reconcile(bank([bl('c1', '2026-02-02', 300, 'PAY VISA')], 200), d.ctx('1010'));
ok(rec.extra.length === 1 && rec.extra[0].item.txn.merchant === 'PAY MC' && !rec.extra[0].on && rec.extra[0].cross.length === 1, 'a transfer to a different card is left for the user');

// 카드(부채) · 펜딩 · 전에 제외/삭제한 것 · 다른 계좌에 적은 것
d = world(); d.add('2026-01-01', '', 100, '2010', '3010');
d.add('2026-02-01', 'UBER TRIP', 25, '2020', '5010');
const del = d.add('2026-03-01', 'NETFLIX', 20, '2010', '5010'); d.txns.find((t) => t.txn_id === del).deleted = true;
d.stmtLines.push({ stmt_line_id: 's9', account_id: '2010', date: '2026-03-01', amount: 20, description_raw: 'NETFLIX', dedupe_key: '2010|2026-03-01|2000|1', matched_txn_id: del, bank_txn_id: 'n1', deleted: false });
rec = R.reconcile(bank([bl('u1', '2026-02-02', 25, 'UBER TRIP'), bl('n1', '2026-03-01', 20, 'NETFLIX'), bl('g1', '2026-04-01', 9, 'GYM'), bl('p1', '2026-12-30', 60, 'AMAZON', { pending: true })], 154), d.ctx('2010', { skips: new Set(['g1']) }));
const w = (id) => rec.missing.find((m) => m.b.ln.bankId === id);
ok(w('u1').why === 'elsewhere' && w('n1').why === 'deleted' && w('g1').why === 'ignored' && !w('u1').on && !w('n1').on && !w('g1').on && w('p1').on, 'reasons to think twice are shown and not ticked');
rec.missing.forEach((m) => { m.on = true; });
ok(R.outcome(rec).rest === 0 && R.outcome(rec).after === 214, 'pending counted in the ledger, not yet in the bank balance');
d.save(R.fix(rec, d.ctx('2010'), { now: NOW }));
ok(d.bal('2010') === 214 && !R.reconcile(bank([bl('n1', '2026-03-01', 20, 'NETFLIX')], 154), d.ctx('2010')).missing.length, 'the deleted one is back once');
// 은행 자료가 늦게 시작하면 그 앞은 비교하지 않음
d = world(); d.add('2025-01-01', '', 100, '3010', '1010'); d.add('2025-05-01', 'OLD', 10, '1010', '5010'); d.add('2026-07-10', 'NEW', 10, '1010', '5010');
rec = R.reconcile(bank([bl('z', '2026-07-10', 10, 'NEW')], 80, '2025-01-02'), d.ctx('1010'));
ok(rec.start === '2026-07-10' && !rec.extra.length, 'nothing before the first bank transaction is called wrong');
console.log(bad ? bad + ' of ' + n + ' FAILED' : 'reconcile tests passed (' + n + ' checks)'); process.exit(bad ? 1 : 0);
