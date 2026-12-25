// 「直接錄影片」：不擷取分頁畫面，改從網頁的 <video> 用 captureStream() 取得畫面和聲音。
// MediaRecorder 在網頁裡跑（directVideoMain），錄到的資料經 runtime port 傳回錄影程序（DirectLink、RemoteRecorder），
// 分段、暫停、寫檔、下載都還是錄影程序（offscreen.js）負責。
//
// port 的訊息：
// 錄影程序 → 網頁：open {seg, mime, vbps, abps}、pause／resume／request／stop {seg}
// 網頁 → 錄影程序：hello {hasAudio}、opened {seg}、data {seg, b64}、stopped {seg}、error {seg, message}、
//   info {dark, sound}（每秒一次）、lost（來源不見了，資料都送完了）
// 同一段的 data 照順序送，stopped 一定排在該段最後一筆 data 之後。

// 注入到網頁框架裡執行，所以必須自給自足，不能引用外部變數（比照 video-tracker.js）。
// cmd.recId 沒有值：只探測，回傳 {area, innerW, innerH, w, h, reason}（reason 是空字串代表可以直接錄）。
// cmd.recId 有值：開始等錄影程序的指令，錄不了時一樣回傳 reason。
export function directVideoMain(cmd) {
  const MAX_UNSENT = 64 * 1024 * 1024; // 還沒送出的資料超過這個量就停止錄影
  const even = (n) => Math.max(2, Math.floor(n / 2) * 2);

  // 在可視區裡看得到的面積（px²）
  function visibleArea(v) {
    const cs = getComputedStyle(v);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return 0;
    const r = v.getBoundingClientRect();
    const w = Math.min(innerWidth, r.right) - Math.max(0, r.left), h = Math.min(innerHeight, r.bottom) - Math.max(0, r.top);
    return w >= 2 && h >= 2 ? w * h : 0;
  }

  // 是不是被另一支影片蓋住（例如鋪滿整頁、當背景用的模糊影片）。做法和理由同 video-tracker.js 的 coveredByOtherVideo
  function covered(v, videos) {
    const saved = videos.map((el) => [el, el.style.getPropertyValue('pointer-events'), el.style.getPropertyPriority('pointer-events')]);
    for (const [el] of saved) el.style.setProperty('pointer-events', 'auto', 'important');
    try {
      const r = v.getBoundingClientRect();
      const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2, y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
      const topVideo = document.elementsFromPoint(x, y).find((el) => el.tagName === 'VIDEO');
      return Boolean(topVideo) && topVideo !== v;
    } finally {
      for (const [el, value, prio] of saved) {
        if (value) el.style.setProperty('pointer-events', value, prio);
        else el.style.removeProperty('pointer-events');
      }
    }
  }

  // 這個框架裡最大、看得到、播放中的影片；沒有時 v 是 null
  function pick() {
    const videos = [...document.querySelectorAll('video')];
    const shown = videos.map((v) => ({ v, area: visibleArea(v) })).filter((c) => c.area > 0);
    const playing = shown.filter(({ v }) => !v.paused && !v.ended && v.readyState >= 2 && v.videoWidth && v.videoHeight);
    const clear = playing.filter(({ v }) => !covered(v, videos));
    let best = { v: null, area: 0, anyShown: shown.length > 0 };
    for (const c of clear.length ? clear : playing) if (c.area > best.area) best = c;
    return best;
  }

  // 取得影片的軌；網站不允許（跨網域、版權保護）時是 null
  function grab(v) {
    let stream;
    try {
      stream = v.captureStream();
    } catch {
      return null;
    }
    // 用 srcObject 播放的影片（WebRTC 等），captureStream 給的就是播放器自己的軌，停掉它連網頁的播放都會停，
    // 所以複製一份來用，原本的不能動
    const shared = v.srcObject instanceof MediaStream;
    const tracks = stream.getTracks().map((t) => (shared ? t.clone() : t));
    return {
      stream,
      shared,
      video: tracks.find((t) => t.kind === 'video'),
      audio: tracks.find((t) => t.kind === 'audio'),
      release: () => tracks.forEach((t) => t.stop()),
    };
  }

  const found = pick();
  const v = found.v;
  if (!v) return { area: 0, innerW: innerWidth, innerH: innerHeight, reason: found.anyShown ? '影片沒有在播放' : '找不到影片' };
  const size = { area: found.area, innerW: innerWidth, innerH: innerHeight, w: even(v.videoWidth), h: even(v.videoHeight) };
  // 不是 https 的網站沒有這兩個功能
  if (typeof MediaStreamTrackProcessor !== 'function' || typeof MediaStreamTrackGenerator !== 'function') return { ...size, reason: '網站不允許' };
  if (cmd.recId) window.__tabRecDirect?.stop(); // 重複注入：先停掉舊的
  const src = grab(v);
  const reason = !src?.video ? '網站不允許' : cmd.needAudio && !src.audio ? '影片沒有聲音可錄' : '';
  if (reason || !cmd.recId) {
    src?.release();
    return { ...size, reason };
  }

  // ---- 以下是錄影 ----

  const audio = cmd.wantAudio ? src.audio : null;
  const port = chrome.runtime.connect({ name: `direct:${cmd.recId}` });
  const recorders = new Map(); // 段的代號 -> { mr, failed, stopped }
  let chain = Promise.resolve(); // 所有要送出的資料排成一列，保持順序
  let unsent = 0;
  let closed = false; // 已經停掉
  let losing = false; // 來源不見了，正在送最後的資料
  const post = (m) => {
    try {
      port.postMessage(m);
    } catch {
      // 已經斷線
    }
  };

  // 畫面：影片的軌 → generator。換解析度、降格率都在這裡處理，MediaRecorder 看到的永遠是同一條、同一個尺寸的軌
  const generator = new MediaStreamTrackGenerator({ kind: 'video' });
  const writer = generator.writable.getWriter();
  const reader = new MediaStreamTrackProcessor({ track: src.video }).readable.getReader();
  (async () => {
    const gap = 1e6 / cmd.fps;
    let last = -Infinity, due = -Infinity; // 影格時間戳（微秒）；due：下一格該出現的時間
    let canvas = null, ctx = null;
    let drawn0 = null; // 第一次重畫即時直播影格的時刻
    for (;;) {
      const { value: frame, done } = await reader.read();
      if (done) return;
      const ts = frame.timestamp;
      if (ts < last || ts > due + 1e6) due = ts; // 第一格、時間往回跳、或隔很久才有新畫面：重新起算
      last = ts;
      // 來源格率比設定高：丟掉來得太早的格。留三成間隔的誤差，來源格率和設定相同時才不會因為抖動誤丟
      if (ts < due - gap * 0.3) {
        frame.close();
        continue;
      }
      due = Math.max(due, ts - gap) + gap;
      const fw = frame.displayWidth, fh = frame.displayHeight;
      let next = frame;
      // 來源是 MediaStream（多半是 WebRTC 的即時直播）時每一格都重畫，不分是不是真的從遠端傳來（分不出來時寧可多畫）：對方傳來的影格自帶「對方拍攝的時間」，比播放的時間早一個緩衝
      // （實際遇到約 1.2 秒），MediaRecorder 會優先用它當畫面的時間，錄出來畫面就比聲音早。重畫出來的新影格沒有那個時間，
      // MediaRecorder 才會用影格送進 generator 的當下。只換時間戳、不重畫沒有用（新影格仍沿用原本那一格的資料）
      let redraw = src.shared;
      // 尺寸相同就原格直接送，不用重畫；不同才等比縮放、補黑邊
      if (fw !== cmd.w || fh !== cmd.h || frame.visibleRect?.width !== cmd.w || frame.visibleRect?.height !== cmd.h) {
        redraw = true;
      }
      if (redraw) {
        if (!canvas) {
          canvas = new OffscreenCanvas(cmd.w, cmd.h);
          ctx = canvas.getContext('2d', { alpha: false });
        }
        // 比例差不到 1% 時直接填滿，避免多出一條細黑邊
        const fill = Math.abs(fw / fh - cmd.w / cmd.h) / (cmd.w / cmd.h) < 0.01;
        const scale = Math.min(cmd.w / fw, cmd.h / fh);
        const dw = fill ? cmd.w : Math.round(fw * scale), dh = fill ? cmd.h : Math.round(fh * scale);
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, cmd.w, cmd.h);
        try {
          ctx.drawImage(frame, Math.round((cmd.w - dw) / 2), Math.round((cmd.h - dh) / 2), dw, dh);
        } finally {
          frame.close();
        }
        let stamp = ts;
        if (src.shared) {
          // 即時直播的影格時間戳是瀏覽器內部時鐘（開機起算）的讀數，照抄會被 generator 當成拍攝時間寫回去。
          // 改成從第一格起算：generator 看到時間戳和內部時鐘差超過一分鐘就不採用，改用影格送進來的當下。
          // 和其他網站的影格一樣（從開始擷取起算）；只有開機後一分鐘內就開始錄影才會被誤採用
          const now = performance.now();
          if (drawn0 === null) drawn0 = now;
          stamp = Math.round((now - drawn0) * 1000);
        }
        next = new VideoFrame(canvas, { timestamp: stamp });
      }
      await writer.write(next); // generator 會自己關閉寫入的影格
    }
  })().catch((err) => {
    if (!closed) console.warn('[tab-recorder] 影像處理中斷', err);
  }).finally(lost);

  // 音量：給自動暫停用。不用 AudioContext（可能被網站的自動播放規則擋住），直接讀聲音資料。
  // 量不到時 soundOk 是 false，回報 null，錄影程序會當作有聲音（寧可不自動暫停）
  const meter = audio?.clone();
  let loudAt = -Infinity, soundOk = true;
  if (meter) {
    (async () => {
      const rd = new MediaStreamTrackProcessor({ track: meter }).readable.getReader();
      let buf = new Float32Array(0);
      for (;;) {
        const { value: data, done } = await rd.read();
        if (done) return;
        const n = data.numberOfFrames;
        if (buf.length !== n) buf = new Float32Array(n);
        try {
          // 每個聲道都看，有一個有聲音就算有
          for (let ch = 0; ch < data.numberOfChannels; ch++) {
            data.copyTo(buf, { planeIndex: ch, format: 'f32-planar' });
            let sum = 0;
            for (const x of buf) sum += x * x;
            if (Math.sqrt(sum / n) > cmd.soundRms) loudAt = performance.now();
          }
        } finally {
          data.close();
        }
      }
    })().catch(() => { soundOk = false; });
  }

  const probe = new OffscreenCanvas(16, 16).getContext('2d', { willReadFrequently: true });
  // 判斷方式同 recorder-core.js 的 isDark。直接看影片元素而不是等新影格：畫面停住時也量得到
  function isDark() {
    try {
      probe.drawImage(v, 0, 0, 16, 16);
      const d = probe.getImageData(0, 0, 16, 16).data;
      let bright = 0;
      for (let i = 0; i < d.length; i += 4) if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] > 32) bright++;
      return bright / 256 < 0.02;
    } catch {
      return false;
    }
  }

  let replacedFor = 0; // 連續幾秒「這支停了或被網頁藏起來，畫面上在播的是另一支」
  const timer = setInterval(() => {
    if (losing) return;
    post({ t: 'info', dark: isDark(), sound: !audio ? false : soundOk ? performance.now() - loudAt < 1500 : null });
    // 單頁網站換影片時，舊的 <video> 可能只是停著或藏起來、沒有被移除，畫面上播的已經是另一支。
    // 只是捲出畫面的不算：捲下去看到會自動播放的推薦影片時，不能跟著換過去
    const gone = v.paused || !v.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const other = gone ? pick().v : null;
    replacedFor = other && other !== v ? replacedFor + 1 : 0;
    if (!v.isConnected || replacedFor >= 3) lost();
  }, 1000);

  const toBase64 = (blob) => new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result.slice(fr.result.indexOf(';base64,') + 8)); // 前面是 data:<類型>;base64,
    fr.onerror = () => reject(fr.error || new Error('讀不到資料'));
    fr.readAsDataURL(blob);
  });

  function open({ seg, mime, vbps, abps }) {
    const r = { mr: null, failed: false, stopped: null };
    // 少送一塊檔案就接不起來，所以出錯之後這一段不再送資料
    const fail = (message) => {
      if (r.failed) return;
      r.failed = true;
      post({ t: 'error', seg, message });
    };
    try {
      r.mr = new MediaRecorder(new MediaStream(audio ? [generator, audio] : [generator]), {
        mimeType: mime, videoBitsPerSecond: vbps, audioBitsPerSecond: abps,
      });
      r.mr.ondataavailable = ({ data }) => {
        if (!data.size || r.failed) return;
        if (unsent + data.size > MAX_UNSENT) {
          fail('資料傳不出來，已停止錄影');
          return;
        }
        unsent += data.size;
        chain = chain
          .then(async () => {
            const b64 = r.failed ? null : await toBase64(data);
            if (!r.failed) port.postMessage({ t: 'data', seg, b64 });
          })
          .catch((err) => fail(`資料傳不出來：${err.message}`))
          .finally(() => { unsent -= data.size; });
      };
      r.mr.onerror = (e) => fail(e.error?.message || '未知');
      r.stopped = new Promise((resolve) => {
        r.mr.onstop = () => {
          recorders.delete(seg);
          chain = chain.then(() => post({ t: 'stopped', seg })); // 排在這段最後一筆資料後面
          resolve();
        };
      });
      r.mr.start(1000); // 每秒送一次資料
      recorders.set(seg, r);
      post({ t: 'opened', seg });
    } catch (err) {
      fail(err.message);
    }
  }

  port.onMessage.addListener((m) => {
    if (losing) return; // 來源不見了，所有段都已經在收尾
    if (m.t === 'open') {
      open(m);
      return;
    }
    const mr = recorders.get(m.seg)?.mr;
    if (!mr || mr.state === 'inactive') return;
    if (m.t === 'pause') mr.pause();
    else if (m.t === 'resume') mr.resume();
    else if (m.t === 'request') mr.requestData();
    else if (m.t === 'stop') mr.stop();
  });

  // 影片換了來源、被移除、播完：結束所有段、資料送完後通知錄影程序，由它斷線、再重新找影片
  function lost() {
    if (closed || losing) return;
    losing = true;
    const all = [...recorders.values()];
    for (const r of all) if (r.mr.state !== 'inactive') r.mr.stop();
    Promise.all(all.map((r) => r.stopped)).then(() => chain).then(() => post({ t: 'lost' }));
  }

  // captureStream 一開始就有的軌，稍後也會補發一次 addtrack，那不是換來源
  const known = new Set(src.stream.getTracks());
  const onTrack = (e) => {
    if (e.type === 'addtrack' && known.has(e.track)) return;
    if (e.track.kind === 'video' || cmd.wantAudio) lost();
  };
  v.addEventListener('emptied', lost);
  v.addEventListener('ended', lost);
  src.stream.addEventListener('addtrack', onTrack);
  src.stream.addEventListener('removetrack', onTrack);
  src.video.addEventListener('ended', lost);
  audio?.addEventListener('ended', lost);

  function stop() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    v.removeEventListener('emptied', lost);
    v.removeEventListener('ended', lost);
    src.stream.removeEventListener('addtrack', onTrack);
    src.stream.removeEventListener('removetrack', onTrack);
    for (const r of recorders.values()) {
      r.failed = true; // 已經沒有地方送資料
      if (r.mr.state !== 'inactive') r.mr.stop();
    }
    reader.cancel().catch(() => {});
    writer.close().catch(() => {});
    generator.stop();
    meter?.stop();
    src.release();
    port.disconnect();
    if (window.__tabRecDirect?.stop === stop) delete window.__tabRecDirect;
  }
  port.onDisconnect.addListener(stop); // 錄影結束、或擴充功能重新載入
  window.__tabRecDirect = { stop };
  post({ t: 'hello', hasAudio: Boolean(audio) });
  return { ...size, reason: '' };
}

