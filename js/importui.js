// 명세서 가져오기 화면. ui.js 에서 render(api) 로 불러 씁니다.
//   api = { h, toast, state, fmt, accounts, accMap, data, items, reload, goToTxns }
import * as L from './importer.js';
import * as Lg from './ledger.js';
import * as sync from './sync.js';
import { openRemember } from './rememberui.js';
import { SOURCE_LABEL, askAI } from './categorize.js';
import { CONFIG } from './config.js';
import * as R from './receipts.js';
import * as B from './bank.js';
import * as M from './meta.js';
import { bankCard } from './bankui.js';
import * as Inbox from './bankinbox.js';
import * as P from './pending.js';

// 화면이 바뀌어도 작업 중이던 내용을 유지합니다.
const S = {
  accountId: '', fileName: '', kind: '', rows: [], profile: null, profileFrom: '', promptYear: String(new Date().getFullYear()),
  parsed: null, preview: [], busy: false, error: '', libs: null, done: null, aiBusy: false, aiMsg: '', imgRaw: [], imgFlip: false, reading: '',
  bank: null,     // 은행에서 받아 온 거래 { lines, waiting, test(연습용), bankAccId, name }
  live: null,     // 지금 화면에 붙어 있는 draw (기다리는 동안 화면이 새로 그려져도 결과가 제자리에 나오게)
  pending: null   // 거래 탭의 Screenshot 버튼에서 넘어온, 아직 안 읽은 스크린샷
};

const SHOT_ACCT_KEY = 'hl_shot_acct';   // 마지막으로 스크린샷을 가져온 계좌 (다음엔 바로 읽기)
const lastShotAcct = () => { try { return localStorage.getItem(SHOT_ACCT_KEY) || ''; } catch (e) { return ''; } };

/** 거래 탭에서 고른 스크린샷을 가져오기 화면으로 넘깁니다. 계좌를 알면 바로 읽기 시작 */
export function queueShots(files, accountId) {
  reset();
  S.pending = Array.from(files || []);
  S.accountId = String(accountId || S.accountId || lastShotAcct() || '');
}

/** "새 거래 n건" 알림에서 넘어온 계좌를 바로 미리보기로 */
export function queueBank(b) { reset(); S.queued = b; }

export function reset() {
  Object.assign(S, { fileName: '', kind: '', rows: [], profile: null, profileFrom: '', parsed: null, preview: [], busy: false, error: '', done: null, aiBusy: false, aiMsg: '', imgRaw: [], imgFlip: false, reading: '', pending: null, bank: null, queued: null, balance: '', gone: [] });
}

export function resetIfDone() { if (S.done) reset(); }

// 테스트용: 라이브러리를 직접 넣어줄 수 있습니다.
export function setLibs(libs) { S.libs = libs; }
export function _state() { return S; }

