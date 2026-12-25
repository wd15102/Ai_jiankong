// 萤石 App session 续期（2026-12-23 v4：真实过期后才续）
//
// 背景（实测）：
// - App 的长期登录凭证是 MMKV 里的 rfSessionId（90 天）；调接口用的是 session（24h JWT）。
// - App 只在 session **真正过期**后才用 rfSessionId 静默换新 session（走 ezim 私有长连接，HTTP 抓不到）。
//   未过期时冷启动 App 不会换（iat 不变）；模拟器时钟拨快也不触发（以服务端时间为准）。
// - 所以「剩 2 小时就续」必然失败（提取到的还是旧 JWT）；必须等 exp 过去之后再冷启动 App。
//
// 退出码：0=已完成（含"未过期跳过"）/ 4=模拟器不可用 / 5=过期后仍未换到新 session
//
// 计划任务 YS7AppSessionRenew 每 2 小时跑一次；看板「登录态倒计时」卡片点击也走这里（--force）。
// --force: 忽略"未过期"限制（但仍要求 App 真的换出新的 iat 才算成功）。
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const SESSION_FILE = path.join(__dirname, "..", "data", "app_session.json");
const SESSION_TOOL = path.join(__dirname, "ys7app_session.js");
const FORCE = process.argv.includes("--force");
const WATCH = process.argv.includes("--watch");       // 常驻: 每几分钟看一次, 过期即续(配合开机自启/快捷方式)
const WATCH_TICK_MS = Number(process.env.RENEW_WATCH_TICK_MS || 60000);
const RETRY_COOLDOWN_MS = Number(process.env.RENEW_RETRY_COOLDOWN_MS || 10 * 60e3); // 过期但续期失败后, 10 分钟内不重复拉模拟器
const APP_LAUNCH_MS = Number(process.env.RENEW_LAUNCH_WAIT_MS || 30000);
const WAIT_MAX_MS = Number(process.env.RENEW_WAIT_MAX_MS || 8 * 60e3); // 过期后最多等这么久（等 App 私有通道换新）
const POLL_MS = 5000;
// 续期窗口（2026-12-24 东哥定：过期改到 21 点档，白天不要过期）
// 萤石 session 的 exp = 签发时刻 + 24h（固定 86400s）。App 只在「真过期」后才换新 session，
// 所以过期钟点 = 续期时刻钟点。做法：过期后先不续，只在夜间窗口 [NIGHT_START, NIGHT_END) 才续 →
// 新 exp 落在次日同一钟点（21 点档）。窗口外过期就等，把抓图空档压到这一次。
const NIGHT_START_H = Number(process.env.RENEW_NIGHT_START || 21);
const NIGHT_END_H = Number(process.env.RENEW_NIGHT_END || 1);    // 21:00-次日01:00 窗口（跨零点）：覆盖 21 点档过期，留出漂移余量
const NIGHT_WINDOW_OFF = process.env.RENEW_NIGHT_OFF === "1";
// 2026-12-25: 跨进程互斥锁。触发源有三个：计划任务(每 5 分钟)、常驻 watch(每 60 秒)、看板手动点击。
// 同时过期时会并发启动 MuMu / 同时操作 App，互相干扰。锁文件 10 分钟未更新视为残留。
const LOCK_FILE = path.join(__dirname, "..", "data", "_renew.lock");
function acquireLock() {
  try {
    const st = fs.statSync(LOCK_FILE);
    if (Date.now() - st.mtimeMs < 10 * 60e3) {
      console.log("另一个续期进程正在运行（锁 " + String(fs.readFileSync(LOCK_FILE, "utf8")).trim() + "），本轮跳过");
      return false;
    }
    console.log("发现残留锁（" + Math.round((Date.now() - st.mtimeMs) / 60000) + " 分钟前），接管");
  } catch (e) {}
  try { fs.writeFileSync(LOCK_FILE, String(process.pid), "utf8"); } catch (e) {}
  return true;
}
function releaseLock() {
  try { if (String(fs.readFileSync(LOCK_FILE, "utf8")).trim() === String(process.pid)) fs.unlinkSync(LOCK_FILE); } catch (e) {}
}
function inNightWindow(d) {
  if (NIGHT_WINDOW_OFF) return true;
  d = d || new Date();
  const h = d.getHours();
  return NIGHT_START_H >= NIGHT_END_H ? (h >= NIGHT_START_H || h < NIGHT_END_H) : (h >= NIGHT_START_H && h < NIGHT_END_H);
}

