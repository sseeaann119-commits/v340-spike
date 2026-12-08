/**
 * 0J_ShellProtocol.js — v3.4.0 外殼（github.io）和內嵌頁之間的訊息協定核心（規格 v2 §3）。同一份程式用在三個地方：
 *   - 伺服器：sidFromExecUrl、NONCE_RE（40_Web.gs 的頁面設定）。
 *   - 內嵌頁：Site.html／Index.html／Entry.html 用 ShellProtocolFactory_.toString() 嵌進頁面（ShellBridge.html 使用）。
 *   - 外殼：shell\protocol.js 是這個檔一字不差的副本（node tools/sync_shell_protocol.js 複製；test/v340_shell.test.js 比對）。
 * 這個函式的原始碼會原封不動嵌進網頁：不能含有樣板結束字串或 script 結束標籤（tools/check_syntax.js 會檢查）。
 * 以 2026-12-07 在真 Google 驗過的試作（spike_v340_2026-12-07\gas\Protocol.js）為基礎，補上規格 v2 的：
 *   鍵白名單（§3.4）、比對後才刪（§3.5）、比對後才換（fix2）、草稿版本相符才覆蓋＋另存（§3.6）、外殼 storage 事件轉送（wr-store-changed）、保底清除。
 */
function ShellProtocolFactory_() {
  var P = {};
  P.VERSION = 1;
  P.NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
  P.INNER_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.googleusercontent\.com$/;
  P.GOOGLE = 'https://script.google.com';
  P.MAX_DOWNLOAD = 30 * 1024 * 1024;
  P.ALT_MAX = 3;                                   // 同一個草稿鍵最多幾份「另一份」（#c<時間>）
  P.TOKEN_KEYS = { site: 'wr_site_t', admin: 'wr_t' };
  P.TOKEN_MAX_AGE = { wr_site_t: 31 * 86400000, wr_t: 8 * 86400000 };   // 外殼開頁時的保底清除（伺服器期限 30 天／7 天再多一天）
  P.SHELL_TYPES = { 'wr-ready': 1, 'wr-fallback': 1, 'wr-title': 1, 'wr-bridge-accept': 1, 'wr-store-set': 1, 'wr-store-del': 1, 'wr-download': 1 };
  P.PAGE_TYPES = { 'wr-bridge-offer': 1, 'wr-store-snapshot': 1, 'wr-store-ack': 1, 'wr-store-changed': 1, 'wr-download-ack': 1 };
  P.DOWNLOAD_TYPES = { 'text/csv': '.csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx', 'application/pdf': '.pdf',
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function isObj(d) { return !!d && typeof d === 'object'; }

  /**
   * 系統網址 → 部署 ID 的最後 12 字（測試站、正式站分開用）；不是 /exec 網址 → ''。
   * 真 Google 的網址有三種：/macros/s/<ID>/exec、/a/macros/<網域>/s/<ID>/exec、/a/<網域>/macros/s/<ID>/exec
   * （2026-12-07 試作：ScriptApp.getService().getUrl() 回的是最後一種）。
   */
  P.sidFromExecUrl = function (url) {
    var m = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]+|a\/[A-Za-z0-9.-]+\/macros|macros)\/s\/([A-Za-z0-9_-]+)\/exec$/.exec(String(url || ''));
    return m ? m[1].slice(-12) : '';
  };
  /** 外殼 localStorage 的鍵（§3.4）：wrb1|<app>|<sid>|<內層鍵>；跳轉記號：wr-mode|<app>|<sid> */
  P.storeKey = function (app, sid, key) { return 'wrb1|' + app + '|' + sid + '|' + key; };
  P.modeKey = function (app, sid) { return 'wr-mode|' + app + '|' + sid; };

  // ---------------- 鍵白名單（§3.4；外殼和內嵌頁都檢查）
  P.isDraftKey = function (key) { return /^wr_entry3_[^\u0000-\u001f#]{1,200}(#c[0-9]{13})?$/.test(String(key)); };
  P.isAltKey = function (key) { return /#c[0-9]{13}$/.test(String(key)); };
  P.altBase = function (key) { return String(key).replace(/#c[0-9]{13}$/, ''); };
  P.isTokenKey = function (app, key) { return P.TOKEN_KEYS[app] === key; };
  /** 這個 app 准不准存這個鍵 */
  P.keyAllowed = function (app, key) {
    var k = String(key);
    if (app === 'admin') return k === 'wr_t';
    return app === 'site' && (k === 'wr_site_t' || k === 'wr_site_a2hs' || /^wr_site_last_[a-z0-9._-]{3,30}$/.test(k) || P.isDraftKey(k));
  };
  /** 這個 app 准不准存這個鍵、這個值：'' 可以；'key' 鍵不准；'size' 值太長或格式不對 */
  P.checkValue = function (app, key, value) {
    var k = String(key);
    if (!P.keyAllowed(app, k)) return 'key';
    if (typeof value !== 'string') return 'size';
    if (k === 'wr_t') return /^[0-9a-f]{64}$/.test(value) ? '' : 'size';
    if (k === 'wr_site_t') return value.length <= 300 ? '' : 'size';
    if (k === 'wr_site_a2hs') return value === 'pending' || value === 'done' || value === 'never' ? '' : 'size';
    if (P.isDraftKey(k)) return value.length <= 262144 ? '' : 'size';
    return value.length <= 200 ? '' : 'size';   // wr_site_last_<帳號>
  };
  /** 草稿值裡的版本 dv（§3.6）；沒有或讀不懂 → ''（3.3.2 存的舊草稿沒有 dv） */
  P.verOf = function (raw) {
    if (raw === null || raw === undefined) return '';
    try { var o = JSON.parse(raw); return o && typeof o.dv === 'string' ? o.dv : ''; } catch (e) { return ''; }
  };
  function stamp13(t) { var s = String(Math.floor(t)); while (s.length < 13) s = '0' + s; return s.slice(-13); }

  /**
   * 草稿的「版本相符才覆蓋」（§3.6）。st＝{ get(k)→字串|null, set(k,v), list(前綴)→鍵陣列 }（外殼的 localStorage 或內嵌頁直接模式的 localStorage）。
   * ifVersion＝這一頁讀到的版本（'' ＝讀到時沒有草稿／是沒有 dv 的舊草稿）。
   *  - 主鍵現在的版本＝ifVersion（或主鍵不存在且 ifVersion 為空）→ 寫主鍵，{ result:'written', key }。
   *  - 不相符：同一頁之前已經另存過（某一份 #c 的版本＝ifVersion）→ 接著寫那一份；不然另存新的 <key>#c<時間>（最多 ALT_MAX 份）。
   *    { result:'conflict', key: 另存的鍵, cur: 主鍵現在的值 }。另存已滿 → { error:'quota' }。set 丟例外（空間滿）照樣丟出去。
   */
  P.casWrite = function (st, key, value, ifVersion, now) {
    var base = ifVersion || '', cur = st.get(key);
    if (cur === null ? base === '' : P.verOf(cur) === base) { st.set(key, value); return { result: 'written', key: key }; }
    var alts = st.list(key + '#c'), i;
    if (base) for (i = 0; i < alts.length; i++) if (P.verOf(st.get(alts[i])) === base) { st.set(alts[i], value); return { result: 'conflict', key: alts[i], cur: cur }; }
    if (alts.length >= P.ALT_MAX) return { error: 'quota' };
    var t = now, alt = key + '#c' + stamp13(t);
    while (st.get(alt) !== null) alt = key + '#c' + stamp13(++t);
    st.set(alt, value);
    return { result: 'conflict', key: alt, cur: cur };
  };
  /** 比對後才換（fix2：改密碼換登入）：外殼現在的值＝ifEquals 才寫。回 'written'／'unchanged'（別的分頁已經換成別的 → 不蓋） */
  P.condSet = function (st, key, value, ifEquals) {
    if (st.get(key) !== ifEquals) return 'unchanged';
    st.set(key, value);
    return 'written';
  };
  /** 比對後才刪（§3.5、§3.6）：c＝{ ifEquals } 或 { ifVersion } 或 {}（無條件，登入鍵不准）。回 'deleted'／'unchanged' */
  P.condDelete = function (st, key, c) {
    var cur = st.get(key);
    if (cur === null) return 'unchanged';
    if (has(c, 'ifEquals') && cur !== c.ifEquals) return 'unchanged';
    if (has(c, 'ifVersion') && P.verOf(cur) !== (c.ifVersion || '')) return 'unchanged';
    st.del(key);
    return 'deleted';
  };

  /** 內嵌頁的外層檢查：top＝直接開（Google 外框＋沙盒兩層）；shell＝外殼內嵌（多一層 shellOrigin）；其他 deny */
  P.frameCheck = function (ancestors, own, shellOrigin) {
    if (!ancestors) return 'deny';
    var a = Array.prototype.slice.call(ancestors);
    var base = a.length >= 2 && a[0] === own && a[1] === P.GOOGLE;
    if (base && a.length === 2) return 'top';
    if (base && a.length === 3 && shellOrigin && a[2] === shellOrigin) return 'shell';
    return 'deny';
  };

  /** 下載檢查（§7.1）：類型（去掉參數）在白名單、參數只准 charset=utf-8、副檔名對得上、大小。回 '' 或原因 */
  P.checkDownload = function (filename, type, size) {
    var parts = String(type || '').toLowerCase().split(';'), base = parts[0].trim(), ext = P.DOWNLOAD_TYPES[base];
    if (!ext) return 'type';
    for (var i = 1; i < parts.length; i++) if (parts[i].replace(/\s/g, '') !== 'charset=utf-8') return 'type';
    var name = String(filename || '');
    if (!name || name.length > 120 || /[\\\/\u0000-\u001f]/.test(name)) return 'name';
    if (name.slice(-ext.length).toLowerCase() !== ext && !(ext === '.jpg' && /\.jpeg$/i.test(name))) return 'name';
    if (!(size > 0) || size > P.MAX_DOWNLOAD) return 'size';
    return '';
  };

  /** 外殼開頁時的保底清除：登入鍵太久沒用（外殼寫入或送出的時間 at）→ 刪（所有 app、所有系統代號都看）。回刪了幾個 */
  P.sweepStorage = function (storage, now, log) {
    var dead = [], i, k, m;
    for (i = 0; i < storage.length; i++) {
      k = storage.key(i);
      m = /^wrb1\|[a-z]+\|[^|]*\|(wr_site_t|wr_t)$/.exec(k || '');
      if (!m) continue;
      try { if (!(now - JSON.parse(storage.getItem(k)).at < P.TOKEN_MAX_AGE[m[1]])) dead.push(k); }
      catch (e) { log('error', '外殼記住的登入讀不懂，刪掉：' + e.message); dead.push(k); }
    }
    dead.forEach(function (x) { storage.removeItem(x); });
    return dead.length;
  };

  /**
   * 外殼端。opt：app、sid、nonce、storage（localStorage 或 null＝不能用）、isOurFrame(win)、send(win, origin, msg)、
   *   download(filename, blob) → { ok, reason }、onState(state, detail)、log(level, text)、now()
   * state：wait → pinned（收到合格 wr-ready）→ legacy（舊版頁面，不送任何資料）｜mismatch｜offered → bridged
   * onMessage(e) 回傳通過檢查、要外殼本身處理的訊息（wr-ready、wr-fallback、wr-title），其他回 null。
   */
  P.createShell = function (opt) {
    var S = { state: 'wait', pinned: null }, prefix = P.storeKey(opt.app, opt.sid, '');
    function set(state, detail) { S.state = state; if (opt.onState) opt.onState(state, detail || ''); }
    function reply(msg) { msg.n = opt.nonce; opt.send(S.pinned.win, S.pinned.origin, msg); }
    /** 內層鍵 ↔ 外殼 localStorage（值包成 {v, at}） */
    var st = {
      get: function (k) { var raw = opt.storage.getItem(prefix + k); return raw === null ? null : JSON.parse(raw).v; },
      set: function (k, v) { opt.storage.setItem(prefix + k, JSON.stringify({ v: v, at: opt.now() })); },
      del: function (k) { opt.storage.removeItem(prefix + k); },
      list: function (pre) {
        var out = [], i, k;
        for (i = 0; i < opt.storage.length; i++) { k = opt.storage.key(i); if (k && k.indexOf(prefix + pre) === 0) out.push(k.slice(prefix.length)); }
        return out;
      }
    };
    S.sweep = function () { return opt.storage ? P.sweepStorage(opt.storage, opt.now(), opt.log) : 0; };
    function snapshot() {
      var items = {}, tk = P.TOKEN_KEYS[opt.app];
      try {
        if (!opt.storage) throw new Error('沒有 localStorage');
        st.list('').forEach(function (k) { items[k] = st.get(k); });
        if (items[tk] !== undefined) st.set(tk, items[tk]);   // 送出時更新登入鍵的時間（保底清除算「最後一次用」）
        return { type: 'wr-store-snapshot', ok: true, items: items };
      } catch (e) {
        opt.log('error', '外殼讀不到自己的儲存：' + e.message);
        return { type: 'wr-store-snapshot', ok: false, reason: 'storage', items: {} };
      }
    }
    function ack(id, ok, result, reason, extra) {
      var m = { type: 'wr-store-ack', id: id, ok: ok, result: result || '', reason: reason || '' }, k;
      for (k in extra || {}) m[k] = extra[k];
      reply(m);
    }
    function failed(d, e) {
      var quota = e && (e.name === 'QuotaExceededError' || e.code === 22);
      opt.log('error', '外殼存不進去（' + String(d.key).slice(0, 60) + '）：' + (e && e.message));
      ack(d.id, false, '', quota ? 'quota' : 'storage');
    }
    function storeSet(d) {
      var why = P.checkValue(opt.app, d.key, d.value);
      if (why) { opt.log('error', '不准存（' + why + '）：' + String(d.key).slice(0, 60)); return ack(d.id, false, '', why); }
      if (!opt.storage) return ack(d.id, false, '', 'storage');
      try {
        if (has(d, 'ifVersion')) {
          if (!P.isDraftKey(d.key)) return ack(d.id, false, '', 'key');
          var r = P.casWrite(st, d.key, d.value, String(d.ifVersion || ''), opt.now());
          if (r.error) { opt.log('error', '草稿另存已經 ' + P.ALT_MAX + ' 份，存不進去：' + String(d.key).slice(0, 60)); return ack(d.id, false, '', r.error); }
          return ack(d.id, true, r.result, '', r.result === 'conflict' ? { key: r.key, cur: r.cur } : { key: r.key });
        }
        if (has(d, 'ifEquals')) {
          var w = P.condSet(st, d.key, d.value, d.ifEquals);
          return ack(d.id, true, w, '', w === 'unchanged' ? { key: d.key, cur: st.get(d.key) } : { key: d.key });
        }
        if (P.isAltKey(d.key) && st.get(d.key) === null && st.list(P.altBase(d.key) + '#c').length >= P.ALT_MAX) return ack(d.id, false, '', 'quota');
        st.set(d.key, d.value);
        ack(d.id, true, 'written', '', { key: d.key });
      } catch (e) { failed(d, e); }
    }
    function storeDel(d) {
      if (!P.keyAllowed(opt.app, d.key) || (P.isTokenKey(opt.app, d.key) && !has(d, 'ifEquals'))) {
        opt.log('error', '不准刪（登入鍵一定要比對後才刪）：' + String(d.key).slice(0, 60));
        return ack(d.id, false, '', 'key');
      }
      if (!opt.storage) return ack(d.id, false, '', 'storage');
      try {
        var c = has(d, 'ifEquals') ? { ifEquals: d.ifEquals } : has(d, 'ifVersion') ? { ifVersion: String(d.ifVersion || '') } : {};
        var r = P.condDelete(st, d.key, c);
        // unchanged：附上外殼現在的值（別的分頁剛重新登入時，頁面可以直接用新的重試，§3.5）
        ack(d.id, true, r, '', r === 'unchanged' ? { key: d.key, cur: st.get(d.key) } : { key: d.key });
      } catch (e) { failed(d, e); }
    }
    function download(d) {
      var isBlob = d.blob && typeof d.blob === 'object' && typeof d.blob.size === 'number' && typeof d.blob.type === 'string';
      var why = isBlob ? P.checkDownload(d.filename, d.blob.type, d.blob.size) : 'blob';
      if (!why) { var r = opt.download(d.filename, d.blob); why = r.ok ? '' : (r.reason || 'download'); }
      if (why) opt.log('error', '下載被拒（' + why + '）：' + String(d.filename).slice(0, 60));
      reply({ type: 'wr-download-ack', id: d.id, status: why ? 'rejected' : 'triggered', reason: why });
    }
    S.onMessage = function (e) {
      if (!P.INNER_ORIGIN_RE.test(e.origin) || !opt.isOurFrame(e.source)) return null;
      var d = e.data;
      if (!isObj(d) || d.n !== opt.nonce || !has(P.SHELL_TYPES, d.type)) return null;
      if (!S.pinned) {
        if (d.type === 'wr-fallback') return d;
        if (d.type !== 'wr-ready') return null;
        S.pinned = { win: e.source, origin: e.origin };
        set('pinned', e.origin);
        if (d.app === undefined || d.p !== P.VERSION || d.bridge !== 1) { set('legacy', '頁面是舊版（wr-ready 沒有新欄位）：只顯示畫面，不送任何資料'); return d; }
        if (d.app !== opt.app || d.sid !== opt.sid) {
          opt.log('error', '頁面和外殼不是同一個系統（app ' + d.app + '／' + opt.app + '，sid ' + d.sid + '／' + opt.sid + '），不送資料');
          set('mismatch', 'app 或 sid 不同');
          return d;
        }
        set('offered');
        reply({ type: 'wr-bridge-offer', app: opt.app, sid: opt.sid, p: P.VERSION });
        return d;
      }
      if (e.source !== S.pinned.win || e.origin !== S.pinned.origin) return null;
      if (d.type === 'wr-ready') return null;
      if (d.type === 'wr-fallback' || d.type === 'wr-title') return d;
      if (d.type === 'wr-bridge-accept') {
        if (S.state !== 'offered' || d.app !== opt.app || d.sid !== opt.sid) { opt.log('error', '握手第 3 步不對（狀態 ' + S.state + '），不理'); return null; }
        set('bridged');
        reply(snapshot());
        return null;
      }
      if (S.state !== 'bridged') { opt.log('error', '還沒握手完成就收到 ' + d.type + '，不理'); return null; }
      if (d.type === 'wr-store-set') storeSet(d);
      else if (d.type === 'wr-store-del') storeDel(d);
      else if (d.type === 'wr-download') download(d);
      return null;
    };
    /** 同一支手機另一個外殼分頁改了（storage 事件）→ 轉給內層更新鏡像（只轉這個 app、這個 sid 的鍵） */
    S.onStorage = function (e) {
      if (S.state !== 'bridged' || !e.key || e.key.indexOf(prefix) !== 0) return;
      var v = null;
      try { v = e.newValue === null ? null : JSON.parse(e.newValue).v; } catch (err) { opt.log('error', '另一個分頁存的值讀不懂：' + err.message); return; }
      reply({ type: 'wr-store-changed', key: e.key.slice(prefix.length), value: v });
    };
    return S;
  };

  /**
   * 內嵌頁端（只管握手和訊息配對；鏡像、遷移、畫面在 ShellBridge.html）。opt：app、sid、nonce、shellOrigin、top（window.top）、
   *   send(msg)（送到 top，targetOrigin＝shellOrigin）、onState(state)、onSnapshot(d)、onAck(d)、onChanged(d)、onDownloadAck(d)、log
   * state：new → ready-sent → accepted → bridged；fail() 之後（3 秒沒完成）→ failed，之後收到的一律不理
   */
  P.createPage = function (opt) {
    var S = { state: 'new', nextId: 1 };
    function set(state) { S.state = state; if (opt.onState) opt.onState(state); }
    function send(msg) { msg.n = opt.nonce; opt.send(msg); }
    S.start = function () {
      set('ready-sent');   // 先改狀態再送：外殼的回覆可能很快就到
      send({ type: 'wr-ready', app: opt.app, p: P.VERSION, bridge: 1, sid: opt.sid });
    };
    S.fail = function () { set('failed'); };
    S.onMessage = function (e) {
      if (e.origin !== opt.shellOrigin || e.source !== opt.top) return;
      var d = e.data;
      if (!isObj(d) || d.n !== opt.nonce || !has(P.PAGE_TYPES, d.type)) return;
      if (d.type === 'wr-bridge-offer') {
        if (S.state !== 'ready-sent' || d.app !== opt.app || d.sid !== opt.sid || d.p !== P.VERSION) { opt.log('error', '外殼的 offer 不對（' + d.app + '／' + d.sid + '，狀態 ' + S.state + '），不接受'); return; }
        set('accepted');
        return send({ type: 'wr-bridge-accept', app: opt.app, sid: opt.sid, p: P.VERSION });
      }
      if (d.type === 'wr-store-snapshot') {
        if (S.state !== 'accepted') { opt.log('error', '還沒接受 offer 就收到 snapshot（狀態 ' + S.state + '），不理'); return; }
        set('bridged');
        return opt.onSnapshot({ ok: d.ok === true, reason: String(d.reason || ''), items: isObj(d.items) ? d.items : {} });
      }
      if (S.state !== 'bridged') return;
      if (d.type === 'wr-store-ack') return opt.onAck(d);
      if (d.type === 'wr-store-changed') return opt.onChanged(d);
      if (d.type === 'wr-download-ack') return opt.onDownloadAck(d);
    };
    function need(what) { if (S.state !== 'bridged') throw new Error('還沒和外殼握手完成，不能' + what); }
    /** c：{ ifEquals }（比對後才換）／{ ifVersion }（草稿版本相符才覆蓋）（可省略） */
    S.set = function (key, value, c) {
      need('寫');
      var id = S.nextId++, m = { type: 'wr-store-set', id: id, key: key, value: value };
      if (c && has(c, 'ifEquals')) m.ifEquals = c.ifEquals;
      if (c && has(c, 'ifVersion')) m.ifVersion = c.ifVersion;
      send(m);
      return id;
    };
    S.del = function (key, c) {
      need('刪');
      var id = S.nextId++, m = { type: 'wr-store-del', id: id, key: key };
      if (c && has(c, 'ifEquals')) m.ifEquals = c.ifEquals;
      if (c && has(c, 'ifVersion')) m.ifVersion = c.ifVersion;
      send(m);
      return id;
    };
    S.download = function (filename, blob) {
      need('交給外殼下載');
      var id = S.nextId++;
      send({ type: 'wr-download', id: id, filename: filename, blob: blob });
      return id;
    };
    return S;
  };
  return P;
}
if (typeof module !== 'undefined' && module.exports) module.exports = ShellProtocolFactory_;
