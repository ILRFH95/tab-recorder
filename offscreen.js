// 錄影程序（隱藏的 offscreen 文件）。可同時錄多個分頁，每個分頁一組 MediaRecorder。
//
// 每個 OPFS 檔案的生命週期：busy（寫入中）→ downloading（交給瀏覽器下載）→ 下載完成後由 sw.js 刪除。
// 兩個集合之間不留空檔，所以檔案在任何時刻都不會被誤認成「未存的錄影」。
import { OpfsWriter, pickMimeType, createCroppedTrack, computeRect, autoPauseStep, chooseBitrate, limitSize, captureScale } from './recorder-core.js';
import { tempFileName } from './common.js';
import { DirectLink, RemoteRecorder } from './direct-video.js';
import { logStart, logBeat, logEnd, logWriteError, segmentStartEntry, segmentEndFields, countConcurrent, BEAT_INTERVAL_MS } from './rec-log.js';

const MAX_QUEUED_BYTES = 256 * 1024 * 1024; // 還沒寫進硬碟的資料超過這個量就停止錄影
// 自動暫停：沒畫面也沒聲音持續 30 秒就暫停（這段存檔），畫面或聲音恢復持續 3 秒就開新檔案繼續錄
const PAUSE_AFTER_MS = 30000;
const RESUME_AFTER_MS = 3000;
const SOUND_RMS = 0.004; // 約 -48 dBFS，低於這個音量算沒聲音
// 直接錄影片（見檔案最後面）
const DIRECT_WAIT_MS = 5000; // 等網頁連上來的上限
const REATTACH_MS = 3000; // 影片不見了之後，每隔多久找一次
const NO_AUDIO_WAIT_MS = 10000; // 重新找到的影片沒有聲音軌，超過這麼久就不等聲音了
const writer = new OpfsWriter('opfs-worker.js');
const recs = new Map(); // id -> 錄影
const busy = new Set(); // 正在寫入的 OPFS 檔名
const downloading = new Map(); // 檔名 -> blob URL（下載中；null 代表正在準備）
const recentErrors = [];
let queuedBytes = 0;
let wasRecording = false;
let idleSince = null;
let lastBeatAt = Date.now();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  handle(msg).then(
    (r) => sendResponse({ ok: true, ...r }),
    (e) => sendResponse({ ok: false, error: e?.message || String(e) }),
  );
  return true;
});

async function handle(msg) {
  switch (msg.type) {
    case 'start':
      await start(msg);
      return { state: snapshot() };
    case 'stop':
      await stop(msg.id);
      return { state: snapshot() };
    case 'state':
      return { state: snapshot() };
    case 'updateCrop': {
      const rec = recs.get(msg.id);
      if (!rec || rec.stopping) throw new Error('錄影已經結束');
      if (msg.crop) {
        rec.crop = msg.crop;
        rec.cropper.refresh(); // 下一格起套用新範圍，縮放到固定的輸出尺寸
      }
      // 「自動框住影片」回報影片停止或不見了，自動暫停時算作沒畫面
      // 影片來源規格：解析度隨時更新，位元率還沒量到時沿用上次的
      if (msg.source?.w) rec.source = { ...msg.source, kbps: msg.source.kbps ?? rec.source?.kbps ?? null };
      if (msg.videoState) {
        rec.videoGone = msg.videoState !== 'playing';
        rec.videoStateAt = Date.now();
      }
      return {};
    }
    case 'setPaused': {
      // 狀態切換整段同步完成（中間沒有 await），回覆時就已經生效
      const rec = recs.get(msg.id);
      if (!rec || rec.stopping) throw new Error('錄影已經結束');
      setUserPaused(rec, Boolean(msg.paused));
      return { state: snapshot() };
    }
    case 'togglePause': {
      // 快捷鍵用：在同一個同步區塊裡找錄影並切換，連按會照順序生效，不用先查再切
      const rec = [...recs.values()].find((r) => r.tabId === msg.tabId && !r.stopping);
      if (!rec) throw new Error('這個分頁沒有在錄影');
      setUserPaused(rec, !rec.userPaused);
      return { state: snapshot() };
    }
    case 'setMonitorMuted': {
      const rec = recs.get(msg.id);
      if (!rec?.monitor) throw new Error('這個錄影沒有錄聲音');
      rec.monitor.gain.value = msg.muted ? 0 : 1;
      return { state: snapshot() };
    }
    case 'saveFile':
      await saveFile(msg.name);
      return {};
    case 'deleteFile':
      if (busy.has(msg.name) || downloading.has(msg.name)) throw new Error('這個檔案正在使用中，不能刪除');
      await (await navigator.storage.getDirectory()).removeEntry(msg.name);
      return {};
    case 'downloadDone': {
      const url = downloading.get(msg.name);
      // 只處理這一次下載：同一個檔案若已在重試，網址會不同，不能動到
      if (msg.url && url !== msg.url) return {};
      if (url) URL.revokeObjectURL(url);
      downloading.delete(msg.name);
      return {};
    }
    case 'note':
      noteError('', msg.message);
      return {};
    case 'clickDownload':
      await clickDownload(msg.url, msg.file);
      return {};
    default:
      throw new Error(`未知的指令：${msg.type}`);
  }
}

