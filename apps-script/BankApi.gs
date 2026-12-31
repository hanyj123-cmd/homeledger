/**
 * BankApi.gs — bank connection through Plaid (Home Ledger, Import tab > Bank connection).
 *
 * SETUP (one time)
 *   1. Apps Script editor: + > Script, name it BankApi, paste this whole file.
 *   2. Project Settings > Script Properties:
 *        PLAID_CLIENT_ID           from dashboard.plaid.com/developers/keys
 *        PLAID_SECRET_SANDBOX      test key
 *        PLAID_SECRET_PRODUCTION   real key
 *        BANK_ALLOWED_EMAILS       who may use it, comma separated: me@gmail.com, spouse@gmail.com
 *   3. In ReceiptApi.gs, find   function doPost(e) {   and add this as the FIRST line inside it:
 *
 *        var bank = bankRoute_(e); if (bank) return bank;
 *
 *   4. Deploy > Manage deployments > Edit (pencil) > Version: New version > Deploy.  The web app URL stays the same.
 *
 * SECURITY
 *   - Every bank request checks the Google sign-in here, on its own: the token must have been issued to this app
 *     (client id) and the e-mail must be in BANK_ALLOWED_EMAILS. With no list set, everything is refused.
 *   - Plaid keys and bank access tokens stay in Script Properties. They are never sent to the browser, the sheet or the repo.
 *   - Read only: the only Plaid products used are `transactions` (with balances) and `liabilities` (card and loan terms).
 *     Nothing here can move money.
 *
 * The bank sign-in happens on Plaid's own page (Hosted Link), so no bank password passes through the app or this script.
 */

var BANK_CLIENT_ID_ = '73033444727-eihfhc1s2pnls6uqo677202nl88fpm4i.apps.googleusercontent.com';   // same public id as js/config.js
var BANK_HOSTS_ = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };
var BANK_VERSION_ = 6;                // the app asks for a new paste when this is too old
var BANK_MAX_ITEMS_ = 10;             // Plaid Trial plan: 10 connections in total, removing one does not free it
var BANK_DAYS_ = 730;                 // history asked for when a bank is first connected: Plaid's maximum, 2 years (cannot be changed later)
var BANK_PENDING_KEY_ = 'BANK_PENDING';
var BANK_USED_KEY_ = 'BANK_USED_PRODUCTION';
var BANK_ITEM_PREFIX_ = 'BANK_ITEM_';

