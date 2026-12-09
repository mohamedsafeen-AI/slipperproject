/**
 * ============================================================
 *  BASIC FOOTGEAR — GOOGLE APPS SCRIPT BACKEND (Code.gs)
 * ============================================================
 *  Standalone-safe database backend for the Basic Footgear
 *  store (web + Capacitor Android app) + FCM push engine.
 *
 *  Sheets managed automatically:
 *    • "Products" — id, title, category, price, image, description, stock
 *    • "Orders"   — id, name, mobile, items, size, color, price, address, status, source
 *    • "Tokens"   — Token, Timestamp                  (FCM device tokens, auto-created)
 *
 *  Endpoints (this script deployed as a WEB APP):
 *    GET  <webAppUrl>?action=products            → full product list (JSON array)
 *    GET  <webAppUrl>?action=product&id=<id>     → single product (deep-link resolution)
 *    GET  <webAppUrl>?action=orders              → full order list (JSON array)
 *    GET  <webAppUrl>?action=tokens              → all registered FCM tokens (clean JSON array of token strings)
 *    POST <webAppUrl>  body={"type":"product", id, title, category, price, image, description, stock}
 *    POST <webAppUrl>  body={"type":"order",   id, name, mobile, items, size, color, price, address, status, source}
 *         → saves the order AND broadcasts a push to every registered device
 *           AND sends a Telegram alert to the owner's chat
 *    POST <webAppUrl>  body={"type":"token",   token, platform, updated}   → Token/Timestamp upsert, NO duplicates
 *    POST <webAppUrl>  body={"type":"push",    title, body, product}   (manual broadcast, optional)
 *
 *  ONE-TIME TELEGRAM SETUP (for order alerts — do this once):
 *    Run once from the editor:  initTelegramBot()   (bottom of this file)
 *    → stores TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID in Script Properties
 *    → every new order then alerts the owner's Telegram chat automatically.
 *
 *  ONE-TIME FIREBASE SETUP (for push sending — do this once):
 *    1. Firebase Console → ⚙ Project settings → Service accounts
 *       → "Generate new private key" → downloads a JSON file
 *    2. Copy its ENTIRE content, then run once from the editor:
 *         setFcmServiceAccount('<the full JSON here>')
 *       (stores it in Script Properties as FCM_SA_JSON — never in the sheet)
 *    3. The app (@capacitor/push-notifications in the Android APK) registers
 *       device tokens automatically; every new order then pushes to all of them.
 *
 *  DEPLOY SETTINGS (critical):
 *    Deploy → Manage deployments → Edit → Version: New version
 *      Execute as: Me
 *      Who has access: Anyone        ← MUST be "Anyone"
 *    → the /exec URL stays the same (APPS_SCRIPT_URL in index.html)
 * ============================================================
 */

/** Header definitions — single source of truth for all sheets. */
var PRODUCTS_HEADER = ['id', 'title', 'category', 'price', 'image', 'description', 'stock', 'sizeStock'];
var ORDERS_HEADER = ['id', 'name', 'mobile', 'items', 'size', 'color', 'price', 'address', 'status', 'source', 'paymentMode'];
var TOKENS_HEADER = ['Token', 'Timestamp'];
// Intended live spreadsheet (user-facing): "BasicFootgear_app".
// You can PIN to the exact sheet by setting Script Property BF_SPREADSHEET_ID
// to the spreadsheet ID (the long id in the sheet URL). That is the safest
// way to guarantee the web app and Apps Script read/write the SAME sheet.
var DB_NAME = 'BasicFootgear_app';
var DB_SHEET_ID_PROP = 'BF_SPREADSHEET_ID';
var DB_SHEET_ID_PROP_LEGACY = 'BF_SHEET_ID';

/**
 * ⚠️ ONE-TIME FCM SETUP PLACEHOLDER
 * Paste your ENTIRE Firebase service-account JSON file content between the
 * backticks below, save Code.gs, then run setFcmServiceAccount() ONCE from
 * the editor (no argument needed — it reads this placeholder automatically).
 *
 *   var FCM_SA_JSON_PLACEHOLDER = `
 *   {
 *     "type": "service_account",
 *     "project_id": "your-project",
 *     "private_key": "-----BEGIN PRIVATE KEY-----\nMIIEvQ...\n-----END PRIVATE KEY-----\n",
 *     "client_email": "firebase-adminsdk-...@your-project.iam.gserviceaccount.com",
 *     ... keep EVERY field exactly as the downloaded file has ...
 *   }
 *   `;
 *
 * The parser auto-repairs newline mangling from the paste, so the
 * private_key's \n escapes survive safely. Prefer this method — or paste the
 * raw file content directly into Script Properties as key FCM_SA_JSON.
 */
var FCM_SA_JSON_PLACEHOLDER = '';   // ← paste the whole { ... } JSON here

/**
 * Standalone-safe sheet accessor.
 * Opens the bound spreadsheet when the script is container-bound; otherwise
 * opens (or creates, on first use) the "Basic Footgear DB" spreadsheet kept
 * in Script Properties. Ensures the requested sheet + header row exist.
 */