// 用 download 屬性下載，檔名才是瀏覽器的預設檔名，不會被其他擴充功能蓋成亂碼（見 sw.js「下載檔名的優先權」）。
// 同一個頁面一秒內點超過 10 個下載連結，瀏覽器會直接略過，所以排隊、每個之間隔一段時間（例如啟動時一次補存很多檔案）
const CLICK_GAP_MS = 200;
let clickQueue = Promise.resolve();

function clickDownload(url, file) {
  const run = clickQueue.then(async () => {
    const a = document.createElement('a');
    a.href = url;
    a.download = file;
    document.body.append(a);
    a.click();
    a.remove();
    await new Promise((r) => setTimeout(r, CLICK_GAP_MS));
  });
  clickQueue = run.catch(() => {});
  return run;
}

function noteError(title, message) {
  console.error(title, message);
  recentErrors.unshift({ time: Date.now(), title, message });
  recentErrors.length = Math.min(recentErrors.length, 5);
}

function snapshot() {
  return {
    recordings: [...recs.values()].map((r) => ({
      id: r.id,
      tabId: r.tabId,
      title: r.title,
      startedAt: r.startedAt,
      // 顯示「第 N 段」時間用：加上這段的手動暫停時間，算出來的時間就不含暫停
      segStartedAt: r.current ? r.current.startedAt + r.current.pausedMs : null,
      paused: r.paused,
      pausedAt: r.pausedAt,
      userPaused: r.userPaused,
      userPausedAt: r.userPausedAt,
      pausedMs: r.pausedMs,
      part: r.part,
      cropLabel: r.cropLabel,
      size: r.cropper.info.outW ? `${r.cropper.info.outW}×${r.cropper.info.outH}` : '',
      error: r.error || null,
      source: r.source,
      bitrateMbps: r.bitrateMbps,
      // 要求的擷取倍率。影格尺寸一定等於要求的尺寸（分頁擷取是固定解析度），
      // 瀏覽器有沒有真的用這個倍率重畫，從擷取端看不出來，所以只回報要求值
      captureScale: r.captureScale,
      hasAudio: Boolean(r.monitor), // 「靜音播放」按鈕用；直接錄影片時沒有攔截分頁的聲音，用網頁自己的靜音就好
      method: r.direct ? 'direct' : 'tab',
      methodNote: r.methodNote,
      lostPage: r.lostPage,
      monitorMuted: r.monitor ? r.monitor.gain.value === 0 : false,
    })),
    busyFiles: [...busy, ...downloading.keys()],
    errors: recentErrors,
  };
}