/** Returns a JSON response for bank* actions, or null so the existing doPost carries on. */
function bankRoute_(e) {
  var p;
  try { p = JSON.parse(e.postData.contents); } catch (err) { return null; }
  if (!p || !/^bank[A-Z]/.test(String(p.action || ''))) return null;
  var out;
  try {
    var who = bankAuth_(p.token);
    if (p.action === 'bankStatus') out = bankStatus_();
    else if (p.action === 'bankLink') out = bankLink_(p, who);
    else if (p.action === 'bankFinish') out = bankFinish_(who);
    else if (p.action === 'bankTxns') out = bankTxns_(p);
    else if (p.action === 'bankLoans') out = bankLoans_(p);
    else if (p.action === 'bankRemove') out = bankRemove_(p);
    else throw bankError_('bad_request', 'Unknown bank action');
    out.ok = true;
  } catch (err2) {
    out = { ok: false, code: err2.code || 'server', error: String(err2.message || err2).slice(0, 300) };
  }
  out.bank = true;                    // tells the app that this file answered
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function bankError_(code, message) { var e = new Error(message); e.code = code; return e; }
function bankProps_() { return PropertiesService.getScriptProperties(); }

// ───────── who is asking ─────────

function bankAuth_(token) {
  if (!token) throw bankError_('auth', 'Sign in first');
  var allowed = String(bankProps_().getProperty('BANK_ALLOWED_EMAILS') || '').toLowerCase().split(/[\s,;]+/).filter(String);
  if (!allowed.length) throw bankError_('config', 'BANK_ALLOWED_EMAILS is not set in Script Properties');
  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(token), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw bankError_('auth', 'Sign-in expired');
  var info = JSON.parse(res.getContentText());
  if (info.aud !== BANK_CLIENT_ID_) throw bankError_('auth', 'This sign-in belongs to another app');
  var email = String(info.email || '').toLowerCase();
  if (!email || String(info.email_verified) !== 'true' || allowed.indexOf(email) < 0) throw bankError_('denied', 'This account is not in BANK_ALLOWED_EMAILS');
  return email;
}

// ───────── Plaid ─────────

function bankSecret_(env) {
  return bankProps_().getProperty(env === 'production' ? 'PLAID_SECRET_PRODUCTION' : 'PLAID_SECRET_SANDBOX') || '';
}

function plaid_(env, path, body) {
  if (!BANK_HOSTS_[env]) throw bankError_('bad_request', 'Unknown environment');
  var id = bankProps_().getProperty('PLAID_CLIENT_ID'), secret = bankSecret_(env);
  if (!id || !secret) throw bankError_('config', 'Plaid keys for ' + env + ' are not set in Script Properties');
  var res = UrlFetchApp.fetch(BANK_HOSTS_[env] + path, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'PLAID-CLIENT-ID': id, 'PLAID-SECRET': secret }, payload: JSON.stringify(body || {})
  });
  var data;
  try { data = JSON.parse(res.getContentText()); } catch (e) { throw bankError_('server', 'Plaid answered with HTTP ' + res.getResponseCode()); }
  if (res.getResponseCode() !== 200) {
    var c = String(data.error_code || '');
    var code = c === 'PRODUCT_NOT_READY' ? 'wait'
      : /^(ITEM_LOGIN_REQUIRED|PENDING_EXPIRATION|PENDING_DISCONNECT|ACCESS_NOT_GRANTED|USER_PERMISSION_REVOKED)$/.test(c) ? 'login'
      : /^(INVALID_API_KEYS|UNAUTHORIZED_ENVIRONMENT)$/.test(c) ? 'config'
      : /RATE_LIMIT/.test(c + data.error_type) ? 'rate' : 'plaid';
    var err = bankError_(code, 'Plaid: ' + (data.error_message || c || res.getResponseCode()));
    err.plaid = c;
    throw err;
  }
  return data;
}

// ───────── saved connections (one Script Property each) ─────────

function bankItems_() {
  var all = bankProps_().getProperties(), out = [];
  Object.keys(all).forEach(function (k) {
    if (k.indexOf(BANK_ITEM_PREFIX_) === 0) { try { out.push(JSON.parse(all[k])); } catch (e) { /* skip a broken one */ } }
  });
  return out.sort(function (a, b) { return a.at < b.at ? -1 : 1; });
}
function bankSave_(it) { bankProps_().setProperty(BANK_ITEM_PREFIX_ + it.id, JSON.stringify(it)); }
function bankItem_(id) {
  var s = bankProps_().getProperty(BANK_ITEM_PREFIX_ + String(id || ''));
  if (!s) throw bankError_('bad_request', 'This bank connection no longer exists');
  return JSON.parse(s);
}
function bankPending_() { try { return JSON.parse(bankProps_().getProperty(BANK_PENDING_KEY_) || '[]'); } catch (e) { return []; } }
function bankUsed_() { return Number(bankProps_().getProperty(BANK_USED_KEY_)) || 0; }

function bankLocked_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) throw bankError_('rate', 'Busy, try again in a moment');
  try { return fn(); } finally { lock.releaseLock(); }
}

// What the browser may see: no tokens
function bankPublic_(it) {
  return { id: it.id, env: it.env, institution: it.institution || '', accounts: it.accounts || [], days: it.days || 180, needsLogin: !!it.needsLogin, at: it.at, by: it.by || '' };
}

/** Reads the account list again from Plaid. Returns the accounts that were not there before. */
function bankRefreshAccounts_(it) {
  var before = (it.accounts || []).map(function (a) { return a.id; });
  var list = bankAccounts_(plaid_(it.env, '/accounts/get', { access_token: it.token }).accounts);
  it.listed = Date.now();
  if (list.length) it.accounts = list;
  bankSave_(it);
  return list.filter(function (a) { return before.indexOf(a.id) < 0; });
}