/**
 * Resolve the ONE real spreadsheet used by the live app.
 * Priority:
 *   1. Script Property BF_SPREADSHEET_ID (explicit pin to "BasicFootgear_app")
 *   2. Legacy Script Property BF_SHEET_ID (older installs)
 *   3. Active container-bound spreadsheet (if script is bound to the sheet)
 *   4. Create (last resort) a spreadsheet named DB_NAME and remember its id
 * This avoids silently creating/using a different database than the real sheet.
 */
function getSpreadsheet_() {
  var props = PropertiesService.getScriptProperties();
  var ids = [props.getProperty(DB_SHEET_ID_PROP), props.getProperty(DB_SHEET_ID_PROP_LEGACY)];
  for (var i = 0; i < ids.length; i++) {
    var id = ids[i];
    if (!id) continue;
    try {
      var ssById = SpreadsheetApp.openById(String(id).trim());
      if (ssById) return ssById;
    } catch (err) {
      // stale/wrong id - try next source instead of creating a split DB
    }
  }
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) {
    // Bind future standalone runs to this same real sheet.
    try { props.setProperty(DB_SHEET_ID_PROP, active.getId()); } catch (e) {}
    return active;
  }
  // Last resort: create the intended sheet once and persist its id.
  var created = SpreadsheetApp.create(DB_NAME);
  props.setProperty(DB_SHEET_ID_PROP, created.getId());
  return created;
}

/**
 * Standalone-safe sheet accessor. Ensures the requested sheet + header row
 * exist inside the resolved "BasicFootgear_app" spreadsheet.
 */
function getSheet_(name, header) {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sheet.getLastRow() === 0) sheet.appendRow(header);
  if (name === 'Orders') ensureOrdersColumns_(sheet);   // migrate pre-paymentMode sheets
  return sheet;
}

// One-time helper: pin this deployment to an exact Google Sheet ID.
// Run: setSpreadsheetId('YOUR_SPREADSHEET_ID_FROM_URL')
function setSpreadsheetId(id) {
  id = String(id || '').trim();
  if (!id) throw new Error('Provide the spreadsheet ID from the BasicFootgear_app URL.');
  var ss = SpreadsheetApp.openById(id); // validates access
  PropertiesService.getScriptProperties().setProperty(DB_SHEET_ID_PROP, id);
  return 'Pinned to spreadsheet: ' + ss.getName() + ' (' + id + ')';
}

/** SCHEMA MIGRATION: older deployed "Orders" sheets have 10 columns (no
 *  paymentMode). This widens the grid + header in place ONCE so the extra
 *  column never breaks reads/writes. Existing rows simply read '' (→ COD). */
function ensureOrdersColumns_(sheet) {
  var need = ORDERS_HEADER.length;
  if (sheet.getMaxColumns() < need) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), need - sheet.getMaxColumns());
  }
  var head = sheet.getRange(1, 1, 1, need).getValues()[0];
  for (var c = 0; c < need; c++) {
    if (String(head[c] || '') !== ORDERS_HEADER[c]) {
      sheet.getRange(1, c + 1).setValue(ORDERS_HEADER[c]);
    }
  }
}

/** Read every data row of a sheet below the header. */
function readRows_(sheet, width) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  return sheet.getRange(2, 1, lastRow - 1, width).getValues();
}

/** Append or update one record keyed by its id column (0). */
function upsertRow_(sheet, header, record) {
  var rows = readRows_(sheet, header.length);
  var idCol = record[0];
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === String(idCol)) {
      sheet.getRange(i + 2, 1, 1, header.length).setValues([record]);   // update in place
      return false; // updated
    }
  }
  sheet.appendRow(record);
  return true; // newly inserted
}

/** JSON response helper. */
function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ============================================================
 *  TOKENS SHEET (FCM device tokens)
 *  Header is exactly ["Token", "Timestamp"]. The sheet is
 *  created automatically on first use; if an older or foreign
 *  header row exists, it is normalised in place.
 * ============================================================
 */

/** Standalone-safe Tokens sheet accessor + header normalisation. */
function getTokensSheet_(name, header) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    var props = PropertiesService.getScriptProperties();
    var id = props.getProperty('BF_SHEET_ID');
    if (id) {
      try {
        ss = SpreadsheetApp.openById(id);
      } catch (err) {
        ss = null;   // stored id points to a deleted spreadsheet — recreate below
      }
    }
    if (!ss) {
      ss = SpreadsheetApp.create(DB_NAME);
      props.setProperty('BF_SHEET_ID', ss.getId());
    }
  }
  var sheet = ss.getSheetByName('Tokens') || ss.insertSheet('Tokens');
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(TOKENS_HEADER);                       // auto-create with headers
  } else {
    var head = sheet.getRange(1, 1, 1, Math.max(2, sheet.getLastColumn())).getValues()[0];
    if (String(head[0]).toLowerCase() !== 'token' || String(head[1] || '').toLowerCase() !== 'timestamp') {
      sheet.getRange(1, 1, 1, Math.max(2, head.length)).clearContent();
      sheet.getRange(1, 1, 1, TOKENS_HEADER.length).setValues([TOKENS_HEADER]);   // fix old header
    }
  }
  return sheet;
}

/**
 * Upsert ONE FCM token into the Tokens sheet — NO duplicates.
 * Matches on the trimmed, case-insensitive token value in column A.
 *   - new token  → append [token, timestamp]
 *   - known token→ refresh only the Timestamp cell (keeps row position)
 */