async function start(msg) {
  const { streamId, tabId, title, tabW, tabH, crop, cropLabel, settings, source, autoVideo } = msg;
  const dpr = msg.screenDpr || window.devicePixelRatio || 1;
  const tabPxW = Math.round(tabW * dpr), tabPxH = Math.round(tabH * dpr);
  // 影片在畫面上比來源小時，要求更大的擷取尺寸，讓瀏覽器用更高倍率重畫分頁
  const scale = captureScale(tabPxW, tabPxH, crop, source);
  const rec = {
    id: crypto.randomUUID(),
    tabId,
    title: title || '',
    cropLabel,
    autoVideo: Boolean(autoVideo), // 是不是「自動框住影片」（錄影紀錄用；不能看 cropLabel，範圍組可以取同樣的名字）
    crop, // 「自動框住影片」時會在錄影途中被更新
    source: source || null, // 影片來源規格 {w, h, kbps}，只有「自動框住影片」才有
    settings,
    startedAt: Date.now(),
    part: 0,
    current: null,
    stopping: false,
    rotating: false,
    error: null,
    paused: false, // 暫停中（自動暫停：沒有正在寫的檔案，current 是 null；手動暫停：檔案還開著，mr 是 paused）
    pausedAt: null, // 這次暫停的起點，「錄影時間」扣除用
    pausedMs: 0, // 累計暫停時間，不算進錄影時間
    userPaused: false, // 使用者手動暫停；暫停中不自動暫停、不自動恢復、不分段
    userPausedAt: null, // 按下手動暫停的時間（顯示「已暫停 mm:ss」用；自動暫停中才按時 pausedAt 比它早）
    quietSince: null,
    activeSince: null,
    lastSoundAt: Date.now(),
    videoGone: false,
    videoStateAt: 0,
    captureScale: scale, // 要求的擷取倍率（瀏覽器不一定照做）
    direct: msg.direct || null, // 直接錄影片：{frameId, w, h}；null 是擷取分頁
    methodNote: msg.methodNote || '', // 選了「直接錄影片」卻改用一般錄影的原因
    lostPage: false, // 直接錄影片時，影片不見了（網頁重新整理、換影片），等它回來；這時一定是暫停的、沒有正在寫的檔案
  };
  if (rec.direct) return startDirect(rec, streamId, tabPxW, tabPxH);

  try {
    rec.media = await navigator.mediaDevices.getUserMedia({
      audio: settings.audio ? { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } } : false,
      video: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
          maxWidth: Math.round(tabPxW * scale),
          maxHeight: Math.round(tabPxH * scale),
          maxFrameRate: settings.fps,
        },
      },
    });
    const src = rec.media.getVideoTracks()[0];
    const audioTracks = rec.media.getAudioTracks();

    // 擷取分頁聲音時，分頁本身會被靜音，要自己再播出來。
    // 中間接一個音量節點，「靜音播放」只把它調成 0，錄進檔案的聲音不受影響。
    if (audioTracks.length) {
      rec.audioCtx = new AudioContext();
      rec.monitor = rec.audioCtx.createGain();
      const source = rec.audioCtx.createMediaStreamSource(new MediaStream(audioTracks));
      source.connect(rec.monitor);
      rec.monitor.connect(rec.audioCtx.destination);
      // 量音量給自動暫停用；接在「靜音播放」之前，靜音播放時一樣量得到
      rec.analyser = rec.audioCtx.createAnalyser();
      rec.analyser.fftSize = 2048;
      source.connect(rec.analyser);
      rec.audioCtx.resume().catch(() => {});
    }

    // 整個分頁也走裁切流程，順便去掉擷取畫面可能出現的黑邊。
    // 來源尺寸跟第一格相同時，用開始錄影時的分頁寬高比判斷黑邊（範圍更新後也一樣）；
    // 尺寸變了代表分頁大小變了，舊的寬高比不準，直接對整個畫面套用比例。
    let firstSize = null;
    rec.cropper = createCroppedTrack(
      src,
      (fw, fh) => {
        firstSize ??= `${fw}x${fh}`;
        return computeRect(fw, fh, firstSize === `${fw}x${fh}` ? tabW / tabH : null, rec.crop);
      },
      (err) => endWithError(rec, `畫面處理失敗：${err.message}`),
      () => (rec.source?.w ? { w: rec.source.w, h: rec.source.h } : null), // 錄影尺寸不超過來源解析度
    );
    // 第一格出來前就要開始錄，先估一個輸出尺寸給「自動」畫質用
    const c = crop || { w: 1, h: 1 };
    rec.estOut = limitSize(Math.round(tabPxW * scale * c.w), Math.round(tabPxH * scale * c.h), rec.source);
    rec.stream = new MediaStream([rec.cropper.track, ...audioTracks]);
    rec.mime = pickMimeType(settings.codec, audioTracks.length > 0);
    await startSegment(rec);
    src.addEventListener('ended', () => stop(rec.id)); // 分頁被關掉
  } catch (err) {
    releaseCapture(rec);
    throw err;
  }
  recs.set(rec.id, rec);
  sendTick();
}

