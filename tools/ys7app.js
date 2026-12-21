// 萤石 App 私有接口客户端（与开放平台套餐无关，凭证是 App 登录态 sessionId）
// 2026-12-20 扩展: 报警消息轮询(unifiedmsg/list) + 报警图下载 + 设备状态
// 已验证接口:
//   PUT /v3/devices/security/cover/home/capture  抓图 -> fastdfs 直链 JPEG
//   GET /v3/unifiedmsg/list?stype=99&serials=序列号_通道&endTime=0&limit=N  报警消息
//   GET /v3/devices/statusInfo?deviceSerials=序列号  设备状态(在线/加密等)
//   GET /v3/humanservice/devices/mine  设备列表
//   GET https://i.ys7.com/streamer/alarm/url/get?fileId=...  报警图(302->JPEG, 带 sessionId)
const fs = require("fs");
const path = require("path");

const BASE = "https://api.ys7.com";
const PIC_BASE = "https://i.ys7.com";
const SESSION_FILE = path.join(__dirname, "..", "data", "app_session.json");
const CLIENT = { "clientType": "3", "osVersion": "12", "clientVersion": "7.9.6.261030",
                 "netType": "WIFI", "clientNo": "web_site", "clientName": "PGBM10",
                 "featureCode": "8249f766ba49607d81e66ca4c9cf908b", "appId": "ys7" };

function loadSession() {
  let j = null;
  try { j = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")); } catch (e) {
    throw new Error("session 文件不存在(尚未登录过): 请运行 tools/ys7app_login.js");
  }
  if (j.exp && j.exp < Date.now()) throw new Error("sessionId 已过期，请运行 tools/ys7app_login.js 重新登录");
  return j.sessionId;
}

async function req(method, p, body, form, base) {
  const sid = loadSession();
  const h = Object.assign({ sessionId: sid }, CLIENT);
  const url = (base || BASE) + p;
  const opt = { method, headers: h, signal: AbortSignal.timeout(30000) };
  if (form) { h["Content-Type"] = "application/x-www-form-urlencoded";
    opt.body = new URLSearchParams(form).toString(); }
  else if (body) { h["Content-Type"] = "application/json; charset=UTF-8";
    opt.body = JSON.stringify(body); }
  const r = await fetch(url, opt);
  const t = await r.text();
  try { return JSON.parse(t); } catch (e) { throw new Error("HTTP " + r.status + " " + t.slice(0, 200)); }
}

async function download(url, file, sid) {
  const h = sid ? { sessionId: sid } : {};
  const r = await fetch(url, { headers: h, redirect: "follow", signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error("下载失败 HTTP " + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return buf.length;
}

module.exports = {
  capture: (serial, channelNo = 1, isEncrypted = 0) =>
    req("PUT", "/v3/devices/security/cover/home/capture",
        null, { deviceSerial: serial, channelNo, isEncrypted }),
  deviceList: () => req("GET", "/v3/humanservice/devices/mine"),
  deviceStatus: (serials) => req("GET", "/v3/devices/statusInfo?deviceSerials=" + (Array.isArray(serials) ? serials.join(",") : serials)),
  // 报警消息轮询: serial 形如 "BK2385850", channelNo 通道(默认1)
  //   stype=99 设备消息; endTime=0 从最新往回翻; limit 每页条数
  // 返回 message[]: {subType,msgId,title,from,pic,time,timeStr,deviceSerial,channel,ext:{alarmType,...}}
  messageList: (serial, opts) => {
    opts = opts || {};
    const channel = opts.channelNo || 1;
    const serials = (Array.isArray(serial) ? serial : [serial]).map(s => s + "_" + channel).join(",");
    const q = "/v3/unifiedmsg/list?stype=99&serials=" + serials +
              "&endTime=" + (opts.endTime || 0) +
              (opts.startTime ? "&startTime=" + opts.startTime : "") +
              "&limit=" + (opts.limit || 10);
    return req("GET", q);
  },
  // 报警图下载(消息里的 pic 字段): 需要 sessionId 跟随 302
  downloadAlarmPic: (picUrl, file) => download(picUrl, file, loadSession()),
  userInfo: () => req("GET", "/v3/users/info"),
  download: (url, file) => download(url, file, null),
  loadSession: loadSession,
};

if (require.main === module) {
  const cmd = process.argv[2] || "";
  const arg = process.argv[3] || "";
  if (cmd === "capture") {
    if (!arg) { console.error("用法: node ys7app.js capture <设备序列号> [输出文件]"); process.exit(1); }
    const out = process.argv[4] || path.join(__dirname, "..", "data", "app_capture_" + arg + ".jpg");
    module.exports.capture(arg).then(async j => {
      const u = j && j.captureInfo && j.captureInfo.picUrl;
      if (!u) { console.error("抓图失败: " + JSON.stringify(j).slice(0, 300)); process.exit(1); }
      const n = await download(u, out, null);
      console.log("已保存 " + out + " (" + n + " bytes)");
    }).catch(e => { console.error("失败: " + e.message); process.exit(1); });
  } else if (cmd === "messages") {
    if (!arg) { console.error("用法: node ys7app.js messages <设备序列号> [条数]"); process.exit(1); }
    const limit = Number(process.argv[4] || 10);
    module.exports.messageList(arg, { limit }).then(j => {
      const list = (j && j.message) || [];
      console.log("共 " + list.length + " 条 (range " + (j && j.range) + ")");
      for (const m of list) console.log("  " + m.timeStr + " [" + m.title + "] " + m.deviceSerial + " alarmType=" + (m.ext && m.ext.alarmType));
    }).catch(e => { console.error("失败: " + e.message); process.exit(1); });
  } else if (cmd === "alarmPic") {
    if (!arg) { console.error("用法: node ys7app.js alarmPic <消息picUrl> [输出文件]"); process.exit(1); }
    const out = process.argv[4] || path.join(__dirname, "..", "data", "app_alrampic.jpg");
    module.exports.downloadAlarmPic(arg, out).then(n => console.log("已保存 " + out + " (" + n + " bytes)"))
      .catch(e => { console.error("失败: " + e.message); process.exit(1); });
  } else {
    console.error("用法: node ys7app.js capture|messages|alarmPic ..."); process.exit(1);
  }
}
