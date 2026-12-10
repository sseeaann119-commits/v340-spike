/*
 * 外殼頁的程式（3.3.0 S7，規格 §D.4、§D.5；反對意見 #12、#13）。不含任何密鑰。
 * 流程：
 *  1. 網址有 #retry 或 ?retry=1 → 清掉「記住跳轉」的記號。
 *  2. 有記號（7 天內）→ 直接跳到系統網址（<exec>?app=site&from=shell）。
 *  3. 用 JSONP 問伺服器現在的模式（<exec>?app=shellmode&cb=…，最多等 4 秒）：
 *     redirect → 馬上跳轉（不記住）；iframe → 內嵌；問不到 → 也試內嵌（照一般規則）。
 *  4. 內嵌：iframe 網址帶這次的隨機 nonce；等內層送 wr-ready 最多 12 秒，逾時 → 跳轉（不記住）。
 *     2026-12-10：第 10 秒還沒收到 → 上方顯示「連線較慢，系統還在開啟中，請稍候…」（只是提示，不重載）；收到 wr-ready、跳轉、#install 都會拿掉。
 *     內層送 wr-fallback → 跳轉並記住（7 天內直接跳轉）。wr-title → 改外殼標題。
 *  訊息只收：來源 https://<x>.googleusercontent.com、event.source 是這個 iframe、n＝這次的 nonce、種類在白名單。
 *  3.3.x 加到主畫面（2026-12-04，反對意見 #1、#2、#5、#7）：
 *   - 從主畫面圖示打開（display-mode: standalone 或 iOS navigator.standalone）→ 跳轉／內嵌網址多帶 hs=1（助理頁就不跳「加到主畫面」）；
 *     from=shell（跳轉）、shell=1（內嵌）的意思不變。
 *   - #install（含 LINE 的 ?openExternalBrowser=1#install）→ 在讀跳轉記號、問模式、建 iframe 之前接手，畫「加到主畫面」說明頁，不跳走；
 *     內嵌中或問模式途中 hash 變成 #install 也接手。「繼續填報」只用 config 的系統網址（不收網址帶的返回網址）。
 *     離開 #install（按「上一頁」等，hash 不再是 #install）→ 重新載入外殼，走一般入口（審查第 1 輪 F2：iframe 已經移掉了）。
 *   - beforeinstallprompt 一開始就聽（Android Chrome）：收到才出現可按的「安裝」；按取消不算加好。圖解是同網站的 SVG 檔（CSP）。
 *  3.4.0（規格 v2 §3、§5、§7，2026-12-08）：外殼代記登入＋管理頁外殼。
 *   - 同一支程式給兩個頁面用：index.html（助理，data-app 沒寫＝site）、admin.html（管理，<html data-app="admin">）。
 *     管理：跳轉＝系統網址本身；內嵌＝<exec>?app=admin&shell=1&n=…&b=1；問模式多帶 &for=admin，回應沒有 app:'admin'（舊伺服器）→ 馬上跳轉；沒有 #install。
 *   - 訊息協定在 protocol.js（＝src\0J_ShellProtocol.js 的副本，node tools/sync_shell_protocol.js 複製）：來源 regex、iframe、nonce、白名單、
 *     釘住第一個合格 wr-ready 的視窗；新版頁面（wr-ready 帶 app/p/bridge/sid）且 app、sid 和外殼一樣 → 三步握手 → 給這個 app、這個系統（sid）的資料。
 *     舊版頁面（只有 n）→ 照舊顯示、不給任何資料。sid 不同（外殼設定接到別的站）→ 不給資料＋上方紅字「外殼設定和系統不一致」。
 *   - 外殼 localStorage 的鍵：wrb1|<app>|<sid>|<內層鍵>；跳轉記號：wr-mode|<app>|<sid>（助理的舊鍵 wr-mode 讀一次搬過來後刪掉）。
 *     開頁時保底清除太久沒用的登入；localStorage 不能用 → 握手時告訴頁面（頁面顯示黃條）。
 *   - 下載：頁面交來的 Blob 原封不動在最上層下載，同時在上方放「下載 檔名｜關閉」10 分鐘（瀏覽器擋自動下載時，再點一次就有）。
 *   - 被別的網頁框住（top !== self）→ 停下；iframe 加 allow="clipboard-write"；根目錄檢查改看 config 的 shellUrl（測試外殼可以在子路徑）。
 *  測試用 WRShell.start({ now, setTimeout, clearTimeout, nav }) 換掉時鐘和跳轉；瀏覽器裡載入時自動開始。
 */
