// 은행 연결: 서버(apps-script/BankApi.gs)를 가짜 Plaid 로 돌려 보고, 가져오기 중복 판단을 확인.  실행: node tests/bank.test.mjs
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import * as I from '../js/importer.js';
import * as B from '../js/bank.js';
import * as Inbox from '../js/bankinbox.js';
import * as BC from '../js/bankcheck.js';
import * as P from '../js/pending.js';
import { CONFIG } from '../js/config.js';

let n = 0, bad = 0;
const ok = (c, m) => { n++; if (!c) { bad++; console.log('FAIL', m); } };

// ───────── 서버 ─────────
const SECRET = 'prod-secret-xyz', TOKEN = 'access-production-abc';
function server(over) {
  const props = new Map(Object.entries(Object.assign({ PLAID_CLIENT_ID: 'cid', PLAID_SECRET_SANDBOX: 'sb', PLAID_SECRET_PRODUCTION: SECRET, BANK_ALLOWED_EMAILS: 'Me@x.com, wife@x.com' }, over)));
  const w = { props, calls: [], tok: { aud: CONFIG.CLIENT_ID, email: 'me@x.com', email_verified: 'true' }, plaid: {}, exchanged: 0 };
  const reply = (code, body) => ({ getResponseCode: () => code, getContentText: () => JSON.stringify(body) });
  const ctx = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (props.has(k) ? props.get(k) : null), setProperty: (k, v) => props.set(k, v), deleteProperty: (k) => props.delete(k), getProperties: () => Object.fromEntries(props) }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ t, setMimeType() { return this; } }) },
    Utilities: { DigestAlgorithm: { SHA_256: 1 }, computeDigest: () => Array.from({ length: 32 }, (_, i) => i - 16) },
    UrlFetchApp: { fetch: (url, o) => {
      if (/tokeninfo/.test(url)) return w.tok ? reply(200, w.tok) : reply(400, {});
      const u = new URL(url), body = JSON.parse(o.payload);
      w.calls.push({ host: u.host, path: u.pathname, body, headers: o.headers });
      const r = w.plaid[u.pathname]; const v = typeof r === 'function' ? r(body) : r;
      return v && v.error_code ? reply(400, v) : reply(200, v || {});
    } }
  };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(new URL('../apps-script/BankApi.gs', import.meta.url), 'utf8'), ctx);
  w.raw = (contents) => ctx.bankRoute_({ postData: { contents } });
  w.post = (p) => { const r = w.raw(JSON.stringify(Object.assign({ token: 't' }, p))); return r && JSON.parse(r.t); };
  return w;
}
const ACCTS = [{ account_id: 'pa1', name: 'TD CHEQUING', mask: '1234', type: 'depository', subtype: 'checking', balances: { current: 5, iso_currency_code: 'CAD' } }];

let s = server();
ok(s.post({ action: 'parseReceipt' }) === null && s.raw('not json') === null, 'other actions fall through to the existing doPost');
const actions = ['bankStatus', 'bankLink', 'bankFinish', 'bankTxns', 'bankRemove'];
const refused = (srv, code, why) => ok(actions.every((action) => { const r = srv.post({ action, env: 'production' }); return r.ok === false && r.code === code; }) && !srv.calls.length, why);
s = server(); s.tok = null; refused(s, 'auth', 'expired sign-in refused');
s = server(); s.tok.aud = 'other-app'; refused(s, 'auth', 'token of another app refused');
s = server(); s.tok.email = 'stranger@x.com'; refused(s, 'denied', 'stranger refused');
s = server(); s.tok.email_verified = 'false'; refused(s, 'denied', 'unverified e-mail refused');
s = server({ BANK_ALLOWED_EMAILS: '' }); refused(s, 'config', 'no list → everyone refused');

