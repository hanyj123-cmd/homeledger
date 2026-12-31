// 은행 연결(Plaid) — 서버(apps-script/BankApi.gs) 호출과 계산. 화면은 bankui.js.
// 은행 비밀번호와 연결 토큰은 이 앱에 오지 않습니다. 로그인은 Plaid 페이지에서 하고, 토큰은 서버에만 있습니다.
import { CONFIG } from './config.js';
import { getToken } from './auth.js';
import * as M from './meta.js';
import * as Lg from './ledger.js';
import { last4List } from './receipts.js';
import { isPending } from './pending.js';

export const MAP_KEY = 'meta.bank';   // { 은행 계좌 id: { acct: 장부 계좌 id, flip: 부호 반대로 } }
export const OVERLAP_DAYS = 7;        // 마지막으로 가져온 날보다 이만큼 앞에서부터 다시 읽기 (늦게 확정된 거래를 놓치지 않게. 이미 있는 건 중복으로 제외)
export const RANGES = [['auto', 'Since last import (마지막 이후)'], ['30', '30 days (30일)'], ['90', '90 days (90일)'], ['180', '180 days (180일)'], ['365', '1 year (1년)'], ['730', '2 years (2년)']];

export const SERVER_VERSION = 6;      // BankApi.gs 의 BANK_VERSION_ 와 같아야 함

const STEP = [
  [/credentials|username|password/, 'the bank user name and password', '은행 아이디·비밀번호를 넣는 단계'],
  [/code|questions|selections|device|recaptcha/, 'the bank security check', '은행 인증번호 확인 단계'],
  [/oauth/, 'the bank website sign-in', '은행 홈페이지 로그인 단계'],
  [/account_selection/, 'choosing the accounts', '계좌를 고르는 단계'],
  [/institution_not/, 'finding the bank', '은행을 찾는 단계']
];
/** 끝나지 않은 은행 로그인이 어디에서 멈췄는지 한 문장으로 */
export function attemptText(a) {
  if (!a) return '';
  if (a.state === 'unopened') return 'The bank sign-in page has not been opened yet (은행 로그인 페이지를 아직 열지 않았어요)';
  if (a.state === 'open') return 'The bank sign-in is not finished. Go on to the last screen of the Plaid page, then check again (은행 로그인이 아직 끝나지 않았어요. Plaid 페이지에서 마지막 완료 화면까지 간 뒤 다시 확인해 주세요)';
  const s = STEP.find((x) => x[0].test(a.step || ''));
  const why = a.reason ? ' Plaid: ' + String(a.reason).replace(/[()]/g, ' ') : '';
  return 'The sign-in page was closed before the bank was connected' + (s ? ', at ' + s[1] : '') + '.' + (why || ' Please connect again.')
    + ' (은행이 연결되기 전에 로그인 페이지가 닫혔어요' + (s ? '. 멈춘 곳은 ' + s[2] + '예요' : '') + '.' + (why ? why + '.' : '') + ' 다시 연결해 주세요)';
}

const MSG = {
  auth: 'Your sign-in expired. Sign in again at the top (로그인이 만료됐어요. 위쪽 로그인 버튼을 다시 눌러 주세요)',
  denied: 'This Google account is not allowed. Add it to BANK_ALLOWED_EMAILS in Apps Script (허용되지 않은 계정이에요. Apps Script 의 BANK_ALLOWED_EMAILS 에 이메일을 넣어 주세요)',
  wait: 'The bank is still preparing your transactions. Try again in a few minutes (은행이 거래를 준비하고 있어요. 몇 분 뒤에 다시 눌러 주세요)',
  login: 'The bank wants you to sign in again (은행이 다시 로그인하라고 해요. 「다시 로그인」을 눌러 주세요)',
  limit: 'All trial connections are used (무료 연결을 모두 썼어요)',
  rate: 'Too many requests. Try again in a minute (요청이 많아요. 1분 뒤에 다시 눌러 주세요)',
  setup: 'The server does not have the bank code yet (서버에 은행 연결 코드가 아직 없어요)'
};

