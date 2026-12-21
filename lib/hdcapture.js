// 抓图主链路(2026-12-20 起): 云服务(开放平台)已关闭, 拉流截帧下线
// (实时流走 App 私有 TCP 协议, HTTP 层无法复现), 本文件直接走萤石 App 私有抓图:
//   PUT /v3/devices/security/cover/home/capture -> fastdfs-capture.ys7.com 直链 JPEG
// session 由 tools/ys7app_session.js 从 MuMu 模拟器 MMKV/logcat 提取(App 进程不需要常驻),
// 每日续期见 Windows 计划任务 YS7AppSessionRenew(过期才续, 续期凭证 90 天, App 冷启动即换)。
// ffmpeg 保留用于缩略图生成(makeThumb, webapp/详情页秒开用)。
const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");

const ROOT = path.join(__dirname, "..");
const ys7app = require("../tools/ys7app.js");

// 失败产物清理: outFile 可能已被写入半截/占位图, 不删除会以"高清"名字留在 captures/ 污染看板
function discardOutFile(outFile) {
  try { fs.unlinkSync(outFile); } catch (e) {}
}

// ffmpeg 查找顺序: 项目 bin/ → 环境变量 → WorkBuddy 托管 workspace(开发机兜底)
const FFMPEG_CANDIDATES = [
  path.join(ROOT, "bin", "ffmpeg.exe"),
  path.join(ROOT, "bin", "ffmpeg"),
  process.env.FFMPEG_PATH,
  "C:/Users/wd/.workbuddy/binaries/node/workspace/node_modules/ffmpeg-static/ffmpeg.exe"
].filter(Boolean);

let _ffmpeg = null; // 缓存查找结果, 不存在时缓存 false 避免每次磁盘扫描
function findFfmpeg() {
  if (_ffmpeg !== null) return _ffmpeg || null;
  for (const p of FFMPEG_CANDIDATES) {
    try { fs.accessSync(p, fs.constants.X_OK); _ffmpeg = p; return p; } catch (e) { /* 下一个 */ }
  }
  _ffmpeg = false;
  return null;
}

function jpegSize(buf) {
  let i = 2;
  while (i < buf.length - 9) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m === 0xc0 || m === 0xc1 || m === 0xc2) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd9) || m === 0x01) { i += 2; continue; }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

function execFileP(cmd, args, timeoutMs) {
  return new Promise(function (resolve, reject) {
    execFile(cmd, args, { timeout: timeoutMs || 45000, windowsHide: true }, function (err, stdout, stderr) {
      if (err) { err.message = String(err.message).slice(0, 200) + (stderr ? " | " + String(stderr).slice(0, 200) : ""); reject(err); }
      else resolve();
    });
  });
}

// ---------- App 私有抓图(主链路) ----------
const APP_SESSION_FILE = path.join(ROOT, "data", "app_session.json");
const APP_SESSION_SCRIPT = path.join(ROOT, "tools", "ys7app_session.js");
const APP_REFRESH_COOLDOWN_MS = 5 * 60e3;
let _appRefreshFailAt = 0;
let _appRefreshing = null;

function readAppSession() {
  try { return JSON.parse(fs.readFileSync(APP_SESSION_FILE, "utf8")); } catch (e) { return null; }
}

// session 缺失/将过期(剩<10min)时跑提取脚本刷新(异步, 不阻塞推送回调)。
// App 冷启动时会用 90 天 rfSessionId 静默续期(仅过期时), 提取即可拿到新 JWT;
// 模拟器没开则失败记 5min 冷却。
function refreshAppSession() {
  if (_appRefreshing) return _appRefreshing;
  _appRefreshing = (async function () {
    if (Date.now() - _appRefreshFailAt < APP_REFRESH_COOLDOWN_MS) return false;
    try {
      await execFileP(process.execPath, [APP_SESSION_SCRIPT], 30000);
      return true;
    } catch (e) {
      _appRefreshFailAt = Date.now();
      return false;
    }
  })().then(function (ok) { _appRefreshing = null; return ok; },
            function (e) { _appRefreshing = null; return false; });
  return _appRefreshing;
}

// App 抓图: 成功返回 { ok, hd:false, app:true, w, h, picUrl }, 失败一律抛错(带原因)。
async function appCapture(serial, outFile) {
  let sess = readAppSession();
  if (!sess || !sess.sessionId || !sess.exp || sess.exp < Date.now() + 10 * 60e3) {
    await refreshAppSession();
    sess = readAppSession();
  }
  if (!sess || !sess.sessionId || !sess.exp || sess.exp < Date.now()) {
    throw new Error("App session 不可用(模拟器未开或 App 未登录, session 提取失败)");
  }
  let j = null;
  try { j = await ys7app.capture(serial); }
  catch (e) {
    // 2009=设备请求响应超时, 实测偶发(设备端未及时应答): 等 3 秒重试一次
    if (/2009|响应超时/.test(String(e.message))) {
      await new Promise(function (r) { setTimeout(r, 3000); });
      try { j = await ys7app.capture(serial); }
      catch (e2) { throw new Error("App 接口调用失败(含重试): " + String(e2.message).slice(0, 100)); }
    } else {
      throw new Error("App 接口调用失败: " + String(e.message).slice(0, 100));
    }
  }
  const u = j && j.captureInfo && j.captureInfo.picUrl;
  if (!u) throw new Error("App 抓图无 picUrl: " + JSON.stringify(j).slice(0, 120));
  await ys7app.download(u, outFile);
  const sz = jpegSize(fs.readFileSync(outFile));
  if (!sz || !sz.w || sz.w <= 640) {
    discardOutFile(outFile);
    throw new Error("App 快照疑似占位图(" + (sz ? sz.w + "x" + sz.h : "?") + "), 已丢弃");
  }
  return { ok: true, hd: false, app: true, w: sz.w, h: sz.h, picUrl: u };
}

// 高清抓图入口(保持旧函数名, 调用方 monitor/webhook/webapp 零改动)。
// 2026-12-20 起: 拉流截帧已随云服务关闭而下线, 本函数直接走 App 私有抓图。
// 返回 { ok, hd:false, app:true, w, h, picUrl } —— hd 恒 false(旧语义"高清"档已不存在)。
async function captureHD(client, serial, outFile) {
  return appCapture(serial, outFile);
}

// 生成缩略图(ffmpeg): 把 srcPath 压到 width 宽 JPEG 存到 outPath。
// 实测 3200x1800 原图(2.3MB) -> 600宽 q:v5 = 62KB(约38倍压缩), 用于详情页"秒开"(走花生壳隧道传输量至关重要)。
// 与 /captures/thumb/ 路由共用, 保证预生成与按需生成产物一致。
async function makeThumb(srcPath, outPath, width, quality) {
  const ffmpeg = findFfmpeg();
  if (!ffmpeg) throw new Error("ffmpeg 不可用");
  await execFileP(ffmpeg, [
    "-y", "-loglevel", "error",
    "-i", srcPath,
    "-vf", "scale=" + (width || 600) + ":-2",
    "-q:v", String(quality || 5),
    outPath
  ], 20000);
  const sz = jpegSize(fs.readFileSync(outPath));
  if (!sz || !sz.w) throw new Error("缩略图产物异常");
  return sz;
}

module.exports = {
  captureHD: captureHD, findFfmpeg: findFfmpeg, jpegSize: jpegSize, makeThumb: makeThumb,
};