function releaseCapture(rec) {
  rec.link?.close(); // 直接錄影片：網頁那邊發現斷線就會自己清乾淨
  rec.cropper?.stop();
  rec.media?.getTracks().forEach((t) => t.stop());
  rec.audioCtx?.close().catch(() => {});
}

async function startSegment(rec) {
  const part = rec.part + 1;
  const segStart = new Date();
  // 暫存檔名含錄影 ID，同一秒錄兩個同名分頁也不會撞名
  const name = tempFileName(rec.title, segStart, rec.id, part);
  busy.add(name);
  try {
    await writer.open(name);
  } catch (err) {
    busy.delete(name);
    throw err;
  }

  let seg;
  try {
    if (rec.stopping) throw new Error('stopping');
    const info = rec.cropper.info;
    // 畫質選「自動」時，每一段開始時依當下的來源規格重新決定位元率
    rec.bitrateMbps = chooseBitrate(
      rec.settings.bitrateMbps, info.outW || rec.estOut.w, info.outH || rec.estOut.h, rec.settings.fps, rec.source?.kbps,
    );
    const options = {
      mimeType: rec.mime,
      videoBitsPerSecond: rec.bitrateMbps * 1e6,
      audioBitsPerSecond: 128000,
    };
    const mr = rec.direct ? new RemoteRecorder(rec.link, options) : new MediaRecorder(rec.stream, options);
    seg = { name, mr, startedAt: Date.now(), chain: Promise.resolve(), failed: false, pausedMs: 0 }; // pausedMs：這段裡手動暫停的時間，分段計時要扣掉
    seg.stopped = new Promise((resolve) => { mr.onstop = resolve; });
    mr.ondataavailable = (e) => {
      if (!e.data.size || seg.failed) return;
      const size = e.data.size;
      // 連同這一塊一起算，超過上限就停止，避免記憶體被塞爆
      if (queuedBytes + size > MAX_QUEUED_BYTES) {
        failSegment(rec, seg, '硬碟寫入速度跟不上，已停止錄影');
        return;
      }
      queuedBytes += size;
      seg.chain = seg.chain
        .then(async () => {
          if (seg.failed) return;
          await writer.write(name, await e.data.arrayBuffer());
        })
        .catch((err) => failSegment(rec, seg, `寫檔失敗：${err.message}`))
        .finally(() => { queuedBytes -= size; });
    };
    mr.onerror = (e) => endWithError(rec, `錄影錯誤：${e.error?.message || e.error || '未知'}`);
    mr.start(1000); // 每秒產生一段資料並寫進硬碟
    if (rec.direct) {
      await mr.opened; // 網頁那邊確定開始錄了才算數
      if (rec.stopping) throw new Error('stopping');
    }
  } catch (err) {
    if (rec.direct && seg) {
      seg.failed = true; // 檔案要刪了，晚到的資料不要再寫
      seg.mr.abort();
    }
    // 建立或開始失敗、或開檔期間使用者按了停止：關檔並刪掉這個空檔
    await writer.close(name).catch(() => {});
    busy.delete(name);
    (await navigator.storage.getDirectory()).removeEntry(name).catch(() => {});
    if (rec.stopping || rec.lostPage) return; // lostPage：開檔期間影片不見了，不算錯誤，等它回來再開
    throw err;
  }

  rec.part = part;
  const prev = rec.current;
  // 錄影紀錄：mr.start 成功後才建立 key，之後這段的所有更新都用它（見 rec-log.js，不等待、不拋錯）
  try {
    seg.logEntry = segmentStartEntry(rec, seg, part, countConcurrent(recs.values(), rec.id));
    seg.logKey = seg.logEntry.key;
    logStart(seg.logEntry);
  } catch (err) {
    console.warn('[recLog]', err);
  }
  rec.current = seg;
  // 開檔期間使用者按了暫停：新的一段也要是暫停的。失敗只記錯誤，不能影響舊段收尾
  if (rec.userPaused) {
    try {
      seg.mr.pause();
    } catch (err) {
      noteError(rec.title, `新的一段無法暫停：${err.message}`);
    }
  }
  // 新的一段先開始再結束舊的，兩段之間不會有空檔
  if (prev) finishSegment(rec, prev, 'rotate');
}