const MUMU_DIR = process.env.MUMU_DIR || "C:\\Program Files\\Netease\\MuMu\\nx_main";
const MUMU_MANAGER = process.env.MUMU_MANAGER || path.join(MUMU_DIR, "MuMuManager.exe");
const ADB = (function () {
  const cands = [path.join(MUMU_DIR, "adb.exe"),
                 "C:\\Program Files\\Netease\\MuMu\\nx_device\\12.0\\shell\\adb.exe",
                 "C:\\Program Files\\Netease\\MuMu\\nx_device\\15.0\\shell\\adb.exe"];
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return "adb";
})();
const QADB = '"' + ADB + '"';
const QMM = '"' + MUMU_MANAGER + '"';
const BOOT_WAIT_MS = Number(process.env.RENEW_BOOT_WAIT_MS || 150000);

function sleepMs(ms) { spawnSync("ping -n " + (Math.ceil(ms / 1000) + 1) + " 127.0.0.1 >nul", { shell: true, stdio: "ignore", timeout: ms + 10000 }); }
function sh(cmd, timeoutMs) { return spawnSync(cmd, { shell: true, encoding: "utf8", timeout: timeoutMs || 20000, windowsHide: true }); }
function adb(serial, cmd, timeoutMs) { return sh(QADB + " -s " + serial + " " + cmd, timeoutMs || 30000); }

// MuMuManager info -v all -> 已启动实例 [{index, name, port}]
function mumuStarted() {
  const r = sh(QMM + " info -v all", 20000);
  const list = [];
  try {
    const j = JSON.parse(r.stdout || "{}");
    for (const k of Object.keys(j)) {
      const v = j[k] || {};
      if (v.is_android_started && v.adb_port) list.push({ index: k, name: v.name || ("实例" + k), port: v.adb_port });
    }
  } catch (e) {}
  return list;
}

// 找一个能响应 adb 的实例(127.0.0.1:7555 优先, 其次 MuMuManager 报的端口)
function connectedSerial(list) {
  const serials = ["127.0.0.1:7555"].concat(list.map(function (i) { return "127.0.0.1:" + i.port; }));
  for (const s of serials) {
    const r = sh(QADB + " connect " + s, 10000);
    const t = (r.stdout || "") + (r.stderr || "");
    if (t.indexOf("connected") < 0 && t.indexOf("already") < 0) continue;
    const id = sh(QADB + " -s " + s + " shell id", 10000).stdout || "";
    if (id.indexOf("uid=") >= 0) return s;
  }
  return "";
}

// 启动 MuMu 实例("手机"优先)。返回 { serial, index }；已经在跑则直接返回现有实例
function ensureEmulator() {
  const started = mumuStarted();
  let serial = connectedSerial(started);
  if (serial) {
    return { serial: serial, index: (started.filter(function (i) { return serial.indexOf(":" + i.port) > 0; })[0] || {}).index || "" };
  }
  let pick = "";
  try {
    const j = JSON.parse(sh(QMM + " info -v all", 20000).stdout || "{}");
    const keys = Object.keys(j);
    const phone = keys.filter(function (k) { return (j[k] || {}).name === "手机"; })[0];
    pick = phone || keys[0] || "";
  } catch (e) {}
  if (!pick) throw new Error("未找到 MuMu 实例(MuMuManager 不可用?)");
  console.log("启动 MuMu 实例 " + pick + " ...");
  sh(QMM + " control -v " + pick + " launch", 90000);
  const t0 = Date.now();
  while (Date.now() - t0 < BOOT_WAIT_MS) {
    sleepMs(5000);
    serial = connectedSerial(mumuStarted());
    if (serial) {
      console.log("实例已就绪(" + serial + ", 用时 " + Math.round((Date.now() - t0) / 1000) + "s)");
      return { serial: serial, index: pick };
    }
  }
  throw new Error("模拟器启动超时(" + Math.round(BOOT_WAIT_MS / 1000) + "s)");
}

