// 가져오기 화면의 "은행 연결" 카드. importui.js 에서 bankCard(api) 로 불러 씁니다.
//   api = { h, toast, accounts, settings, stmtLines, saveMap(은행 계좌 id, 장부 계좌 id), addAccount(은행 계좌, 은행 연결) → 새 장부 계좌 id, checkAll() → 새 거래 목록, redraw(), onLines({lines, waiting, loading, test, bankAccId, accountId, flip, name}) }
import * as B from './bank.js';
import * as Lg from './ledger.js';
import { getToken } from './auth.js';

const S = {
  st: null, busy: '', err: '', errCode: '', msg: '',
  link: null,        // { url, env } Plaid 로그인 페이지 주소 (30분 동안 유효)
  confirm: '',       // 연결 끊기를 한 번 더 묻는 연결 id
  pick: {},          // 아직 저장하지 않은 계좌 짝
  range: 'auto', asked: false
};
export function _state() { return S; }
let redraw = () => {};
let watching = false;

async function run(label, fn) {
  if (S.busy) return;
  S.busy = label; S.err = ''; S.errCode = ''; S.msg = ''; redraw();
  try { await fn(); } catch (e) { S.err = (e && e.message) || String(e); S.errCode = (e && e.code) || ''; }
  S.busy = ''; redraw();
}
const load = () => run('Checking… (확인 중)', async () => {
  S.st = await B.call('bankStatus');
  if (S.st.pending) await finish();      // 앱을 닫은 사이에 끝난 연결 마무리
});
async function finish() {
  S.st = await B.call('bankFinish');
  const fresh = (S.st.fresh || []).length;
  if (S.st.added.length) {
    S.link = null;
    S.msg = fresh ? fresh + ' new account(s) added. Choose the ledger account below (새 계좌 ' + fresh + '개가 추가됐어요. 아래에서 장부 계좌를 골라 주세요)'
      : S.st.askedAccounts ? 'No new account was shared. Check that you ticked it on the Plaid page (새로 추가된 계좌가 없어요. Plaid 페이지에서 새 계좌에 체크했는지 확인해 주세요)'
        : 'Connected (연결됐어요)';
  }
  else if (S.st.attempts && S.st.attempts.length) S.msg = B.attemptText(S.st.attempts[S.st.attempts.length - 1]);
  if (S.st.errors.length) S.err = S.st.errors[0];
}
const check = () => run('Checking the connection… (연결을 확인하는 중)', async () => {
  await finish();
  if (!S.st.added.length && !S.st.errors.length && !S.msg) S.msg = 'Not finished yet. Complete the bank sign-in, then check again (아직 끝나지 않았어요. 은행 로그인을 마친 뒤 다시 확인해 주세요)';
});
/** 다른 화면(자산·부채 › 은행)에서 은행 로그인 페이지를 준비할 때 */
export function startLink(body) { return start(body); }
const start = (body) => run('Preparing the sign-in page… (로그인 페이지 준비 중)', async () => { S.link = Object.assign(await B.call('bankLink', body), { accounts: !!body.accounts }); });

// 은행 로그인 페이지에 다녀오면 저절로 확인
function watch() {
  if (watching || typeof document === 'undefined') return;
  watching = true;
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.link && S.link.opened && !S.busy) check(); });
}

