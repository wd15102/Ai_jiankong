// 从 MuMu 模拟器提取萤石 App 当前 sessionId，写入 data/app_session.json
// 2026-12-20 改版：MMKV 直读为主（App 不需要在前台，进程在不在都行，只要模拟器开着），
// logcat 兜底。session 24h 有效；App 冷启动且已过期时会用 90 天 rfSessionId 静默续期
// （MMKV mm_com.videogo.data.UserVariable 里那个 days=90 的 JWT 就是续期凭证，实测不能直接当 session 用）。
const { execSync, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

// 2026-12-22: adb 端口不能再写死 7555。MuMu 12 每次新建实例会分配随机 adb 端口
// (旧实例: 7555; 新实例: 从 16384 起随机, 如 16416), 写死会导致"模拟器明明开着却提取失败"。
// 现在自动探测: MuMuManager 读实例 adb_port → 扫主机 adb 服务端口 → 7555 兜底。
const ADB = findAdb();
const OUT = path.join(__dirname, "..", "data", "app_session.json");
const TMP = path.join(__dirname, "..", "data", "_mmkv_tmp");
const MUMU_MANAGER = process.env.MUMU_MANAGER || "C:\\Program Files\\Netease\\MuMu\\nx_main\\MuMuManager.exe";

function findAdb() {
  const cands = [
    "C:\\Program Files\\Netease\\MuMu\\nx_main\\adb.exe",
    "C:\\Program Files\\Netease\\MuMu\\nx_device\\12.0\\shell\\adb.exe",
    "C:\\Program Files\\Netease\\MuMu\\nx_device\\15.0\\shell\\adb.exe"
  ];
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return "adb";
}

function q(s) { return '"' + s + '"'; }

function sh(cmd, timeoutMs) {
  try { return execSync(cmd, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs || 15000, stdio: "pipe" }); }
  catch (e) { return String((e && e.stdout) || ""); }
}

// MuMuManager info -v all → 取已启动实例的 adb_port(多实例时优先有 App 的那个)
function adbPortsFromManager() {
  const out = sh(q(MUMU_MANAGER) + " info -v all", 20000);
  if (!out || out.indexOf("adb_port") < 0) return [];
  const ports = [];
  try {
    const j = JSON.parse(out);
    for (const k of Object.keys(j)) {
      const v = j[k] || {};
      if (v.adb_port && (v.is_android_started || v.is_process_started)) ports.push(v.adb_port);
    }
  } catch (e) {}
  return ports;
}

// 主机侧 adb 服务端口: adb server 连过的模拟器端口都登记在这
function adbPortsFromServer() {
  const ports = [];
  try {
    const out = execSync("netstat -an", { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 20000, stdio: "pipe" });
    const re = /127\.0\.0\.1:(\d{4,5})\s+.*LISTENING/g;
    let m;
    while ((m = re.exec(out))) {
      const port = parseInt(m[1], 10);
      if (port >= 16384 && port <= 16500) ports.push(port);
    }
  } catch (e) {}
  return Array.from(new Set(ports));
}

// 依次尝试候选端口, 返回第一个能 connect 且能读到萤石的
function pickSerial() {
  if (process.env.ADB_SERIAL) { try { sh(q(ADB) + " connect " + process.env.ADB_SERIAL); } catch (e) {} return process.env.ADB_SERIAL; }
  const cands = [];
  for (const p of adbPortsFromManager()) cands.push("127.0.0.1:" + p);
  for (const p of adbPortsFromServer()) cands.push("127.0.0.1:" + p);
  cands.push("127.0.0.1:7555");
  for (const s of Array.from(new Set(cands))) {
    const r = sh(q(ADB) + " connect " + s, 10000);
    if (r.indexOf("connected") < 0 && r.indexOf("already connected") < 0) continue;
    const id = sh(q(ADB) + " -s " + s + " shell id", 10000);
    if (id.indexOf("uid=") >= 0) return s;
  }
  return "127.0.0.1:7555";
}

const SERIAL = pickSerial();

function run(cmd, timeoutMs) {
  return execSync(cmd, { encoding: "utf8", maxBuffer: 30 * 1024 * 1024, timeout: timeoutMs || 30000 });
}

