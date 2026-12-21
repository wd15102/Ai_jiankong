// lib/ezviz_video.js — 萤石报警事件 SD卡录像片段 下载+转码
//
// 依据推送报文里的事件时间(IntelligentTag 的 intelligentTag.startTime/endTime,
// 其他类型用接收时间), 向萤石开放平台申请「本地SD卡录像回放」流:
//   POST /api/lapp/v2/live/address/get  (type=2 本地回放, protocol=4 flv, supportH265=1)
// 下载 flv 后用支持海康 FLV-HEVC(codec 12) 的新版 ffmpeg 转码成 H.264 mp4(faststart),
// 存 captures/ezviz/videos/<日期>/ezviz_<serial>_<startMs>.mp4,
// 供 /videos/ 播放端点(lib/videoserve)与看板/详情页回放, 事件记录挂 video="<serial>/<日期>/<文件名>"。
//
// 关键坑(2026-11-19 实测):
//  - HLS(protocol=2) 对本地回放只返回 3~4 秒占位分片, 必须用 FLV(protocol=4) 实时转发通道
//  - 设备视频编码为 H.265, 老版 ffmpeg 不识别 FLV 里的私有 codec 12 → 必须用 bin/ffmpeg-hevc.exe
//  - 同设备回放并发受限(「同时观看人数超限」): 模块内按 serial 串行排队, 不同设备可并行
//  - 免费版取流有配额: 只对入库的智能事件抓取, 普通移动侦测噪音不抓; 同设备 30 秒冷却防连发
//  - 取流偶发"连接成功但迟迟不出数据"(设备转发建立慢/配额限流): 下载 120s 快速超时 + 重试一次
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const ROOT = path.join(__dirname, "..");

function readCfg() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8")); }
  catch (e) { return {}; }
}

const execFileP = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout: 420000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, so, se) => {
    if (err) { err.stderr = String(se || ""); reject(err); } else resolve({ stdout: String(so || ""), stderr: String(se || "") });
  });
});

// ---------- ffmpeg 查找: 优先支持 FLV-HEVC 的新版, 回落旧版(旧版解不了会转码失败) ----------
function findFfmpegHevc() {
  const cands = [
    path.join(ROOT, "bin", "ffmpeg-hevc.exe"),
    path.join(ROOT, "bin", "ffmpeg-hevc")
  ];
  for (const p of cands) {
    try { fs.accessSync(p); return p; } catch (e) {}
  }
  return null;
}

// ---------- 萤石 accessToken(模块级缓存, 过期前5分钟刷新) ----------
let _tok = { token: "", expire: 0 };
async function getToken(cfg) {
  const now = Date.now();
  if (_tok.token && now < _tok.expire - 300000) return _tok.token;
  const resp = await fetch("https://open.ys7.com/api/lapp/token/get", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ appKey: cfg.appKey, appSecret: cfg.appSecret }).toString(),
    signal: AbortSignal.timeout(20000)
  });
  const j = await resp.json();
  if (!j.data || !j.data.accessToken) throw new Error("token/get 失败: " + JSON.stringify(j).slice(0, 140));
  _tok = { token: j.data.accessToken, expire: Number(j.data.expireTime) || (now + 600000) };
  return _tok.token;
}

// ---------- 取本地SD卡回放地址(FLV 实时转发) ----------
async function getPlaybackUrl(cfg, token, serial, startMs, endMs) {
  const resp = await fetch("https://open.ys7.com/api/lapp/v2/live/address/get", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      accessToken: token,
      deviceSerial: serial,
      channelNo: "1",
      protocol: "4",
      type: "2",
      supportH265: "1",
      startTime: fmtLocal(startMs),
      stopTime: fmtLocal(endMs)
    }).toString(),
    signal: AbortSignal.timeout(20000)
  });
  const j = await resp.json();
  if (j.code !== "200" || !j.data || !j.data.url) {
    throw new Error("回放取址失败(" + serial + "): " + (j.msg || JSON.stringify(j).slice(0, 140)));
  }
  return j.data.url;
}