// 寫檔失敗：之後的資料不再接上去（避免檔案中間缺一塊），
// 已寫入的部分留在「未存的錄影」清單讓使用者手動存。
function failSegment(rec, seg, message) {
  if (seg.failed) return;
  seg.failed = true;
  if (seg.logKey) logWriteError(seg.logKey);
  endWithError(rec, message);
}

function endWithError(rec, message) {
  rec.error = message;
  noteError(rec.title, message);
  stop(rec.id);
}

// reason：這段為什麼結束（rotate 分段 / pause 自動暫停 / stop 停止或分頁關閉）；錄影有錯誤時紀錄記成 error
async function finishSegment(rec, seg, reason) {
  try {
    // 已經寫檔失敗的段一併帶上 writeError：開始那筆沒寫成功時，logWriteError 找不到列，要靠這裡補記
    if (seg.logKey) logEnd(seg.logKey, { ...segmentEndFields(rec, reason), ...(seg.failed ? { writeError: 1 } : {}) }, seg.logEntry);
  } catch (err) {
    console.warn('[recLog]', err);
  }
  try {
    if (seg.mr.state !== 'inactive') seg.mr.stop();
    await seg.stopped;
    await seg.chain; // 最後一段資料在 stop 事件之前就會送出
    try {
      await writer.close(seg.name); // 關檔時才把資料寫進硬碟，失敗也算這段寫檔失敗
    } catch (err) {
      if (seg.logKey) logWriteError(seg.logKey);
      throw err;
    }
    if (!seg.failed) await saveFile(seg.name);
  } catch (err) {
    noteError(rec.title, `存檔失敗，檔案保留在「未存的錄影」：${err.message}`);
  } finally {
    busy.delete(seg.name); // saveFile 已經先把檔案登記到 downloading，中間不會有空檔
  }
}

async function stop(id) {
  const rec = recs.get(id);
  if (!rec || rec.stopping) return;
  rec.stopping = true;
  recs.delete(id);
  sendTick();
  const seg = rec.current;
  if (!seg) {
    releaseCapture(rec); // 暫停中：目前沒有正在寫的檔案
    return;
  }
  const done = finishSegment(rec, seg, 'stop');
  await seg.stopped;
  releaseCapture(rec);
  await done;
}

// 自動暫停：結束並存下目前這段，之後恢復時開新檔案
function pauseRecording(rec) {
  if (rec.paused || !rec.current) return;
  const seg = rec.current;
  rec.current = null;
  rec.paused = true;
  rec.pausedAt = Date.now();
  rec.activeSince = null;
  finishSegment(rec, seg, 'pause');
  sendTick();
}

function resumeRecording(rec) {
  if (!rec.paused) return;
  rec.paused = false;
  rec.pausedMs += Date.now() - rec.pausedAt;
  rec.pausedAt = null;
  rec.quietSince = null;
  rec.rotating = true;
  startSegment(rec)
    .catch((err) => endWithError(rec, `恢復錄影失敗：${err.message}`))
    .finally(() => { rec.rotating = false; sendTick(); });
}

// 手動暫停／繼續。整段同步執行：mr.pause()／resume() 先呼叫，成功了才改旗標，拋錯就讓呼叫端回報、狀態不變
function setUserPaused(rec, paused) {
  if (rec.userPaused === paused) return; // 重複按同一個方向：視為成功，不動作
  const now = Date.now();
  const seg = rec.current;
  if (paused) {
    // 自動暫停中（rec.paused 已經是 true、沒有 current）：pausedAt 不變
    if (!rec.paused && seg?.mr.state === 'recording') {
      seg.mr.pause();
      seg.mr.requestData(); // 還沒寫出的最後一小段先寫進硬碟，暫停中當機才救得回來
    }
    rec.userPaused = true;
    rec.userPausedAt = now;
    if (!rec.paused) {
      rec.paused = true;
      rec.pausedAt = now;
    }
  } else if (rec.lostPage) {
    // 影片不見了：只解除手動暫停，等影片回來再開新檔案
    rec.userPaused = false;
    rec.userPausedAt = null;
  } else if (seg || rec.rotating) {
    // 有正在寫的檔案，或新的一段正在開（這時 seg 可能是 null）：接著錄在同一個檔案
    if (seg?.mr.state === 'paused') seg.mr.resume();
    rec.userPaused = false;
    rec.userPausedAt = null;
    if (rec.paused) {
      if (seg) seg.pausedMs += now - Math.max(rec.pausedAt, seg.startedAt); // 新段是暫停中才開的，從它開始的時間算
      rec.pausedMs += now - rec.pausedAt; // 先用舊的 pausedAt 算完再清掉
      rec.paused = false;
      rec.pausedAt = null;
    }
    rec.quietSince = null;
    rec.activeSince = null;
    rec.lastSoundAt = now;
  } else {
    // 自動暫停中、沒有正在寫的檔案：等同自動恢復，開新檔案
    rec.userPaused = false;
    rec.userPausedAt = null;
    resumeRecording(rec);
  }
  sendTick();
}