function shutdownEmulator(index) {
  if (index) {
    console.log("关闭 MuMu 实例 " + index + " ...");
    sh(QMM + " control -v " + index + " shutdown", 60000);
  }
  // 2026-12-24 东哥要求：续期完成后连模拟器进程一起退出。
  // MuMuManager 的 shutdown 只关 Android 实例，主界面进程 MuMuNxMain 仍驻留；这里再 taskkill 掉它
  // （MuMuNxService 是系统服务，不动；下次 launch 会自动拉起主进程）
  const k = sh("taskkill /F /IM MuMuNxMain.exe", 30000);
  if ((k.stdout || "").toUpperCase().indexOf("SUCCESS") >= 0 || (k.stdout || "").indexOf("成功") >= 0) {
    console.log("已退出 MuMu 主进程(MuMuNxMain.exe)");
  } else {
    console.log("MuMu 主进程未在运行（或已退出）");
  }
}

function readSession() {
  try { return JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")); } catch (e) { return null; }
}
function leftMs(j) { return j && j.exp ? (j.exp - Date.now()) : null; }
function fmtLeft(ms) {
  if (ms == null) return "未知";
  if (ms <= 0) return "已过期";
  return Math.round(ms / 60000) + " 分钟";
}

function main() {
  const s0 = readSession();
  const left0 = leftMs(s0);
  if (!FORCE && left0 !== null && left0 > 0) {
    // 未过期：正常情况下直接跳过。但用户可能刚手动「退出登录→重新登录」过 —— 模拟器开着时
    // 顺手做一次 MMKV 提取，若拿到更晚过期的 session（exp 更大）就采用它（刷新有效期）。
    let pulled = false;
    try {
      const emuNow = connectedSerial(mumuStarted());
      if (emuNow) {
        const ex = spawnSync("node", [SESSION_TOOL], { encoding: "utf8", timeout: 60000 });
        const j1 = readSession();
        if (j1 && j1.exp && j1.exp > (left0 + Date.now()) + 60e3) {
          pulled = true;
          console.log("检测到更新的 session（剩余 " + fmtLeft(leftMs(j1)) + "），已刷新");
        }
      }
    } catch (e0) {}
    if (!pulled) console.log("session 仍有效（剩余 " + fmtLeft(left0) + "），App 只在过期后才换新，本轮跳过");
    return;
  }
  // 方案B：过期了但不在续期窗口 → 等，不续（把新过期时间定到 21 点）
  if (!FORCE && !inNightWindow()) {
    console.log("session 已过期，但不在续期窗口（" + NIGHT_START_H + ":00-" + NIGHT_END_H + ":00），等窗口内再续（避免新过期时间落在白天）");
    return;
  }
  // 2026-12-25: --force 时 left0 可能还是正的，原来会打印成「已过期（-669 分钟前）」，文案纠正
  console.log(FORCE
    ? "强制续期（当前剩余 " + fmtLeft(left0) + "），启动 App 让萤石换新..."
    : (left0 === null ? "无 session 记录，执行续期..." :
       "session 已过期（" + Math.round(-left0 / 60000) + " 分钟前），启动 App 让萤石静默换新..."));

  if (!acquireLock()) return;
  let emu = null;
  try { emu = ensureEmulator(); }
  catch (e) {
    console.error("模拟器不可用: " + e.message);
    process.exit(4);
  }

  // 冷启动 App：App 发现 session 过期 → 用 rfSessionId 静默换新（私有通道，约几十秒）
  adb(emu.serial, "shell am force-stop com.videogo", 20000);
  sleepMs(2000);
  adb(emu.serial, "shell monkey -p com.videogo -c android.intent.category.LAUNCHER 1", 20000);
  console.log("App 已启动，等待它静默续期（约 " + Math.round(APP_LAUNCH_MS / 1000) + "s 启动 + 最多 " + Math.round(WAIT_MAX_MS / 60000) + " 分钟）...");
  sleepMs(APP_LAUNCH_MS);

  const exp0 = s0 && s0.exp;
  const t0 = Date.now();
  let ok = false;
  while (Date.now() - t0 < WAIT_MAX_MS) {
    const ex = spawnSync("node", [SESSION_TOOL], { encoding: "utf8", timeout: 60000 });
    const out = (ex.stdout || "") + (ex.stderr || "");
    const j = readSession();
    if (j && j.exp && (j.exp !== exp0 || (s0 && j.exp > exp0 + 60000))) {
      console.log("已换到新 session（iat=" + new Date(j.iat || j.exp - 86400e3).toLocaleString("zh-CN", { hour12: false }) +
                  "，剩余 " + fmtLeft(leftMs(j)) + "）");
      ok = true;
      break;
    }
    if (Date.now() - t0 === 0) console.log("  [" + new Date().toLocaleTimeString("zh-CN", { hour12: false }) + "] 还没换新（iat 未变），继续等...");
    sleepMs(POLL_MS);
  }

  adb(emu.serial, "shell am force-stop com.videogo", 20000);
  releaseLock();
  if (ok) {
    shutdownEmulator(emu.index);
    console.log("续期完成，模拟器已关闭");
  } else {
    shutdownEmulator(emu.index);
    console.error("等待超时：App 仍未换出新的 session（剩余 " + fmtLeft(leftMs(readSession())) + "）");
    process.exit(5);
  }
}

// 常驻模式: 每 WATCH_TICK_MS 看一次 session, 过期(或缺失)就执行一次续期; 失败退避 RETRY_COOLDOWN_MS
// 退出方式: Ctrl+C / 关窗口; 日志写到 data/logs/ys7app_renew.log(与计划任务同一份)
function watchLoop() {
  let lastFailAt = 0;
  console.log("[" + new Date().toLocaleString("zh-CN", { hour12: false }) + "] ys7app_renew --watch 启动(每 " + Math.round(WATCH_TICK_MS / 1000) + "s 检查一次)");
  setInterval(function () {
    let j = null;
    try { j = readSession(); } catch (e) {}
    const left = leftMs(j);
    if (left !== null && left > 0) return;                     // 还有效, 什么都不做
    if (!inNightWindow()) return;                              // 过期但不在夜间窗口 → 等
    if (Date.now() - lastFailAt < RETRY_COOLDOWN_MS) return;    // 上次失败, 等冷却
    console.log("[" + new Date().toLocaleString("zh-CN", { hour12: false }) + "] 检测到 session " + (left === null ? "缺失" : "已过期") + ", 开始自动续期...");
    const r = spawnSync(process.execPath, [__filename, "--force"], { encoding: "utf8", timeout: 20 * 60e3 });
    const out = ((r.stdout || "") + (r.stderr || "")).trim().split(/\r?\n/).filter(Boolean).slice(-4).join(" | ");
    if (r.status === 0) {
      console.log("[" + new Date().toLocaleString("zh-CN", { hour12: false }) + "] 自动续期完成: " + out);
      lastFailAt = 0;
    } else {
      lastFailAt = Date.now();
      console.error("[" + new Date().toLocaleString("zh-CN", { hour12: false }) + "] 自动续期失败(退出码 " + r.status + "): " + out + "；" + Math.round(RETRY_COOLDOWN_MS / 60000) + " 分钟内不重试");
    }
  }, WATCH_TICK_MS);
  // 立即检查一次(避免刚启动时还在等第一个 tick)
  setTimeout(function () {
    const j = readSession(); const left = leftMs(j);
    if ((left === null || left <= 0) && inNightWindow()) {
      console.log("[" + new Date().toLocaleString("zh-CN", { hour12: false }) + "] 启动时检测到 session " + (left === null ? "缺失" : "已过期") + ", 立即续期...");
      const r = spawnSync(process.execPath, [__filename, "--force"], { encoding: "utf8", timeout: 20 * 60e3 });
      if (r.status !== 0) { lastFailAt = Date.now(); console.error("自动续期失败(退出码 " + r.status + ")"); }
    }
  }, 3000);
}
if (WATCH) watchLoop(); else main();