// ---- 給 sw.js 用 ----

// 找出分頁裡要直接錄的影片。回傳 {ok: true, frameId, w, h} 或 {ok: false, reason}（reason 是給使用者看的短句）。
// needAudio：影片沒有聲音軌就不行（寧可改用一般錄影，也不要錄出沒有聲音的檔案）。
// found：「自動框住影片」量到的那一支（runVideoTracker 的結果）。各框架只知道自己裡面的面積，框架可能被外層縮小或裁掉，
// 所以只錄來源尺寸和 found 一樣的；有好幾支一樣時，選畫面上大小最接近的
export async function probeDirect(tabId, needAudio, found) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: directVideoMain,
    args: [{ needAudio }],
  });
  const all = results.filter((r) => r.result);
  const even = (n) => Math.max(2, Math.floor(n / 2) * 2); // 同 directVideoMain
  const top = all.find((r) => r.frameId === 0)?.result;
  const area = top && found ? found.w * top.innerW * found.h * top.innerH : 0;
  const best = all
    .filter(({ result: r }) => r.area && found?.srcW && r.w === even(found.srcW) && r.h === even(found.srcH))
    .reduce((a, b) => (!a || Math.abs(b.result.area - area) < Math.abs(a.result.area - area) ? b : a), null);
  if (!best) return { ok: false, reason: found && all.some((r) => r.result.area || r.result.reason === '影片沒有在播放') ? '影片沒有在播放' : '找不到影片' };
  const { w, h, reason } = best.result;
  return reason ? { ok: false, reason } : { ok: true, frameId: best.frameId, w, h };
}

