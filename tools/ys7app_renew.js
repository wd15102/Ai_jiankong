// 萤石 App session 续期（2026-12-20 v3：模拟登录重放, 模拟器退役）
// 机制: data/.appcipher 存有登录 RSA 密文(从真实登录抓包导出, 密文不过期),
//       服务端接受重放 → 每次 session 过期直接重放换新 session, 无需模拟器/无需明文密码。
// 计划任务 YS7AppSessionRenew 每 2 小时跑一次: 剩余>2h 只做状态检查; 剩余≤2h/已过期 → 跑 login。
// 2026-12-21: 计划任务改走 tools/ys7app_renew_task.cmd(直接跑 .bat 会被 schtasks 当参数交给 cmd.exe,
//           触发 CVE-2024-24576 修复版的 9.0d 提示 → 0x9009); 日志见 data/logs/ys7app_renew.log;
//           模拟登录(密文重放)已实测失效(1407/1403/1402), 现依赖模拟器冷启动续期。
// 兜底: 登录失败时若模拟器开着, 走「App 冷启动续期」(v1 逻辑); 模拟器没开则报错等下轮。
const { execSync, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

// 2026-12-22: adb 路径/端口不再写死。MuMu 12 新实例 adb 端口随机(旧 7555 / 新 16416 起),
// 且模拟器没开时自动用 MuMuManager 启动实例("手机"优先), 冷启动 App 触发续期, 完成后关掉实例。
const SESSION_FILE = path.join(__dirname, "..", "data", "app_session.json");
const SESSION_TOOL = path.join(__dirname, "ys7app_session.js");
const LOGIN_TOOL = path.join(__dirname, "ys7app_login.js");
const FORCE = process.argv.includes("--force");
const WAIT_MS = Number(process.env.RENEW_WAIT_MS || 25000);
const THRESHOLD_MIN = Number(process.env.RENEW_THRESHOLD_MIN || 120);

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

// 模拟器没开就自己启动一个("手机"优先), 返回 { serial, started, index }
function ensureEmulator() {
  let serial = connectedSerial(mumuStarted());
  if (serial) return { serial: serial, started: false, index: "" };
  let pick = "";
  try {
    const j = JSON.parse(sh(QMM + " info -v all", 20000).stdout || "{}");
    const keys = Object.keys(j);
    const phone = keys.filter(function (k) { return (j[k] || {}).name === "手机"; })[0];
    pick = phone || keys[0] || "";
  } catch (e) {}
  if (!pick) throw new Error("未找到 MuMu 实例(MuMuManager 不可用?)");
  console.log("模拟器未运行, 启动 MuMu 实例 " + pick + " ...");
  sh(QMM + " control -v " + pick + " launch", 90000);
  const t0 = Date.now();
  while (Date.now() - t0 < BOOT_WAIT_MS) {
    sleepMs(5000);
    serial = connectedSerial(mumuStarted());
    if (serial) {
      console.log("实例已就绪(" + serial + ", 用时 " + Math.round((Date.now() - t0) / 1000) + "s)");
      return { serial: serial, started: true, index: pick };
    }
  }
  throw new Error("模拟器启动超时(" + Math.round(BOOT_WAIT_MS / 1000) + "s)");
}

function sessionLeftMin() {
  try { const j = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")); return Math.round((j.exp - Date.now()) / 60000); }
  catch (e) { return -1; }
}

function main() {
  const left0 = sessionLeftMin();
  if (!FORCE && left0 >= THRESHOLD_MIN) {
    console.log("session 剩余 " + left0 + " 分钟，充足，本轮跳过（下次剩余≤" + THRESHOLD_MIN + " 分钟时自动重登）");
    return;
  }
  console.log("session 剩余 " + left0 + " 分钟，执行登录续期（密文重放, 无需模拟器）...");
  const ex = spawnSync("node", [LOGIN_TOOL], { encoding: "utf8", timeout: 120000 });
  console.log((ex.stdout || "") + (ex.stderr || ""));
  if (ex.status === 0) {
    const left1 = sessionLeftMin();
    console.log("续期完成, 剩余约 " + left1 + " 分钟");
    return;
  }
  // 登录失败: 模拟器开着时兜底走 App 冷启动
  console.log("登录失败, 尝试模拟器兜底(若在运行)...");
  let emu = null;
  try { emu = ensureEmulator(); }
  catch (e2) { console.error("模拟器不可用: " + e2.message); process.exit(4); }
  adb(emu.serial, "shell am force-stop com.videogo", 20000);
  sleepMs(2000);
  adb(emu.serial, "shell monkey -p com.videogo -c android.intent.category.LAUNCHER 1", 20000);
  sleepMs(WAIT_MS);
  const ex2 = spawnSync("node", [SESSION_TOOL], { encoding: "utf8", timeout: 120000 });
  console.log((ex2.stdout || "") + (ex2.stderr || ""));
  const left2 = sessionLeftMin();
  if (left2 < 22 * 60) { console.error("兜底续期未成功(剩余 " + left2 + " 分钟)"); process.exit(5); }
  adb(emu.serial, "shell am force-stop com.videogo", 20000);
  if (emu.started) { console.log("关闭本次自启的模拟器实例 " + emu.index); sh(QMM + " control -v " + emu.index + " shutdown", 60000); }
  console.log("兜底续期完成, 剩余约 " + left2 + " 分钟");
}
main();
