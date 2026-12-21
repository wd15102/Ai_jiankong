// v3: 明文模式补 User-Agent(抓包 App 带 okhttp/4.11.0); 重放/明文逻辑同 v2
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const OUT = path.join(__dirname, "..", "data", "app_session.json");
const CIPHER = path.join(__dirname, "..", "data", ".appcipher");
const ACC = path.join(__dirname, "..", "data", ".appaccount");
const FEATURE_CODE = process.env.EZ_FEATURECODE || "c4db859a6e61d17a24372147ce7dac3c";
const HEADERS = { "Content-Type": "application/x-www-form-urlencoded",
  "clientType": "3", "clientNo": "web_site", "osVersion": "12",
  "clientVersion": "7.9.6.261030", "netType": "WIFI", "clientName": "PGBM10",
  "featureCode": FEATURE_CODE, "appId": "ys7", "User-Agent": "okhttp/4.11.0" };
function readCred() {
  const raw = fs.readFileSync(ACC, "utf8");
  return { user: (raw.match(/^user=(.+)$/m) || [])[1].trim(), pass: (raw.match(/^pass=(.+)$/m) || [])[1].trim() };
}
async function loginWithBody(body) {
  const r = await fetch("https://api.ys7.com/v3/users/login/v4", { method: "POST", headers: HEADERS, body: body, signal: AbortSignal.timeout(30000) });
  const t = await r.text();
  try { return JSON.parse(t); } catch (e) { throw new Error("HTTP " + r.status + " " + t.slice(0, 200)); }
}
function buildReplayBody() { return fs.readFileSync(CIPHER, "utf8").trim(); }
async function buildPlainBody(padName) {
  const cred = readCred();
  const pk = await fetch("https://api.ys7.com/v3/users/publickey", { headers: { "clientType": "3", "clientNo": "web_site", "appId": "ys7" }, signal: AbortSignal.timeout(15000) });
  const pkj = JSON.parse(await pk.text());
  const pem = "-----BEGIN PUBLIC KEY-----\n" + pkj.publicKey.replace(/(.{64})/g, "$1\n") + "\n-----END PUBLIC KEY-----";
  const padding = padName === "oaep" ? crypto.constants.RSA_PKCS1_OAEP_PADDING : crypto.constants.RSA_PKCS1_PADDING;
  const enc = (s) => crypto.publicEncrypt({ key: pem, padding: padding }, Buffer.from(s, "utf8")).toString("base64");
  return new URLSearchParams({ featureCode: FEATURE_CODE, cuName: Buffer.from("PGBM10").toString("base64"),
    smsCode: "", password: enc(cred.pass), account: enc(cred.user),
    longitude: "0.0", latitude: "0.0", pushRegisterJson: '[{"channel":99}]',
    msgType: "1", encrypted: "1" }).toString();
}
function save(si) {
  const pl = JSON.parse(Buffer.from(si.sessionId.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  fs.writeFileSync(OUT, JSON.stringify({ sessionId: si.sessionId, exp: pl.exp * 1000, iat: pl.iat * 1000,
    source: "login", rfSessionId: si.rfSessionId || "", userId: si.userId || "", updatedAt: Date.now() }, null, 2));
  return Math.round((pl.exp * 1000 - Date.now()) / 60000);
}
async function main() {
  const results = [];
  // 尝试序列: 重放 → 明文PKCS1 → 明文OAEP
  const attempts = [
    ["重放", () => Promise.resolve(buildReplayBody())],
    ["明文PKCS1", () => buildPlainBody("pkcs1")],
    ["明文OAEP", () => buildPlainBody("oaep")]
  ];
  for (const [name, mk] of attempts) {
    try {
      const j = await loginWithBody(await mk());
      if (j && j.sessionInfo && j.sessionInfo.sessionId) {
        const left = save(j.sessionInfo);
        console.log("登录成功(" + name + ") ✓ 剩余约 " + left + " 分钟");
        return;
      }
      const code = (j.meta && j.meta.code) || "?";
      const msg = (j.meta && j.meta.message) || "";
      results.push(name + "=" + code + "(" + msg + ")");
      console.log(name + " 被拒 code=" + code + " " + msg);
    } catch (e) { results.push(name + "=ERR"); console.log(name + " 异常: " + e.message.slice(0, 100)); }
  }
  console.error("全部尝试失败: " + results.join(" | "));
  process.exit(1);
}
main().catch(e => { console.error("ERR: " + e.message); process.exit(1); });