(function (win) {
  'use strict';
  var OLD_KEY = 'wr-mode';   // 3.3.x 的跳轉記號（只有助理、沒分站）
  var READY_MS = 12000, SLOW_MS = 10000, MODE_MS = 4000, REMEMBER_MS = 7 * 86400000, DL_KEEP_MS = 10 * 60000;

  function start(opt) {
    opt = opt || {};
    var doc = win.document, cfg = win.WR_SHELL_CONFIG || {};
    var app = doc.documentElement.getAttribute('data-app') === 'admin' ? 'admin' : 'site';
    var now = opt.now || function () { return Date.now(); };
    var later = opt.setTimeout || function (fn, ms) { return win.setTimeout(fn, ms); };
    var cancel = opt.clearTimeout || function (t) { win.clearTimeout(t); };
    var nav = opt.nav || function (u) { win.location.replace(u); };
    var reload = opt.reload || function () { win.location.reload(); };
    var status = doc.getElementById('status');
    var left = false, frame = null, nonce = '', readyTimer = null, slowTimer = null, installUi = null, installEvent = null, core = null;

    // Android Chrome 的「安裝」：一開始就聽（事件可能比安裝頁早到），留著等使用者按
    win.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      installEvent = e;
      if (installUi) installUi.offer();
    });

    function say(text, cls) { status.textContent = text; status.className = cls || ''; return status; }

    // 被別的網頁框住（evil.com 把外殼放進 iframe）→ 停下：外殼只當最上層
    var framed = true;
    try { framed = win.top !== win.self; } catch (e) { framed = true; }
    if (framed) {
      say('這個頁面不能被放在別的網頁裡打開。請直接打開工地填報的網址。', 'error');
      console.error('[shell] 外殼被別的網頁框住（top !== self），停下');
      return;
    }
    var P = typeof win.ShellProtocolFactory_ === 'function' ? win.ShellProtocolFactory_() : null;
    if (!P) {
      say('外殼少了 protocol.js，請通知管理員。', 'error');
      console.error('[shell] 沒有載入 protocol.js（ShellProtocolFactory_），停下');
      return;
    }
    var sid = P.sidFromExecUrl(cfg.execUrl);
    if (!sid) {
      say('外殼還沒設定系統網址（config.js 的 execUrl），請通知管理員。', 'error');
      console.error('[shell] config.js 的 execUrl 不是 Apps Script 的 /exec 網址：' + String(cfg.execUrl).slice(0, 80));
      return;
    }
    // 外殼完整網址（測試外殼可以在子路徑）：config.shellUrl，沒寫＝shellOrigin 根目錄
    var shellUrl = cfg.shellOrigin + '/';
    if (cfg.shellUrl !== undefined) {
      if (typeof cfg.shellUrl === 'string' && cfg.shellUrl.indexOf(cfg.shellOrigin + '/') === 0 && /\/$/.test(cfg.shellUrl)) shellUrl = cfg.shellUrl;
      else console.error('[shell] config.js 的 shellUrl（' + String(cfg.shellUrl).slice(0, 80) + '）不是 shellOrigin 開頭、斜線結尾的網址，改用 ' + shellUrl);
    }
    var here = win.location.origin + win.location.pathname, want = app === 'admin' ? shellUrl + 'admin.html' : shellUrl;
    if (here !== want && !(app === 'site' && here === shellUrl + 'index.html')) {
      console.error('[shell] 外殼網址（' + here + '）不是 config.js 的 shellUrl（' + want + '；shellOrigin＝' + cfg.shellOrigin +
        '）：助理頁的「試試主畫面模式」會連到 shellUrl#retry，可能找不到外殼');
    }
    var homeLaunch = win.matchMedia('(display-mode: standalone)').matches || win.navigator.standalone === true;
    var hs = homeLaunch ? '&hs=1' : '';
    var siteUrl = cfg.execUrl + '?app=site&from=shell' + hs;
    var leaveUrl = app === 'admin' ? cfg.execUrl : siteUrl;
    var KEY = P.modeKey(app, sid);

    // ---- 「記住跳轉」的記號（localStorage）；讀寫失敗 → 當沒有記號（每次都先試內嵌）
    function storage(fn, what) {
      try { return fn(win.localStorage); } catch (e) { console.warn('[shell] 手機儲存空間（localStorage）不能用，' + what + '：' + e.message); return null; }
    }
    function readMark() {
      var raw = storage(function (s) { return s.getItem(KEY); }, '當作沒有記住跳轉');
      if (!raw && app === 'site') {   // 3.3.x 的舊記號：讀一次、搬到這個站的新鍵、刪掉舊的
        raw = storage(function (s) { var v = s.getItem(OLD_KEY); if (v !== null) { s.removeItem(OLD_KEY); s.setItem(KEY, v); } return v; }, '舊的跳轉記號讀不到');
      }
      if (!raw) return null;
      var m = null;
      try { m = JSON.parse(raw); } catch (e) { console.warn('[shell] 記號格式不對，刪掉：' + e.message); }
      if (m && m.mode === 'redirect' && typeof m.at === 'number' && now() - m.at < REMEMBER_MS) return m;
      storage(function (s) { s.removeItem(KEY); }, '過期的記號刪不掉');
      return null;
    }
    function remember(reason) {
      var r = /^[a-z]{1,20}$/.test(reason) ? reason : 'unknown';
      storage(function (s) { s.setItem(KEY, JSON.stringify({ mode: 'redirect', reason: r, at: now() })); }, '記不住跳轉（下次仍會先試內嵌）');
    }

    function leave(why) {
      if (left) return;
      left = true;
      if (readyTimer) cancel(readyTimer);
      slowOff();
      win.removeEventListener('message', onMessage);
      say('正在改用系統網址打開…');
      var a = doc.createElement('a');
      a.href = leaveUrl; a.textContent = '沒有自動打開請點這裡';
      status.appendChild(doc.createElement('br'));
      status.appendChild(a);
      console.warn('[shell] 改用跳轉：' + why);
      nav(leaveUrl);
    }

    // ---- 2026-12-10「連線較慢」提示：只是提示，不重載（第 12 秒的跳轉照舊）
    function slowOn() {
      slowTimer = null;
      var b = doc.createElement('div');
      b.id = 'slowHint'; b.setAttribute('role', 'status');
      b.textContent = '連線較慢，系統還在開啟中，請稍候…';
      doc.body.appendChild(b);
    }
    function slowOff() {
      if (slowTimer) { cancel(slowTimer); slowTimer = null; }
      var b = doc.getElementById('slowHint');
      if (b) b.parentNode.removeChild(b);
    }

    function newNonce() {
      var b = new Uint8Array(16), s = '', i;
      win.crypto.getRandomValues(b);
      for (i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
      return win.btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    // 真的 Apps Script 是 外殼 → Google 外框（我們建的 iframe）→ 沙盒 → 助理頁，訊息來自助理頁（iframe 往下第 2 層）。
    // 所以檢查「送訊息的視窗往上找得到我們的 iframe」（跨網域也能讀 .parent）；最多往上 4 層、到外殼自己就停。
    function fromOurFrame(w) {
      for (var i = 0; w && i < 4 && w !== win; i++) {
        if (w === frame.contentWindow) return true;
        w = w.parent;
      }
      return false;
    }

    // ---- 外殼代記（3.4.0）：外殼自己的 localStorage；拿不到 → null（握手時回 ok:false，頁面顯示黃條）
    function shellStorage() {
      try { var s = win.localStorage; s.getItem('wrb1-probe'); return s; }
      catch (e) { console.error('[shell] 外殼的手機儲存空間不能用（無痕或被封鎖），這次不能代記：' + e.message); return null; }
    }
    var ls = shellStorage();
    /** 上方的提示列（紅字＝設定不一致；下載列）。只用 class（CSP 不准 style 屬性） */
    function topBox() {
      var b = doc.getElementById('shellTop');
      if (!b) { b = doc.createElement('div'); b.id = 'shellTop'; doc.body.appendChild(b); }
      return b;
    }
    /** 在最上層下載頁面交來的 Blob（原封不動），同時放「下載 檔名｜關閉」10 分鐘 */
    function download(filename, blob) {
      var url;
      try {
        url = win.URL.createObjectURL(blob);
        var a = doc.createElement('a');
        a.href = url; a.download = filename; a.className = 'hidden';
        doc.body.appendChild(a); a.click(); doc.body.removeChild(a);
      } catch (e) {
        console.error('[shell] 下載失敗（' + String(filename).slice(0, 60) + '）：' + e.message);
        if (url) win.URL.revokeObjectURL(url);
        return { ok: false, reason: 'download' };
      }
      var row = doc.createElement('div'), link = doc.createElement('a'), x = doc.createElement('button');
      row.className = 'dlbar';
      link.href = url; link.download = filename; link.textContent = '下載 ' + filename;
      x.type = 'button'; x.textContent = '關閉';
      function drop() { if (row.parentNode) row.parentNode.removeChild(row); win.URL.revokeObjectURL(url); }
      x.addEventListener('click', drop);
      row.appendChild(link); row.appendChild(doc.createTextNode('｜')); row.appendChild(x);
      topBox().appendChild(row);
      later(drop, DL_KEEP_MS);
      return { ok: true };
    }
    function onState(state) {
      if (state !== 'mismatch') return;
      var w = doc.createElement('div');
      w.className = 'shellwarn';
      w.textContent = '外殼設定和系統不一致（這次不會記住登入）。請通知管理員。';
      topBox().appendChild(w);
    }

    function onMessage(e) {
      if (left || !frame || !core) return;
      var d = core.onMessage(e);   // 來源、iframe、nonce、白名單、釘住、握手、資料都在協定裡檢查；回傳要外殼本身處理的訊息
      if (!d) return;
      if (d.type === 'wr-ready') {
        if (readyTimer) { cancel(readyTimer); readyTimer = null; }
        slowOff();
        doc.body.className = 'ready';
      } else if (d.type === 'wr-fallback') {
        remember(String(d.reason));
        leave('助理頁說內嵌不能用（' + String(d.reason).slice(0, 20) + '）');
      } else if (typeof d.title === 'string') {
        doc.title = d.title.slice(0, 80);
      }
    }

    function embed() {
      if (left) return;
      nonce = newNonce();
      core = P.createShell({
        app: app, sid: sid, nonce: nonce, storage: ls, now: now,
        isOurFrame: function (w) { return !!frame && fromOurFrame(w); },
        send: function (w, origin, msg) { try { w.postMessage(msg, origin); } catch (err) { console.error('[shell] 送訊息給頁面失敗（' + msg.type + '）：' + err.message); } },
        download: download, onState: onState,
        log: function (lv, t) { (lv === 'error' ? console.error : console.warn)('[shell] ' + t); }
      });
      win.addEventListener('message', onMessage);
      frame = doc.createElement('iframe');
      frame.id = 'app';
      frame.title = '工地填報';
      // 2026-12-05：credentialless＝不帶這支手機的 Google 登入（手機同時登入好幾個 Google 帳號時，Apps Script 會打不開）。
      // 要在設 src 之前加。Chrome／Android 才認得（其他瀏覽器忽略）；代價：內層的手機儲存空間在外殼關掉後清空（每次打開都要重新登入）。
      frame.setAttribute('credentialless', '');
      frame.setAttribute('allow', 'clipboard-write');   // 3.4.0：頁面裡的「複製」（規格 §7.2）
      // 3.4.0：b=1＝這個外殼會代記（頁面才握手；沒有 b 的是舊外殼，頁面照 3.3.x）
      frame.src = cfg.execUrl + '?app=' + app + '&shell=1&n=' + nonce + '&b=1' + (app === 'site' ? hs : '');
      doc.body.appendChild(frame);
      readyTimer = later(function () { readyTimer = null; leave('等 12 秒沒有收到 wr-ready'); }, READY_MS);
      slowTimer = later(slowOn, SLOW_MS);
    }

    // JSONP：問伺服器 SHELL_MODE；4 秒沒回或載入失敗 → done(null)
    function askMode(done) {
      var cbName = '__wrShellMode', finished = false, script = doc.createElement('script');
      function finish(mode) {
        if (finished) return;
        finished = true;
        cancel(timer);
        win[cbName] = function () {};    // 太晚才到的回應不理（也不報「函式不存在」）
        if (script.parentNode) script.parentNode.removeChild(script);
        done(mode);
      }
      var timer = later(function () { console.warn('[shell] 問模式 4 秒沒回應，試內嵌'); finish(null); }, MODE_MS);
      win[cbName] = function (r) {
        var m = r && r.mode;
        // 管理：回應一定要有 app:'admin'（舊伺服器不認得 for=admin、只回助理的模式）→ 沒有就跳轉
        if (app === 'admin' && !(r && r.app === 'admin')) { console.warn('[shell] 伺服器沒有回管理頁的模式（舊版伺服器），跳轉'); return finish('redirect'); }
        if (m !== 'iframe' && m !== 'redirect') console.warn('[shell] 模式回應看不懂，試內嵌：' + String(m).slice(0, 20));
        finish(m === 'iframe' || m === 'redirect' ? m : null);
      };
      script.onerror = function () { console.warn('[shell] 問模式失敗（載入錯誤），試內嵌'); finish(null); };
      script.src = cfg.execUrl + '?app=shellmode&cb=' + cbName + (app === 'admin' ? '&for=admin' : '');
      doc.body.appendChild(script);
    }

    // ---- 「加到主畫面」說明頁（#install）：其他流程都停掉（left＝true：逾時、問模式的回應、訊息都不理）
    function showInstall() {
      if (installUi) return;
      left = true;
      if (readyTimer) { cancel(readyTimer); readyTimer = null; }
      slowOff();
      win.removeEventListener('message', onMessage);
      if (frame && frame.parentNode) frame.parentNode.removeChild(frame);
      frame = null;
      status.textContent = ''; status.className = 'hidden';
      doc.documentElement.className = doc.body.className = 'install';
      doc.title = '加到主畫面｜工地填報';
      installUi = renderInstall(doc, win.navigator, homeLaunch, siteUrl);
      if (installEvent) installUi.offer();
    }
    function renderInstall(doc, nav, homeLaunch, siteUrl) {
      function el(tag, attrs, kids) {
        var e = doc.createElement(tag), k;
        for (k in attrs || {}) { if (k === 'text') e.textContent = attrs[k]; else e.setAttribute(k, attrs[k]); }
        (kids || []).forEach(function (c) { if (c) e.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c); });
        return e;
      }
      function pic(src, alt) { return el('img', { src: src, alt: alt, class: 'pic' }); }
      var ua = nav.userAgent || '';
      var line = /\bLine\//.test(ua), ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1), android = /Android/.test(ua);
      var btn = el('button', { id: 'a2hsInstall', type: 'button', class: 'primary', text: '安裝' }), out = el('p', { id: 'a2hsInstallMsg', role: 'status' });
      btn.hidden = true;
      btn.addEventListener('click', function () {
        var e = installEvent;
        installEvent = null; btn.hidden = true;
        Promise.resolve(e.prompt()).then(function () { return e.userChoice; }).then(function (c) {
          out.textContent = c && c.outcome === 'accepted' ? '已經開始安裝，裝好後主畫面會出現「工地填報」圖示。'
            : '你按了取消，還沒有加到主畫面。可以照下面的步驟自己加，或重新整理這一頁再按「安裝」。';
        }, function (err) {
          console.error('[shell] 安裝視窗打不開：' + (err && err.message));
          out.textContent = '安裝視窗打不開，請照下面的步驟自己加。';
        });
      });
      var page = el('main', { id: 'install' }, [
        el('h1', { text: '把「工地填報」加到手機主畫面' }),
        homeLaunch ? el('p', { class: 'ok', text: '你現在就是從主畫面圖示打開的，已經加好了。' })
          : el('p', { text: '加好之後，點主畫面上的「工地填報」圖示就能直接打開，不用再找網址。' }),
        el('p', { class: 'warn', text: 'iPhone 從主畫面圖示第一次打開時，要用你自己設定的新密碼再登入一次；Android 通常會直接帶過去。' }),
        line ? el('section', { id: 'a2hsLine' }, [
          el('h2', { text: '你現在在 LINE 裡面' }),
          el('p', { text: 'LINE 裡面不能加到主畫面。請按右上角「⋯」→「用預設瀏覽器開啟」，用 Safari（iPhone）或 Chrome（Android）打開這一頁，再照下面的步驟做。' }),
          pic('line-menu.svg', 'LINE 右上角「⋯」選單裡的「用預設瀏覽器開啟」')]) : null,
        ios || !android ? el('section', { id: 'a2hsIos' }, [
          el('h2', { text: 'iPhone（Safari）' }),
          el('ol', null, [
            el('li', null, [el('span', { text: '按「分享」（方框加向上箭頭）。畫面有兩種：下方工具列直接有「分享」就按它；如果只看到網址列旁的「⋯」（頁面選單），先按「⋯」再按「分享」。' }),
              pic('ios-share-direct.svg', '下方工具列直接按「分享」'), pic('ios-share-menu.svg', '先按網址列旁的「⋯」，再按「分享」')]),
            el('li', null, [el('span', { text: '往下滑，按「加入主畫面」。' }), pic('ios-add.svg', '分享選單裡的「加入主畫面」')]),
            el('li', null, [el('span', { text: '確認「以網頁 App 打開」是打開的（綠色），再按右上角「加入」。' }), pic('ios-confirm.svg', '「以網頁 App 打開」打開，按右上角「加入」')])])]) : null,
        android || !ios ? el('section', { id: 'a2hsAndroid' }, [
          el('h2', { text: 'Android（Chrome）' }),
          btn, out,
          el('ol', null, [
            el('li', null, [el('span', { text: '按右上角「⋮」→「加到主畫面」或「安裝應用程式」。' }), pic('android-menu.svg', 'Chrome 右上角「⋮」選單裡的「加到主畫面」')]),
            el('li', { text: '再按「安裝」或「新增」。主畫面出現「工地填報」圖示就好了。' })])]) : null,
        el('p', null, [el('a', { id: 'a2hsContinue', class: 'btn', href: siteUrl, text: '繼續填報' })])
      ]);
      doc.body.appendChild(page);
      return { offer: function () { btn.hidden = false; out.textContent = ''; } };
    }

    if (app === 'site') {
      win.addEventListener('hashchange', function () {
        if (win.location.hash === '#install') showInstall();
        else if (installUi) reload();
      });
      if (win.location.hash === '#install') return showInstall();
    }

    if (win.location.hash === '#retry' || /(^|[?&])retry=1(&|$)/.test(win.location.search.slice(1))) {
      storage(function (s) { s.removeItem(KEY); if (app === 'site') s.removeItem(OLD_KEY); }, '清不掉記號');
    }
    // 保底清除：太久沒用的登入（所有 app、所有系統代號；伺服器那邊早就過期了）
    if (ls) {
      try { P.sweepStorage(ls, now(), function (lv, t) { console.error('[shell] ' + t); }); }
      catch (e) { console.error('[shell] 保底清除失敗：' + e.message); }
    }
    // 同一支手機另一個外殼分頁改了儲存 → 轉給頁面更新鏡像
    win.addEventListener('storage', function (e) { if (core) core.onStorage(e); });
    if (readMark()) return leave('7 天內記住了跳轉');
    say('開啟中…');
    askMode(function (mode) {
      if (mode === 'redirect') return leave('管理員設定為跳轉模式（' + (app === 'admin' ? 'ADMIN_SHELL_MODE' : 'SHELL_MODE') + '=redirect）');
      embed();
    });
  }

  win.WRShell = { start: start };
  if (win.document.currentScript) start();
})(window);