function checkAutoPause(rec, now) {
  if (!rec.settings.autoPause || rec.stopping || rec.rotating || rec.userPaused) return;
  if (rec.lostPage) return; // 影片不見了：等它回來，不用判斷
  // 追蹤程式每 10 秒至少回報一次；超過 25 秒沒消息（例如換頁）就不採用舊的影片狀態，只看畫面
  const videoGone = rec.videoGone && now - rec.videoStateAt < 25000;
  const hasPicture = !rec.cropper.info.dark && !videoGone;
  // 直接錄影片時音量由網頁每秒回報一次；超過 5 秒沒回報就當作有聲音，寧可不自動暫停
  const hasSound = rec.direct
    ? rec.hasAudioTrack && (now - rec.lastSoundAt < 2500 || now - rec.infoAt > 5000)
    : Boolean(rec.analyser) && now - rec.lastSoundAt < 1500;
  const action = autoPauseStep(rec, hasPicture || hasSound, now, PAUSE_AFTER_MS, RESUME_AFTER_MS);
  if (action === 'pause') pauseRecording(rec);
  else if (action === 'resume') resumeRecording(rec);
}

// ---- 直接錄影片 ----
// MediaRecorder 在網頁裡跑（見 direct-video.js），這裡只換掉資料來源；分段、暫停、寫檔都和一般錄影共用。
// 影片不見了（重新整理、換影片、播完）只有一種處理：斷線 → 存下目前這段、暫停，每 3 秒找一次，找到就開新檔案接著錄。

// 開始。任一步失敗都收乾淨再拋錯，由背景程式改用一般錄影
async function startDirect(rec, streamId, tabPxW, tabPxH) {
  try {
    // 保活：開一個每秒 1 格、沒有人讀的分頁擷取，分頁在背景時瀏覽器才不會節流它，也靠它知道分頁被關掉。
    // 尺寸要跟分頁一樣大：被擷取的分頁進全螢幕時，瀏覽器會把網頁縮成擷取的尺寸，要求得小，使用者看到的就只有一小塊
    rec.media = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId, maxWidth: tabPxW, maxHeight: tabPxH, maxFrameRate: 1 },
      },
    });
    const { frameId, w, h } = rec.direct;
    rec.captureScale = 1;
    rec.cropper = { info: { outW: w, outH: h, dark: false }, refresh() {}, stop() {} }; // 沒有裁切，輸出尺寸整個錄影固定
    await connectDirect(rec, 'directInject', { frameId, needAudio: rec.settings.audio });
    await startSegment(rec);
    if (!rec.current) throw new Error('影片沒有回應'); // 開檔期間就斷線了
  } catch (err) {
    releaseCapture(rec);
    throw err;
  }
  recs.set(rec.id, rec);
  sendTick();
  const [track] = rec.media.getVideoTracks();
  track.addEventListener('ended', () => stop(rec.id)); // 分頁被關掉
  if (track.readyState === 'ended') stop(rec.id); // 還沒接上就已經關掉
}

const directWaits = new Map(); // 錄影 id -> 正在等網頁連上來的 { rec, resolve, reject, link }