function bankStatus_() {
  // Once a day look whether the bank shares an account that was not there before (no new connection is used)
  bankItems_().forEach(function (it) {
    if (it.needsLogin || Date.now() - (it.listed || it.at) < 20 * 3600e3) return;
    try { bankRefreshAccounts_(it); } catch (e) { it.listed = Date.now(); if (e.code === 'login') it.needsLogin = true; bankSave_(it); }
  });
  var id = !!bankProps_().getProperty('PLAID_CLIENT_ID');
  return {
    v: BANK_VERSION_,
    ready: { sandbox: id && !!bankSecret_('sandbox'), production: id && !!bankSecret_('production') },
    used: bankUsed_(), max: BANK_MAX_ITEMS_, pending: bankPending_().length, items: bankItems_().map(bankPublic_)
  };
}

/**
 * Starts a bank sign-in and returns the address of Plaid's page.
 * With itemId: the same connection again (uses no new slot), to sign in once more or, with accounts: true, to choose which accounts are shared.
 */
function bankLink_(p, who) {
  var env = p.env === 'production' ? 'production' : 'sandbox';
  var body = {
    client_name: 'Home Ledger', language: 'en', country_codes: ['CA'],
    user: { client_user_id: bankHash_(who) }, hosted_link: { url_lifetime_seconds: 1800 }
  };
  var itemId = '';
  if (p.itemId) {
    var it = bankItem_(p.itemId);
    env = it.env; itemId = it.id; body.access_token = it.token;
    if (p.accounts) body.update = { account_selection_enabled: true };
    if (p.loans) body.additional_consented_products = ['liabilities'];
  } else {
    if (env === 'production' && bankUsed_() >= BANK_MAX_ITEMS_) throw bankError_('limit', 'All ' + BANK_MAX_ITEMS_ + ' trial connections are used');
    body.products = ['transactions'];
    body.transactions = { days_requested: BANK_DAYS_ };
    body.additional_consented_products = ['liabilities'];      // only asks for permission; banks without it still connect
  }
  var r;
  try { r = plaid_(env, '/link/token/create', body); } catch (e) {
    if (!body.additional_consented_products || p.loans || !/PRODUCT/.test(e.plaid || '')) throw e;
    delete body.additional_consented_products;                 // this Plaid account may not have it: connect without
    r = plaid_(env, '/link/token/create', body);
  }
  if (!r.hosted_link_url) throw bankError_('server', 'Plaid did not return a sign-in page');
  bankLocked_(function () {
    var list = bankPending_();
    list.push({ t: r.link_token, env: env, itemId: itemId, accounts: !!(itemId && p.accounts), at: Date.now() });
    bankProps_().setProperty(BANK_PENDING_KEY_, JSON.stringify(list.slice(-10)));
  });
  return { url: r.hosted_link_url, env: env };
}

/**
 * Collects finished sign-ins. Safe to call again and again: each one is saved once.
 * A sign-in page can be closed and opened again, so a closed attempt never ends the wait: the link is kept for
 * 6 hours (as long as Plaid keeps the result). `attempts` tells the app where each open link stands.
 */
