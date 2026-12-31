// 은행의 새 거래 알림. Plaid 가 백그라운드에서 받아 둔 거래를 앱이 열려 있을 때 읽어 와 "새 거래 n건"으로 보여 줍니다.
//  · 장부에는 아무것도 쓰지 않습니다. 저장은 사용자가 가져오기 화면에서 확인한 뒤에만.
//  · 한 번이라도 장부 계좌를 짝지은 진짜 은행 계좌만 봅니다 (연습용 은행 제외).
//  · 몇 건이 새것인지는 볼 때마다 지금 장부와 비교해서 셉니다 → 다른 기기에서 이미 가져왔으면 저절로 줄어듭니다.
import * as B from './bank.js';
import * as I from './importer.js';
import * as Lg from './ledger.js';
import { getMeta, setMeta } from './store.js';
import { getToken } from './auth.js';

export const EVERY_MS = 3 * 3600e3;    // Plaid 도 은행을 하루 1~4번만 확인하므로 더 자주 볼 필요가 없음
export const RETRY_MS = 15 * 60e3;
const KEY = 'bankInbox';

let box = null;            // { at, accts: { 은행 계좌 id: { itemId, name, lines, waiting } }, login: [은행 이름] }
let lastTry = 0;
let running = null;
let cache = { k: null, v: [] };

const empty = () => ({ at: 0, accts: {}, login: [] });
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
  if (!box) { try { box = (await getMeta(KEY)) || empty(); } catch (e) { box = empty(); } cache.k = null; }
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
    const next = { at: now, accts: {}, login: [] };
    const jobs = [];
    let failed = null;
    (st.items || []).filter((it) => it.env === 'production').forEach((it) => {
      const mine = (it.accounts || []).filter((a) => map[a.id] && known.has(String(map[a.id].acct)));
      mine.forEach((a) => { if (box.accts[a.id]) next.accts[a.id] = box.accts[a.id]; });   // 못 읽으면 지난번 것을 그대로
      if (it.needsLogin) { if (mine.length) next.login.push(it.institution); return; }
      mine.forEach((a) => jobs.push({ it, a }));
    });
    const worker = async () => {
      for (;;) {
        const j = jobs.shift();
        if (!j) return;
        const r = B.range('auto', map[j.a.id].acct, d.stmtLines, today);
        try {
          const got = await call('bankTxns', { itemId: j.it.id, accountId: j.a.id, start: r.start, end: r.end });
          next.accts[j.a.id] = { itemId: j.it.id, name: j.it.institution + ' · ' + B.acctTitle(j.a) + ' · ' + r.start + ' – ' + r.end, lines: got.lines, waiting: got.waiting };
        } catch (e) {
          if (e && e.code === 'login') { if (next.login.indexOf(j.it.institution) < 0) next.login.push(j.it.institution); } else failed = e;
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (failed) { next.at = box.at; if (o.force) throw failed; }     // 일부를 못 읽었으면 곧 다시 시도
    box = next; cache.k = null;
    try { await setMeta(KEY, box); } catch (e) { /* 저장 못 해도 이번에는 보여 줌 */ }
  } catch (e) {
    if (o.force) throw e;
  }
  return true;
}

export function loginNeeded() { return box ? box.login.slice() : []; }

/** 새 거래가 있는 계좌들 → 가져오기 화면(showBank)에 그대로 넘길 수 있는 모양 + count */
export function pending(data, items, accMap) {
  if (!box || !data) return [];
  if (cache.k && cache.k.data === data && cache.k.items === items && cache.k.box === box) return cache.v;
  const map = B.readMap(data.settings);
  const out = [];
  Object.keys(box.accts).forEach((id) => {
    const e = box.accts[id], m = map[id];
    if (!m || !accMap.has(String(m.acct))) return;
    const rows = I.buildPreview(I.linesFromBank(e.lines, { flip: !!m.flip }).lines, {
      accountId: String(m.acct), accMap, accounts: data.accounts, rules: data.rules, items, stmtLines: data.stmtLines, bank: true, ignored: B.readSkips(data.settings, id)
    });
    const count = rows.filter((r) => !r.line.dup && !r.line.ignored).length;
    if (count) out.push({ lines: e.lines, waiting: e.waiting, test: false, bankAccId: id, accountId: String(m.acct), flip: !!m.flip, name: e.name, count });
  });
  cache = { k: { data, items, box }, v: out };
  return out;
}