s = server();
s.plaid['/link/token/create'] = { link_token: 'lt1', hosted_link_url: 'https://secure.plaid.com/hl/1' };
let r = s.post({ action: 'bankLink', env: 'production' });
const c0 = s.calls[0];
ok(r.ok && /^https:\/\/secure\.plaid/.test(r.url) && c0.host === 'production.plaid.com' && c0.body.products.join() === 'transactions' && c0.body.country_codes.join() === 'CA' && c0.body.hosted_link, 'link request: transactions only, Canada, hosted');
s.plaid['/link/token/get'] = { link_sessions: [{}] };
r = s.post({ action: 'bankFinish' });
ok(r.added.length === 0 && r.pending === 1 && r.used === 0, 'still open → kept');
s.plaid['/link/token/get'] = { link_sessions: [{ finished_at: 'x', results: { item_add_results: [{ public_token: 'pt', institution: { name: 'TD Canada Trust' } }] } }] };
s.plaid['/item/public_token/exchange'] = () => { s.exchanged++; return { access_token: TOKEN, item_id: 'it1' }; };
s.plaid['/accounts/get'] = { accounts: ACCTS };
r = s.post({ action: 'bankFinish' });
ok(r.added.join() === 'it1' && r.used === 1 && r.items[0].institution === 'TD Canada Trust' && r.items[0].accounts[0].mask === '1234', 'finished → saved');
r = s.post({ action: 'bankFinish' });
ok(s.exchanged === 1 && r.used === 1 && r.pending === 0, 'second call does not exchange again');
// 로그인 페이지를 닫았다가 같은 페이지를 다시 열어 끝낸 경우 (v0.39.0 은 여기서 연결을 잃어버렸음)
const s3 = server();
const good = s.plaid['/link/token/get'];
s3.plaid = Object.assign({}, s.plaid, { '/link/token/get': { link_sessions: [{ started_at: '1', finished_at: 'x', exit: { metadata: { status: 'requires_code', institution: { name: 'TD' } }, error: null } }] } });
s3.post({ action: 'bankLink', env: 'production' });
r = s3.post({ action: 'bankFinish' });
ok(r.pending === 1 && r.attempts[0].state === 'closed' && /인증번호/.test(B.attemptText(r.attempts[0])), 'closed page: kept, with the step it stopped at');
s3.plaid['/link/token/get'] = { link_sessions: [{ started_at: '1', finished_at: 'x', exit: {} }, { started_at: '2', finished_at: 'y', results: good.link_sessions[0].results }] };
r = s3.post({ action: 'bankFinish' });
ok(r.added.length === 1 && r.items.length === 1 && r.pending === 0, 'second try on the same page is connected');
// 예전 형식(on_success)으로 와도 연결
const s4 = server();
s4.plaid = Object.assign({}, s.plaid, { '/link/token/get': { link_sessions: [{ finished_at: 'x', on_success: { public_token: 'pt', metadata: { institution: { name: 'RBC' } } } }] } });
s4.post({ action: 'bankLink', env: 'sandbox' });
ok(s4.post({ action: 'bankFinish' }).items[0].institution === 'RBC', 'older answer format');
// Plaid 가 잠깐 실패해도 기다리던 연결을 버리지 않음
const s5 = server();
s5.plaid = Object.assign({}, s.plaid, { '/link/token/get': { error_code: 'INTERNAL_SERVER_ERROR' } });
s5.post({ action: 'bankLink', env: 'production' });
r = s5.post({ action: 'bankFinish' });
ok(r.pending === 1 && r.errors.length === 1, 'a Plaid hiccup keeps the wait');
s5.plaid['/link/token/get'] = good;
ok(s5.post({ action: 'bankFinish' }).added.length === 1, 'and it connects afterwards');
// 계좌 목록 읽기가 실패해도 토큰은 남아야 함 (연결 하나를 날리지 않게)
const s2 = server();
s2.plaid = Object.assign({}, s.plaid, { '/accounts/get': { error_code: 'INTERNAL_SERVER_ERROR' } });
s2.post({ action: 'bankLink', env: 'production' });
r = s2.post({ action: 'bankFinish' });
ok(r.items.length === 1 && s2.props.get('BANK_ITEM_it1').includes(TOKEN), 'token kept when the account list fails');