function upsertToken_(sheet, token, timestamp) {
  var t = String(token || '').trim();
  if (!t) return { saved: false, reason: 'empty token' };
  var stamp = timestamp || new Date().toISOString();
  var lastRow = sheet.getLastRow();
  var values = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, 1).getValues() : [];
  for (var i = 0; i < values.length; i++) {
    if (String(values[i][0]).trim().toLowerCase() === t.toLowerCase()) {
      sheet.getRange(i + 2, 2).setValue(stamp);   // update timestamp in place
      return { saved: true, action: 'updated' };
    }
  }
  sheet.appendRow([t, stamp]);
  return { saved: true, action: 'inserted' };
}

/* ============================================================
 *  FCM SEND ENGINE (HTTP v1 — works for ALL current Firebase
 *  projects; the legacy server-key API is retired)
 * ============================================================
 */

/**
 * ROBUST SERVICE-ACCOUNT JSON READER
 * Accepts, in order of preference:
 *   1. An argument passed from code  — string OR already-parsed object
 *   2. The in-file FCM_SA_JSON_PLACEHOLDER (editor runs pass NO argument —
 *      that was the cause of the old '"undefined" is not valid JSON' error)
 *   3. Script Properties key FCM_SA_JSON (paste the raw file there directly)
 * Also repairs the classic paste-mangling: when the file content is pasted
 * into a JS string literal, the private_key's \n escapes become REAL
 * newlines and JSON.parse dies — the repair pass re-escapes them.
 */
function parseServiceAccountJson_(raw) {
  var src = raw;
  if (src === undefined || src === null || String(src).trim() === '') {
    try {
      if (typeof FCM_SA_JSON_PLACEHOLDER !== 'undefined' && String(FCM_SA_JSON_PLACEHOLDER).trim() !== '') {
        src = FCM_SA_JSON_PLACEHOLDER;   // editor-run fallback: in-file placeholder
      }
    } catch (phErr) { /* placeholder not defined — continue to Properties */ }
  }
  if (src === undefined || src === null || String(src).trim() === '') {
    try {
      var existing = PropertiesService.getScriptProperties().getProperty('FCM_SA_JSON');
      if (existing && String(existing).trim() !== '') src = existing;   // already configured
    } catch (pErr) { /* Properties unavailable — keep going to the clear error */ }
  }
  if (src === undefined || src === null || String(src).trim() === '') {
    throw new Error('NO service-account JSON found. Run setFcmServiceAccount() one of these ways:\n' +
      '  1. Paste the ENTIRE downloaded JSON into FCM_SA_JSON_PLACEHOLDER at the TOP of Code.gs (between the backticks), save, then run setFcmServiceAccount() — no argument needed;\n' +
      '  2. OR call setFcmServiceAccount(jsonString) from code with the whole file content as the argument;\n' +
      '  3. OR paste the raw file content into Project Settings → Script Properties as key FCM_SA_JSON and run setFcmServiceAccount() to verify.');
  }
  if (typeof src === 'object') {
    try { src = JSON.stringify(src); } catch (e) { src = ''; }   // caller passed a parsed object
  }
  src = String(src).trim();
  // Strip an accidental pair of wrapping quotes ( '…' or "…" )
  if (src.length > 1 &&
      ((src.charAt(0) === '"' && src.charAt(src.length - 1) === '"') ||
       (src.charAt(0) === "'" && src.charAt(src.length - 1) === "'"))) {
    src = src.slice(1, -1).trim();
  }
  var candidates = [src, repairPastedJson_(src)];   // try as-is, then repaired
  var lastMsg = '';
  for (var i = 0; i < candidates.length; i++) {
    try {
      var parsed = JSON.parse(candidates[i]);
      if (parsed && typeof parsed === 'object') return parsed;
      lastMsg = 'not an object';
    } catch (e) {
      lastMsg = (e && e.message) || String(e);
    }
  }
  throw new Error('Service-account JSON could not be parsed (' + lastMsg +
    '). Make sure the WHOLE file content from { to } was copied with no truncation. ' +
    'Tip: paste it into FCM_SA_JSON_PLACEHOLDER at the TOP of Code.gs and run setFcmServiceAccount() again.');
}

/** Re-escape REAL newlines that ended up INSIDE JSON string values (the
 *  classic "pasted into a JS string literal" mangling of private_key). */
function repairPastedJson_(s) {
  var out = '';
  var inStr = false;
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (inStr && ch === '\\') {           // keep existing escape pairs verbatim
      out += ch + (s.charAt(i + 1) || '');
      i++;
      continue;
    }
    if (ch === '"') { inStr = !inStr; out += ch; continue; }
    if (inStr && ch === '\r') continue;   // \r\n inside a value → just the \n matters
    if (inStr && ch === '\n') { out += '\\n'; continue; }   // re-escape the mangled newline
    out += ch;
  }
  return out;
}

/**
 * One-time setup helper: run from the editor with the service-account JSON
 * (or with NO argument — it falls back to FCM_SA_JSON_PLACEHOLDER at the top
 * of this file, then to an already-saved Script Properties value).
 * Bulletproof version: full validation, 3-attempt transient retry on the
 * properties write, read-back verification and REAL error messages
 * (Apps Script hides everything as "An unknown error has occurred").
 */