export function render(api) {
  const { h, fmt } = api;
  const root = h('div', { id: 'import-root' });
  if (S.pending && S.accountId && !api.accMap.has(String(S.accountId))) S.accountId = '';
  const saveMap = (id, acct) => sync.saveBatch({ Settings: [B.mapRow(api.data.settings, id, { acct }, Lg.nowIso())] }, ['Settings']);
  S.live = { draw, showBank, inbox, saveMap };
  if (S.queued) showBank(S.queued); else draw();
  if (S.pending && S.accountId) { const fs = S.pending; S.pending = null; onImages(fs); }
  return root;

  function draw() {
    if (S.live && S.live.draw !== draw) { S.live.draw(); return; }   // 이 화면은 이미 새로 그려짐
    root.replaceChildren();
    if (S.done) { root.append(doneCard()); return; }
    if (S.kind !== 'BANK') root.append(bankCard({
      h, toast: api.toast, accounts: moneyAccounts(), settings: api.data.settings, stmtLines: api.data.stmtLines,
      saveMap: (id, acct) => S.live.saveMap(id, acct),
      addAccount: async (acc, item) => {
        const row = await api.addAccount(B.newAccount(acc, item.institution, api.accounts, M.ownerFor(M.readAll(api.data.settings).users, item.by)));
        if (!row) return '';
        await S.live.saveMap(acc.id, String(row.account_id));
        return String(row.account_id);
      },
      checkAll: async () => { await Inbox.check(() => api.data, { force: true }); return S.live.inbox(); },
      redraw: () => S.live.draw(), onLines: (b) => S.live.showBank(b)
    }), pickCard());
    if (S.error) root.append(h('div', { class: 'err', role: 'alert', id: 'imp-err' }, S.error));
    if (S.parsed) {
      root.append(...(S.kind === 'IMAGE' || S.kind === 'BANK' ? [] : [layoutCard()]), reviewCard());
    }
  }

  // 은행에서 받아 온 거래 → 다른 가져오기와 같은 미리보기
  function showBank(b) {
    reset();
    S.bank = b; S.kind = 'BANK'; S.fileName = b.name; S.accountId = b.accountId; S.imgFlip = !!b.flip;
    if (b.balance && typeof b.balance.current === 'number' && b.balance.currency === 'CAD') S.balance = String(b.balance.current);   // 새 계좌의 기초잔액 계산에 씀
    reparse();
  }

  function inbox() { return Inbox.pending(api.data, api.items, api.accMap); }

  function moneyAccounts() { return api.accounts.filter(Lg.isMoneyAccount); }

  function pickCard() {
    const money = moneyAccounts();
    const opt = (a) => h('option', { value: a.account_id, selected: String(a.account_id) === String(S.accountId) }, Lg.accLabel(a));
    const sel = h('select', {
      id: 'imp-acct', onchange: (e) => { S.accountId = e.target.value; if (S.pending && S.accountId) { const fs = S.pending; S.pending = null; onImages(fs); return; } if (S.rows.length) loadProfileAndParse(); else if (S.kind === 'IMAGE' && S.imgRaw.length) reparse(); else draw(); }
    },
    h('option', { value: '' }, 'Select account… (계좌 선택)'),
    h('optgroup', { label: 'Assets (자산)' }, money.filter((a) => a.type === 'ASSET').map(opt)),
    h('optgroup', { label: 'Credit & loans (카드 · 대출)' }, money.filter((a) => a.type === 'LIABILITY').map(opt)));
    const file = h('input', {
      type: 'file', id: 'imp-file', accept: '.csv,.xlsx,.xls,.pdf,text/csv,image/*', multiple: true,
      onchange: (e) => { const fs = Array.from(e.target.files || []); if (fs.length) onFiles(fs); }
    });
    return h('div', { class: 'card' },
      h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Account (이 명세서의 계좌)'), sel),
      h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'File (파일: CSV · XLSX · PDF · 스크린샷)'), file),
      S.pending ? h('div', { class: 'note', id: 'imp-pending', role: 'status' }, S.pending.length + ' screenshot(s) ready — choose the account and they are read right away (스크린샷 ' + S.pending.length + '장 준비됨 — 계좌를 고르면 바로 읽어요)') : null,
      S.reading ? h('div', { class: 'note', id: 'imp-reading', role: 'status' }, S.reading) : null,
      S.fileName ? h('div', { class: 'muted small' }, S.fileName + ' · ' + S.kind + (S.kind === 'IMAGE' ? ' — read by AI: check every line (AI 가 읽었어요. 모든 줄을 꼭 확인하세요)' : '') + (S.kind === 'PDF' ? ' — best-effort: check every line (PDF는 시도형입니다. 모든 줄을 꼭 확인하세요)' : '')) : null,
      h('div', { class: 'muted small' }, 'CSV · XLSX · PDF are read on this device only (CSV · XLSX · PDF 는 이 기기에서만 읽습니다). Screenshots are sent to the AI model to be read (스크린샷은 읽기 위해 AI 모델로 전송됩니다).'));
  }

  function onFiles(files) {
    const imgs = files.filter((f) => /^image\//i.test(f.type) || /\.(png|jpe?g|heic|heif|webp)$/i.test(f.name || ''));
    if (imgs.length && imgs.length !== files.length) { S.error = 'Pick either screenshots or one CSV/XLSX/PDF file, not both (스크린샷과 CSV/XLSX/PDF 는 함께 고를 수 없어요).'; draw(); return; }
    if (imgs.length) return onImages(imgs);
    return onFile(files[0]);
  }

  // 스크린샷: 한 장씩 AI 로 읽어서 줄로 만들고, 이후는 CSV 와 같은 미리보기를 씁니다.
  async function onImages(files) {
    if (!S.accountId) { S.error = 'Select the account first (먼저 계좌를 선택하세요).'; draw(); return; }
    if (files.length > 8) { S.error = 'Up to 8 screenshots at a time (한 번에 8장까지).'; draw(); return; }
    S.error = ''; S.busy = true; S.parsed = null; S.rows = []; S.preview = [];
    try {
      const prepared = [];
      for (let i = 0; i < files.length; i++) { S.reading = 'Preparing ' + (i + 1) + '/' + files.length + '… (준비 중)'; draw(); prepared.push(await R.prepareImage(files[i], 'orig')); }
      S.reading = 'Reading ' + files.length + ' screenshot(s) with AI… (AI 가 읽는 중 — 잠시만요)'; draw();
      const res = await Promise.all(prepared.map((p) => R.parseStatementImage(p)));
      S.imgRaw = res.map((r) => ({ lines: Array.isArray(r.lines) ? r.lines : [] }));
      try { localStorage.setItem(SHOT_ACCT_KEY, String(S.accountId)); } catch (e) { /* ignore */ }
      S.fileName = files.map((f) => f.name).join(', '); S.kind = 'IMAGE';
      S.reading = '';
      if (!S.imgRaw.some((r) => r.lines.length)) { S.error = 'No transactions could be read (읽힌 거래가 없습니다). Try a sharper, uncropped screenshot (더 선명하고 잘리지 않은 화면으로 다시).'; S.parsed = null; draw(); return; }
      reparse();
    } catch (e) {
      S.reading = '';
      S.error = 'Could not read the screenshot (스크린샷을 읽지 못했습니다): ' + (e && e.message ? e.message : e);
      S.parsed = null; draw();
    } finally { S.busy = false; }
  }

  async function onFile(file) {
    if (!S.accountId) { S.error = 'Select the account first (먼저 계좌를 선택하세요).'; draw(); return; }
    S.error = ''; S.busy = true;
    try {
      const res = await L.readFileRows(file, S.libs);
      S.fileName = file.name; S.kind = res.kind; S.rows = res.rows; S.imgRaw = [];
      if (!S.rows.length) { S.error = 'No rows found (읽을 수 있는 줄이 없습니다). ' + (res.kind === 'PDF' ? 'PDF 가 스캔 이미지이거나 형식이 다를 수 있습니다. CSV/XLSX 를 권장합니다.' : ''); S.parsed = null; draw(); return; }
      loadProfileAndParse();
    } catch (e) {
      S.error = 'Could not read the file (파일을 읽지 못했습니다): ' + (e && e.message ? e.message : e);
      S.parsed = null; draw();
    } finally { S.busy = false; }
  }

  function loadProfileAndParse() {
    const row = api.data.profiles.find((p) => String(p.account_id) === String(S.accountId) && !Lg.truthy(p.deleted));
    const saved = L.profileFromRow(row);
    const guessed = L.guessProfile(S.rows);
    // 저장된 설정이 이 파일에서도 날짜를 읽을 수 있을 때만 사용
    if (saved && saved.date_col !== '') {
      const t = L.applyProfile(S.rows, saved, { filename: S.fileName, promptYear: S.promptYear });
      if (t.lines.length) { S.profile = saved; S.profileFrom = 'saved'; reparse(); return; }
    }
    S.profile = guessed; S.profileFrom = 'guessed';
    reparse();
  }

  function reparse() {
    S.error = '';
    const image = S.kind === 'IMAGE';
    const bank = S.kind === 'BANK';
    const parsed = bank ? L.linesFromBank(S.bank.lines, { flip: S.imgFlip }) : image ? L.linesFromImages(S.imgRaw, { flip: S.imgFlip }) : L.applyProfile(S.rows, S.profile, { filename: S.fileName, promptYear: S.promptYear });
    S.parsed = parsed;
    S.preview = L.buildPreview(parsed.lines, {
      accountId: S.accountId, accMap: api.accMap, accounts: api.accounts, rules: api.data.rules, 
      items: bank && S.bank.test ? [] : api.items, stmtLines: bank && S.bank.test ? [] : api.data.stmtLines, loose: image, bank,
      ignored: bank ? B.readSkips(api.data.settings, S.bank.bankAccId) : null
    });
    S.gone = bank && !S.bank.test && S.bank.start ? P.goneLines(S.preview, api.data.stmtLines, S.accountId, new Map(api.items.map((it) => [String(it.txn.txn_id), it])), { start: S.bank.start, today: Lg.todayStr() }) : [];
    draw();
  }

  // ───── 열 설정 ─────
  function layoutCard() {
    const p = S.profile;
    const n = L.colCount(S.rows);
    const info = L.headerInfo(S.rows, p.date_col === '' ? 0 : parseInt(p.date_col, 10));
    const colName = (c) => 'Col ' + (c + 1) + (info.labels[c] ? ' · ' + info.labels[c] : '');
    const colOpts = (cur, allowNone) => [allowNone ? h('option', { value: '' }, '— none (없음) —') : null]
      .concat(Array.from({ length: n }, (_, c) => h('option', { value: String(c), selected: String(c) === String(cur) }, colName(c))));
    const set = (k) => (e) => { S.profile[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value; reparse(); };
    const descSel = (idx) => {
      const cols = String(p.desc_cols || '').split(',').filter((x) => x !== '');
      return h('select', {
        id: 'imp-desc' + idx,
        onchange: (e) => {
          const cur = String(S.profile.desc_cols || '').split(',').filter((x) => x !== '');
          cur[idx] = e.target.value;
          S.profile.desc_cols = cur.filter((x) => x !== '' && x !== undefined).join(',');
          reparse();
        }
      }, colOpts(cols[idx], idx > 0));
    };
    const twoCols = !!(p.debit_col !== '' || p.credit_col !== '');
    const open = S.profileFrom === 'guessed' || (S.parsed && !S.parsed.lines.length);
    const sampleRows = S.rows.slice(0, 6);
    return h('details', { class: 'card', open: open, id: 'imp-layout' },
      h('summary', null, 'Column layout (열 설정) — ' + (S.profileFrom === 'saved' ? 'saved for this account (저장된 설정 사용 중)' : 'auto-detected (자동 추측 · 확인하세요)')),
      h('div', { class: 'two' },
        h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Date column (날짜 열)'), h('select', { id: 'imp-datecol', onchange: set('date_col') }, colOpts(p.date_col, false))),
        h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Date format (날짜 형식)'), h('select', { id: 'imp-datefmt', onchange: set('date_format') },
          [['AUTO', 'Auto (자동)'], ['MDY', 'MM/DD/YYYY'], ['DMY', 'DD/MM/YYYY'], ['YMD', 'YYYY-MM-DD']].map((o) => h('option', { value: o[0], selected: p.date_format === o[0] }, o[1]))))),
      h('div', { class: 'two' },
        h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Description (설명 열)'), descSel(0)),
        h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Description 2 (설명 열 2, 선택)'), descSel(1))),
      h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Amount layout (금액 구성)'), h('select', {
        id: 'imp-mode',
        onchange: (e) => {
          if (e.target.value === 'two') { S.profile.amount_col = ''; S.profile.debit_col = S.profile.debit_col || ''; }
          else { S.profile.debit_col = ''; S.profile.credit_col = ''; }
          S.modeTwo = e.target.value === 'two';
          draw();
        }
      }, h('option', { value: 'one', selected: !twoCols && !S.modeTwo }, 'One amount column (금액 1열)'),
      h('option', { value: 'two', selected: twoCols || !!S.modeTwo }, 'Debit + Credit columns (출금/입금 2열)'))),
      (twoCols || S.modeTwo)
        ? h('div', { class: 'two' },
          h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Debit · out (출금 열)'), h('select', { id: 'imp-debit', onchange: set('debit_col') }, colOpts(p.debit_col, true))),
          h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Credit · in (입금 열)'), h('select', { id: 'imp-credit', onchange: set('credit_col') }, colOpts(p.credit_col, true))))
        : h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Amount column (금액 열)'), h('select', { id: 'imp-amount', onchange: set('amount_col') }, colOpts(p.amount_col, true))),
      h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Rows to ignore, regex (무시할 줄 패턴)'),
        h('input', { type: 'text', id: 'imp-skip', value: p.skip_rows_regex, onchange: set('skip_rows_regex') })),
      h('div', { class: 'note' }, 'First rows of the file (파일의 첫 줄들):'),
      h('div', { class: 'rawtable' }, sampleRows.map((r) => h('div', { class: 'rawrow' }, r.slice(0, n).map((c, i) => (i ? ' | ' : '') + String(c instanceof Date ? 'date' : c).slice(0, 24)).join('')))));
  }

  // ───── 미리보기 ─────
  function reviewCard() {
    const parsed = S.parsed;
    const wrap = h('div', { id: 'imp-review' });
    if (S.kind === 'BANK') wrap.append(bankHead());
    if (parsed.needYear) {
      wrap.append(h('div', { class: 'card' },
        h('label', { class: 'field' }, h('span', { class: 'lbl' }, 'Year for dates without a year (연도가 없는 날짜의 연도)'),
          h('input', { type: 'text', id: 'imp-year', inputmode: 'numeric', value: S.promptYear, onchange: (e) => { S.promptYear = e.target.value; if (S.profile.year_source === 'COLUMN') S.profile.year_source = 'PROMPT'; reparse(); } })),
        h('div', { class: 'muted small' }, 'Tip: a file name like TD_2025_01.csv sets the year automatically (파일 이름에 2025_01 이 있으면 자동 인식).')));
    }
    if (!parsed.lines.length && S.kind === 'BANK' && !S.gone.length) {
      wrap.append(skippedNote() || '', h('div', { class: 'btnrow' }, h('button', { type: 'button', class: 'btn secondary', id: 'imp-back', onclick: () => { reset(); draw(); } }, 'Back (돌아가기)')));
      return wrap;
    }
    if (!parsed.lines.length && S.kind !== 'BANK') {
      wrap.append(h('div', { class: 'card muted' }, 'No lines could be read yet (읽힌 줄이 없습니다). Adjust the column layout above (위의 열 설정을 조정하세요).'),
        skippedNote() || '');
      return wrap;
    }
    const t = totals();
    if (S.kind === 'BANK' && S.gone.length) wrap.append(goneCard());
    const flipBox = h('label', { class: 'check' },
      h('input', { type: 'checkbox', id: 'imp-flip', checked: S.kind === 'IMAGE' || S.kind === 'BANK' ? S.imgFlip : Lg.truthy(S.profile.sign_flip), onchange: (e) => { if (S.kind === 'IMAGE' || S.kind === 'BANK') S.imgFlip = e.target.checked; else S.profile.sign_flip = e.target.checked; reparse(); } }),
      h('span', null, 'Flip sign (부호 반대로) — use if purchases show as ↑ in (사용 내역이 ↑ 로 보이면 체크)'));
    wrap.append(
      h('div', { class: 'summary' },
        stat('Out (나간 돈)', '↓ ' + fmt(t.out), 'out'),
        stat('In (들어온 돈)', '↑ ' + fmt(t.inn), 'in'),
        stat('Lines (줄)', t.count + (t.dups ? ' · dup ' + t.dups : ''), '')),
      flipBox,
      h('div', { class: 'note', id: 'imp-sum' }, sumText(t)),
      h('div', { class: 'note', id: 'imp-auto' }, autoSummary()),
      aiBox() || '',
      skippedNote() || '');
    const list = h('div', { id: 'imp-lines' });
    const targetOpts = buildTargetOptions();
    const selects = new Map();
    // 은행 연결은 겹치는 날짜를 매번 다시 읽으므로, 이미 있는 거래는 접어 둡니다
    const old = [];
    S.preview.forEach((r, i) => { if (isOld(r)) old.push([r, i]); else list.append(lineRow(r, i, targetOpts, selects)); });
    if (S.kind === 'BANK' && !list.childNodes.length) list.append(h('p', { class: 'card center', id: 'imp-none' }, 'No new transactions (새 거래가 없어요)'));
    wrap.append(list);
    // 1년치면 수백 줄이라, 펼칠 때 만듭니다
    if (old.length) wrap.append(h('details', { class: 'note', id: 'imp-old', ontoggle: (e) => { const d = e.currentTarget; if (d.open && d.children.length === 1) d.append(...old.map(([r, i]) => lineRow(r, i, targetOpts, selects))); } }, h('summary', null, 'Already in the ledger or left out before: ' + old.length + ' (이미 있거나 전에 제외한 거래 ' + old.length + '건)')));
    wrap.append(h('div', { class: 'err', id: 'imp-commit-err', role: 'alert' }),
      h('div', { class: 'btnrow' },
        h('button', { type: 'button', class: 'btn', id: 'imp-commit', disabled: !canCommit(t), onclick: onCommit }, commitLabel(t)),
        h('button', { type: 'button', class: 'btn secondary', onclick: () => { reset(); draw(); } }, 'Cancel (취소)')));
    return wrap;
  }

  // 은행 연결에서 이미 장부에 있거나 전에 제외한 줄 (사용자가 다시 넣기로 바꾸면 새 줄로 셈)
  function isOld(r) { return S.kind === 'BANK' && !P.isNewRow(r); }
  function totals() { return L.previewTotals(S.preview.filter((r) => !r.line.change && (!isOld(r) || r.action !== 'SKIP'))); }
  function leftOut() { return S.kind === 'BANK' ? S.preview.filter((r) => r.action === 'SKIP' && !isOld(r) && !r.line.change) : []; }
  // 확정되면서 바뀌었거나 사라진 거래 중 처리하기로 한 것
  function decided() { return S.kind === 'BANK' ? S.preview.filter((r) => r.line.change && r.action !== 'SKIP').length + S.gone.filter((g) => g.action !== 'WAIT').length : 0; }
  function canCommit(t) { return !isTest() && (t.news + t.matched > 0 || leftOut().length > 0 || decided() > 0); }
  function commitLabel(t) {
    const n = t.news + t.matched, x = leftOut().length, c = decided();
    if (c && !n) return 'Save ' + (c + x) + ' (' + (c + x) + '건 저장하기)';
    if (c) return 'Import ' + n + ', update ' + c + ' (' + n + '건 가져오고 ' + c + '건 고치기)';
    return !n && x ? 'Leave out ' + x + ' (' + x + '건 제외하기)' : 'Import ' + n + ' line(s) (' + n + '건 가져오기)';
  }
  // 가계부에 거래가 하나도 없는 계좌 (방금 추가한 계좌)
  function isNewAcct() { return S.kind === 'BANK' && !isTest() && api.accMap.has(String(S.accountId)) && !api.items.some((it) => it.ps.some((p) => String(p.account_id) === String(S.accountId))); }
  /** 적어 준 은행 잔액에 맞는 기초잔액 거래. 안 적었거나 0 이면 null, 잘못 적었으면 오류 */
  function openingFor(rec) {
    if (!isNewAcct() || !String(S.balance).trim() || !rec.counts.created) return null;   // 하나도 안 가져오면 기초잔액도 만들지 않음
    const bal = L.parseMoney(S.balance);
    if (bal === null || !Number.isFinite(bal)) throw new Error('Check the balance you typed (적은 잔액을 확인하세요)');
    const type = api.accMap.get(String(S.accountId)).type;
    // 은행 잔액에 펜딩이 아직 안 들어 있으면, 펜딩은 빼고 거꾸로 계산해야 확정된 뒤에 맞음
    const all = P.balanceHasPending(S.bank.balance, S.bank.waitingSum || 0, type);
    const net = S.preview.filter((r) => r.action === 'NEW' && (all || !r.line.pending)).reduce((s, r) => s - r.line.amount, 0);
    const amt = B.openingAmount(type, bal, net);
    if (!amt) return null;
    const first = S.preview.map((r) => r.line.date).sort()[0];
    const out = Lg.makeRecords(Lg.newForm({ kind: 'OPENING', date: B.dayBefore(first), amountText: String(amt), accountId: String(S.accountId), memo: 'Set from the bank balance (은행 잔액에 맞춤)' }), { accMap: api.accMap });
    if (out.error) throw new Error(out.error);
    return out;
  }
  function isTest() { return !!(S.bank && S.bank.test); }
  /** 은행 목록에서 사라졌는데 확정되지도 않은 펜딩 (주유소·호텔 승인처럼 취소된 것) */
  function goneCard() {
    return h('section', { class: 'card', id: 'imp-gone' },
      h('div', { class: 'row-title' }, 'No longer at the bank (은행에서 사라진 거래)'),
      h('div', { class: 'note' }, 'These were pending and never posted, so they were probably cancelled (확정 전에 가져왔는데 확정되지 않고 없어졌어요. 취소된 거래일 수 있어요)'),
      S.gone.map((g) => h('div', { class: 'imp-gone-row' },
        h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, (g.item && g.item.txn.merchant) || g.stmt.description_raw), h('div', { class: 'row-sub' }, g.stmt.date + ' · ' + fmt(Math.abs(Lg.num(g.stmt.amount))))),
        h('select', { class: 'imp-gone-act', 'aria-label': 'Action (처리)', onchange: (e) => { g.action = e.target.value; refreshSummaryOnly(); } },
          [['WAIT', 'Decide later (나중에 정하기)'], ['DELETE', 'Remove from the ledger (가계부에서 지우기)'], ['KEEP', 'Keep it (그대로 두기)']]
            .filter((o) => o[0] !== 'DELETE' || !(g.item && g.item.txn.receipt_id)).map((o) => h('option', { value: o[0], selected: o[0] === g.action }, o[1]))))));
  }
  function bankHead() {
    const n = S.parsed.lines.length;
    return h('div', { class: 'card', id: 'imp-bank-head' },
      h('div', { class: 'row-title' }, S.bank.name),
      h('div', { class: 'row-sub' }, n ? n + ' transactions read (거래 ' + n + '건을 읽었어요)' : 'Nothing posted in this period (이 기간에 확정된 거래가 없어요)'),
      S.bank.loading ? h('div', { class: 'note', id: 'imp-loading', role: 'status' }, 'The bank is still sending older transactions, so this may not be all. Go back and try again later before you save (은행이 과거 거래를 아직 보내는 중이라 전부가 아닐 수 있어요. 저장하지 말고 조금 뒤에 다시 가져오세요)') : null,
      S.bank.waiting ? h('div', { class: 'note', id: 'imp-pend' }, S.bank.lines.some((l) => l.pending) ? S.bank.waiting + ' pending included. Once posted they are linked by themselves, and you are asked if the amount changed (확정 전 거래 ' + S.bank.waiting + '건도 들어 있어요. 확정되면 저절로 이어지고, 금액이 바뀌면 다시 물어봐요)' : S.bank.waiting + ' pending left out (확정 전 ' + S.bank.waiting + '건은 빠져 있어요)') : null,
      isNewAcct() && n ? h('label', { class: 'field', id: 'imp-balance' },
        h('span', { class: 'lbl' }, api.accMap.get(String(S.accountId)).type === 'LIABILITY' ? 'Amount owed at the bank now (지금 은행에 갚을 금액 · 안 적어도 돼요)' : 'Balance at the bank now (지금 은행 잔액 · 안 적어도 돼요)'),
        h('input', { type: 'text', id: 'imp-bal', inputmode: 'decimal', autocomplete: 'off', value: S.balance, placeholder: '0.00', oninput: (e) => { S.balance = e.target.value; } }),
        h('span', { class: 'hint' }, 'This account is new. The opening balance is worked out from this so the ledger matches the bank. Clear it to skip (새 계좌예요. 이 금액으로 기초잔액을 계산해 은행과 맞춰요. 원하지 않으면 지우세요)')) : null,
      isTest() ? h('div', { class: 'note', id: 'imp-test' }, 'Test bank: made-up transactions, nothing can be saved (연습용 은행이에요. 가짜 거래라 장부에 저장되지 않아요)') : null);
  }

  function sumText(t) { return 'New ' + t.news + ' · Linked to existing ' + t.matched + ' · Skipped ' + t.skipped + ' (신규 ' + t.news + ' · 기존 거래와 연결 ' + t.matched + ' · 제외 ' + t.skipped + ')'; }
  function pending() { return S.preview.filter((r) => r.action === 'NEW' && String(r.target) === L.UNCATEGORIZED_ID && !r.touched); }
  function autoSummary() {
    const nw = S.preview.filter((r) => r.action === 'NEW');
    const auto = nw.filter((r) => r.source && !r.touched).length;
    const left = pending().length;
    return 'Auto-categorized ' + auto + ' · Needs your pick ' + left + ' (자동 분류 ' + auto + ' · 직접 선택 필요 ' + left + ')';
  }
  function aiBox() {
    const left = pending();
    const names = Array.from(new Set(left.map((r) => r.line.merchant).filter(Boolean)));
    if (!names.length && !S.aiMsg) return null;
    return h('div', { class: 'card', id: 'imp-ai' },
      names.length ? h('button', { type: 'button', class: 'btn secondary', id: 'imp-ai-btn', disabled: S.aiBusy, onclick: runAI },
        S.aiBusy ? 'Asking AI… (물어보는 중)' : '✨ Ask AI for the remaining ' + names.length + ' (남은 ' + names.length + '곳 AI에게 물어보기)') : null,
      names.length ? h('div', { class: 'muted small' }, 'Only store names are sent — no amounts, dates or accounts. (가게 이름만 전송됩니다. 금액·날짜·계좌는 보내지 않습니다.)') : null,
      S.aiMsg ? h('div', { class: 'note', id: 'imp-ai-msg' }, S.aiMsg) : null);
  }
  async function runAI() {
    const left = pending();
    const names = Array.from(new Set(left.map((r) => r.line.merchant).filter(Boolean)));
    S.aiBusy = true; S.aiMsg = ''; draw();
    try {
      const got = await askAI(names, api.accounts);
      let n = 0;
      S.preview.forEach((r) => {
        const g = got.get(r.line.merchant);
        if (g && r.action === 'NEW' && String(r.target) === L.UNCATEGORIZED_ID && !r.touched && g.accountId !== String(S.accountId)) { r.target = g.accountId; r.source = 'ai'; r.confidence = g.confidence; n++; }
      });
      S.aiMsg = n ? 'AI categorized ' + n + ' line(s) — please check them (AI가 ' + n + '줄을 분류했습니다. 꼭 확인하세요).' : 'AI could not decide these (AI도 판단하지 못했습니다).';
    } catch (e) {
      S.aiMsg = 'AI failed (AI 실패): ' + (e && e.message ? e.message : e);
    }
    S.aiBusy = false; draw();
  }

  function stat(label, value, cls) {
    return h('div', { class: 'stat' }, h('div', { class: 'stat-l' }, label), h('div', { class: 'stat-v ' + (cls || '') }, value));
  }

  function skippedNote() {
    const sk = (S.parsed && S.parsed.skipped) || [];
    if (!sk.length) return null;
    const bal = sk.filter((x) => /balance/.test(x.reason)).length;
    return h('details', { class: 'note', id: 'imp-skipped' },
      h('summary', null, 'Ignored rows: ' + sk.length + ' (무시된 줄 ' + sk.length + '개' + (bal ? ', 그중 잔액 줄 ' + bal + '개' : '') + ')'),
      sk.slice(0, 40).map((x) => h('div', { class: 'rawrow' }, '#' + (x.idx + 1) + ' ' + x.reason + ': ' + String(x.text).slice(0, 70))));
  }

  // 대상 계정 목록(카테고리 + 이체 상대 계좌)을 한 번만 만들고 줄마다 복사합니다.
  function buildTargetOptions() {
    const sel = h('select');
    const acc = api.accounts.filter((a) => Lg.isActive(a));
    const grp = (label, list) => {
      if (!list.length) return;
      sel.append(h('optgroup', { label }, list.map((a) => h('option', { value: a.account_id }, Lg.accLabel(a)))));
    };
    const exp = acc.filter((a) => a.type === 'EXPENSE');
    Lg.GROUP_ORDER.forEach((g) => grp(Lg.GROUP_LABELS[g] || g, exp.filter((a) => (a.report_group || '확인 필요') === g)));
    grp('Other expenses (기타 지출)', exp.filter((a) => Lg.GROUP_ORDER.indexOf(a.report_group || '확인 필요') < 0));
    grp('Income (수입)', acc.filter((a) => a.type === 'INCOME'));
    grp('Transfer to account (계좌 이체 · 카드 대금)', acc.filter((a) => Lg.isMoneyAccount(a) && String(a.account_id) !== String(S.accountId)));
    grp('Passthrough (전달 자금)', acc.filter((a) => Lg.isClearingId(a.account_id)));
    return sel;
  }

  function lineRow(r, i, targetOpts, selects) {
    const ln = r.line;
    const out = ln.amount > 0;
    const actions = [['NEW', 'New (신규 거래)']];
    const ch = ln.change;
    if (r.match) actions.unshift(['MATCH', 'Link to existing (기존 거래와 연결)']);
    actions.push(['SKIP', ln.dup ? 'Skip — duplicate (중복·제외)' : 'Skip (제외)']);
    if (ln.dup) { actions.splice(0, actions.length, ['SKIP', 'Skip — already imported (이미 가져옴)'], ['NEW', 'Import anyway (그래도 가져오기)']); }
    if (ch) actions.splice(0, actions.length, ...(ch.editable ? [['UPDATE', 'Use the new amount (새 금액으로 고치기)']] : []), ['KEEP', 'Keep my amount (적어 둔 금액 그대로)'], ['SKIP', 'Later (나중에)']);
    const tSel = targetOpts.cloneNode(true);
    tSel.value = r.target;
    tSel.className = 'imp-target';
    tSel.setAttribute('aria-label', 'Category (카테고리)');
    tSel.addEventListener('change', () => {
      r.target = tSel.value; r.touched = true; r.source = 'user'; setBadge();
      const norm = Lg.normMerchant(ln.merchant);
      if (norm) S.preview.forEach((o, j) => {
        if (o !== r && !o.touched && o.action === 'NEW' && Lg.normMerchant(o.line.merchant) === norm) {
          o.target = r.target; o.source = 'user';
          const s2 = selects.get(j);
          if (s2) { s2.value = r.target; s2.closest('.imp-line').classList.remove('review'); }
        }
      });
      tSel.closest('.imp-line').classList.toggle('review', tSel.value === L.UNCATEGORIZED_ID);
      const au = root.querySelector('#imp-auto'); if (au) au.textContent = autoSummary();
    });
    selects.set(i, tSel);
    const aSel = h('select', {
      class: 'imp-action', 'aria-label': 'Action (처리)',
      onchange: (e) => { r.action = e.target.value; refreshSummaryOnly(); toggle(); }
    }, actions.map((a) => h('option', { value: a[0], selected: a[0] === r.action }, a[1])));
    const targetWrap = h('div', { class: 'imp-targetwrap' }, tSel);
    const matchNote = h('div', { class: 'row-sub' });
    const toggle = () => {
      targetWrap.hidden = r.action !== 'NEW';
      matchNote.textContent = r.action === 'MATCH' && r.match
        ? '→ ' + (r.match.item.txn.merchant || r.match.item.txn.memo || r.match.item.desc.categoryName) + ' · ' + r.match.item.txn.date + ' · match ' + Math.round(r.match.score * 100) + '%'
        : (r.match && r.action !== 'MATCH' ? 'possible match (유사 거래): ' + (r.match.item.txn.merchant || '') + ' ' + Math.round(r.match.score * 100) + '%' : '');
      el.classList.toggle('skipped', r.action === 'SKIP');
      if (typeof setBadge === 'function') setBadge();
    };
    const badge = h('span', { class: 'src' });
    const setBadge = () => {
      const lab = r.source && SOURCE_LABEL[r.source];
      badge.textContent = lab && r.target !== L.UNCATEGORIZED_ID ? lab : '';
      badge.className = 'src' + (r.source ? ' src-' + r.source : '');
      badge.hidden = !badge.textContent || r.action !== 'NEW';
    };
    const el = h('div', { class: 'card imp-line' + (r.target === L.UNCATEGORIZED_ID ? ' review' : '') },
      h('div', { class: 'row-main' },
        h('div', { class: 'row-title' }, ln.merchant || '(no description)'),
        h('div', { class: 'row-sub' }, ln.date + (ln.foreign ? ' · ' + ln.foreign.currency + ' ' + ln.foreign.amount : '')),
        ln.pending ? h('span', { class: 'src pend' }, 'Pending (확정 전)') : null),
      h('div', { class: 'row-amt ' + (out ? 'out' : 'in') }, (out ? '↓ ' : '↑ ') + fmt(Math.abs(ln.amount))),
      matchNote,
      ch ? h('div', { class: 'row-sub imp-change' }, 'Posted with a different amount, was ' + fmt(Math.abs(ch.from)) + ' (확정되면서 금액이 바뀌었어요. 전에는 ' + fmt(Math.abs(ch.from)) + ')') : null,
      ch && !ch.editable ? h('div', { class: 'row-sub imp-change' }, 'This entry is split, has a receipt or is not simple, so change it by hand in the Ledger (나누었거나 영수증이 붙은 거래라 거래 탭에서 직접 고쳐 주세요)') : null,
      ln.warn ? h('div', { class: 'row-sub warn-text', style: 'color:#d9822b' }, '⚠ ' + ln.warn) : null,
      ln.dupLoose ? h('div', { class: 'row-sub' }, 'Same amount and nearly the same date as one you already imported (이미 가져온 거래와 금액이 같고 날짜가 비슷해서 제외했어요)') : null,
      h('div', { class: 'two' }, aSel, targetWrap),
      badge);
    toggle(); setBadge();
    return el;
  }

  function refreshSummaryOnly() {
    const t = totals();
    const sum = root.querySelector('#imp-sum');
    if (sum) sum.textContent = sumText(t);
    const b = root.querySelector('#imp-commit');
    if (b) { b.disabled = !canCommit(t); b.textContent = commitLabel(t); }
  }

  async function onCommit() {
    if (isTest()) return;
    const errEl = root.querySelector('#imp-commit-err');
    const btn = root.querySelector('#imp-commit');
    const bad = S.preview.find((r) => r.action === 'NEW' && !api.accMap.has(String(r.target)));
    if (bad) { errEl.textContent = 'Choose a category for every new line (신규 줄마다 카테고리를 선택하세요): ' + bad.line.date + ' ' + bad.line.merchant; return; }
    btn.disabled = true;
    try {
      // 저장할 열 설정에는 실제로 쓴 연도 방식을 기록
      const prof = S.kind === 'IMAGE' || S.kind === 'BANK' ? null : Object.assign({}, S.profile);
      if (prof && S.parsed.lines.length && L.yearHintFromName(S.fileName) && prof.year_source !== 'COLUMN') prof.year_source = 'FILENAME';
      const rec = L.buildRecords(S.preview.filter((r) => !r.line.change), {
        accountId: S.accountId, accMap: api.accMap, rules: api.data.rules, profile: prof, now: Lg.nowIso()
      });
      // 이 은행 계좌가 장부의 어느 계좌인지, 부호를 뒤집었는지 기억 (다른 기기에서도 같이 씀)
      const dec = P.decide(S.preview, S.gone, Lg.nowIso());
      ['Postings', 'Transactions', 'StatementLines'].forEach((k) => rec.puts[k].push(...dec.puts[k]));
      const open0 = openingFor(rec);
      if (open0) { rec.puts.Postings.push(...open0.postings); rec.puts.Transactions.push(open0.txn); }
      if (S.bank) {
        const id = S.bank.bankAccId;
        const back = S.preview.filter((r) => r.line.ignored && r.action !== 'SKIP').map((r) => r.line.bankId);
        rec.puts.Settings = [B.mapRow(api.data.settings, id, { acct: String(S.accountId), flip: !!S.imgFlip }, Lg.nowIso()),
          B.skipRow(api.data.settings, id, leftOut().map((r) => r.line.bankId), back, Lg.nowIso())].filter(Boolean);
        rec.counts.skipped = leftOut().length;
      }
      await sync.saveBatch(rec.puts, ['Postings', 'Transactions', 'StatementLines', 'Rules', 'ImportProfiles', 'Settings']);
      const dates = S.preview.filter((r) => r.action !== 'SKIP').map((r) => r.line.date).sort();
      S.done = { counts: rec.counts, month: dates.length ? Lg.monthOf(dates[dates.length - 1]) : '', review: S.preview.filter((r) => r.action === 'NEW' && String(r.target) === L.UNCATEGORIZED_ID).length, bankAccId: S.bank ? S.bank.bankAccId : '', opening: open0 ? open0.txn.total_cad : null, dec: dec.counts };
      await api.reload();
      draw();
      if (rec.remember && rec.remember.length) await openRemember(api, rec.remember);
    } catch (e) {
      btn.disabled = false;
      errEl.textContent = 'Import failed (가져오기 실패): ' + (e && e.message ? e.message : e);
    }
  }

  function doneCard() {
    const d = S.done;
    const next = d.bankAccId ? inbox().find((b) => b.bankAccId !== d.bankAccId) : null;   // 새 거래가 남은 다음 은행 계좌
    return h('div', { class: 'card center', id: 'imp-done' },
      h('p', null, 'Imported: ' + d.counts.created + ' new, ' + d.counts.matched + ' linked, ' + d.counts.skipped + ' skipped (가져오기 완료: 신규 ' + d.counts.created + ', 연결 ' + d.counts.matched + ', 제외 ' + d.counts.skipped + ')'),
      d.dec && d.dec.updated + d.dec.removed ? h('p', { class: 'muted', id: 'imp-dec' }, 'Updated ' + d.dec.updated + ', removed ' + d.dec.removed + ' (금액 고침 ' + d.dec.updated + ', 지움 ' + d.dec.removed + ')') : null,
      typeof d.opening === 'number' ? h('p', { class: 'muted', id: 'imp-opened' }, 'Opening balance set to ' + fmt(d.opening) + ' (기초잔액을 ' + fmt(d.opening) + ' 로 맞췄어요)') : null,
      d.review ? h('p', { class: 'muted' }, d.review + ' line(s) are Uncategorized (미분류 ' + d.review + '건) — search "Uncategorized" in Transactions to fix (거래 탭에서 검색해 고치세요).') : null,
      h('div', { class: 'btnrow' },
        next ? h('button', { type: 'button', class: 'btn', id: 'imp-next', onclick: () => showBank(next) }, 'Next account, ' + next.count + ' new (다음 계좌 새 거래 ' + next.count + '건)') : null,
        h('button', { type: 'button', class: next ? 'btn secondary' : 'btn', id: 'imp-view', onclick: () => { const m = d.month; reset(); api.goToTxns(m); } }, 'View transactions (거래 보기)'),
        h('button', { type: 'button', class: 'btn secondary', id: 'imp-another', onclick: () => { reset(); draw(); } }, 'Import another (다른 파일 가져오기)')));
  }
}