const T = (id, amount, o) => Object.assign({ transaction_id: id, date: '2026-12-20', name: 'n', original_description: 'TIM HORTONS #12', amount, iso_currency_code: 'CAD', pending: false }, o);
s.plaid['/transactions/get'] = (b) => ({ accounts: ACCTS, total_transactions: 3, transactions: [T('a', 5.25), T('b', -100), T('c', 9, { pending: true })].slice(b.options.offset, b.options.offset + 2) });
r = s.post({ action: 'bankTxns', itemId: 'it1', accountId: 'pa1', start: '2026-12-01', end: '2026-12-31' });
ok(r.lines.length === 3 && r.waiting === 1 && r.lines[2].pending === true && r.lines[0].pending === false && r.lines[0].amount === 5.25 && r.lines[0].description === 'TIM HORTONS #12', 'all pages read, pending marked');
ok(r.loading === true && s.post({ action: 'bankStatus' }).items[0].days === 730 && s.calls.find((c) => c.path === '/link/token/create').body.transactions.days_requested === 730, 'two years asked for, and told while the older part is still coming');
s.plaid['/transactions/sync'] = { transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE' };
const full = () => s.post({ action: 'bankTxns', itemId: 'it1', accountId: 'pa1', start: '2026-12-01', end: '2026-12-31' });
ok(full().loading === false, 'history complete');
s.plaid['/transactions/sync'] = { error_code: 'INTERNAL_SERVER_ERROR' };
ok(full().loading === false && full().lines.length === 3, 'remembered, not asked again');
ok(s.post({ action: 'bankTxns', itemId: 'it1', accountId: 'pa1', start: 'x', end: 'y' }).code === 'bad_request', 'bad dates');
ok(r.waitingSum === 9 && r.balance && r.balance.current === 5, 'balance and pending total come with the transactions');
// 카드·대출 정보
const loans = () => s.post({ action: 'bankLoans', itemId: 'it1' });
s.plaid['/liabilities/get'] = { liabilities: { student: null, credit: [{ account_id: 'pc', aprs: [{ apr_percentage: 22.99, apr_type: 'cash_apr' }, { apr_percentage: 19.99, apr_type: 'purchase_apr' }], minimum_payment_amount: 10, next_payment_due_date: '2027-01-05', last_statement_balance: 321.5, last_statement_issue_date: '2026-12-12', last_payment_amount: 50, last_payment_date: '2026-12-01', is_overdue: false }], mortgage: [{ account_id: 'pm', interest_rate: { percentage: 4.2 }, next_monthly_payment: 2100, next_payment_due_date: '2027-01-15' }] } };
r = loans();
ok(r.state === 'ok' && r.loans[0].apr === 19.99 && r.loans[0].min === 10 && r.loans[0].due === '2027-01-05' && r.loans[1].apr === 4.2 && r.loans[1].min === 2100, 'card and mortgage terms');
s.plaid['/liabilities/get'] = { error_code: 'ADDITIONAL_CONSENT_REQUIRED' };
ok(loans().state === 'consent', 'permission needed');
s.post({ action: 'bankLink', itemId: 'it1', loans: true });
ok(s.calls[s.calls.length - 1].body.additional_consented_products.join() === 'liabilities' && s.calls[s.calls.length - 1].body.access_token === TOKEN, 'permission is asked on the same connection');
s.props.set('BANK_PENDING', '[]');
s.plaid['/liabilities/get'] = { error_code: 'PRODUCTS_NOT_SUPPORTED' };
ok(loans().state === 'none', 'bank without it');
const nc = s.calls.length; loans(); ok(s.calls.length === nc, 'not asked again for a week');
// 이 Plaid 계정에 liabilities 가 없어도 은행 연결은 되어야 함
const s6 = server();
s6.plaid['/link/token/create'] = (b) => (b.additional_consented_products ? { error_code: 'INVALID_PRODUCT' } : { link_token: 'x', hosted_link_url: 'https://secure.plaid.com/hl/9' });
ok(s6.post({ action: 'bankLink', env: 'production' }).ok, 'connects without card terms when the account does not have them');
s.plaid['/transactions/get'] = { error_code: 'PRODUCT_NOT_READY' };
ok(s.post({ action: 'bankTxns', itemId: 'it1', accountId: 'pa1', start: '2026-12-01', end: '2026-12-31' }).code === 'wait', 'not ready yet');
s.plaid['/transactions/get'] = { error_code: 'ITEM_LOGIN_REQUIRED' };
ok(s.post({ action: 'bankTxns', itemId: 'it1', accountId: 'pa1', start: '2026-12-01', end: '2026-12-31' }).code === 'login' && s.post({ action: 'bankStatus' }).items[0].needsLogin, 'login needed is remembered');
r = s.post({ action: 'bankLink', itemId: 'it1' });
const upd = s.calls[s.calls.length - 1].body;
ok(upd.access_token === TOKEN && !upd.products, 'signing in again reuses the connection');
s.plaid['/item/get'] = { item: { error: null } };
r = s.post({ action: 'bankFinish' });
ok(r.used === 1 && !r.items[0].needsLogin && r.added.length === 1, 'signed in again, no slot used');
// 같은 은행에 계좌 추가: 연결을 새로 쓰지 않음
const ex0 = s.exchanged;
r = s.post({ action: 'bankLink', itemId: 'it1', accounts: true });
const more = s.calls[s.calls.length - 1].body;
ok(r.ok && more.access_token === TOKEN && more.update.account_selection_enabled === true && !more.products, 'adding an account uses the same connection');
const two = ACCTS.concat([{ account_id: 'pa9', name: 'TD SAVINGS', mask: '7777', type: 'depository' }]);
s.plaid['/accounts/get'] = { accounts: two };
s.plaid['/link/token/get'] = { link_sessions: [{ finished_at: 'x', exit: { metadata: { status: 'requires_code' } } }] };
r = s.post({ action: 'bankFinish' });
ok(r.added.length === 0 && r.pending === 1 && r.items[0].accounts.length === 1, 'closed without choosing → nothing claimed');
s.plaid['/link/token/get'] = { link_sessions: [{ finished_at: 'x' }] };
r = s.post({ action: 'bankFinish' });
ok(r.fresh.join() === 'pa9' && r.items[0].accounts.length === 2 && r.used === 1 && s.exchanged === ex0, 'new account listed, no slot used');
// 하루에 한 번은 저절로 목록을 다시 읽음
s.plaid['/accounts/get'] = { accounts: two.concat([{ account_id: 'pa10', name: 'NEW', mask: '1' }]) };
ok(s.post({ action: 'bankStatus' }).items[0].accounts.length === 2, 'not read again right away');
const saved1 = JSON.parse(s.props.get('BANK_ITEM_it1')); saved1.listed = Date.now() - 21 * 3600e3; s.props.set('BANK_ITEM_it1', JSON.stringify(saved1));
r = s.post({ action: 'bankStatus' });
ok(r.items[0].accounts.length === 3 && r.used === 1, 'after a day a newly shared account shows up by itself');
s.props.set('BANK_USED_PRODUCTION', '10');
ok(s.post({ action: 'bankLink', env: 'production' }).code === 'limit' && s.post({ action: 'bankLink', env: 'sandbox' }).ok, 'limit of 10 for real banks only');
// 어떤 응답에도 비밀값이 없어야 함
const all = JSON.stringify([s.post({ action: 'bankStatus' }), r, s.post({ action: 'bankLink', itemId: 'it1' })]);
ok(!all.includes(TOKEN) && !all.includes(SECRET), 'no token or key in any answer');
r = s.post({ action: 'bankRemove', itemId: 'it1' });
ok(r.items.length === 0 && !s.props.has('BANK_ITEM_it1') && r.used === 10, 'removed; the slot stays used');

// ───────── 가져오기 ─────────
const acc = (id, type, o) => Object.assign({ account_id: id, name: id, type, is_active: true, currency: 'CAD' }, o);
const accMap = new Map([['1010', acc('1010', 'ASSET', { last4: '1234' })], ['9999', acc('9999', 'EXPENSE')]]);
const line = (id, date, amount, d) => ({ id, date, amount, description: d || 'TIM HORTONS #12', currency: 'CAD' });
const prev = (rows, stmtLines, items) => I.buildPreview(I.linesFromBank(rows).lines, { accountId: '1010', accMap, accounts: Array.from(accMap.values()), rules: [], items: items || [], stmtLines, bank: true });
const save = (p) => I.buildRecords(p, { accountId: '1010', accMap, rules: [], profile: null, now: '2026-12-31T00:00:00Z' });
const acts = (p) => p.map((x) => x.action).join();

let L0 = I.linesFromBank([line('a', '2026-12-20', 5.25), line('b', '2026-12-20', -100), Object.assign(line('u', '2026-12-20', 7), { currency: 'USD' })]);
ok(L0.lines.length === 2 && L0.lines[0].amount === 5.25 && L0.lines[1].amount === -100 && L0.skipped.length === 1, 'money out is +, USD left out with a reason');
ok(I.linesFromBank([line('a', '2026-12-20', 5.25)], { flip: true }).lines[0].amount === -5.25, 'flip');

const first = save(prev([line('a', '2026-12-20', 5.25)], []));
const have = first.puts.StatementLines;
ok(have[0].bank_txn_id === 'a' && first.puts.Postings.find((p) => p.account_id === '1010').amount_cad === -5.25, 'saved with the bank id, money leaves the account');
ok(acts(prev([line('a', '2026-12-20', 5.25)], have)) === 'SKIP', 'same transaction again → skipped');
ok(acts(prev([line('a', '2026-12-20', 5.25, 'renamed by the bank')], have)) === 'SKIP', 'renamed by the bank → still the same');
ok(acts(prev([line('b', '2026-12-21', 5.25), line('a', '2026-12-20', 5.25)], have)) === 'NEW,SKIP', 'same coffee next day is a new one');
const same = prev([line('b', '2026-12-20', 5.25), line('a', '2026-12-20', 5.25)], have);
ok(acts(same) === 'NEW,SKIP' && same[0].line.dedupe_key !== have[0].dedupe_key, 'same coffee twice on one day is a new one with its own key');
const keys = save(prev([line('a', '2026-12-20', 5.25), line('b', '2026-12-20', 5.25)], have).map((x) => Object.assign(x, { action: 'NEW' }))).puts.StatementLines.map((x) => x.dedupe_key).concat(have[0].dedupe_key);
ok(new Set(keys).size === 3, '"import anyway" keeps keys unique');
// CSV 로 이미 넣은 거래 (고유번호 없음, 이름·날짜 표기 다름)
const csv = [{ stmt_line_id: 's1', account_id: '1010', date: '2026-12-19', amount: 5.25, description_raw: 'Tim H', dedupe_key: '1010|2026-12-19|525|1', deleted: false }];
ok(acts(prev([line('a', '2026-12-20', 5.25), line('b', '2026-12-20', 5.25)], csv)) === 'SKIP,NEW', 'one CSV line absorbs only one');
// 반대로 은행 연결 뒤에 같은 CSV 를 올려도 중복
const p2 = I.buildPreview([{ date: '2026-12-20', description: 'TIM HORTONS #12', merchant: 'TIM HORTONS', amount: 5.25 }], { accountId: '1010', accMap, accounts: [], rules: [], items: [], stmtLines: have });
ok(p2[0].action === 'SKIP', 'CSV after the bank feed → duplicate');
// 손으로 적어 둔 거래와 연결
const manual = [{ txn: { txn_id: 't1', date: '2026-12-18', merchant: 'Tim Hortons' }, ps: [{ account_id: '1010', amount_cad: -5.25 }], desc: { kind: 'EXPENSE' } }];
ok(acts(prev([line('a', '2026-12-20', 5.25)], [], manual)) === 'MATCH', 'links to the one typed by hand');

ok(B.suggest({ mask: '1234' }, Array.from(accMap.values())) === '1010' && B.suggest({ mask: '9' }, Array.from(accMap.values())) === '', 'account picked by last 4 digits');
ok(B.range('auto', '1010', have, '2026-12-31').start === '2026-12-13' && B.range('auto', '1010', [], '2026-12-31').start === '2025-12-31' && B.range('730', '1010', [], '2026-12-31').start === '2024-12-31' && B.range('90', '1010', have, '2026-12-31').start === '2026-10-02', 'period');
const rbc = [acc('1020', 'ASSET', { name: 'RBC Chequing', last4: '1234' })];
ok(B.suggest({ mask: '1234' }, rbc, 'TD Canada Trust') === '' && B.suggest({ mask: '1234' }, rbc, 'Royal Bank of Canada') === '1020', 'same digits at another bank are not suggested');
const na = (a, inst, list) => { const x = B.newAccount(a, inst, list || [], ''); return [x.type, x.preset.subtype, x.preset.institution, x.preset.name, x.preset.last4].join('|'); };
ok(na({ name: 'TD EVERY DAY CHEQUING ACCOUNT', mask: '1234', type: 'depository', subtype: 'checking' }, 'TD Canada Trust') === 'ASSET|CHEQUING|TD|TD Every Day Chequing Account|1234', 'chequing: ' + na({ name: 'TD EVERY DAY CHEQUING ACCOUNT', mask: '1234', type: 'depository', subtype: 'checking' }, 'TD Canada Trust'));
ok(na({ name: 'High Interest', type: 'depository', subtype: 'savings' }, 'Royal Bank of Canada') === 'ASSET|SAVINGS|RBC|RBC High Interest|', 'savings, bank name in front');
ok(/^LIABILITY\|CREDIT_CARD\|TD/.test(na({ name: 'Cash Back Visa', type: 'credit', subtype: 'credit card' }, 'TD Canada Trust')) && /^LIABILITY\|LOC/.test(na({ name: 'PERSONAL LINE OF CREDIT', type: 'credit' }, 'Scotiabank')) && /MORTGAGE/.test(na({ name: 'Home', type: 'loan', subtype: 'mortgage' }, 'RBC')) && /INVESTMENT/.test(na({ name: 'TFSA', type: 'investment' }, 'TD')), 'card, LOC, mortgage, investment');
ok(/ 1234\|1234$/.test(na({ name: 'Chq', mask: '1234', type: 'depository' }, 'TD', [{ type: 'ASSET', name: 'TD Chq' }])), 'same name exists → last 4 digits added');
ok(B.openingAmount('ASSET', 1000, -84.12) === 1084.12 && B.openingAmount('LIABILITY', 500, -84.12) === 415.88 && B.openingAmount('LIABILITY', 0, -20) === -20, 'opening balance worked back from the bank balance');
// 카드: 지금 갚을 금액 500, 이번에 84.12 를 쓰고 20 을 갚음 → 기초 + 거래 = 장부에서 −500
const om = new Map([['2010', acc('2010', 'LIABILITY')], ['3010', acc('3010', 'EQUITY')]]);
const Lg = await import('../js/ledger.js');
for (const owed of [500, 0, -30]) {
  const net = -84.12 + 20, amt = B.openingAmount('LIABILITY', owed, net);
  const rec = Lg.makeRecords(Lg.newForm({ kind: 'OPENING', date: '2026-12-01', amountText: String(amt), accountId: '2010' }), { accMap: om });
  const p = rec.postings.find((x) => x.account_id === '2010').amount_cad;
  ok(Math.abs(p + net + owed) < 0.005, 'card opening for ' + owed + ': ' + p);
}
const row = B.mapRow([], 'pa1', { acct: '1010', flip: true }, 'now');
ok(B.readMap([row]).pa1.acct === '1010', 'account pairing saved');
// ───────── 새 거래 알림 ─────────
globalThis.localStorage = { getItem: (k) => (k === 'hl_token' ? JSON.stringify({ token: 't', expiresAt: Date.now() + 9e6 }) : null), setItem() {}, removeItem() {} };
globalThis.sessionStorage = globalThis.localStorage;
(await import('../js/auth.js')).init();
const D = (settings, stmtLines) => ({ settings, stmtLines: stmtLines || [], accounts: Array.from(accMap.values()), rules: [] });
let calls = [], login = false, down = false;
const fake = async (action, b) => {
  calls.push(action);
  if (action === 'bankStatus') return { items: [{ id: 'i1', env: 'production', institution: 'TD', accounts: [{ id: 'pa1', name: 'Chq', mask: '1234' }, { id: 'pa2', name: 'other' }] }, { id: 'i2', env: 'sandbox', institution: 'Test', accounts: [{ id: 'pa3', name: 'x' }] }] };
  if (login || down) { const e = new Error('x'); e.code = login ? 'login' : 'server'; throw e; }
  return { lines: [line('a', '2026-12-20', 5.25), line('b', '2026-12-21', 9)], waiting: 1 };
};
const o = (x) => Object.assign({ call: fake, today: '2026-12-31', now: 1e12 }, x);
const row2 = B.mapRow([row], 'pa3', { acct: '1010' }, 'now');
const set0 = [B.mapRow([], 'pa1', { acct: '1010' }, 'now')];
await Inbox.check(() => D([]), o()); ok(calls.length === 0, 'no paired account → the server is not called');
Inbox._reset(); await Inbox.check(() => D([row2]), o());
ok(calls.filter((c) => c === 'bankTxns').length === 1, 'only paired accounts of real banks are read');
Inbox._reset(); calls = []; await Inbox.check(() => D(set0), o());
let pd = Inbox.pending(D(set0), [], accMap);
ok(pd.length === 1 && pd[0].count === 2 && pd[0].accountId === '1010', 'two new');
ok(Inbox.pending(D(set0, have), [], accMap)[0].count === 1, 'one already imported on another device → one left');
const skipped = B.skipRow(set0, 'pa1', ['b'], [], 'now');
ok(Inbox.pending(D(set0.concat(skipped), have), [], accMap).length === 0, 'the one left out does not come back');
ok(B.skipRow(set0.concat(skipped), 'pa1', ['b'], [], 'now') === null && B.readSkips([B.skipRow(set0.concat(skipped), 'pa1', [], ['b'], 'now')], 'pa1').size === 0, 'skip list: no needless write, can be undone');
calls = []; await Inbox.check(() => D(set0), o({ now: 1e12 + 3600e3 })); ok(calls.length === 0, 'not again within 3 hours');
login = true; await Inbox.check(() => D(set0), o({ now: 1e12 + 4 * 3600e3 }));
ok(Inbox.loginNeeded().join() === 'TD' && Inbox.pending(D(set0), [], accMap)[0].count === 2, 'login needed is told, earlier ones stay');
login = false; down = true; await Inbox.check(() => D(set0), o({ now: 1e12 + 9 * 3600e3 }));
ok(Inbox.pending(D(set0), [], accMap)[0].count === 2, 'a failed check keeps what we had');
let threw = false; try { await Inbox.check(() => D(set0), o({ force: true })); } catch (e) { threw = true; } ok(threw, 'asked by hand → the error is shown');
// ───────── 확정 전(펜딩) ─────────
{
  const NOW = '2026-12-31T00:00:00Z';
  const book2 = { stmt: [], items: [] };
  const run = (rows, today) => {
    const p = I.buildPreview(I.linesFromBank(rows).lines, { accountId: '1010', accMap, accounts: Array.from(accMap.values()), rules: [], items: book2.items, stmtLines: book2.stmt, bank: true, ignored: new Set() });
    const by = new Map(book2.items.map((x) => [x.txn.txn_id, x]));
    return { p, by, gone: P.goneLines(p, book2.stmt, '1010', by, { start: '2026-12-01', today: today || '2026-12-31' }) };
  };
  const apply = (puts) => {     // 저장을 흉내 냄
    const up = (list, rows, k) => rows.forEach((x) => { const i = list.findIndex((y) => y[k] === x[k]); if (i >= 0) list[i] = x; else list.push(x); });
    up(book2.stmt, puts.StatementLines || [], 'stmt_line_id');
    const tx = book2.items.map((x) => x.txn), ps = book2.items.flatMap((x) => x.ps);
    up(tx, puts.Transactions || [], 'txn_id'); up(ps, puts.Postings || [], 'posting_id');
    book2.items = tx.filter((t) => !t.deleted).map((t) => ({ txn: t, ps: ps.filter((x) => x.txn_id === t.txn_id && !x.deleted), desc: { kind: 'EXPENSE' } }));
  };
  const imp = (x) => apply(I.buildRecords(x.p.filter((q) => !q.line.change), { accountId: '1010', accMap, rules: [], profile: null, now: NOW }).puts);
  const pen = (id, date, amt, d) => Object.assign(line(id, date, amt, d), { pending: true });
  const post = (id, date, amt, d, pid) => Object.assign(line(id, date, amt, d), { pendingId: pid || '' });
  const bal = () => book2.items.reduce((s, x) => s + x.ps.filter((q) => q.account_id === '1010').reduce((a, q) => a + q.amount_cad, 0), 0);

  let x = run([pen('p1', '2026-12-20', 40, 'KINTON RAMEN'), pen('p2', '2026-12-20', 25, 'UBER TRIP'), pen('p3', '2026-12-21', 150, 'ESSO HOLD')]);
  ok(x.p.every((q) => q.action === 'NEW') && x.p[0].line.pending, 'pending ones can be imported');
  imp(x);
  ok(book2.stmt.length === 3 && book2.stmt.every(P.isPending) && bal() === -215, 'saved and marked as pending');
  x = run([pen('p1', '2026-12-20', 40, 'KINTON RAMEN'), pen('p2', '2026-12-20', 25, 'UBER TRIP'), pen('p3', '2026-12-21', 150, 'ESSO HOLD')]);
  ok(!x.p.some(P.isNewRow) && !x.gone.length && P.settleRecords(x.p, x.by, NOW) === null, 'still pending → nothing to do');
  // 우버 그대로 확정, 식당은 팁이 붙어 확정, 주유소 승인은 사라짐
  const later = [post('q1', '2026-12-22', 48, 'KINTON RAMEN TORONTO', 'p1'), post('q2', '2026-12-23', 25, 'UBER* TRIP', 'p2')];
  x = run(later);
  ok(x.p.filter(P.isNewRow).length === 1 && x.p[0].action === 'UPDATE' && x.p[0].line.change.from === 40 && x.p[0].line.change.to === 48, 'tip: asked about 40 → 48');
  ok(x.gone.length === 1 && x.gone[0].stmt.bank_txn_id === 'p3' && x.gone[0].action === 'WAIT', 'vanished hold is listed, nothing decided');
  ok(run(later, '2026-12-23').gone.length === 0, 'not called vanished too early');
  const s0 = P.settleRecords(x.p, x.by, NOW);
  ok(s0.StatementLines.length === 1 && s0.StatementLines[0].bank_txn_id === 'q2' && s0.StatementLines[0].date === '2026-12-23' && !P.isPending(s0.StatementLines[0]) && !s0.Postings && s0.Transactions[0].posted_date === '2026-12-23', 'same amount: linked by itself, no amount touched');
  const keep = structuredClone(book2);
  apply(s0);
  ok(bal() === -215 && !run(later).p.some((q) => q.line.bankId === 'q2' && P.isNewRow(q)), 'linked once');
  // 다른 기기에 남아 있던 예전 목록
  ok(!run([pen('p2', '2026-12-20', 25, 'UBER TRIP')]).p.some(P.isNewRow), 'an older list on another device does not bring it back');
  // 같은 거래가 CSV 로 다시 와도 중복
  const csv2 = I.buildPreview([{ date: '2026-12-23', description: 'UBER* TRIP', merchant: 'UBER', amount: 25 }], { accountId: '1010', accMap, accounts: [], rules: [], items: book2.items, stmtLines: book2.stmt });
  ok(csv2[0].action === 'SKIP', 'CSV after posting → duplicate');
  const csv3 = I.buildPreview([{ date: '2026-12-24', description: 'ESSO', merchant: 'ESSO', amount: 150 }], { accountId: '1010', accMap, accounts: [], rules: [], items: book2.items, stmtLines: book2.stmt });
  ok(csv3[0].action === 'SKIP', 'CSV while the bank line is still pending → duplicate');
  x = run(later); x.gone[0].action = 'DELETE';
  const d = P.decide(x.p, x.gone, NOW);
  apply(d.puts);
  ok(d.counts.updated === 1 && d.counts.removed === 1 && bal() === -73, 'amount updated, hold removed: ' + bal());
  ok(d.puts.Postings.filter((q) => !q.deleted).reduce((a, q) => a + q.amount_cad, 0) === 0, 'still balanced');
  x = run(later);
  ok(!x.p.some(P.isNewRow) && !x.gone.length, 'all settled');
  // 은행이 연결해 주지 않은 경우 (pendingId 없음)
  Object.assign(book2, structuredClone(keep));
  x = run([post('q1', '2026-12-22', 48, 'KINTON RAMEN TORONTO'), post('q2', '2026-12-23', 25, 'UBER* TRIP'), post('zz', '2026-12-23', 9, 'KINTON RAMEN')]);
  ok(x.p[0].line.change && x.p[1].line.settles && !x.p[1].line.change && x.p[2].action === 'NEW' && !x.p[2].line.settles, 'found by amount, name and date without the link');
  // 이미 사용자가 팁까지 고쳐 둔 경우 · 영수증이 붙은 경우
  book2.items.find((q) => q.ps.some((y) => y.amount_cad === -40)).ps.forEach((y) => { y.amount_cad *= 1.2; });
  ok(!run(later).p[0].line.change, 'already corrected by hand → just linked');
  Object.assign(book2, structuredClone(keep));
  book2.items.find((q) => q.ps.some((y) => y.amount_cad === -40)).txn.receipt_id = 'r1';
  x = run(later); ok(x.p[0].line.change && !x.p[0].line.change.editable && x.p[0].action === 'SKIP', 'with a receipt: not changed for the user');
  ok(I.buildPreview(I.linesFromBank([post('q9', '2026-12-22', 5, 'X', 'p9')]).lines, { accountId: '1010', accMap, accounts: [], rules: [], items: [], stmtLines: [], bank: true, ignored: new Set(['p9']) })[0].line.ignored, 'left out while pending stays left out once posted');
  ok(B.range('auto', '1010', [{ account_id: '1010', date: '2026-12-10', bank_pending: 'Y' }, { account_id: '1010', date: '2026-12-30' }], '2026-12-31').start === '2026-12-09', 'reads back to the oldest pending one');
  ok(P.balanceHasPending({ current: 100, available: 4900, limit: 5000 }, 30, 'LIABILITY') && !P.balanceHasPending({ current: 100, available: 4870, limit: 5000 }, 30, 'LIABILITY') && !P.balanceHasPending({ current: 100, available: null }, 30, 'ASSET'), 'whether the bank balance has pending in it');
}

// ───────── 잔액 확인 ─────────
const am = new Map([['1010', acc('1010', 'ASSET')], ['2010', acc('2010', 'LIABILITY')], ['5010', acc('5010', 'EXPENSE')]]);
const it = (id, date, a, amt, o) => Object.assign({ txn: Object.assign({ txn_id: id, date, merchant: 'M' + id }, (o || {}).txn), ps: [{ account_id: a, amount_cad: amt }], desc: { kind: (o || {}).kind || 'EXPENSE' } });
const book = [it('o', '2026-01-01', '1010', 1000, { kind: 'OPENING' }), it('t1', '2026-12-01', '1010', -200, { txn: { statement_line_id: 's' } }), it('t2', '2026-12-05', '1010', -30), it('f', '2027-02-01', '1010', -999), it('c0', '2026-01-01', '2010', -100, { kind: 'OPENING' }), it('c1', '2026-12-02', '2010', -50, { txn: { statement_line_id: 's' } })];
const nl = (amount, o) => Object.assign({ line: Object.assign({ amount }, (o || {}).line), action: (o || {}).action || 'NEW' });
const cmp = (acct, current, o) => BC.compare([Object.assign({ bankAccId: 'b', acct, name: 'n', balance: { current, currency: 'CAD' }, waitingSum: 0, rows: [] }, o)], { items: book, accMap: am, overrides: (o || {}).ov || new Map(), acks: (o || {}).acks || {}, today: '2026-12-31' })[0];
ok(cmp('1010', 770).state === 'ok' && cmp('2010', 150).state === 'ok', 'matches (future-dated entries are not counted; a card owes 150)');
ok(cmp('1010', 720, { rows: [nl(50)] }).state === 'new' && cmp('2010', 200, { rows: [nl(50)] }).state === 'new' && cmp('1010', 870, { rows: [nl(-100)] }).state === 'new', 'new transactions explain it: spending, card, deposit');
ok(cmp('1010', 770, { rows: [nl(50, { action: 'MATCH' })] }).state === 'ok' && cmp('1010', 720, { rows: [nl(50, { action: 'MATCH' })] }).state === 'off', 'a line linked to an existing entry changes no balance');
ok(cmp('1010', 750, { waitingSum: 20 }).state === 'pending', 'pending explains it');
ok(cmp('1010', 745, { rows: [nl(25, { line: { ignored: true }, action: 'SKIP' })] }).state === 'left', 'left-out lines explain it');
const pn = (amount, o) => nl(amount, { line: Object.assign({ pending: true }, o) });
ok(cmp('1010', 790, { rows: [pn(20, { dup: true })], waitingSum: 20 }).state === 'pending' && cmp('1010', 770, { rows: [pn(20, { dup: true })], waitingSum: 20 }).state === 'ok', 'pending already in the ledger, whether or not the bank balance has it');
ok(cmp('1010', 770, { rows: [pn(20)], waitingSum: 20 }).maybeDup === false && cmp('1010', 750, { rows: [pn(20)], waitingSum: 20 }).state === 'new', 'new pending ones');
let c = cmp('1010', 800);
ok(c.state === 'off' && c.rest === 30 && c.hint.kind === 'extra' && c.hint.id === 't2', 'points at the entry the bank does not have');
ok(cmp('1010', 900, { acks: { 1010: 130 } }).state === 'known' && cmp('1010', 901, { acks: { 1010: 130 } }).state === 'off', 'a known difference is told again once it changes');
c = BC.compare([{ bankAccId: 'b', acct: '1010', name: 'n', balance: { current: 500, currency: 'CAD' }, rows: [] }], { items: [it('t9', '2026-12-05', '1010', -30, { txn: { statement_line_id: 's' } })], accMap: am, overrides: new Map(), acks: {}, today: '2026-12-31' })[0];
ok(c.hint.kind === 'opening' && c.hint.amount === 530, 'missing opening balance, with the amount');
c = BC.compare([{ bankAccId: 'b', acct: '1010', name: 'n', balance: { current: 500, currency: 'CAD' }, rows: [nl(10, { line: { date: '2026-03-02' } })] }], { items: [], accMap: am, overrides: new Map(), acks: {}, today: '2026-12-31' })[0];
ok(c.hint.first === '2026-03-02' && c.hint.amount === 510, 'opening balance goes before the oldest new transaction');
ok(cmp('1010', 770, { rows: [nl(50)] }).maybeDup === true, 'already equal with new lines waiting → warns about typed-in ones');
ok(cmp('1010', 9000, { ov: new Map([['1010', 8000]]) }).state === 'valued' && cmp('1010', null).state === 'none' && cmp('1010', 5, { balance: { current: 5, currency: 'USD' } }).state === 'none', 'valued, missing and foreign balances');
const du = BC.dues([{ acct: 'a', due: '2027-01-05', min: 10, stmt: 300, stmtDate: '2026-12-12', paid: 300, paidDate: '2026-12-20' }, { acct: 'b', due: '2027-01-03', min: 10, stmt: 300, stmtDate: '2026-12-12', paid: 50, paidDate: '2026-12-01' }, { acct: 'c', due: '2026-10-01', min: 1 }, { acct: 'd', due: '' }], '2026-12-31');
ok(du.map((x) => x.acct + x.days + x.done).join() === 'b3false,a5true', 'due dates: nearest first, paid ones marked, stale ones dropped');
const ch = BC.debtChanges([{ acct: '2010', apr: 19.99, min: 10 }, { acct: 'L', apr: 4.2, min: 2100 }], [{ acct: '2010', limit: 5000 }], { 2010: { apr: 19.99, limit: 3000 } }, new Set(['L']));
ok(JSON.stringify(ch.map((x) => [x.acct, x.to])) === JSON.stringify([['2010', { limit: 5000, min: 10 }], ['L', { apr: 4.2 }]]), 'only what differs; a scheduled loan keeps its own payment');
console.log(bad ? bad + ' of ' + n + ' FAILED' : 'bank tests passed (' + n + ' checks)'); process.exit(bad ? 1 : 0);