function setFcmServiceAccount(json) {
  var parsed = parseServiceAccountJson_(json);
  var problems = [];
  if (!parsed.private_key || String(parsed.private_key).indexOf('BEGIN PRIVATE KEY') === -1) {
    problems.push('private_key missing or not a PEM key');
  }
  if (!parsed.client_email || String(parsed.client_email).indexOf('@') < 0) {
    problems.push('client_email missing');
  }
  if (!parsed.project_id) problems.push('project_id missing');
  if (problems.length) {
    throw new Error('Service-account JSON incomplete: ' + problems.join('; '));
  }

  // Transient Google infra hiccups ("unknown error, try again later") are
  // common on the first write — retry up to 3 times with a small backoff.
  var lastErr = null;
  for (var attempt = 0; attempt < 3; attempt++) {
    try {
      PropertiesService.getScriptProperties().setProperty('FCM_SA_JSON', typeof json === 'string' && json.trim() ? json : JSON.stringify(parsed));
      lastErr = null;
      break;
    } catch (propErr) {
      lastErr = propErr;
      Utilities.sleep(600 * (attempt + 1));
    }
  }
  if (lastErr) {
    throw new Error('Script Properties write failed after 3 attempts — wait a minute and run again. (' +
      (lastErr && lastErr.message || lastErr) + ')');
  }

  // Read back: prove the value REALLY persisted (verifies, not just "maybe").
  var check = '';
  try { check = PropertiesService.getScriptProperties().getProperty('FCM_SA_JSON') || ''; } catch (e) { check = ''; }
  if (!check) {
    throw new Error('FCM_SA_JSON read-back empty — Google Properties may still be caching; wait a minute and run again.');
  }
  // Read-back must parse too (Properties can truncate giant values silently).
  try { parseServiceAccountJson_(check); }
  catch (verifyErr) {
    throw new Error('FCM_SA_JSON was saved but does not read back as valid JSON (' +
      (verifyErr && verifyErr.message || verifyErr) +
      '). Try pasting the raw file content directly into Project Settings → Script Properties instead.');
  }
  return 'CONFIGURED OK — service account saved for project "' + parsed.project_id +
    '" (' + parsed.client_email + '). Scripts Properties now hold the key.';
}

/** OAuth2 JWT-bearer token exchange against the service account (self-caching). */
function getFcmAccessToken_(sa) {
  var props = PropertiesService.getScriptProperties();
  var now = Math.floor(Date.now() / 1000);
  var cached = props.getProperty('FCM_ACCESS');
  var exp = parseInt(props.getProperty('FCM_ACCESS_EXP') || '0', 10);
  if (cached && exp > now + 60) return cached;

  var header = Utilities.base64EncodeWebSafe(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).replace(/=+$/, '');
  var claim = Utilities.base64EncodeWebSafe(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  })).replace(/=+$/, '');
  var sig = Utilities.base64EncodeWebSafe(
    Utilities.computeRsaSha256Signature(header + '.' + claim, sa.private_key)
  ).replace(/=+$/, '');
  var assertion = header + '.' + claim + '.' + sig;

  var resp = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertion },
    muteHttpExceptions: true
  });
  var token = JSON.parse(resp.getContentText()).access_token;
  if (!token) throw new Error('OAuth token exchange failed: ' + resp.getContentText());
  props.setProperty('FCM_ACCESS', token);
  props.setProperty('FCM_ACCESS_EXP', String(now + 3500));
  return token;
}

/** Send one push message via FCM HTTP v1. badgeCount (optional) drives the
 *  app icon badge: data.badge for the JS plugin (app open) and
 *  android.notification.notificationCount for the system tray notification —
 *  OEM launchers (Samsung OneUI etc.) render that as the launcher badge even
 *  while the app process is dead. */
function sendFcm_(token, title, body, data, badgeCount) {
  // Uses the robust reader: falls back to the placeholder + gives a CLEAR
  // setup message instead of a cryptic JSON error when not yet configured.
  var sa = parseServiceAccountJson_(PropertiesService.getScriptProperties().getProperty('FCM_SA_JSON'));
  var url = 'https://fcm.googleapis.com/v1/projects/' + sa.project_id + '/messages:send';
  var message = {
    token: token,
    notification: { title: title, body: body },
    data: data || {}   // strings only — data.product drives the tap-to-open flow
  };
  var b = parseInt(badgeCount, 10);
  if (!isNaN(b) && b >= 0 && b <= 999) {
    // 1) JS path: @capawesome/capacitor-badge sets the EXACT count (no blind
    //    +1 increments) whenever the app is open to receive it.
    message.data.badge = String(b);
    // 2) Background path: FCM v1 AndroidNotification.notificationCount —
    //    travels inside the tray notification itself, no app code needed.
    message.android = { notification: { notificationCount: b } };
  }
  var payload = { message: message };
  var resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + getFcmAccessToken_(sa) },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  return { code: resp.getResponseCode(), body: resp.getContentText().slice(0, 200) };
}

/** Push to every registered device token. badgeCount (optional) is forwarded
 *  to every message so all admin devices share the same unread counter. */
