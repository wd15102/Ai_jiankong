// 从 MuMu 模拟器提取萤石 App 当前 sessionId，写入 data/app_session.json
// 2026-12-20 改版：MMKV 直读为主（App 不需要在前台，进程在不在都行，只要模拟器开着），
// logcat 兜底。session 24h 有效；App 冷启动且已过期时会用 90 天 rfSessionId 静默续期
// （MMKV mm_com.videogo.data.UserVariable 里那个 days=90 的 JWT 就是续期凭证，实测不能直接当 session 用）。
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ADB = process.env.ADB || "adb";
const SERIAL = process.env.ADB_SERIAL || "127.0.0.1:7555";
const OUT = path.join(__dirname, "..", "data", "app_session.json");
const TMP = path.join(__dirname, "..", "data", "_mmkv_tmp");

// adb server 重启后会丢设备注册 —— 每次先 connect(失败不致命, 后续命令再报)
try { execSync(ADB + " connect " + SERIAL, { encoding: "utf8", timeout: 15000, stdio: "pipe" }); } catch (e) {}

function run(cmd, timeoutMs) {
  return execSync(cmd, { encoding: "utf8", maxBuffer: 30 * 1024 * 1024, timeout: timeoutMs || 30000 });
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
        if (!best || pl.exp > best.exp) best = { jwt: m[0], exp: pl.exp * 1000, iat: pl.iat * 1000 };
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
      run(ADB + " -s " + SERIAL + " shell \"su -c 'cp /data/data/com.videogo/files/mmkv/" + f + " " + MM1 + "; chmod 644 " + MM1 + "'\"", 15000);
      run(ADB + " -s " + SERIAL + " pull " + MM1 + " \"" + path.join(TMP, f) + "\"", 15000);
      try { run(ADB + " -s " + SERIAL + " shell \"su -c 'rm -f " + MM1 + "'\"", 10000); } catch (e1) {}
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
    const raw = run(ADB + " -s " + SERIAL + " logcat -d -t 5000", 30000);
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