// 2026-12-24: 用 execFileSync(数组参数) 调 adb —— 不再拼 shell 字符串。
// 之前 `su -c 'cp ...'` 这层引号在 adb shell 里会被吃掉, cp 实际没执行(抽到的还是旧文件),
// 导致「重登后仍提取到旧 session」。su 0 cp 这种形式实测可用。
function adbRaw(args, timeoutMs) {
  try { return execFileSync(ADB, args, { encoding: "utf8", maxBuffer: 30 * 1024 * 1024, timeout: timeoutMs || 30000 }); }
  catch (e) { return String((e && e.stdout) || ""); }
}

function pickSessionJWT(text) {
  const re = /eyJhbGciOiJIUzM4[A-Za-z0-9_.\-]{200,420}/g;
  let best = null;
  let m;
  while ((m = re.exec(text))) {
    try {
      const pl = JSON.parse(Buffer.from(m[0].split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
      // 只要 24h 档的会话 JWT（90 天那个是续期凭证 rfSessionId，当 session 用会 401）
      if (pl.exp && pl.iat && pl.exp - pl.iat <= 90000 && pl.exp > Date.now() / 1000) {
        // 2026-12-24 修 bug: best.exp 存的是毫秒, 这里原来拿「秒」的 pl.exp 去比,
        // 导致永远只有第一个命中的旧 session 能赢(重登后提取不到新 session)。
        if (!best || pl.exp * 1000 > best.exp) best = { jwt: m[0], exp: pl.exp * 1000, iat: pl.iat * 1000 };
      }
    } catch (e) {}
  }
  return best;
}

// MMKV 直读: cat 拷到 /data/local/tmp 再 pull（stdout 管道会破坏二进制，不能直接 cat）
function fromMMKV() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  const files = ["videoGo", "com.videogo.data.UserVariable"];
  for (const f of files) {
    try {
      // mm1_<pid>: webhook/monitor/webapp 三进程可能同时提取, 固定名会互踩(竞态)
      const MM1 = "/data/local/tmp/mm1_" + process.pid;
      adbRaw(["-s", SERIAL, "shell", "su 0 cp /data/data/com.videogo/files/mmkv/" + f + " " + MM1], 20000);
      adbRaw(["-s", SERIAL, "shell", "su 0 chmod 666 " + MM1], 10000);
      adbRaw(["-s", SERIAL, "pull", MM1, path.join(TMP, f)], 20000);
      try { adbRaw(["-s", SERIAL, "shell", "su 0 rm -f " + MM1], 10000); } catch (e1) {}
    } catch (e) { continue; }
  }
  let best = null;
  for (const f of files) {
    try {
      const hit = pickSessionJWT(fs.readFileSync(path.join(TMP, f)).toString("latin1"));
      if (hit && (!best || hit.exp > best.exp)) best = hit;
    } catch (e) {}
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e0) {}
  return best;
}

// logcat 兜底: App 启动加载 RN 页面时会打 initialProps
function fromLogcat() {
  try {
    const raw = run(q(ADB) + " -s " + SERIAL + " logcat -d -t 5000", 30000);
    return pickSessionJWT(raw);
  } catch (e) { return null; }
}

function main() {
  let hit = null, src = "";
  try { hit = fromMMKV(); if (hit) src = "mmkv"; } catch (e) {}
  if (!hit) { try { hit = fromLogcat(); if (hit) src = "logcat"; } catch (e1) {} }
  if (!hit) { console.error("未能提取 sessionId：请确认 MuMu 模拟器已启动（App 进程不需要常驻）"); process.exit(1); }
  const leftMin = Math.round((hit.exp - Date.now()) / 60000);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const prev = (() => { try { return JSON.parse(fs.readFileSync(OUT, "utf8")); } catch (e) { return {}; } })();
  fs.writeFileSync(OUT, JSON.stringify({ sessionId: hit.jwt, exp: hit.exp, iat: hit.iat, source: src, updatedAt: Date.now() }, null, 2));
  console.log("sessionId 已写入（来源 " + src + "），剩余约 " + leftMin + " 分钟，iat=" + new Date(hit.iat).toLocaleString());
  if (leftMin < 0) { console.error("提取到的 sessionId 已过期（App 未自动续期，需打开一次 App）"); process.exit(2); }
  if (prev.exp && prev.exp === hit.exp && process.argv[2] !== "-f") {
    console.log("注意: 与上次提取相同（session 未刷新属正常——未过期的 session 不会换）");
  }
}
main();
