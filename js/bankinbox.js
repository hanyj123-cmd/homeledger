// 은행의 새 거래 알림. Plaid 가 백그라운드에서 받아 둔 거래를 앱이 열려 있을 때 읽어 와 "새 거래 n건"으로 보여 줍니다.
//  · 장부에는 아무것도 쓰지 않습니다. 저장은 사용자가 가져오기 화면에서 확인한 뒤에만.
//  · 한 번이라도 장부 계좌를 짝지은 진짜 은행 계좌만 봅니다 (연습용 은행 제외).
//  · 몇 건이 새것인지는 볼 때마다 지금 장부와 비교해서 셉니다 → 다른 기기에서 이미 가져왔으면 저절로 줄어듭니다.
import * as B from './bank.js';
import * as I from './importer.js';
import * as Lg from './ledger.js';
import { getMeta, setMeta } from './store.js';
import { getToken } from './auth.js';
import { isNewRow, goneLines, settleRecords } from './pending.js';

export const EVERY_MS = 3 * 3600e3;    // Plaid 도 은행을 하루 1~4번만 확인하므로 더 자주 볼 필요가 없음
export const RETRY_MS = 15 * 60e3;
const KEY = 'bankInbox';

let box = null;            // { at, accts: { 은행 계좌 id: { itemId, name, lines, waiting } }, login: [은행 이름] }
let lastTry = 0;
let running = null;
let cache = { k: null, v: [] };

const empty = () => ({ v: 2, at: 0, accts: {}, login: [], loans: {}, terms: {} });   // loans = { 연결 id: 상태 }, terms = { 은행 계좌 id: 이율·결제일 … }
export function _reset(v) { box = v || null; lastTry = 0; running = null; cache = { k: null, v: [] }; }

/** 짝지어 둔 계좌가 있는지 (없으면 서버를 부르지 않음) */
export function hasMapped(settings) { const m = B.readMap(settings); return Object.keys(m).some((k) => m[k] && m[k].acct); }

/**
 * 새 거래 읽기. data() = 지금 장부 { settings, stmtLines, accounts }, opts = { force, call, today, now }
 * → 화면을 다시 그려야 하면 true. force 가 아니면 오류를 던지지 않습니다.
 */