function notifyAllTokens_(title, body, data, badgeCount) {
  var tokensSheet = getTokensSheet_();
  var lastRow = tokensSheet.getLastRow();
  var tokens = lastRow > 1 ? tokensSheet.getRange(2, 1, lastRow - 1, 1).getValues() : [];
  var results = [];
  for (var i = 0; i < tokens.length; i++) {
    var t = String(tokens[i][0]).trim();
    if (!t) continue;
    try {
      results.push({ token: t.slice(0, 12) + '…', result: sendFcm_(t, title, body, data, badgeCount) });
    } catch (err) {
      results.push({ token: t.slice(0, 12) + '…', error: String(err && err.message || err) });
    }
  }
  return results;
}

/** Unread order count = rows whose status is still "New Order" (the badge
 *  value). Never throws — a broken read must not block an order save. */
function countUnreadOrders_() {
  try {
    var sheet = getSheet_('Orders', ORDERS_HEADER);
    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return 0;
    var col = ORDERS_HEADER.indexOf('status') + 1;
    var values = sheet.getRange(2, col, lastRow - 1, 1).getValues();
    var n = 0;
    for (var i = 0; i < values.length; i++) {
      if (String(values[i][0]).trim().toLowerCase() === 'new order') n++;
    }
    return n;
  } catch (err) {
    return 0;
  }
}

/** Manual test from the editor — pushes to all devices. */
function testPush() {
  var out = notifyAllTokens_('BASIC FOOTGEAR', 'Push test — notifications working!', { info: 'setup-test' });
  Logger.log(JSON.stringify(out));
  return out;
}

/** Manual test from the editor — simulates a full order alert. */
function testOrderPush() {
  var out = notifyAllTokens_('New COD Order — BASIC FOOTGEAR', 'COD-1234 · QA Customer · ₹499', { product: 'sl-1' });
  Logger.log(JSON.stringify(out));
  return out;
}

/* ============================================================
 *  TELEGRAM BOT ALERTS (owner's Telegram chat)
 *  Credentials live in Script Properties — set once via
 *  initTelegramBot() at the bottom of this file. A missing or
 *  broken config NEVER fails an order save (doPost catches it).
 * ============================================================
 */

/** Minimal HTML escaping for message values (Telegram HTML mode). */
function escapeTelegram_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Send ONE order alert to the owner's Telegram chat.
 *   → { sent: true }                    on success
 *   → { skipped: true, reason: '…' }    when not configured (harmless)
 *   → throws                            on unexpected transport errors
 *     (doPost wraps the call — an alert failure can never lose an order)
 */
function sendTelegramAlert_(order) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('TELEGRAM_BOT_TOKEN');
  var chatId = props.getProperty('TELEGRAM_CHAT_ID');
  if (!token || !chatId) {
    return { skipped: true, reason: 'telegram not configured - run initTelegramBot() once' };
  }
  var e = escapeTelegram_;
  var lines = [
    '<b>NEW COD ORDER - BASIC FOOTGEAR</b>',
    'Order: <b>' + e(order.id) + '</b>',
    'Customer: ' + e(order.name),
    'Mobile: ' + e(order.mobile),
    'Items: ' + e(order.items),
    'Size: ' + e(order.size || '-') + ' | Color: ' + e(order.color || '-'),
    'Price: Rs. ' + e(order.price != null ? order.price : '-'),
    'Payment: <b>Cash on Delivery (collect at door)</b>',
    'Address: ' + e(order.address),
    'Status: ' + e(order.status || 'New Order') + ' | Source: ' + e(order.source || 'store')
  ];
  var payload = JSON.stringify({
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    disable_web_page_preview: true
  });
  var resp = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'post',
    contentType: 'application/json',
    payload: payload,
    muteHttpExceptions: true
  });
  var code = resp.getResponseCode();
  if (code !== 200) {
    throw new Error('Telegram sendMessage failed (HTTP ' + code + '): ' + resp.getContentText().slice(0, 160));
  }
  return { sent: true, http: code };
}

/* ============================================================
 *  WEB APP HANDLERS
 * ============================================================
 */

/**
 * GET handler.
 *   ?action=products            → [ …products ]
 *   ?action=product&id=<id>     → { …product } or {}
 *   ?action=orders              → [ …orders ]
 *   ?action=tokens              → [ …tokens ]
 *   (no action)                 → products list (default)
 */
