// 萤石接口客户端 —— App 私有接口适配层 v4（2026-12-20）
// 云服务(开放平台)已关闭并放弃；全部走 api.ys7.com 的 App 接口。
// 凭证 = App 登录态 sessionId(data/app_session.json)。
// ★ session 按需自愈：任何请求发现 session 缺失/将过期/401，现场跑模拟登录
//   (tools/ys7app_login.js, 密文重放免模拟器) 换新后重试 —— 无定时任务、永不断档。
//   详见 docs/套餐到期应对方案.md。
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const appclient = require("../tools/ys7app.js");
const LOGIN_TOOL = path.join(__dirname, "..", "tools", "ys7app_login.js");
const SESSION_TOOL = path.join(__dirname, "..", "tools", "ys7app_session.js");
const RENEW_TOOL = path.join(__dirname, "..", "tools", "ys7app_renew.js");
const DATA_DIR = path.join(__dirname, "..", "data");
const APP_SESSION_FILE = path.join(DATA_DIR, "app_session.json");
// App 接口公共头(实测只带 sessionId 也能通, 补全与 App 一致更稳)
const CLIENT_H = { "clientType": "3", "osVersion": "12", "clientVersion": "7.9.6.261030",
                   "netType": "WIFI", "clientNo": "web_site", "clientName": "PGBM10",
                   "featureCode": "8249f766ba49607d81e66ca4c9cf908b", "appId": "ys7" };

const execFileP = (cmd, args, t) => new Promise(function (res, rej) {
  execFile(cmd, args, { timeout: t || 90000, windowsHide: true }, function (err, so, se) {
    if (err) { err.message = String(err.message).slice(0, 150) + (se ? " | " + String(se).slice(0, 100) : ""); rej(err); } else res(so);
  });
});

// ---------- session 缓存 + 按需登录自愈 ----------
let _memSid = null, _memExp = 0, _loginInFlight = null;
function readSessionFile() {
  try { return JSON.parse(fs.readFileSync(APP_SESSION_FILE, "utf8")); } catch (e) { return null; }
}
// 取可用 session: 内存缓存 → 文件。
// 2026-12-25: 阈值 10 分钟 → 2 分钟。原来剩 9 分钟就认为不可用, 会触发一次注定失败的续期
// (App 未过期不换新 session), 白等 8 分钟还阻塞抓图。只要没过 exp 就照常用。
const SID_MIN_LEFT_MS = Number(process.env.YS7_SID_MIN_LEFT_MS || 2 * 60e3);
function currentSid() {
  if (_memSid && _memExp > Date.now() + SID_MIN_LEFT_MS) return _memSid;
  const j = readSessionFile();
  if (j && j.sessionId && j.exp && j.exp > Date.now() + SID_MIN_LEFT_MS) { _memSid = j.sessionId; _memExp = j.exp; return _memSid; }
  return null;
}
// 现场自愈换新 session；并发请求共享同一个自愈过程
// 顺序: ①MMKV 提取(模拟器开着时最稳) ②模拟登录 login.js(密文重放/明文)
async function ensureSessionByLogin() {
  if (_loginInFlight) return _loginInFlight;
  _loginInFlight = (async function () {
    // ⓪ 真过期了 → 跑续期脚本(会自动拉起 MuMu → 冷启动 App → 等新 session → 关模拟器)
    //    未过期时脚本会立刻返回, 不折腾模拟器
    try {
      // 不加 --force: 未过期时续期脚本立刻返回(不启模拟器), 只有真过期才会续
      await execFileP(process.execPath, [RENEW_TOOL], 12 * 60e3);
      const j0 = readSessionFile();
      if (j0 && j0.sessionId && j0.exp > Date.now()) { _memSid = j0.sessionId; _memExp = j0.exp; return _memSid; }
    } catch (e0) { /* 续期失败 → 继续旧兜底 */ }
    // ① 先试 MMKV 提取(10s 快路径, 模拟器没开会失败)
    try {
      await execFileP(process.execPath, [SESSION_TOOL], 40000);
      const j = readSessionFile();
      if (j && j.sessionId && j.exp > Date.now()) { _memSid = j.sessionId; _memExp = j.exp; return _memSid; }
    } catch (e1) { /* 模拟器未开 → 走模拟登录 */ }
    // ② 模拟登录(密文重放 → 明文加密)，实测已被服务端拒绝，仅留作最后兜底
    await execFileP(process.execPath, [LOGIN_TOOL], 90000);
    const j2 = readSessionFile();
    if (j2 && j2.sessionId && j2.exp > Date.now()) { _memSid = j2.sessionId; _memExp = j2.exp; return _memSid; }
    throw new Error("登录完成但未取得有效 session");
  })()
    .then(function () {
      _memSid = null; _memExp = 0;
      const j = readSessionFile();
      if (j && j.sessionId && j.exp > Date.now()) { _memSid = j.sessionId; _memExp = j.exp; return _memSid; }
      throw new Error("登录完成但未取得有效 session");
    })
    .then(function (sid) { _loginInFlight = null; return sid; },
          function (e) { _loginInFlight = null; throw e; });
  return _loginInFlight;
}
// 带自愈地取 session: 缓存可用直接用; 否则现场登录
async function sidAuto() {
  const s = currentSid();
  if (s) return s;
  return ensureSessionByLogin();
}
// 包装 appclient 调用: 先保证 session 文件存在(缺失则现场登录),
// 返回 401 时强制重登并重试一次（并发共享登录过程, 不雪崩）
async function callApp(fn) {
  await sidAuto();
  let r = await fn();
  if (r && r.meta && String(r.meta.code) === "401") {
    _memSid = null; _memExp = 0;
    await ensureSessionByLogin();
    r = await fn();
  }
  return r;
}