export async function injectDirect(tabId, frameId, cmd) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: directVideoMain, args: [cmd] });
  if (!r?.result || r.result.reason) throw new Error(r?.result?.reason || '找不到影片');
}

// ---- 給 offscreen.js 用 ----

const WAIT_MS = 5000; // 等網頁回應的上限

// 和網頁裡那段程式的連線
export class DirectLink {
  constructor(port) {
    this.port = port;
    this.dead = false;
    this.recorders = new Map(); // 段的代號 -> RemoteRecorder
    this.seq = 0;
    this.onHello = null;
    this.onInfo = null;
    this.onLost = null; // 斷線而且不是自己關的（網頁重新整理、影片不見了）
    port.onMessage.addListener((m) => this.receive(m));
    port.onDisconnect.addListener(() => this.drop());
  }

  receive(m) {
    if (this.dead) return;
    if (m.t === 'hello') this.onHello?.(m);
    else if (m.t === 'info') this.onInfo?.(m);
    else if (m.t === 'lost') this.drop();
    else this.recorders.get(m.seg)?.receive(m);
  }

  send(m) {
    if (this.dead) return;
    try {
      this.port.postMessage(m);
    } catch {
      this.drop();
    }
  }

  // 連線沒了：所有段視為停止（已經收到的資料照樣寫完），再通知一次
  drop() {
    if (this.dead) return;
    this.dead = true;
    this.port.disconnect(); // 網頁那邊收到斷線就會自己清乾淨
    for (const r of [...this.recorders.values()]) r.finish();
    this.onLost?.();
  }