export async function call(action, body, fetchFn) {
  const fail = (code, detail) => { const e = new Error(MSG[code] || detail || 'Server error (서버 오류)'); e.code = code; throw e; };
  const token = getToken();
  if (!token) fail('auth');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  let data;
  try {
    const res = await (fetchFn || fetch)(CONFIG.RECEIPT_API_URL, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(Object.assign({}, body, { action, token })), signal: ctl.signal
    });
    data = await res.json();
  } catch (e) {
    fail('offline', 'Could not reach the server. Check the connection and try again (서버에 연결하지 못했어요. 인터넷을 확인하고 다시 눌러 주세요)');
  } finally { clearTimeout(timer); }
  if (!data || data.bank !== true) fail('setup');            // BankApi.gs 가 아니라 예전 코드가 대답함
  if (data.ok !== true) fail(data.code || 'server', data.error);
  return data;
}

/** 은행 계좌 → 장부 계좌 짝 */
export function readMap(settings) {
  const m = M.readJson(settings, MAP_KEY, {});
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}
export function mapRow(settings, bankAccId, patch, now) {
  const m = readMap(settings);
  m[bankAccId] = Object.assign({}, m[bankAccId], patch);
  return M.metaRow(settings, MAP_KEY, m, 'bank', now);
}
export const acctTitle = (a) => a.name + (a.mask ? ' ••' + a.mask : '');

// 새 거래 중 "제외"를 고른 것들의 고유번호 (다음에 또 새 거래로 뜨지 않게). 계좌마다 한 줄, 최근 200개
const skipKey = (bankAccId) => 'bank.skip.' + bankAccId;
export function readSkips(settings, bankAccId) {
  const v = M.readJson(settings, skipKey(bankAccId), []);
  return new Set((Array.isArray(v) ? v : []).map(String));
}
/** add = 이번에 제외한 id 들, drop = 제외했다가 이번에 가져온 id 들. 바뀐 게 없으면 null */
export function skipRow(settings, bankAccId, add, drop, now) {
  const cur = readSkips(settings, bankAccId);
  const next = new Set(cur);
  drop.forEach((x) => next.delete(x));
  add.forEach((x) => next.add(x));
  if (next.size === cur.size && Array.from(next).every((x) => cur.has(x))) return null;
  return M.metaRow(settings, skipKey(bankAccId), Array.from(next).slice(-200), 'bank', now);
}
const bankCode = (text) => { const b = BANKS.find((x) => x[0].test(text || '')); return b ? b[1] : ''; };
/** 끝 4자리가 하나만 맞으면 그 계좌를 미리 골라 둡니다 (저장은 가져올 때). 은행이 다르면 우연히 같은 번호이므로 고르지 않음 */
export function suggest(bankAcc, accounts, institution) {
  const mask = String((bankAcc && bankAcc.mask) || '');
  if (!/^\d{4}$/.test(mask)) return '';
  const hit = (accounts || []).filter((a) => Lg.isMoneyAccount(a) && last4List(a.last4).indexOf(mask) >= 0)
    .filter((a) => { const x = bankCode(institution), y = bankCode(a.institution) || bankCode(a.name); return !x || !y || x === y; });
  return hit.length === 1 ? String(hit[0].account_id) : '';
}