function bankFinish_(who) {
  return bankLocked_(function () {
    var added = [], errors = [], keep = [], attempts = [], fresh = [], asked = false;
    bankPending_().forEach(function (w) {
      var age = Date.now() - w.at;
      var got, sessions, ended = false, success = false, results = [];
      try { got = plaid_(w.env, '/link/token/get', { link_token: w.t }); } catch (e) {
        if (age < 6 * 3600e3 && e.plaid !== 'INVALID_LINK_TOKEN') keep.push(w);
        errors.push(String(e.message));
        return;
      }
      sessions = got.link_sessions || [];
      sessions.forEach(function (s) {
        if (s.finished_at) { ended = true; if (!s.exit && !s.on_exit) success = true; }
        var got1 = ((s.results || {}).item_add_results || []).filter(function (r) { return r && r.public_token; });
        if (!got1.length && s.on_success && s.on_success.public_token) got1 = [{ public_token: s.on_success.public_token, institution: (s.on_success.metadata || {}).institution }];
        results = results.concat(got1);
      });
      if (w.itemId) {                                   // signing in again
        try {
          var it = bankItem_(w.itemId);
          var state = plaid_(it.env, '/item/get', { access_token: it.token });
          it.needsLogin = !!(state.item && state.item.error);
          bankSave_(it);
          if (success && !it.needsLogin) {
            if (w.accounts) asked = true;
            it.noLoans = 0;
            fresh = fresh.concat(bankRefreshAccounts_(it).map(function (a) { return a.id; }));
            added.push(it.id);
          }
          else if (age < 2100e3) { keep.push(w); attempts.push(bankAttempt_(w, sessions)); }
        } catch (e2) { errors.push(String(e2.message)); }
        return;
      }
      results.forEach(function (r) {
        var ex;
        try { ex = plaid_(w.env, '/item/public_token/exchange', { public_token: r.public_token }); } catch (e3) { errors.push(String(e3.message)); return; }
        var inst = r.institution || {};
        var rec = { id: ex.item_id, token: ex.access_token, env: w.env, institution: String(inst.name || 'Bank').slice(0, 60), accounts: [], days: BANK_DAYS_, at: Date.now(), by: who };
        bankSave_(rec);                                 // save the token first: losing it would waste a connection
        if (w.env === 'production') bankProps_().setProperty(BANK_USED_KEY_, String(bankUsed_() + 1));
        try { rec.accounts = bankAccounts_(plaid_(w.env, '/accounts/get', { access_token: rec.token }).accounts); bankSave_(rec); } catch (e4) { /* filled in by the first download */ }
        added.push(rec.id);
      });
      if (!results.length && age < 6 * 3600e3) { keep.push(w); attempts.push(bankAttempt_(w, sessions)); }
    });
    bankProps_().setProperty(BANK_PENDING_KEY_, JSON.stringify(keep));
    var out = bankStatus_();
    out.added = added; out.errors = errors; out.attempts = attempts; out.fresh = fresh; out.askedAccounts = asked;
    return out;
  });
}

/** Where one sign-in stands: 'unopened', 'open' or 'closed' (with Plaid's reason) */
function bankAttempt_(w, sessions) {
  var s = sessions.slice().sort(function (a, b) { return String(a.started_at || '') < String(b.started_at || '') ? 1 : -1; })[0];
  var out = { env: w.env, at: w.at, state: !s ? 'unopened' : s.finished_at ? 'closed' : 'open', step: '', reason: '', bank: '' };
  var x = s && (s.exit || s.on_exit);
  if (x) {
    var m = x.metadata || {}, e = x.error || {};
    out.step = String(m.status || '').slice(0, 60);
    out.bank = String((m.institution || {}).name || '').slice(0, 60);
    out.reason = String(e.display_message || e.error_message || e.error_code || '').slice(0, 200);
  }
  return out;
}

function bankAccounts_(list) {
  return (list || []).map(function (a) {
    return { id: a.account_id, name: String(a.name || a.official_name || '').slice(0, 60), mask: String(a.mask || ''), type: String(a.type || ''), subtype: String(a.subtype || '') };
  });
}

/** Transactions of one account between two dates. Pending ones are marked: they get a new id (pendingId links back) and may change once posted.
 * amount: money OUT is positive (Plaid's rule, same as the app's). */