async function downloadTo(url, file) {
  // 报警图在 i.ys7.com(302 跳转需要 sessionId 头); 其它直链直接下载
  const sid = await (async function () { try { return await sidAuto(); } catch (e) { return null; } })();
  const r = await fetch(url, {
    headers: (url.indexOf("i.ys7.com") >= 0 && sid) ? { sessionId: sid } : {},
    redirect: "follow",
    signal: AbortSignal.timeout(60000)
  });
  if (!r.ok) throw new Error("下载失败 HTTP " + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return buf.length;
}

function createClient(cfg) {
  // —— App 私有接口适配层（签名与旧 /api/lapp/* 完全兼容）——
  // streamDisabled: App 取流是私有 TCP 协议(/v3/streaming/ticket 后连 aljhvip.ys7.com:6123),
  // HTTP 层无法复现。hdcapture 据此跳过拉流截帧直接走抓图。
  return {
    streamDisabled: true,

    // 旧语义: 开放平台换 accessToken。现为校验/自愈 App session
    getToken: async function () {
      try { return await sidAuto(); }
      catch (e) { throw new Error("App session 不可用: " + e.message); }
    },

    // 旧格式: {code:"200", data:[{deviceSerial, deviceName, deviceType, status(1在线)}]}
    deviceList: async function () {
      const mine = await callApp(function () { return appclient.deviceList(); });
      const infos = (mine && mine.deviceInfos) || [];
      const data = infos.map(function (di) {
        const tb = di.thinDeviceBo || {};
        return {
          deviceSerial: tb.deviceSerial,
          deviceName: tb.name || "",
          deviceType: tb.deviceType || "",
          status: tb.status === 1 ? 1 : 0,   // App 侧 status 1=在线, 实测离线设备=2
          channelNumber: tb.channelNumber || 1
        };
      });
      return { code: "200", msg: "Operation succeeded", data: data };
    },

    deviceInfo: async function (s) {
      const st = await callApp(function () { return appclient.deviceStatus(s); });
      const si = (st.statusInfos || {})[s] || {};
      return { code: "200", msg: "Operation succeeded", data: {
        deviceSerial: s,
        status: si.globalStatus === 1 ? 1 : 0,
        isEncrypt: si.isEncrypt || 0
      } };
    },

    // 旧格式: {code:"200", data:[{picUrl}]}; 2009(设备响应超时)偶发 → 3 秒重试
    capture: async function (s) {
      let j = null;
      try { j = await callApp(function () { return appclient.capture(s); }); }
      catch (e) {
        if (/2009|响应超时/.test(String(e.message))) {
          await new Promise(function (r) { setTimeout(r, 3000); });
          try { j = await appclient.capture(s); }
          catch (e2) { throw new Error("App 抓图失败(含重试): " + String(e2.message).slice(0, 120)); }
        } else {
          throw new Error("App 抓图失败: " + String(e.message).slice(0, 120));
        }
      }
      const u = j && j.captureInfo && j.captureInfo.picUrl;
      if (!u) {
        const code = (j && j.meta && j.meta.code) || "ERR";
        const msg = (j && j.meta && j.meta.message) || JSON.stringify(j).slice(0, 100);
        throw new Error("App 抓图失败 code=" + code + " " + msg);
      }
      return { code: "200", msg: "Operation succeeded", data: [{ picUrl: u }] };
    },

    // 拉流: App 私有协议无法复现 —— 返回失败码;
    // /live 页 catch 回退 config.liveUrls 固定地址(有配置时), 否则友好提示。
    liveAddress: async function (s, opts) {
      return { code: "49910", msg: "拉流通道已关闭(App 取流为私有协议)" };
    },

    // 报警列表: 原 /api/lapp/alarm/device/list → App unifiedmsg/list 轮询
    // 服务端支持 startTime+endTime 区间(实测), 人形码 15010/10120 映射 155xx
    // 兼容旧过滤(webhook: typeCode.indexOf("155")===0)
    alarms: async function (s, startMs, endMs, size) {
      const j = await callApp(function () { return appclient.messageList(s, { endTime: endMs || 0, startTime: startMs || 0, limit: size || 10 }); });
      const list = (j && j.message) || [];
      const start = startMs || 0;
      const end = endMs || (Date.now() + 86400e3);
      const data = list
        .filter(function (m) { const ts = m.time || 0; return ts >= start && ts <= end; })
        .map(function (m) {
          const at = (m.ext && m.ext.alarmType) || 0;
          const mapped = (at === 15010 || at === 10120) ? "155" + String(at).slice(-2) : String(at);
          return {
            alarmType: mapped,
            alarmTime: m.time || 0,
            channel: m.channel || 1,
            alarmPicUrl: m.pic || "",
            alarmName: m.from || m.title || "",
            title: m.title || "",
            msgId: m.msgId || "",
            alarmId: m.msgId || ""   // webapp checkDeviceAlarms 的 seenAlarms 去重用此字段
          };
        });
      return { code: "200", msg: "Operation succeeded", data: data };
    },

    // 云台: PUT /v3/devices/{序列号}/ptzControl (dex 逆向+实测)
    // form: action=start|stop, command=UP|DOWN|LEFT|RIGHT, speed=1, channelNo=1
    // direction 兼容旧开放平台枚举: 0上 1下 2左 3右
    _ptzCmd: async function (s, action, command, speed, channelNo) {
      const sid = await sidAuto();
      const opt = {
        method: "PUT",
        headers: Object.assign({ "sessionId": sid,
          "Content-Type": "application/x-www-form-urlencoded" }, CLIENT_H),
        body: new URLSearchParams({ action: action, command: command,
          speed: String(speed || 1), channelNo: String(channelNo || 1),
          deviceSerial: s }).toString(),
        signal: AbortSignal.timeout(20000)
      };
      const r = await fetch("https://api.ys7.com/v3/devices/" + s + "/ptzControl", opt);
      const t = await r.text();
      try { return JSON.parse(t); } catch (e) { throw new Error("HTTP " + r.status + " " + t.slice(0, 150)); }
    },
    ptzStart: async function (s, direction, speed) {
      const map = { 0: "UP", 1: "DOWN", 2: "LEFT", 3: "RIGHT",
                    4: "UP_LEFT", 5: "UP_RIGHT", 6: "DOWN_LEFT", 7: "DOWN_RIGHT",
                    "UP": "UP", "DOWN": "DOWN", "LEFT": "LEFT", "RIGHT": "RIGHT" };
      const cmd = map[direction];
      if (!cmd) throw new Error("云台方向未知: " + direction);
      return this._ptzCmd(s, "start", cmd, speed || 1, 1);
    },
    ptzStop: async function (s) {
      return this._ptzCmd(s, "stop", "UP", 1, 1);
    },

    downloadTo: downloadTo
  };
}

module.exports = { createClient: createClient, downloadTo: downloadTo, DATA_DIR: DATA_DIR,
                   ensureSessionByLogin: ensureSessionByLogin, currentSid: currentSid };