function doGet(e) {
  var params = (e && e.parameter) || {};
  var action = params.action || 'products';
  var sheet, rows, i, out;

  if (action === 'product') {
    var wantId = String(params.id || '');
    sheet = getSheet_('Products', PRODUCTS_HEADER);
    rows = readRows_(sheet, PRODUCTS_HEADER.length);
    for (i = 0; i < rows.length; i++) {
      if (String(rows[i][0]) === wantId) {
        var sizeStockVal = rows[i][7];
        if (typeof sizeStockVal === 'string') { try { sizeStockVal = JSON.parse(sizeStockVal); } catch (e) {} }
        return jsonOut_({
          id: rows[i][0], title: rows[i][1], category: rows[i][2], price: rows[i][3],
          image: rows[i][4], description: rows[i][5], stock: rows[i][6],
          sizeStock: (sizeStockVal && typeof sizeStockVal === 'object') ? sizeStockVal : undefined
        });
      }
    }
    return jsonOut_({});   // unknown id — app falls back to its friendly toast
  }

  if (action === 'orders') {
    sheet = getSheet_('Orders', ORDERS_HEADER);
    rows = readRows_(sheet, ORDERS_HEADER.length);
    out = [];
    for (i = 0; i < rows.length; i++) {
      out.push({
        id: rows[i][0], name: rows[i][1], mobile: rows[i][2], items: rows[i][3],
        size: rows[i][4], color: rows[i][5], price: rows[i][6], address: rows[i][7],
        status: rows[i][8], source: rows[i][9], paymentMode: rows[i][10] || ''
      });
    }
    return jsonOut_(out);
  }

  if (action === 'unreadcount') {
    // App icon badge sync — the app calls this on every boot/resume so the
    // launcher badge reflects pushes that arrived while it was closed.
    return jsonOut_({ count: countUnreadOrders_() });
  }

  if (action === 'tokens') {
    // Robust token list: Tokens sheet exists / auto-created with
    // "Token", "Timestamp" headers; column A → clean JSON array of tokens.
    var tokensSheet = getTokensSheet_();
    var tLastRow = tokensSheet.getLastRow();
    var tValues = tLastRow > 1 ? tokensSheet.getRange(2, 1, tLastRow - 1, 1).getValues() : [];
    var tokens = [];
    for (i = 0; i < tValues.length; i++) {
      var t = String(tValues[i][0]).trim();
      if (t) tokens.push(t);   // skip blanks, trim, no duplication here
    }
    return ContentService.createTextOutput(JSON.stringify(tokens))
      .setMimeType(ContentService.MimeType.JSON);
  }

  // default: products list (action === 'products')
  sheet = getSheet_('Products', PRODUCTS_HEADER);
  rows = readRows_(sheet, PRODUCTS_HEADER.length);
  out = [];
  for (i = 0; i < rows.length; i++) {
    var ss = rows[i][7];
    if (typeof ss === 'string') { try { ss = JSON.parse(ss); } catch (e2) { ss = undefined; } }
    out.push({
      id: rows[i][0], title: rows[i][1], category: rows[i][2], price: rows[i][3],
      image: rows[i][4], description: rows[i][5], stock: rows[i][6],
      sizeStock: (ss && typeof ss === 'object') ? ss : undefined
    });
  }
  return jsonOut_(out);
}

/**
 * POST handler (body is JSON sent as text/plain by the app — no preflight).
 *   type:"product" → Products sheet (upsert by id)
 *   type:"order"   → Orders sheet (upsert by id) + PUSH broadcast to all devices
 *   type:"token"   → Tokens sheet (upsert by token)
 *   type:"push"    → manual broadcast {title, body, product}
 */