function bankTxns_(p) {
  var it = bankItem_(p.itemId);
  var day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(String(p.start)) || !day.test(String(p.end)) || p.start > p.end) throw bankError_('bad_request', 'Bad date range');
  var lines = [], waiting = 0, waitingSum = 0, offset = 0, total = 0, accounts = null;
  try {
    do {
      var r = plaid_(it.env, '/transactions/get', {
        access_token: it.token, start_date: p.start, end_date: p.end,
        options: { account_ids: [String(p.accountId)], count: 500, offset: offset, include_original_description: true }
      });
      var page = r.transactions || [];
      total = r.total_transactions || 0;
      accounts = accounts || r.accounts;
      page.forEach(function (t) {
        if (t.pending) { waiting++; waitingSum += t.amount; }
        lines.push({ id: t.transaction_id, pending: !!t.pending, pendingId: t.pending_transaction_id || '', date: t.date, description: String(t.original_description || t.name || t.merchant_name || '').slice(0, 200), amount: t.amount, currency: t.iso_currency_code || t.unofficial_currency_code || '' });
      });
      offset += page.length;
      if (!page.length) break;
    } while (offset < total && offset < 5000);
  } catch (e) {
    if (e.code === 'login') { it.needsLogin = true; bankSave_(it); }
    throw e;
  }
  if (offset < total) throw bankError_('bad_request', 'Too many transactions, choose a shorter period');
  if (it.needsLogin || !(it.accounts || []).length) {
    it.needsLogin = false;
    if (!(it.accounts || []).length) it.accounts = bankAccounts_(accounts);
    bankSave_(it);
  }
  // Right after connecting, Plaid first has about a month and loads the rest later. Tell the app until it is complete.
  if (!it.history) {
    try {
      if (plaid_(it.env, '/transactions/sync', { access_token: it.token, count: 1 }).transactions_update_status === 'HISTORICAL_UPDATE_COMPLETE') { it.history = true; bankSave_(it); }
    } catch (e2) { /* only a hint: the transactions above are fine */ }
  }
  var acc = (accounts || []).filter(function (a) { return a.account_id === p.accountId; })[0], b = (acc && acc.balances) || {};
  return {
    env: it.env, lines: lines, waiting: waiting, waitingSum: Math.round(waitingSum * 100) / 100, loading: !it.history,
    balance: { current: bankNum_(b.current), available: bankNum_(b.available), limit: bankNum_(b.limit), currency: b.iso_currency_code || b.unofficial_currency_code || '' }
  };
}
function bankNum_(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

/**
 * Card and loan terms of one connection (rate, minimum payment, due date, last statement).
 * state: 'ok', 'consent' (the bank sign-in must allow it first), 'none' (this bank does not give it), 'wait' (still preparing)
 */
function bankLoans_(p) {
  var it = bankItem_(p.itemId);
  if (it.noLoans && Date.now() - it.noLoans < 7 * 86400e3) return { state: 'none', loans: [] };
  var r;
  try { r = plaid_(it.env, '/liabilities/get', { access_token: it.token }); } catch (e) {
    if (e.code === 'login') { it.needsLogin = true; bankSave_(it); throw e; }
    if (e.code === 'wait') return { state: 'wait', loans: [] };
    if (/CONSENT/.test(e.plaid || '')) return { state: 'consent', loans: [] };
    if (/PRODUCT|LIABILITY|NO_ACCOUNTS/.test(e.plaid || '')) { it.noLoans = Date.now(); bankSave_(it); return { state: 'none', loans: [] }; }
    throw e;
  }
  var out = [], l = r.liabilities || {};
  Object.keys(l).forEach(function (kind) {
    (Array.isArray(l[kind]) ? l[kind] : []).forEach(function (x) {
      if (!x || !x.account_id) return;
      var aprs = (x.aprs || []).filter(function (a) { return bankNum_(a.apr_percentage) !== null; });
      var buy = aprs.filter(function (a) { return a.apr_type === 'purchase_apr'; })[0] || aprs.sort(function (a, b) { return b.apr_percentage - a.apr_percentage; })[0];
      var min = [x.minimum_payment_amount, x.next_monthly_payment, x.next_payment_amount].map(bankNum_).filter(function (n) { return n !== null; })[0];
      out.push({
        id: x.account_id, kind: kind,
        apr: buy ? buy.apr_percentage : bankNum_((x.interest_rate || {}).percentage) !== null ? x.interest_rate.percentage : bankNum_(x.interest_rate_percentage),
        min: min === undefined ? null : min, due: x.next_payment_due_date || '',
        stmt: bankNum_(x.last_statement_balance), stmtDate: x.last_statement_issue_date || '',
        paid: bankNum_(x.last_payment_amount), paidDate: x.last_payment_date || '', overdue: x.is_overdue === true
      });
    });
  });
  return { state: 'ok', loans: out };
}

/** Ends the connection at Plaid and forgets its token. The ledger is not touched. */
function bankRemove_(p) {
  var it = bankItem_(p.itemId);
  try { plaid_(it.env, '/item/remove', { access_token: it.token }); } catch (e) { if (e.plaid !== 'ITEM_NOT_FOUND' && e.plaid !== 'INVALID_ACCESS_TOKEN') throw e; }
  bankProps_().deleteProperty(BANK_ITEM_PREFIX_ + it.id);
  return bankStatus_();
}

function bankHash_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s)).slice(0, 12).map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}
