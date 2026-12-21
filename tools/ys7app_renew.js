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

const ADB = process.env.ADB || "adb";
const SERIAL = process.env.ADB_SERIAL || "127.0.0.1:7555";
const SESSION_FILE = path.join(__dirname, "..", "data", "app_session.json");
const SESSION_TOOL = path.join(__dirname, "ys7app_session.js");
const LOGIN_TOOL = path.join(__dirname, "ys7app_login.js");
const FORCE = process.argv.includes("--force");
const WAIT_MS = Number(process.env.RENEW_WAIT_MS || 25000);
const THRESHOLD_MIN = Number(process.env.RENEW_THRESHOLD_MIN || 120);

function adb(cmd, timeoutMs) { return spawnSync(ADB + " -s " + SERIAL + " " + cmd, { shell: true, encoding: "utf8", timeout: timeoutMs || 30000 }); }
function sleepMs(ms) { spawnSync("ping -n " + (Math.ceil(ms / 1000) + 1) + " 127.0.0.1 >nul", { shell: true, stdio: "ignore", timeout: ms + 10000 }); }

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
  const d = adb("devices", 15000);
  if (((d.stdout || "").indexOf(SERIAL) < 0) || !/device$/m.test((d.stdout || "").split(SERIAL)[1] || "")) {
    console.error("模拟器未运行且登录失败 —— session 将过期, 请检查 .appcipher 或手动开模拟器登录一次");
    process.exit(4);
  }
  adb("shell am force-stop com.videogo", 20000);
  sleepMs(2000);
  adb("shell monkey -p com.videogo -c android.intent.category.LAUNCHER 1", 20000);
  sleepMs(WAIT_MS);
  const ex2 = spawnSync("node", [SESSION_TOOL], { encoding: "utf8", timeout: 120000 });
  console.log((ex2.stdout || "") + (ex2.stderr || ""));
  const left2 = sessionLeftMin();
  if (left2 < 22 * 60) { console.error("兜底续期未成功(剩余 " + left2 + " 分钟)"); process.exit(5); }
  adb("shell am force-stop com.videogo", 20000);
  console.log("兜底续期完成, 剩余约 " + left2 + " 分钟");
}
main();