export function bankCard(api) {
  const { h } = api;
  redraw = api.redraw;
  watch();
  const card = h('section', { class: 'card bank-card', id: 'bank-card', 'aria-label': 'Bank connection (은행 연결)' }, h('h3', null, 'Bank connection (은행 연결)'));
  const add = (...k) => card.append(...k.filter(Boolean));
  const btn = (label, onclick, o) => h('button', Object.assign({ type: 'button', class: 'btn secondary sm', disabled: !!S.busy, onclick }, o || {}), label);

  if (!getToken()) { add(h('p', { class: 'hint' }, 'Sign in at the top to use this (위쪽에서 로그인하면 쓸 수 있어요)')); return card; }
  if (!S.asked) { S.asked = true; setTimeout(load, 0); }

  if (S.busy) add(h('p', { class: 'note', role: 'status', id: 'bank-busy' }, S.busy));
  if (S.msg) add(h('p', { class: 'note', role: 'status', id: 'bank-msg' }, S.msg));
  if (S.err) add(h('p', { class: 'err', role: 'alert', id: 'bank-err' }, S.err));
  if (!S.st) {
    if (S.errCode === 'setup') add(h('p', { class: 'hint' }, 'Add BankApi.gs to Apps Script and deploy a new version (Apps Script 에 BankApi.gs 를 넣고 새 버전으로 배포해 주세요)'));
    if (!S.busy) add(h('div', { class: 'btnrow' }, btn('Check again (다시 확인)', load, { id: 'bank-retry' })));
    return card;
  }

  const st = S.st;
  if (S.link) {
    const real = S.link.env === 'production';
    const a = h('a', { class: 'btn', id: 'bank-open', href: S.link.url, target: '_blank', rel: 'noopener noreferrer', onclick: () => { S.link.opened = true; } }, 'Open the bank sign-in page (은행 로그인 페이지 열기)');
    add(h('div', { class: 'bank-link', id: 'bank-link' },
      S.link.accounts ? h('p', { id: 'bank-link-acc' }, 'Tick the new account on the Plaid page and leave the others ticked. An account you untick is no longer read (Plaid 페이지에서 새 계좌에 체크하고, 이미 체크된 계좌는 그대로 두세요. 체크를 풀면 그 계좌는 더 이상 가져오지 않아요)') : null,
      h('p', null, real
        ? 'Sign in to your bank on the Plaid page, then come back here within 30 minutes (Plaid 페이지에서 은행에 로그인하고 30분 안에 이 화면으로 돌아오세요)'
        : 'On the test page choose any bank, then user_good and pass_good. Never type a real password there (연습용 페이지에서 아무 은행이나 고르고 아이디 user_good, 비밀번호 pass_good 을 넣으세요. 진짜 비밀번호는 넣지 마세요)'),
      h('div', { class: 'btnrow' }, a, btn('Done, check (다 했어요, 확인)', check, { id: 'bank-check', class: 'btn secondary' }), btn('Cancel (취소)', () => { S.link = null; redraw(); }, { class: 'btn secondary' }))));
    return card;
  }

  if ((st.v || 1) < B.SERVER_VERSION) add(h('p', { class: 'err', id: 'bank-old' }, 'BankApi.gs in Apps Script is an older copy. Paste the new one and deploy a new version (Apps Script 의 BankApi.gs 가 예전 코드예요. 새 코드로 바꾸고 새 버전으로 배포해 주세요)'));
  const map = B.readMap(api.settings);
  const items = st.items || [];
  if (items.length) {
    add(h('label', { class: 'field bank-range' }, h('span', { class: 'lbl' }, 'Period (기간)'),
      h('select', { id: 'bank-range', onchange: (e) => { S.range = e.target.value; } }, B.RANGES.map((r) => h('option', { value: r[0], selected: r[0] === S.range }, r[1])))));
  }
  const mapped = items.some((it) => it.env === 'production' && (it.accounts || []).some((a) => map[a.id] && map[a.id].acct));
  if (mapped) {
    add(h('div', { class: 'btnrow bank-all' }, btn('Check all accounts (모든 계좌 새 거래 확인)', () => run('Checking for new transactions… (새 거래를 확인하는 중)', async () => {
      const list = await api.checkAll();
      S.busy = '';
      if (list.length) api.onLines(list[0]); else S.msg = 'No new transactions (새 거래가 없어요)';
    }), { id: 'bank-all', class: 'btn' })),
    h('p', { class: 'hint' }, 'New transactions are also checked when you open the app (앱을 열면 새 거래를 저절로 확인해서 알려 드려요)'));
  }
  items.forEach((it) => {
    const test = it.env !== 'production';
    const box = h('div', { class: 'bank-item', 'data-item': it.id },
      h('div', { class: 'bank-head' },
        h('b', null, it.institution, test ? h('span', { class: 'bank-test' }, 'Test (연습용)') : null),
        it.needsLogin
          ? btn('Sign in again (다시 로그인)', () => start({ itemId: it.id }), { class: 'btn sm' })
          : btn('Disconnect (연결 끊기)', () => { S.confirm = it.id; redraw(); }, { class: 'btn danger sm' })));
    if (S.confirm === it.id) {
      box.append(h('div', { class: 'bank-link', role: 'alert' },
        h('p', null, test
          ? 'Remove the test bank (연습용 은행을 지울까요?)'
          : 'Transactions already in the ledger stay. Connecting this bank again uses another of the ' + st.max + ' free connections (장부에 들어온 거래는 그대로 남아요. 다시 연결하면 무료 연결 ' + st.max + '개 중 하나를 또 써요)'),
        h('div', { class: 'btnrow' },
          btn('Disconnect (연결 끊기)', () => run('Disconnecting… (연결을 끊는 중)', async () => { S.confirm = ''; S.st = await B.call('bankRemove', { itemId: it.id }); }), { class: 'btn danger', id: 'bank-remove-yes' }),
          btn('Keep it (그대로 두기)', () => { S.confirm = ''; redraw(); }, { class: 'btn secondary' }))));
    }
    (it.accounts || []).forEach((a) => box.append(accountRow(it, a, test)));
    if (!(it.accounts || []).length) box.append(h('p', { class: 'hint' }, 'The bank has not sent its account list yet (은행이 아직 계좌 목록을 보내지 않았어요)'));
    if ((st.v || 1) >= 4 && it.days < 365) box.append(h('p', { class: 'hint' }, 'This bank was connected with ' + it.days + ' days of history. For older ones import a CSV file (이 은행은 과거 ' + it.days + '일까지만 받을 수 있어요. 더 옛날 거래는 CSV 파일로 가져오세요)'));
    if (!it.needsLogin && (st.v || 1) >= 3) box.append(btn('Add an account from this bank (이 은행 계좌 추가)', () => start({ itemId: it.id, accounts: true }), { class: 'btn secondary sm bank-more' }));
    add(box);
  });

  function accountRow(it, a, test) {
    const saved = map[a.id] || {};
    const known = (id) => id && api.accounts.some((x) => String(x.account_id) === String(id));
    const cur = S.pick[a.id] !== undefined ? S.pick[a.id] : known(saved.acct) ? String(saved.acct) : B.suggest(a, api.accounts, it.institution);
    const title = B.acctTitle(a);
    const sel = h('select', { class: 'bank-acct', 'aria-label': title + ' — Ledger account (장부 계좌)', onchange: (e) => { if (e.target.value === '+') { addNew(); return; } S.pick[a.id] = e.target.value; redraw(); } },
      h('option', { value: '' }, 'Choose the ledger account… (장부 계좌 고르기)'),
      api.accounts.map((x) => h('option', { value: x.account_id, selected: String(x.account_id) === cur }, Lg.accLabel(x))),
      test ? null : h('option', { value: '+' }, '+ Add as a new account… (가계부에 새 계좌로 추가)'));
    // 가계부에 없는 계좌: 은행이 알려 준 내용으로 계좌 추가 창을 채우고, 저장하면 바로 짝지음
    async function addNew() {
      const id = await api.addAccount(a, it);
      if (id) { S.pick[a.id] = id; S.msg = 'Account added. Now get its transactions (계좌를 추가했어요. 이제 거래를 가져오세요)'; S.err = ''; }
      redraw();
    }
    const get = () => run('Reading from the bank… (은행에서 읽는 중)', async () => {
      const r = B.range(S.range, cur, test ? [] : api.stmtLines, Lg.todayStr());
      const d = await B.call('bankTxns', { itemId: it.id, accountId: a.id, start: r.start, end: r.end }).catch((e) => { if (e.code === 'login') it.needsLogin = true; throw e; });
      if (!test && String(saved.acct || '') !== cur) await api.saveMap(a.id, cur);   // 짝을 기억해야 새 거래를 저절로 확인할 수 있음
      S.busy = '';
      api.onLines({ lines: d.lines, waiting: d.waiting, waitingSum: (saved.flip ? -1 : 1) * (d.waitingSum || 0), start: r.start, loading: !!d.loading, balance: d.balance, test: d.env !== 'production', bankAccId: a.id, accountId: cur, flip: !!saved.flip, name: it.institution + ' · ' + title + ' · ' + r.start + ' – ' + r.end });
    });
    return h('div', { class: 'bank-row' },
      h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, title), sel),
      !cur && !test ? btn('Add to the ledger (가계부에 새로 추가)', addNew, { class: 'btn secondary sm bank-new' }) :
      btn('Get transactions (거래 가져오기)', get, { class: 'btn sm bank-get', disabled: !!S.busy || !cur || it.needsLogin }));
  }

  const real = st.ready.production, room = st.used < st.max;
  if (!real && !st.ready.sandbox) add(h('p', { class: 'hint' }, 'Plaid keys are missing in Apps Script (Apps Script 에 Plaid 키가 없어요)'));
  add(h('div', { class: 'btnrow' },
    st.ready.sandbox && !items.some((i) => i.env !== 'production') ? btn('Try with a test bank (연습용 은행으로 시험)', () => start({ env: 'sandbox' }), { id: 'bank-test', class: 'btn secondary' }) : null,
    real ? btn('Connect a bank (은행 연결하기)', () => start({ env: 'production' }), { id: 'bank-add', class: 'btn', disabled: !!S.busy || !room }) : null,
    btn('Refresh (새로고침)', load, { id: 'bank-refresh', class: 'btn secondary' })));
  if (real) add(h('p', { class: 'hint', id: 'bank-used' }, 'Free connections used: ' + st.used + ' of ' + st.max + '. Do not connect the same bank login twice (무료 연결 ' + st.max + '개 중 ' + st.used + '개를 썼어요. 같은 은행 로그인을 두 번 연결하지 마세요)'));
  return card;
}
