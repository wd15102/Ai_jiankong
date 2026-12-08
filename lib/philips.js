// lib/philips.js — 飞利浦 IoT 摄像头（com.tphp.philips.iot v1.5.6）API 客户端
//
// 抓包逆向（mitmproxy + MuMu 模拟器）：
//   报警接口  POST https://push.philipsiot.com/v3/icp/tag/getMsgWithTags
//   报警图片  GET  https://china-dayunlinks.obs.cn-south-1.myhuaweicloud.com/push/images/...
//   视频      videoUrl 字段（云存储未开通时为空）
//
// 鉴权：所有请求带 tk 头（App 登录后固定，不需刷新）
// 设备标识：did=设备ID，userId=用户ID（API 中 base64 加密）
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");

function loadCred() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
  const p = cfg.philips;
  if (!p || !p.tk) throw new Error("config.json 缺少 philips.tk");
  return p;
}

function baseHeaders(tk) {
  return {
    "tk": tk,
    "platform": "ANDROID",
    "os": "8",
    "version": "1.5.6",
    "appkey": "com.tphp.philips.iot",
    "ts": Date.now().toString(),
    "lang": "zh",
    "channel": "qq",
    "env": "pro",
    "appid": "4",
    "sysver": "32",
    "nettype": "wifi",
    "operator": "unknown",
    "fontype": "OPPO_PGBM10",
    "timezone": "Asia/Shanghai",
    "content-type": "application/json; charset=utf-8",
    "accept-encoding": "gzip"
  };
}

async function getAlarms(tk, userId, did, msgDate, page, count, msgTimeUTC) {
  const body = JSON.stringify({
    userId: userId,
    did: did,
    msgDate: msgDate,
    tags: [],
    page: String(page || 1),
    count: String(count || 10),
    msgTimeUTC: msgTimeUTC || Date.now()
  });
  const res = await fetch("https://push.philipsiot.com/v3/icp/tag/getMsgWithTags", {
    method: "POST",
    headers: baseHeaders(tk),
    body: body,
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text();
  try { return JSON.parse(text); }
  catch (e) { throw new Error("HTTP " + res.status + " 响应非JSON: " + text.slice(0, 200)); }
}

async function downloadImage(url, file) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error("下载失败 HTTP " + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return buf.length;
}

// etype → 事件类型名
const ETYPE_NAMES = {
  4: "移动侦测",
  7: "人形检测",
  102: "烟火",
  103: "宠物",
  104: "摔倒",
  113: "哭泣",
  114: "求救",
  115: "吵架"
};

// 获取今日报警事件列表
async function getTodayAlarms(tk, userId, did) {
  const today = new Date().toISOString().slice(0, 10);
  const r = await getAlarms(tk, userId, did, today, 1, 50, Date.now());
  if (r.code !== "200") throw new Error("获取报警失败 code=" + r.code + " msg=" + r.msg);
  return r.data || { total: 0, data: [] };
}

// 获取设备标签配置（哪些智能检测已开通）
async function getDeviceTags(tk, userId, did) {
  const url = "https://push.philipsiot.com/v3/icp/tag/getTagsByDid?did=" + encodeURIComponent(did) + "&userId=" + encodeURIComponent(userId);
  const res = await fetch(url, { headers: baseHeaders(tk), signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  try { return JSON.parse(text); }
  catch (e) { throw new Error("HTTP " + res.status + " 响应非JSON: " + text.slice(0, 200)); }
}

module.exports = {
  loadCred: loadCred,
  getAlarms: getAlarms,
  getTodayAlarms: getTodayAlarms,
  getDeviceTags: getDeviceTags,
  downloadImage: downloadImage,
  ETYPES_NAMES: ETYPE_NAMES,
  ETYPES: ETYPE_NAMES
};