const BANKS = [[/\bTD\b/i, 'TD'], [/\bRBC\b|royal bank/i, 'RBC'], [/\bCIBC\b/i, 'CIBC'], [/scotia/i, 'BNS'], [/\bBMO\b|bank of montreal/i, 'BMO'], [/\bMBNA\b/i, 'MBNA'], [/rogers/i, 'Rogers'], [/tangerine/i, 'Tangerine']];
/** 은행이 알려 준 계좌 → 계좌 추가 창에 미리 채울 값 (사용자가 고친 뒤 저장) */
export function newAccount(bankAcc, institution, accounts, owner) {
  const a = bankAcc || {};
  const sub = String(a.subtype || '').toLowerCase(), t = String(a.type || '').toLowerCase(), nm = String(a.name || '').trim();
  const loc = /line of credit|home equity/.test(sub) || /line of credit|\bLOC\b/i.test(nm);
  let type = 'ASSET', subtype = 'CHEQUING';
  if (loc) { type = 'LIABILITY'; subtype = 'LOC'; }
  else if (t === 'credit') { type = 'LIABILITY'; subtype = 'CREDIT_CARD'; }
  else if (t === 'loan') { type = 'LIABILITY'; subtype = /mortgage/.test(sub) || /mortgage/i.test(nm) ? 'MORTGAGE' : 'INSTALLMENT'; }
  else if (t === 'investment' || t === 'brokerage') subtype = 'INVESTMENT';
  else if (/savings|cd|gic|money market/.test(sub) || /saving/i.test(nm)) subtype = 'SAVINGS';
  const hit = BANKS.find((b) => b[0].test(institution || '')) || BANKS.find((b) => b[0].test(nm));
  const bank = hit ? hit[1] : String(institution || '').trim();
  const nice = nm === nm.toUpperCase() ? nm.toLowerCase().replace(/(^|[\s/-])([a-z])/g, (m, p, c) => p + c.toUpperCase()).replace(/\b(Td|Rbc|Cibc|Bmo|Mbna|Tfsa|Rrsp|Gic|Loc|Fhsa|Us)\b/g, (m) => m.toUpperCase()) : nm;
  let name = (bank && nice.toLowerCase().indexOf(bank.toLowerCase()) < 0 ? bank + ' ' : '') + (nice || 'Account');
  const last4 = /^\d{4}$/.test(String(a.mask || '')) ? String(a.mask) : '';
  const taken = (accounts || []).some((x) => x.type === type && String(x.name || '').trim().toLowerCase() === name.toLowerCase());
  if (taken && last4) name += ' ' + last4;
  return { type, preset: { name: name.slice(0, 60), subtype, institution: bank.slice(0, 40), last4, owner: owner || 'Joint' } };
}

/**
 * 새 계좌의 기초잔액: 지금 은행 잔액에서 이번에 가져오는 거래를 거꾸로 뺀 값.
 * bankBalance = 은행 앱에 보이는 값 (계좌는 보유액, 카드·대출은 갚을 금액), net = 이번 거래들이 이 계좌에 준 합계(장부 부호)
 */
export function openingAmount(type, bankBalance, net) {
  return Math.round((type === 'LIABILITY' ? bankBalance + net : bankBalance - net) * 100) / 100;
}

const shift = (iso, days) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
export const dayBefore = (iso) => shift(iso, -1);
/** 읽어 올 기간. auto = 이 계좌의 마지막 명세서 줄 − 7일부터 (가져온 적이 없으면 1년), 최대 2년 */
export function range(kind, accountId, stmtLines, today) {
  const oldest = shift(today, -730);
  if (kind !== 'auto') return { start: shift(today, -Number(kind)), end: today };
  const last = (stmtLines || []).filter((s) => String(s.account_id) === String(accountId) && !Lg.truthy(s.deleted) && /^\d{4}-\d{2}-\d{2}$/.test(String(s.date)) && s.date <= today)
    .reduce((m, s) => (s.date > m ? s.date : m), '');
  // 아직 확정되지 않은 거래가 있으면 그날부터 다시 읽어야 확정·취소를 알 수 있음
  const open = (stmtLines || []).filter((s) => String(s.account_id) === String(accountId) && isPending(s) && /^\d{4}-\d{2}-\d{2}$/.test(String(s.date))).map((s) => String(s.date)).sort()[0] || '';
  let start = last ? shift(last, -OVERLAP_DAYS) : shift(today, -365);
  if (open && shift(open, -1) < start) start = shift(open, -1);
  return { start: start < oldest ? oldest : start, end: today };
}
