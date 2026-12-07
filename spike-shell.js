/*
 * v3.4.0 試作的外殼（放在使用者個人帳號的 GitHub Pages，另一個來源）。沒有任何密鑰。
 * 網址後面：#plain＝iframe 不加 credentialless（對照組）；#legacy＝內嵌頁裝成 3.3.2 舊頁面（外殼不應送任何資料）。
 * 協定在 protocol.js（和 Apps Script 的 Protocol.js 一字不差）。
 */
(function (win) {
  'use strict';
  var doc = win.document, cfg = win.SPIKE_SHELL_CONFIG || {}, P = win.SpikeProtocolFactory_();
  var logEl = doc.getElementById('log'), dlbar = doc.getElementById('dlbar'), stateEl = doc.getElementById('state');
  var S = win.__shell = { state: '', events: [], downloads: [] };

  function say(text, cls) {
    S.events.push(text);
    var d = doc.createElement('div'); d.textContent = text; d.className = cls || ''; logEl.appendChild(d);
  }
  function stop(text) { say(text, 'bad'); console.error('[spike-shell] ' + text); }

  if (win.top !== win) return stop('這一頁被放在別的網頁裡面，為了安全不繼續。請直接打開這個網址。');
  var sid = P.sidFromExecUrl(cfg.execUrl);
  if (!sid) return stop('config.js 的 execUrl 不是 Apps Script 的 /exec 網址，請先改設定。');
  var m = /^(https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?)(\/(?:[A-Za-z0-9._-]+\/)*)$/.exec(String(cfg.shellUrl));
  if (!m) return stop('config.js 的 shellUrl 格式不對（要像 https://帳號.github.io/repo名稱/，結尾要有 /）。');
  if (win.location.origin !== m[1] || win.location.pathname.indexOf(m[2]) !== 0) say('注意：目前網址（' + win.location.origin + win.location.pathname + '）和 config.js 的 shellUrl 不一樣', 'bad');

  var storage = null;
  try { win.localStorage.setItem('spike_probe', '1'); win.localStorage.removeItem('spike_probe'); storage = win.localStorage; }
  catch (e) { stop('外殼的 localStorage 不能用（' + e.message + '）：這次記不住，內嵌頁會收到 ok:false'); }

  var b = new Uint8Array(16), s = '', i;
  win.crypto.getRandomValues(b);
  for (i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  var nonce = win.btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  var legacy = win.location.hash === '#legacy', plain = win.location.hash === '#plain';

  var frame = doc.createElement('iframe');
  frame.id = 'app'; frame.title = '試作內嵌頁';
  if (!plain) frame.setAttribute('credentialless', '');   // 設 src 之前加
  frame.setAttribute('allow', 'clipboard-write');
  function fromOurFrame(w) {
    for (var k = 0; w && k < 4 && w !== win; k++) { if (w === frame.contentWindow) return true; w = w.parent; }
    return false;
  }
  /** 最上層下載＋一定留一條手動連結（10 分鐘）；不因為按了連結就說成功 */
  function saveFile(filename, blob) {
    var url;
    try {
      url = win.URL.createObjectURL(blob);
      var a = doc.createElement('a'); a.href = url; a.download = filename; doc.body.appendChild(a); a.click(); a.remove();
    } catch (e) {
      console.error('[spike-shell] 最上層下載失敗：' + e.message);
      return { ok: false, reason: 'click' };
    }
    var row = doc.createElement('div'), link = doc.createElement('a'), x = doc.createElement('button');
    link.href = url; link.download = filename; link.textContent = '下載 ' + filename;
    x.type = 'button'; x.textContent = '關閉';
    x.addEventListener('click', function () { row.remove(); });
    row.appendChild(link); row.appendChild(x); dlbar.appendChild(row);
    win.setTimeout(function () { win.URL.revokeObjectURL(url); row.remove(); }, 600000);
    S.downloads.push({ filename: filename, size: blob.size, type: blob.type });
    say('已交給瀏覽器下載：' + filename + '（' + blob.size + ' bytes，' + blob.type + '）；上方留了手動下載連結');
    return { ok: true };
  }

  var shell = P.createShell({
    app: P.APP, sid: sid, nonce: nonce, storage: storage, isOurFrame: fromOurFrame,
    send: function (w, origin, msg) { w.postMessage(msg, origin); },
    download: saveFile,
    onState: function (st, detail) { S.state = st; stateEl.textContent = st; say('狀態：' + st + (detail ? '（' + detail + '）' : '')); if (st === 'pinned') doc.body.className = 'ready'; },
    log: function (lv, t) { say(t, 'bad'); console.error('[spike-shell] ' + t); }
  });
  win.addEventListener('message', shell.onMessage);
  frame.src = cfg.execUrl + '?n=' + nonce + '&b=1' + (legacy ? '&legacy=1' : '');
  doc.body.appendChild(frame);
  say('已建內嵌框：' + (plain ? '沒有 credentialless（對照組）' : 'credentialless') + (legacy ? '、內嵌頁裝成舊版' : '') + '；sid ' + sid);
  win.setTimeout(function () { if (S.state === '') stop('12 秒沒有收到內嵌頁的訊息（Google 打不開、或系統沒設 SPIKE_SHELL_ORIGIN）'); }, 12000);

  doc.getElementById('clear').addEventListener('click', function () {
    var prefix = P.storeKey(P.APP, sid, ''), n = 0, keys = [];
    try {
      for (var j = 0; j < win.localStorage.length; j++) { var k = win.localStorage.key(j); if (k.indexOf(prefix) === 0) keys.push(k); }
      keys.forEach(function (k) { win.localStorage.removeItem(k); n++; });
      say('已清掉外殼記住的試作資料 ' + n + ' 筆');
    } catch (e) { stop('清不掉：' + e.message); }
  });
})(window);