function doPost(e) {
  try {
    var d = JSON.parse(e.postData.contents);
    var type = d.type || 'product';

    if (type === 'order') {
      var ordersSheet = getSheet_('Orders', ORDERS_HEADER);
      // PAYMENT-MODE TAG: COD only.
      // dashboard's live counters tally both categories in real-time.
      var orderMode = 'COD';
      upsertRow_(ordersSheet, ORDERS_HEADER, [
        d.id || '', d.name || '', d.mobile || '', d.items || '', d.size || '',
        d.color || '', d.price != null ? d.price : '', d.address || '',
        d.status || 'New Order', d.source || 'store', orderMode
      ]);
      // Broadcast the new order to every registered device. A dead FCM
      // config must NEVER fail the order save — caught + reported separately.
      // badgeCount = unread "New Order" rows (this one included, saved above)
      // → sent inside every push so the launcher badge shows the true total.
      // The push TITLE carries the mode so the owner knows COD vs Paid Online
      // from the lock screen itself.
      var badgeCount = countUnreadOrders_();
      var pushResults = null;
      try {
        pushResults = notifyAllTokens_(
      'New COD Order — BASIC FOOTGEAR',
      (d.id || 'New order') + ' · ' + (d.name || 'Customer') + ' · ' + (d.price != null ? d.price : '') + ' · Cash on Delivery',
          { order: String(d.id || ''), product: String(d.product || '') },
          badgeCount
        );
      } catch (pushErr) {
        pushResults = [{ error: 'push not configured — set FCM_SA_JSON via setFcmServiceAccount()' }];
      }
      // Telegram alert to the owner's chat — same rule as FCM: an alert
      // failure must NEVER fail the order save (caught + reported).
      var telegramResults = null;
      try {
        telegramResults = sendTelegramAlert_(d);
      } catch (tgErr) {
        telegramResults = { error: String(tgErr && tgErr.message || tgErr) };
      }
      return jsonOut_({ status: 'saved', badge: badgeCount, push: pushResults, telegram: telegramResults });
    }

    if (type === 'token') {
      // Append/refresh the FCM token in the Tokens sheet — NO duplicates
      // (dedupe via upsertToken_ on the trimmed, case-insensitive token).
      var tokensSheet = getTokensSheet_();
      var tokRes = upsertToken_(tokensSheet, d.token, d.updated);
      return jsonOut_({ status: tokRes.saved ? 'saved' : 'skipped', detail: tokRes });
    }

    if (type === 'status') {
      // Admin dashboard status change — SILENT sync (no push/Telegram noise).
      // Keeps the Orders sheet (and therefore the unread badge count) in
      // step with what the owner sets in the app.
      var stSheet = getSheet_('Orders', ORDERS_HEADER);
      var stRows = readRows_(stSheet, ORDERS_HEADER.length);
      var stIdx = -1;
      for (var si = 0; si < stRows.length; si++) {
        if (String(stRows[si][0]) === String(d.id)) { stIdx = si; break; }
      }
      if (stIdx === -1) return jsonOut_({ status: 'unknown' });
      stSheet.getRange(stIdx + 2, ORDERS_HEADER.indexOf('status') + 1).setValue(String(d.status || 'New Order'));
      return jsonOut_({ status: 'updated', badge: countUnreadOrders_() });
    }

        if (type === 'delete' || type === 'deleteorder') {
      // Admin dashboard delete - removes the row from the Orders sheet.
      // Idempotent: if the row is already gone, report deleted so the UI
      // does not resurrect it from a stale local cache.
      var delSheet = getSheet_('Orders', ORDERS_HEADER);
      var delRows = readRows_(delSheet, ORDERS_HEADER.length);
      var delIdx = -1;
      for (var di = 0; di < delRows.length; di++) {
        if (String(delRows[di][0]) === String(d.id)) { delIdx = di; break; }
      }
      if (delIdx === -1) return jsonOut_({ status: 'deleted', badge: countUnreadOrders_(), note: 'already_missing' });
      delSheet.deleteRow(delIdx + 2);
      return jsonOut_({ status: 'deleted', badge: countUnreadOrders_() });
    }

    if (type === 'delete_all_orders' || type === 'deleteall') {
      // Bulk delete: remove ALL data rows from Orders tab, keep header row intact.
      var daSheet = getSheet_('Orders', ORDERS_HEADER);
      var last = daSheet.getLastRow();
      if (last > 1) {
        daSheet.deleteRows(2, last - 1);
      }
      return jsonOut_({ ok: true, deletedAll: true, status: 'deleted_all', badge: 0 });
    }

    if (type === 'delete_product' || type === 'deleteproduct' || type === 'product_delete') {
      var dpSheet = getSheet_('Products', PRODUCTS_HEADER);
      var dpRows = readRows_(dpSheet, PRODUCTS_HEADER.length);
      var dpIdx = -1;
      for (var pi = 0; pi < dpRows.length; pi++) {
        if (String(dpRows[pi][0]) === String(d.id)) { dpIdx = pi; break; }
      }
      if (dpIdx === -1) return jsonOut_({ ok: true, deleted: true, status: 'deleted', note: 'already_missing' });
      dpSheet.deleteRow(dpIdx + 2);
      return jsonOut_({ ok: true, deleted: true, status: 'deleted' });
    }
if (type === 'push') {
      var results = notifyAllTokens_(d.title || 'BASIC FOOTGEAR', d.body || '', { product: String(d.product || '') }, countUnreadOrders_());
      return jsonOut_({ status: 'sent', badge: countUnreadOrders_(), results: results });
    }

    // default: product save (type === 'product')
    var productsSheet = getSheet_('Products', PRODUCTS_HEADER);
    // Ensure sizeStock header exists for older sheets (backward compatible)
    try {
      var lastCol = productsSheet.getLastColumn();
      if (lastCol < PRODUCTS_HEADER.length) {
        productsSheet.getRange(1, lastCol + 1, 1, PRODUCTS_HEADER.length - lastCol).setValues([PRODUCTS_HEADER.slice(lastCol)]);
      } else {
        var hdr = productsSheet.getRange(1, 1, 1, PRODUCTS_HEADER.length).getValues()[0];
        if (String(hdr[7] || '').trim() !== 'sizeStock') {
          productsSheet.getRange(1, PRODUCTS_HEADER.length).setValue('sizeStock');
        }
      }
    } catch (eHdr) {}
    var sizeStockCell = '';
    if (d.sizeStock && typeof d.sizeStock === 'object') {
      try { sizeStockCell = JSON.stringify(d.sizeStock); } catch (eSS) { sizeStockCell = ''; }
    } else if (typeof d.sizeStock === 'string') {
      sizeStockCell = d.sizeStock;
    }
    // If total stock missing but sizeStock present, compute total server-side for consistency.
    var stockCell = (d.stock != null ? d.stock : '');
    if ((stockCell === '' || stockCell === null) && d.sizeStock && typeof d.sizeStock === 'object') {
      var sum = 0; ['6','7','8','9','10','11'].forEach(function(k){ var n = parseInt(d.sizeStock[k], 10); if (isFinite(n) && n > 0) sum += n; });
      stockCell = sum;
    }
    upsertRow_(productsSheet, PRODUCTS_HEADER, [
      d.id || '', d.title || d.name || '', d.category || '',
      d.price != null ? d.price : '', d.image || '',
      d.description || '', stockCell,
      sizeStockCell
    ]);
    return jsonOut_({ status: 'saved' });
  } catch (err) {
    return jsonOut_({ status: 'error', message: String(err && err.message || err) });
  }
}