// 請背景程式把錄影的程式放進網頁，等它連上來。成功後 rec.link 就是這條連線
async function connectDirect(rec, type, { frameId, needAudio }) {
  const wait = { rec };
  const hello = new Promise((resolve, reject) => {
    wait.resolve = resolve;
    wait.reject = reject;
  });
  hello.catch(() => {});
  directWaits.set(rec.id, wait); // 先登記再請背景程式注入，連上來時才認得
  let timer = null;
  try {
    const { w, h } = rec.direct;
    const cmd = { recId: rec.id, w, h, fps: rec.settings.fps, wantAudio: rec.settings.audio, needAudio, soundRms: SOUND_RMS };
    const asked = chrome.runtime.sendMessage({ target: 'sw', type, tabId: rec.tabId, frameId, cmd }).then((res) => {
      if (!res?.ok) throw new Error(res?.error || '背景程式沒有回應');
    });
    asked.catch(wait.reject);
    // 重新連上時網頁可能還在載入，注入會等它載完：等有結果了才開始算時間，免得注入還沒完成就又試一次
    if (rec.lostPage) await asked.catch(() => {});
    timer = setTimeout(() => wait.reject(new Error('影片沒有回應')), DIRECT_WAIT_MS);
    const { link, hasAudio } = await hello;
    if (link.dead) throw new Error('影片沒有回應');
    if (rec.stopping) { // 等待期間按了停止
      link.close();
      throw new Error('錄影已經結束');
    }
    rec.link = link;
    link.onLost = () => onDirectLost(rec);
    link.onInfo = (m) => {
      rec.infoAt = Date.now();
      rec.cropper.info.dark = m.dark;
      if (m.sound !== false) rec.lastSoundAt = rec.infoAt; // null 是量不到，當作有聲音
    };
    rec.infoAt = rec.lastSoundAt = Date.now();
    rec.cropper.info.dark = false;
    rec.hasAudioTrack = hasAudio;
    rec.mime = pickMimeType(rec.settings.codec, hasAudio);
  } finally {
    clearTimeout(timer);
    if (rec.link !== wait.link) wait.link?.close(); // 沒有成功：斷線，網頁那邊才會停掉
    if (directWaits.get(rec.id) === wait) directWaits.delete(rec.id);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (!port.name.startsWith('direct:')) return;
  const id = port.name.slice('direct:'.length);
  const wait = directWaits.get(id);
  // 沒有在等的（例如停止之後才連上來的）一律拒絕，網頁那邊斷線就會停掉
  if (!wait || wait.rec.stopping || port.sender?.id !== chrome.runtime.id || port.sender.tab?.id !== wait.rec.tabId) {
    port.disconnect();
    return;
  }
  directWaits.delete(id); // 只接一條
  const link = new DirectLink(port);
  wait.link = link;
  link.onLost = () => wait.reject(new Error('影片沒有回應'));
  link.onHello = ({ hasAudio }) => wait.resolve({ link, hasAudio });
});

// 斷線而且不是自己停止的。不用 pauseRecording：它在手動暫停時不會動作，檔案會一直開著
function onDirectLost(rec) {
  if (rec.stopping || rec.lostPage) return;
  const seg = rec.current;
  rec.current = null;
  rec.lostPage = true;
  rec.reattachAt = Date.now();
  rec.noAudioSince = null;
  rec.activeSince = null;
  if (!rec.paused) {
    rec.paused = true;
    rec.pausedAt = Date.now();
  }
  if (seg) finishSegment(rec, seg, 'pause');
  sendTick();
}

async function reattachDirect(rec) {
  rec.reattaching = true;
  try {
    const needAudio = rec.settings.audio && !(rec.noAudioSince && Date.now() - rec.noAudioSince >= NO_AUDIO_WAIT_MS);
    await connectDirect(rec, 'directReattach', { needAudio });
    if (rec.settings.audio && !rec.hasAudioTrack) noteError(rec.title, '重新找到的影片沒有聲音可錄，接下來只錄畫面');
    rec.lostPage = false;
    // 手動暫停中就維持暫停，按「繼續」時才開新檔案
    if (rec.userPaused) sendTick();
    else resumeRecording(rec);
  } catch (err) {
    // 影片還沒回來，3 秒後再試
    rec.noAudioSince = err.message === '影片沒有聲音可錄' ? rec.noAudioSince ?? Date.now() : null;
  } finally {
    rec.reattaching = false;
    rec.reattachAt = Date.now();
  }
}