  // 自己關掉，不算斷線
  close() {
    this.onLost = null;
    this.drop();
  }
}

// 在網頁裡跑的 MediaRecorder 的替身，介面和 MediaRecorder 相容，offscreen.js 的分段、暫停、寫檔可以照用。
// 多一個 opened：網頁那邊確定開始錄了才會完成
export class RemoteRecorder {
  constructor(link, options) {
    if (!link || link.dead) throw new Error('影片沒有回應');
    this.link = link;
    this.options = options;
    this.seg = ++link.seq;
    this.state = 'inactive';
    this.ended = false;
    this.ondataavailable = this.onstop = this.onerror = null;
    this.timer = null;
    this.isOpen = false;
  }

  start() { // 每段資料的間隔固定 1 秒（見 directVideoMain）
    const { mimeType: mime, videoBitsPerSecond: vbps, audioBitsPerSecond: abps } = this.options;
    this.state = 'recording';
    this.link.recorders.set(this.seg, this);
    this.opened = new Promise((resolve, reject) => {
      this.resolveOpened = resolve;
      this.rejectOpened = reject;
    });
    this.opened.catch(() => {});
    this.timer = setTimeout(() => this.link.drop(), WAIT_MS); // 網頁沒有反應，當作斷線
    this.link.send({ t: 'open', seg: this.seg, mime, vbps, abps });
  }