// ---------- 下载 flv 流(流式落盘, 上限 300MB 防异常巨量) ----------
// 偶发"连接成功但迟迟不出数据": 120s 快速超时, 半截文件就地清理, 由调用方重试一次。
async function downloadFlv(url, outPath) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!resp.ok || !resp.body) throw new Error("flv下载 HTTP " + resp.status);
  const ws = fs.createWriteStream(outPath);
  let size = 0;
  try {
    for await (const chunk of resp.body) {
      ws.write(chunk);
      size += chunk.length;
      if (size > 300 * 1024 * 1024) throw new Error("flv 超过 300MB 上限, 放弃");
    }
  } catch (e) {
    try { ws.destroy(); } catch (e2) {}
    try { fs.unlinkSync(outPath); } catch (e3) {}
    throw e;
  }
  await new Promise((res) => ws.end(res));
  if (size < 10000) {
    try { fs.unlinkSync(outPath); } catch (e) {}
    throw new Error("flv 过小(" + size + "B), 该时段无有效录像");
  }
  return size;
}

// ---------- 转码 H.265 -> H.264 mp4 (NVENC 优先, 失败回落 libx264; 与米家同参数风格) ----------
async function transcode(ff, inFlv, outMp4, scaleWidth) {
  const base = ["-y", "-i", inFlv, "-vf", "scale=" + scaleWidth + ":-2"];
  const tail = ["-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", outMp4];
  try {
    await execFileP(ff, base.concat(["-c:v", "h264_nvenc", "-preset", "p4", "-rc", "vbr", "-cq", "28", "-b:v", "0"], tail));
  } catch (eNv) {
    await execFileP(ff, base.concat(["-c:v", "libx264", "-preset", "veryfast", "-crf", "24"], tail));
  }
}

// ---------- 过期视频回收(按日期目录, 默认保留7天, 防磁盘堆积) ----------
// ---------- 过期视频回收(retentionDays=0 表示永久保存, 不清理) ----------
function cleanupOldVideos(root, keepDays) {
  if (!keepDays || keepDays <= 0) return; // 永久保存
  try {
    const base = path.join(root, "captures");
    for (const serialDir of fs.readdirSync(base)) {
      if (!/^[A-Za-z0-9_-]+$/.test(serialDir) || ["push", "motion", "mijia", "mijia_hd"].indexOf(serialDir) >= 0) continue;
      const sd = path.join(base, serialDir);
      let sst; try { sst = fs.statSync(sd); } catch (e) { continue; }
      if (!sst.isDirectory()) continue;
      for (const dateDir of fs.readdirSync(sd)) {
        const m = dateDir.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!m) continue;
        const t = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
        if (t < Date.now() - keepDays * 86400000) {
          fs.rmSync(path.join(sd, dateDir), { recursive: true, force: true });
          console.log("[萤石视频] 已回收过期视频目录: " + serialDir + "/" + dateDir);
        }
      }
    }
  } catch (e) {}
}

// ---------- 时间工具 ----------
function pad2(n) { return String(n).padStart(2, "0"); }
function fmtLocal(ms) {
  const d = new Date(ms);
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
    " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
}
function dayOf(ms) { return fmtLocal(ms).slice(0, 10); }

// ---------- 串行队列(同设备回放不能并发) + 30秒冷却 ----------
const _queues = {};
const _lastDone = {};

// 主入口: grabAlarmVideo({serial, startMs, endMs}, cb)
// cb(err, videoRel): videoRel = "<YYYY-MM-DD>/ezviz_<serial>_<startMs>.mp4"(相对 videos 根),
// 供调用方回写 events.json 的 ev.video 字段(videoserve /videos/<videoRel> 播放)。
// cb(null, null) = 因冷却跳过(同设备30秒内已有抓取)。
function grabAlarmVideo(opts, cb) {
  const serial = String((opts && opts.serial) || "");
  _queues[serial] = (_queues[serial] || Promise.resolve())
    .then(() => _run(opts, cb))
    .catch((e) => { try { cb(e, null); } catch (e2) {} });
  return _queues[serial];
}

