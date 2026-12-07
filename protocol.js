/*
 * v3.4.0 試作（spike）的訊息協定核心。同一份檔案用在兩個地方：
 *   - Apps Script：伺服器檔，doGet 用 SpikeProtocolFactory_.toString() 把它放進內嵌頁；伺服器自己也用 NONCE_RE、sidFromExecUrl。
 *   - 外殼（github.io）：shell\protocol.js 是這個檔的一字不差副本（node tools/sync_protocol.js 複製；測試會比對）。
 * 規格：說明文件\規格_v3.4.0_內嵌管理頁與外殼代記登入_v2_2026-12-07.md §3（三步握手、釘住來源、比對後才刪、下載只回 triggered）。
 * 這是試作：只實作 §3 裡要在真 Google 上驗證的部分（沒有草稿版本 setIfVersion、遷移、storage 事件）。
 */
function SpikeProtocolFactory_() {
  var P = {};
  P.VERSION = 1;
  P.APP = 'spike';
  P.NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
  P.INNER_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.googleusercontent\.com$/;
  P.GOOGLE = 'https://script.google.com';
  P.KEY_RE = /^spike_(value|note)$/;
  P.MAX_VALUE = 262144;
  P.MAX_DOWNLOAD = 30 * 1024 * 1024;
  P.SHELL_TYPES = { 'wr-ready': 1, 'wr-bridge-accept': 1, 'wr-store-set': 1, 'wr-store-del': 1, 'wr-download': 1 };
  P.PAGE_TYPES = { 'wr-bridge-offer': 1, 'wr-store-snapshot': 1, 'wr-store-ack': 1, 'wr-download-ack': 1 };
  P.DOWNLOAD_TYPES = { 'text/csv': '.csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx', 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' };

  /** 系統網址 → 部署 ID 的最後 12 字（測試站／正式站分開用）；不是 /exec 網址 → '' */
  P.sidFromExecUrl = function (url) {
    var m = /^https:\/\/script\.google\.com\/(?:a\/macros\/[A-Za-z0-9.-]+|a\/[A-Za-z0-9.-]+\/macros|macros)\/s\/([A-Za-z0-9_-]+)\/exec$/.exec(String(url || ''));
    return m ? m[1].slice(-12) : '';
  };
  P.storeKey = function (app, sid, key) { return 'wrb1|' + app + '|' + sid + '|' + key; };

  /** 內嵌頁的外層檢查：top＝直接開（Google 外框＋沙盒兩層）；shell＝外殼內嵌（多一層 shellOrigin）；其他 deny */
  P.frameCheck = function (ancestors, own, shellOrigin) {
    if (!ancestors) return 'deny';
    var a = Array.prototype.slice.call(ancestors);
    var base = a.length >= 2 && a[0] === own && a[1] === P.GOOGLE;
    if (base && a.length === 2) return 'top';
    if (base && a.length === 3 && shellOrigin && a[2] === shellOrigin) return 'shell';
    return 'deny';
  };

  /** 下載檢查：類型（去掉參數）在白名單、參數只准 charset=utf-8、副檔名對得上、大小。回 '' 或原因 */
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

  function isObj(d) { return !!d && typeof d === 'object'; }

  /**
   * 外殼端。opt：app、sid、nonce、storage（localStorage 或 null＝不能用）、isOurFrame(win)、
   *   send(win, origin, msg)、download(filename, blob) → { ok, reason }、onState(state, detail)、log(level, text)
   * state：wait → pinned（收到 wr-ready）→ legacy（舊版頁面，不送資料）｜mismatch｜offered → bridged
   */
  P.createShell = function (opt) {
    var S = { state: 'wait', pinned: null };
    function set(state, detail) { S.state = state; if (opt.onState) opt.onState(state, detail || ''); }
    function reply(msg) { msg.n = opt.nonce; opt.send(S.pinned.win, S.pinned.origin, msg); }
    function snapshot() {
      var items = {}, prefix = P.storeKey(opt.app, opt.sid, '');
      try {
        if (!opt.storage) throw new Error('沒有 localStorage');
        for (var i = 0; i < opt.storage.length; i++) {
          var k = opt.storage.key(i);
          if (k && k.indexOf(prefix) === 0) items[k.slice(prefix.length)] = JSON.parse(opt.storage.getItem(k)).v;
        }
        return { type: 'wr-store-snapshot', ok: true, items: items };
      } catch (e) {
        opt.log('error', '外殼讀不到自己的儲存：' + e.message);
        return { type: 'wr-store-snapshot', ok: false, reason: 'storage', items: {} };
      }
    }
    function ack(id, ok, result, reason) { reply({ type: 'wr-store-ack', id: id, ok: ok, result: result || '', reason: reason || '' }); }
    function storeSet(d) {
      if (!P.KEY_RE.test(String(d.key))) { opt.log('error', '不准存的鍵：' + String(d.key).slice(0, 40)); return ack(d.id, false, '', 'key'); }
      if (typeof d.value !== 'string' || d.value.length > P.MAX_VALUE) return ack(d.id, false, '', 'size');
      try {
        opt.storage.setItem(P.storeKey(opt.app, opt.sid, d.key), JSON.stringify({ v: d.value, at: Date.now() }));
        ack(d.id, true, 'written');
      } catch (e) {
        var quota = e && (e.name === 'QuotaExceededError' || e.code === 22);
        opt.log('error', '外殼存不進去（' + d.key + '）：' + (e && e.message));
        ack(d.id, false, '', quota ? 'quota' : 'storage');
      }
    }
    function storeDel(d) {
      if (!P.KEY_RE.test(String(d.key))) { opt.log('error', '不准刪的鍵：' + String(d.key).slice(0, 40)); return ack(d.id, false, '', 'key'); }
      var k = P.storeKey(opt.app, opt.sid, d.key);
      try {
        var raw = opt.storage.getItem(k);
        if (raw === null) return ack(d.id, true, 'unchanged');
        if (Object.prototype.hasOwnProperty.call(d, 'ifEquals') && JSON.parse(raw).v !== d.ifEquals) return ack(d.id, true, 'unchanged');
        opt.storage.removeItem(k);
        ack(d.id, true, 'deleted');
      } catch (e) {
        opt.log('error', '外殼刪不掉（' + d.key + '）：' + (e && e.message));
        ack(d.id, false, '', 'storage');
      }
    }
    function download(d) {
      var isBlob = d.blob && typeof d.blob === 'object' && typeof d.blob.size === 'number' && typeof d.blob.type === 'string';
      var why = isBlob ? P.checkDownload(d.filename, d.blob.type, d.blob.size) : 'blob';
      if (!why) { var r = opt.download(d.filename, d.blob); why = r.ok ? '' : (r.reason || 'download'); }
      if (why) opt.log('error', '下載被拒（' + why + '）：' + String(d.filename).slice(0, 60));
      reply({ type: 'wr-download-ack', id: d.id, status: why ? 'rejected' : 'triggered', reason: why });
    }
    S.onMessage = function (e) {
      if (!P.INNER_ORIGIN_RE.test(e.origin) || !opt.isOurFrame(e.source)) return;
      var d = e.data;
      if (!isObj(d) || d.n !== opt.nonce || !P.SHELL_TYPES.hasOwnProperty(d.type)) return;
      if (!S.pinned) {
        if (d.type !== 'wr-ready') return;
        S.pinned = { win: e.source, origin: e.origin };
        set('pinned', e.origin);
        if (d.app === undefined || d.p !== P.VERSION || d.bridge !== 1) return set('legacy', '頁面是舊版（wr-ready 沒有新欄位）：只顯示畫面，不送任何資料');
        if (d.app !== opt.app || d.sid !== opt.sid) {
          opt.log('error', '頁面和外殼不是同一個系統（app ' + d.app + '／' + opt.app + '，sid ' + d.sid + '／' + opt.sid + '），不送資料');
          return set('mismatch', 'app 或 sid 不同');
        }
        set('offered');
        return reply({ type: 'wr-bridge-offer', app: opt.app, sid: opt.sid, p: P.VERSION });
      }
      if (e.source !== S.pinned.win || e.origin !== S.pinned.origin) return;
      if (d.type === 'wr-bridge-accept') {
        if (S.state !== 'offered' || d.app !== opt.app || d.sid !== opt.sid) { opt.log('error', '握手第 3 步不對（狀態 ' + S.state + '），不理'); return; }
        set('bridged');
        return reply(snapshot());
      }
      if (S.state !== 'bridged') { opt.log('error', '還沒握手完成就收到 ' + d.type + '，不理'); return; }
      if (d.type === 'wr-store-set') return storeSet(d);
      if (d.type === 'wr-store-del') return storeDel(d);
      if (d.type === 'wr-download') return download(d);
    };
    return S;
  };

  /**
   * 內嵌頁端。opt：app、sid、nonce、shellOrigin、top（window.top）、send(msg)（送到 top，targetOrigin＝shellOrigin）、
   *   legacy（試作用：裝成 3.3.2 舊頁面，只送 {type,n}）、onState(state)、onSnapshot(msg)、onAck(msg)、onDownloadAck(msg)、log
   * state：new → ready-sent → accepted → bridged
   */
  P.createPage = function (opt) {
    var S = { state: 'new', mirror: {}, nextId: 1 };
    function set(state) { S.state = state; if (opt.onState) opt.onState(state); }
    function send(msg) { msg.n = opt.nonce; opt.send(msg); }
    S.start = function () {
      set('ready-sent');   // 先改狀態再送：外殼的回覆可能很快就到
      send(opt.legacy ? { type: 'wr-ready' } : { type: 'wr-ready', app: opt.app, p: P.VERSION, bridge: 1, sid: opt.sid });
    };
    S.onMessage = function (e) {
      if (e.origin !== opt.shellOrigin || e.source !== opt.top) return;
      var d = e.data;
      if (!isObj(d) || d.n !== opt.nonce || !P.PAGE_TYPES.hasOwnProperty(d.type)) return;
      if (d.type === 'wr-bridge-offer') {
        if (S.state !== 'ready-sent' || opt.legacy || d.app !== opt.app || d.sid !== opt.sid || d.p !== P.VERSION) { opt.log('error', '外殼的 offer 不對（' + d.app + '／' + d.sid + '），不接受'); return; }
        set('accepted');
        return send({ type: 'wr-bridge-accept', app: opt.app, sid: opt.sid, p: P.VERSION });
      }
      if (d.type === 'wr-store-snapshot') {
        if (S.state !== 'accepted') { opt.log('error', '還沒接受 offer 就收到 snapshot，不理'); return; }
        S.mirror = isObj(d.items) ? d.items : {};
        set('bridged');
        return opt.onSnapshot(d);
      }
      if (S.state !== 'bridged') return;
      if (d.type === 'wr-store-ack') return opt.onAck(d);
      if (d.type === 'wr-download-ack') return opt.onDownloadAck(d);
    };
    S.get = function (key) { return Object.prototype.hasOwnProperty.call(S.mirror, key) ? S.mirror[key] : null; };
    S.set = function (key, value) {
      if (S.state !== 'bridged') throw new Error('還沒和外殼握手完成，不能寫');
      S.mirror[key] = value;
      var id = S.nextId++;
      send({ type: 'wr-store-set', id: id, key: key, value: value });
      return id;
    };
    /** 比對後才刪：外殼現值＝ifEquals 才刪。這一頁的鏡像一定丟掉 */
    S.delIfEquals = function (key, ifEquals) {
      if (S.state !== 'bridged') throw new Error('還沒和外殼握手完成，不能刪');
      delete S.mirror[key];
      var id = S.nextId++;
      send({ type: 'wr-store-del', id: id, key: key, ifEquals: ifEquals });
      return id;
    };
    S.download = function (filename, blob) {
      if (S.state !== 'bridged') throw new Error('還沒和外殼握手完成，不能交給外殼下載');
      var id = S.nextId++;
      send({ type: 'wr-download', id: id, filename: filename, blob: blob });
      return id;
    };
    return S;
  };
  return P;
}
if (typeof module !== 'undefined' && module.exports) module.exports = SpikeProtocolFactory_;