// 把 OPFS 裡的檔案交給瀏覽器下載。下載完成後由 service worker 刪掉暫存。
async function saveFile(name) {
  if (downloading.has(name)) throw new Error('這個檔案已經在存檔中');
  downloading.set(name, null); // 先佔位，再做任何非同步動作
  let url = null;
  try {
    const root = await navigator.storage.getDirectory();
    const file = await (await root.getFileHandle(name)).getFile();
    if (!file.size) {
      await root.removeEntry(name).catch(() => {});
      downloading.delete(name);
      return;
    }
    url = URL.createObjectURL(file);
    downloading.set(name, url);
    const res = await chrome.runtime.sendMessage({ target: 'sw', type: 'download', url, name });
    if (!res?.ok) throw new Error(res?.error || '下載失敗');
  } catch (err) {
    // 下載沒開始：釋放 URL，檔案留在 OPFS，之後會出現在「未存的錄影」
    if (url) URL.revokeObjectURL(url);
    downloading.delete(name);
    throw err;
  }
}

function sendTick() {
  chrome.runtime.sendMessage({ target: 'sw', type: 'tick', state: snapshot() }).catch(() => {});
}

// 每秒：檢查是否該分段、回報狀態給 service worker 更新徽章
setInterval(() => {
  const now = Date.now();
  for (const rec of recs.values()) {
    checkAutoPause(rec, now);
    if (rec.lostPage && !rec.reattaching && !rec.rotating && now - rec.reattachAt >= REATTACH_MS) reattachDirect(rec);
    const segMs = rec.settings.segmentMinutes * 60000;
    // 手動暫停中不分段；時間扣掉這段裡暫停的部分，繼續後錄滿剩下的時間才分段
    if (segMs > 0 && rec.current && !rec.paused && !rec.stopping && !rec.rotating && now - rec.current.startedAt - rec.current.pausedMs >= segMs) {
      rec.rotating = true;
      startSegment(rec)
        .catch((err) => noteError(rec.title, `分段失敗，繼續錄在同一個檔案：${err.message}`))
        .finally(() => { rec.rotating = false; });
    }
  }
  if (recs.size || wasRecording) sendTick();
  wasRecording = recs.size > 0;
  // 每分鐘更新進行中各段的 lastSeen，當機時紀錄才估得出結束時間
  if (now - lastBeatAt >= BEAT_INTERVAL_MS) {
    lastBeatAt = now;
    try {
      const keys = [...recs.values()].map((r) => r.current?.logKey).filter(Boolean);
      if (keys.length) logBeat(keys, now);
    } catch (err) {
      console.warn('[recLog]', err);
    }
  }
  // 沒有錄影、寫入和下載持續一分鐘，就請背景程式把這個錄影程序關掉（下次要用時再開）
  if (recs.size || busy.size || downloading.size) {
    idleSince = null;
  } else {
    idleSince ??= now;
    if (now - idleSince >= 60000) {
      idleSince = now; // 背景程式沒關的話，一分鐘後再問一次
      chrome.runtime.sendMessage({ target: 'sw', type: 'idle' }).catch(() => {});
    }
  }
}, 1000);

// 每 0.25 秒量一次各錄影的音量，有聲音就記下時間
setInterval(() => {
  const now = Date.now();
  for (const rec of recs.values()) {
    if (!rec.analyser) continue;
    // 聲音處理沒在運作（被暫停或裝置出錯）時，量到的是舊資料，不能拿來判斷；
    // 當作有聲音，寧可不自動暫停，並試著恢復
    const t = rec.audioCtx.currentTime;
    if (rec.audioCtx.state !== 'running' || t === rec.lastAudioTime) {
      rec.lastSoundAt = now;
      if (rec.audioCtx.state === 'suspended') rec.audioCtx.resume().catch(() => {});
      rec.lastAudioTime = t;
      continue;
    }
    rec.lastAudioTime = t;
    rec.soundBuf ??= new Float32Array(rec.analyser.fftSize);
    rec.analyser.getFloatTimeDomainData(rec.soundBuf);
    let sum = 0;
    for (const v of rec.soundBuf) sum += v * v;
    if (Math.sqrt(sum / rec.soundBuf.length) > SOUND_RMS) rec.lastSoundAt = now;
  }
}, 250);