async function _run(opts, cb) {
  const cfg = readCfg();
  const vcfg = cfg.ezvizVideo || {};
  const serial = String((opts && opts.serial) || "");
  if (!serial || vcfg.enabled === false) { cb(null, null); return; }

  // 冷却: 同设备 30 秒内只抓一次(同活动已由 webhook 90 秒入库去重挡住, 这里防不同活动连发刷配额)
  const now = Date.now();
  if (_lastDone[serial] && now - _lastDone[serial] < 30000) { cb(null, null); return; }
  _lastDone[serial] = now;

  // 事件区间: [start-before, end+after], 上限 120 秒; 跨天时截断到 start 当天(萤石回放按天)
  const before = Number(vcfg.beforeSec || 5) * 1000;
  const after = Number(vcfg.afterSec || 15) * 1000;
  let startMs = Number(opts.startMs);
  let endMs = Number(opts.endMs);
  if (!isFinite(startMs) || startMs <= 0) startMs = now;
  if (!isFinite(endMs) || endMs < startMs) endMs = startMs;
  startMs -= before;
  endMs += after;
  if (endMs - startMs > 120000) endMs = startMs + 120000;
  if (dayOf(endMs) !== dayOf(startMs)) {
    const eod = new Date(startMs);
    eod.setHours(23, 59, 59, 999);
    endMs = eod.getTime();
  }

  const ff = findFfmpegHevc();
  if (!ff) { cb(new Error("未找到支持FLV-HEVC的ffmpeg(bin/ffmpeg-hevc.exe)"), null); return; }

  const day = dayOf(startMs);
  const dir = path.join(ROOT, "captures", serial, day);
  fs.mkdirSync(dir, { recursive: true });
  const fname = "ezviz_" + serial + "_" + startMs + ".mp4";
  const outMp4 = path.join(dir, fname);
  const flvTmp = path.join(dir, fname + ".flv.tmp");

  try {
    const token = await getToken(cfg);
    const url = await getPlaybackUrl(cfg, token, serial, startMs, endMs);
    // 取流偶发挂起: 失败后隔 5 秒重试一次(重建回放会话), 仍失败才放弃本条
    try {
      await downloadFlv(url, flvTmp);
    } catch (eDown) {
      await new Promise((r2) => setTimeout(r2, 5000));
      await downloadFlv(url, flvTmp);
    }
    await transcode(ff, flvTmp, outMp4, Number(vcfg.scaleWidth || 1280));
    try { fs.unlinkSync(flvTmp); } catch (e) {}
    if (!fs.existsSync(outMp4) || fs.statSync(outMp4).size < 10000) {
      throw new Error("转码产物异常(过小/缺失): " + outMp4);
    }
    // 高清帧替换主图(2026-12-20): App 通道的报警截图只有 768x432,
    // SD卡回放视频是高清源(scaleWidth 转码宽) —— 从报警时刻(offset=beforeSec)抽帧
    // 覆盖事件主图, 看板/详情/微信图全线清晰。768 原图在 captures/push/ 有副本不丢。
    if (opts.snapshotPath) {
      try {
        const offsetSec = Math.max(0, (Number(opts.snapAtMs) - startMs) / 1000);
        await execFileP(ff, [
          "-y", "-loglevel", "error", "-ss", String(offsetSec),
          "-i", outMp4, "-frames:v", "1", "-q:v", "2", String(opts.snapshotPath)
        ], 30000);
        console.log("[萤石视频] 高清帧已替换主图: " + opts.snapshotPath);
      } catch (eSnap) {
        console.log("[萤石视频] 高清帧抽取失败(保留768原图): " + String(eSnap.message).slice(0, 80));
      }
    }
    console.log("[萤石视频] 已生成: " + serial + " " + day + "/" + fname + " (" + Math.round(fs.statSync(outMp4).size / 1024) + "KB, 区间 " + fmtLocal(startMs) + " ~ " + fmtLocal(endMs) + ")");
    try { cleanupOldVideos(ROOT, Number(vcfg.retentionDays || 0)); } catch (eC) {}
    cb(null, serial + "/" + day + "/" + fname);
  } catch (e) {
    try { fs.unlinkSync(flvTmp); } catch (e2) {}
    cb(e, null);
  }
}

module.exports = { grabAlarmVideo, findFfmpegHevc, fmtLocal };