  pause() { this.command('pause', 'paused'); }
  resume() { this.command('resume', 'recording'); }
  requestData() { this.command('request', this.state); }

  stop() {
    if (this.state === 'inactive') return;
    this.command('stop', 'inactive');
    this.waitStopped();
  }

  command(t, state) {
    if (this.state === 'inactive') return;
    this.state = state;
    this.link.send({ t, seg: this.seg });
  }

  // 停止後 5 秒沒再收到東西就不等了
  waitStopped() {
    clearTimeout(this.timer);
    if (this.ended) return; // 送指令時就發現斷線了
    this.timer = setTimeout(() => {
      console.warn('[direct] 停止後網頁沒有回應，最後一小段可能沒有錄到');
      this.finish();
    }, WAIT_MS);
  }

  receive(m) {
    if (m.t === 'opened') {
      clearTimeout(this.timer);
      this.isOpen = true;
      this.resolveOpened();
    } else if (m.t === 'data') {
      if (this.state === 'inactive') this.waitStopped();
      let bytes;
      try {
        bytes = Uint8Array.fromBase64?.(m.b64) ?? Uint8Array.from(atob(m.b64), (c) => c.charCodeAt(0));
      } catch (err) {
        this.error(err.message);
        return;
      }
      this.ondataavailable?.({ data: new Blob([bytes]) });
    } else if (m.t === 'stopped') {
      this.finish();
    } else if (m.t === 'error') {
      this.error(m.message);
    }
  }

  error(message) {
    const err = new Error(message);
    if (this.isOpen) this.onerror?.({ error: err });
    else this.rejectOpened(err); // 還沒開始成功，由等 opened 的那邊處理
  }

  // 這段結束了，之後不會再有資料
  finish() {
    if (this.ended) return;
    this.ended = true;
    this.state = 'inactive';
    clearTimeout(this.timer);
    this.link.recorders.delete(this.seg);
    this.rejectOpened(new Error('影片沒有回應')); // 已經成功的話沒有作用
    this.onstop?.();
  }

  // 開始失敗，不要這一段了
  abort() {
    this.onstop = this.onerror = this.ondataavailable = null;
    if (!this.ended) this.link.send({ t: 'stop', seg: this.seg });
    this.finish();
  }
}