export function check(data, opts) {
  const o = opts || {};
  if (running) return running.then(() => (o.force ? check(data, o) : false));
  running = run(data, o).finally(() => { running = null; });
  return running;
}
async function run(data, o) {
  if (!box) { try { box = (await getMeta(KEY)) || empty(); if (box.v !== 2) box = Object.assign(empty(), { accts: box.accts || {}, login: box.login || [] }); } catch (e) { box = empty(); } cache.k = null; }
  const now = o.now || Date.now();
  const d = data();
  if (!getToken() || !d || !hasMapped(d.settings)) return true;
  if (!o.force && (now - box.at < EVERY_MS || now - lastTry < RETRY_MS)) return true;
  lastTry = now;
  const call = o.call || B.call;
  const today = o.today || Lg.todayStr();
  try {
    const st = await call('bankStatus');
    const map = B.readMap(d.settings);
    const known = new Set((d.accounts || []).map((a) => String(a.account_id)));
    const next = Object.assign(empty(), { at: now, server: st.v || 1 });
    const jobs = [], loanJobs = [];
    let failed = null;
    (st.items || []).filter((it) => it.env === 'production').forEach((it) => {
      const mine = (it.accounts || []).filter((a) => map[a.id] && known.has(String(map[a.id].acct)));
      mine.forEach((a) => { if (box.accts[a.id]) next.accts[a.id] = box.accts[a.id]; });   // 못 읽으면 지난번 것을 그대로
      if (it.needsLogin) { if (mine.length) next.login.push(it.institution); return; }
      mine.forEach((a) => jobs.push({ it, a }));
      if ((st.v || 1) >= 5 && mine.some((a) => a.type === 'credit' || a.type === 'loan')) loanJobs.push(it);
    });
    const worker = async () => {
      for (;;) {
        const j = jobs.shift();
        if (!j) return;
        const r = B.range('auto', map[j.a.id].acct, d.stmtLines, today);
        try {
          const got = await call('bankTxns', { itemId: j.it.id, accountId: j.a.id, start: r.start, end: r.end });
          next.accts[j.a.id] = { start: r.start, end: r.end, itemId: j.it.id, name: j.it.institution + ' · ' + B.acctTitle(j.a) + ' · ' + r.start + ' – ' + r.end, lines: got.lines, waiting: got.waiting, waitingSum: got.waitingSum || 0, balance: got.balance || null };
        } catch (e) {
          if (e && e.code === 'login') { if (next.login.indexOf(j.it.institution) < 0) next.login.push(j.it.institution); } else failed = e;
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    // 카드·대출 정보. 못 받아도 거래·잔액에는 영향이 없음
    await Promise.all(loanJobs.map(async (it) => {
      const keep = () => { next.loans[it.id] = (box.loans || {})[it.id] || 'wait'; (it.accounts || []).forEach((a) => { if ((box.terms || {})[a.id]) next.terms[a.id] = box.terms[a.id]; }); };
      try {
        const got = await call('bankLoans', { itemId: it.id });
        if (got.state === 'wait') { keep(); return; }
        next.loans[it.id] = got.state;
        got.loans.forEach((x) => { next.terms[x.id] = x; });
      } catch (e) { keep(); }
    }));
    if (failed) { next.at = box.at; if (o.force) throw failed; }     // 일부를 못 읽었으면 곧 다시 시도
    box = next; cache.k = null;
    try { await setMeta(KEY, box); } catch (e) { /* 저장 못 해도 이번에는 보여 줌 */ }
  } catch (e) {
    if (o.force) throw e;
  }
  return true;
}

export function loginNeeded() { return box ? box.login.slice() : []; }

/** 마지막으로 확인한 내용 (없으면 null) */
export function info() { return box && box.at ? box : null; }

/** 짝지은 은행 계좌마다 미리보기 줄: [{ bankAccId, acct, name, balance, waiting, waitingSum, rows, gone(은행에서 사라진 펜딩), flip }] */
export function accounts(data, items, accMap) {
  if (!box || !data) return [];
  if (cache.k && cache.k.data === data && cache.k.items === items && cache.k.box === box) return cache.v;
  const map = B.readMap(data.settings);
  const byTxn = new Map(items.map((it) => [String(it.txn.txn_id), it]));
  const out = [];
  Object.keys(box.accts).forEach((id) => {
    const e = box.accts[id], m = map[id];
    if (!m || !accMap.has(String(m.acct))) return;
    out.push({
      bankAccId: id, acct: String(m.acct), flip: !!m.flip, name: e.name, itemId: e.itemId, balance: e.balance || null, waiting: e.waiting, waitingSum: (m.flip ? -1 : 1) * (e.waitingSum || 0), lines: e.lines, start: e.start || '',
      rows: I.buildPreview(I.linesFromBank(e.lines, { flip: !!m.flip }).lines, {
        accountId: String(m.acct), accMap, accounts: data.accounts, rules: data.rules, items, stmtLines: data.stmtLines, bank: true, ignored: B.readSkips(data.settings, id)
      })
    });
  });
  out.forEach((a) => { a.gone = a.start ? goneLines(a.rows, data.stmtLines, a.acct, byTxn, { start: a.start, today: box.accts[a.bankAccId].end || Lg.todayStr() }) : []; });
  cache = { k: { data, items, box }, v: out };
  return out;
}

/** 새 거래가 있는 계좌들 → 가져오기 화면(showBank)에 그대로 넘길 수 있는 모양 + count */
export function pending(data, items, accMap) {
  return accounts(data, items, accMap).map((a) => ({
    lines: a.lines, waiting: a.waiting, balance: a.balance, test: false, bankAccId: a.bankAccId, accountId: a.acct, flip: a.flip, name: a.name, start: a.start, waitingSum: a.waitingSum,
    count: a.rows.filter(isNewRow).length + a.gone.length
  })).filter((b) => b.count);
}

/** 금액이 그대로 확정된 펜딩을 잇는 행들 (장부 금액은 안 바뀜). 없으면 null */
export function settles(data, items, accMap, now) {
  const byTxn = new Map(items.map((it) => [String(it.txn.txn_id), it]));
  const out = { StatementLines: [], Transactions: [] };
  accounts(data, items, accMap).forEach((a) => {
    const p = settleRecords(a.rows, byTxn, now);
    if (p) { out.StatementLines.push(...p.StatementLines); out.Transactions.push(...p.Transactions); }
  });
  return out.StatementLines.length ? out : null;
}