/**
 * ============================================================
 *  ONE-TIME FCM SETUP — run ONCE from the Apps Script editor:
 *      initFcmServiceAccount()   → select in the function dropdown → Run
 *  It stores the service account JSON safely in Script Properties
 *  (never in any sheet) so getFcmAccessToken_() can sign JWTs.
 *
 *  ⚠️ SECURITY: this file contains a LIVE private key.
 *    • Run this function once, then DELETE the JSON from this file
 *      (the properties storage keeps working without it).
 *    • NEVER push this file to a public git repo / share the JSON —
 *      anyone holding it can send pushes as your project.
 *    • If it leaks anywhere, rotate: Firebase Console → Service
 *      accounts → delete key → generate a new one.
 * ============================================================
 */
function initFcmServiceAccount() {
  // SECURITY: Do NOT hardcode a service-account private key in source control.
  // Configure FCM using ONE of these safe methods:
  //   1) Paste the full JSON into FCM_SA_JSON_PLACEHOLDER at top of this file
  //      (locally only, never commit), then run setFcmServiceAccount().
  //   2) Store JSON in Script Properties key FCM_SA_JSON, then run setFcmServiceAccount().
  //   3) Run setFcmServiceAccount('<FULL_SERVICE_ACCOUNT_JSON>') once from the editor.
  return 'NOT CONFIGURED IN CODE. For security, no private key is stored in Code.gs. '
    + 'Paste your service-account JSON into Script Properties (FCM_SA_JSON) or the local placeholder, '
    + 'then run setFcmServiceAccount().';
}

/**
 * Diagnostic — run from the editor at ANY time to check the saved FCM setup
 * without hitting Google APIs: confirms properties really hold the config.
 */
function getFcmStatus() {
  var out;
  try {
    var raw = PropertiesService.getScriptProperties().getProperty('FCM_SA_JSON') || '';
    if (!raw) {
      out = 'STATUS: NOT CONFIGURED — FCM_SA_JSON empty. Run initFcmServiceAccount() once.';
    } else {
      var p = JSON.parse(raw);
      var pk = String(p.private_key || '');
      var keyOk = pk.indexOf('-----BEGIN') === 0 && pk.indexOf('PRIVATE KEY-----') > 0;
      out = 'STATUS: CONFIGURED ✓ — project "' + p.project_id + '", account "' + p.client_email +
        '", PEM key: ' + (keyOk ? 'PRESENT ✓' : 'MISSING/WRONG — re-run initFcmServiceAccount() with a fresh JSON.') +
        ' (push sending tests: testPush() / testOrderPush())';
    }
  } catch (err) {
    out = 'STATUS ERROR: ' + (err && err.message || err) + ' — re-run initFcmServiceAccount().';
  }
  Logger.log(out);
  return out;
}

/**
 * ============================================================
 *  ONE-TIME TELEGRAM SETUP — run ONCE from the Apps Script editor:
 *      initTelegramBot()   → select in the function dropdown → Run
 *  Stores TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID in Script Properties
 *  (never in any sheet) and verifies the bot identity via getMe.
 *
 *  ⚠️ SECURITY: this function contains a LIVE bot token. Anyone
 *    holding it can post messages into your chat — NEVER commit it
 *    to a public repo / share it. Run once, then DELETE the two
 *    literal values below; rotate via @BotFather if it ever leaks.
 * ============================================================
 */
function initTelegramBot() {
  var botToken = '9060704878:AAH08GU-ccgNtXVxeo9MR2PtUbUOkDkD0MM';
  var chatId = '1842929175';
  try {
    var props = PropertiesService.getScriptProperties();
    props.setProperty('TELEGRAM_BOT_TOKEN', botToken);
    props.setProperty('TELEGRAM_CHAT_ID', chatId);
    // read-back + bot identity verification in one shot
    var resp = UrlFetchApp.fetch('https://api.telegram.org/bot' + botToken + '/getMe', { muteHttpExceptions: true });
    var info = {};
    try { info = JSON.parse(resp.getContentText()); } catch (e) { info = {}; }
    if (resp.getResponseCode() !== 200 || !info.ok) {
      throw new Error('getMe check failed (HTTP ' + resp.getResponseCode() + '): ' + resp.getContentText().slice(0, 120));
    }
    var out = 'TELEGRAM CONFIGURED OK — bot @' + (info.result && info.result.username || '?') +
      ' saved for chat ' + chatId + '. Every new order will now alert you on Telegram.';
    Logger.log(out);
    return out;
  } catch (err) {
    var msg = 'TELEGRAM INIT FAILED — ' + (err && err.message || err) +
      '  →  check the bot token / start a chat with the bot once, then run again.';
    Logger.log(msg);
    return msg;
  }
}

/** Editor test — sends a sample order alert to your Telegram chat. */
function testTelegram() {
  var out = null;
  try {
    out = sendTelegramAlert_({
      id: 'TEST-' + Math.floor(Math.random() * 9000 + 1000),
      name: 'Telegram Test Customer',
      mobile: '9361929425',
      items: 'Test slipper ×1',
      size: '8',
      color: 'Black',
      price: 499,
      address: 'Beach road/customs road, Near jamiul azhar masjid, Kayalpatnam 628204',
      status: 'New Order',
      source: 'test'
    });
  } catch (err) {
    out = { error: String(err && err.message || err) };
  }
  Logger.log(JSON.stringify(out));
  return out;
}
