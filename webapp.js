#!/usr/bin/env node
// 电脑 Web 报错看板 + 实时控制（零框架依赖, 仅 jimp 用于缩略图, Node >= 18）
// 运行: node webapp.js  ->  浏览器打开 http://localhost:8790
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createClient } = require("./lib/ys7");
const { analyzeImage } = require("./lib/ai");
const { judgePerson } = require("./lib/judge"); // 判人逻辑唯一实现(与 monitor/webhook 共用)
const store = require("./lib/store"); // events.json 跨进程事务存储(与 monitor/webhook 共用同一把锁)
const hdcapture = require("./lib/hdcapture"); // 高清抓图: 主码流截帧, 失败回落原抓图接口
const { push, pushTestTemplate } = require("./lib/push"); // 消息推送: 单用户推送 /api/push-single 端点用
const capturename = require("./lib/capturename"); // 抓图文件名: {村名}_{日期}_{序列号}[_p].jpg
const videoserve = require("./lib/videoserve"); // 米家报警视频静态服务(Range 分片播放)
const capturepaths = require("./lib/capturepaths"); // captures 路径统一解析: <序列号>/<日期>/ 新结构 + 旧路径回退
const devices = require("./lib/devices"); // 设备归属/命名唯一实现(与 webhook/monitor 共用)

const ROOT = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
const PORT = ((cfg.webapp || {}).port) || 8790;
const VERSION = "2026-10-07.30"; // +推送记录四筛选全部服务端化: person/day 也进 buildPushGroups(修"筛选出2条却有39页"的页内筛选错位), API 返回 grand

// ---------- 运行日志落盘 + 进程级异常兜底 (2026-12-25) ----------
// 背景: 12-24 起多次出现「看板跑着跑着就打不开, 日志停在某一行, 既没有 [关闭] 也没有 [启动失败]」。
// 查 data/webapp_run.log 历史堆栈确认根因有两类:
//   ① handler 内同步异常(如畸形百分号编码的 decodeURIComponent / 非法 URL 的 new URL)冒泡到
//      http.Server 的 request 事件, Node 打印堆栈后**整个进程退出** —— 前台运行时堆栈只进控制台,
//      窗口一关就什么都留不下, 于是表现为「无声退出」。
//   ② 两个实例同时启动抢 8790, 接管重试后仍 EADDRINUSE → process.exit(1)。
// 这里做四件事:
//   1) console 输出同步追加到 data/webapp_run.log(仅前台 TTY 运行时补写, 避免 bat 重定向时重复写)
//   2) uncaughtException / unhandledRejection 只记 data/webapp_error.log, **不杀进程**
//   3) 退出(exit/异常退出)前清理 data/webapp.pid, 避免残留死 pid 让下次启动误判
//   4) EADDRINUSE 接管重试加上限, 失败时先清 pid 再退出
const LOG_FILE = path.join(ROOT, "data", "webapp_run.log");
const ERR_LOG = path.join(ROOT, "data", "webapp_error.log");
const _STDOUT_IS_TTY = !!process.stdout.isTTY;
function _ts() {
  const d = new Date(), p2 = function(n) { return (n < 10 ? "0" : "") + n; };
  return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " +
         p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds());
}
function _writeLog(line) {
  try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); fs.appendFileSync(LOG_FILE, "[" + _ts() + "] " + line + "\n"); } catch (e) {}
}
function _writeErrLog(line) {
  try { fs.mkdirSync(path.dirname(ERR_LOG), { recursive: true }); fs.appendFileSync(ERR_LOG, "[" + _ts() + "] " + line + "\n"); } catch (e) {}
}
const _origLog = console.log.bind(console);
const _origErr = console.error.bind(console);
console.log = function() {
  _origLog.apply(console, arguments);
  if (_STDOUT_IS_TTY) _writeLog(Array.prototype.map.call(arguments, function(a) { return String(a); }).join(" "));
};
console.error = function() {
  _origErr.apply(console, arguments);
  const line = Array.prototype.map.call(arguments, function(a) { return String(a); }).join(" ");
  if (_STDOUT_IS_TTY) _writeLog("[ERR] " + line);
  _writeErrLog(line);
};
process.on("uncaughtException", function(err) {
  const msg = (err && err.stack) ? err.stack : String(err);
  _writeLog("[uncaughtException] 已兜住, 进程继续运行\n" + msg);
  _writeErrLog("uncaughtException\n" + msg);
});
process.on("unhandledRejection", function(reason) {
  const msg = (reason && reason.stack) ? reason.stack : String(reason);
  _writeLog("[unhandledRejection] 已兜住, 进程继续运行\n" + msg);
  _writeErrLog("unhandledRejection\n" + msg);
});

// ---------- Web 看板鉴权：防止公网隧道下被未授权抓图/删记录/一键关服 ----------
// 本地 127.0.0.1 访问免令牌（同机/SSH 转发均视为本地）；非本地访问敏感接口必须带 ?token=xxx
// token 来源：config.json webapp.apiToken；未配置则自动生成并持久化到 data/webapp_token.txt
function resolveApiToken() {
  const fromCfg = (cfg.webapp && cfg.webapp.apiToken) || "";
  if (fromCfg) return fromCfg;
  const tpath = path.join(ROOT, "data", "webapp_token.txt");
  try { if (fs.existsSync(tpath)) { const t = fs.readFileSync(tpath, "utf8").trim(); if (t) return t; } } catch (e) {}
  try {
    const t = crypto.randomBytes(16).toString("hex");
    fs.mkdirSync(path.dirname(tpath), { recursive: true });
    fs.writeFileSync(tpath, t);
    console.log("[鉴权] webapp.apiToken 未配置，已自动生成并持久化到 data/webapp_token.txt");
    console.log("       远程访问看板请在地址后加 ?token=" + t + "（本地 127.0.0.1 无需令牌）");
    return t;
  } catch (e) { return ""; }
}
const API_TOKEN = resolveApiToken();
// 需要 token 才能访问的路径(非回环时)。
// ⚠️ 2026-10-08 补: /api/push-single 之前漏了 —— 它会**触发真实微信推送**,
// 公网隧道暴露时任何人都能拿它骚扰家人/消耗推送配额。
const PROTECTED_PATHS = [
  "/api/capture", "/api/analyze", "/api/alarms/check", "/api/alarms/check-today",
  "/api/events/delete", "/api/events/delete-all",
  "/api/push-single",
  "/api/session/renew",   // 2026-12-22: 触发登录态续期(会拉起模拟器), 公网暴露时必须鉴权
];
// isLoopback 用 lib/publicgate.js 的那一份(2026-12-23 收敛)
const isLoopback = require("./lib/publicgate").isLoopback;
// 返回 true 表示已被拦截（已回 401/403，调用方应 return）
function tokenGate(req, u, res) {
  const p = u.pathname;
  const sensitive = PROTECTED_PATHS.indexOf(p) >= 0 || p === "/__shutdown" || p === "/__who";
  if (!sensitive) return false;
  if (isLoopback(req)) return false;
  if (API_TOKEN && u.searchParams.get("token") === API_TOKEN) return false;
  sendJson(res, 401, { error: "未授权：非本地访问需在 URL 携带 ?token=<webapp.apiToken>" });
  return true;
}

const PID_FILE = path.join(ROOT, "data", "webapp.pid");
const client = createClient(cfg);

// ---------- 自愈启动：HTTP 握手识别并接管旧实例（零子进程，跨环境可靠） ----------
const APP_NAME = "webapp";
function removePidIfMine() {
  try { if (fs.readFileSync(PID_FILE, "utf8").trim() === String(process.pid)) fs.unlinkSync(PID_FILE); } catch (e) {}
}
async function askOldInstance() {
  try {
    const r = await fetch("http://127.0.0.1:" + PORT + "/__who", { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}
async function shutdownOldInstance() {
  const old = await askOldInstance();
  if (!old || old.app !== APP_NAME || old.pid === process.pid) return false;
  console.log("[启动] 检测到旧实例 PID=" + old.pid + "，请求其退出...");
  try { await fetch("http://127.0.0.1:" + PORT + "/__shutdown?pid=" + old.pid, { signal: AbortSignal.timeout(2000) }); } catch (e) {}
  for (let i = 0; i < 10; i++) {
    await new Promise(function(r2){ setTimeout(r2, 300); });
    if (!(await askOldInstance())) { console.log("[启动] 旧实例已退出，端口已释放"); return true; }
  }
  console.log("[启动] 旧实例未响应退出请求");
  return false;
}
async function cleanupStaleInstance() {
  const old = await askOldInstance();
  if (old && old.app !== APP_NAME) {
    console.warn("[启动] 警告: 端口 " + PORT + " 被其他程序占用(app=" + (old.app || "unknown") + ")，启动可能失败");
  } else if (old) {
    await shutdownOldInstance();
  }
  try {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(PID_FILE, String(process.pid));
  } catch (e) { console.error("[启动] 写 pid 文件失败(不影响启动): " + e.message); }
}

// AI 模型展示名
const PROVIDER_LABELS = { mota: "魔塔DeepSeek", ali: "阿里DeepSeek", agnes: "Agnes", xiaohongshu: "小红书" };
function providerLabel(name) { return PROVIDER_LABELS[name] || name; }

const PAGE = fs.existsSync(path.join(ROOT, "webapp.html"))
  ? fs.readFileSync(path.join(ROOT, "webapp.html"), "utf8")
  : "<h1>webapp.html 未找到</h1>";

// events.json 统一走 lib/store: 跨进程文件锁 + 「锁内重读最新内容再改」的事务。
// 原来 loadEvents -> 改 -> saveEvents 的写法会和 webhook/monitor 的写入互相整份覆盖(丢事件)。
function loadEvents() { return store.readEvents(ROOT); }
// 事件时间 -> 毫秒(兼容 "2026/11/18 16:43:21" 与 "2026-11-18T16:43:21" 等格式; 解析失败返回 0 沉底)
// 不能用字符串 localeCompare: zh-CN 的 toLocaleString 月份/日期不补零, "2026/10/8" 会被排到 "2026/10/28" 之后
function eventTimeKey(s) {
  const m = String(s || "").match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return 0;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0)).getTime();
}
// 提交一次 events.json 事务。mutate 必须是**同步**函数:
//   返回 false -> 内容无变化, 不写盘; 返回数组 -> 整体替换; 其他 -> 用原地修改后的数组
// 返回 { ok, written }: ok=false 表示没拿到锁(改动被放弃), 调用方必须处理
function mutateEvents(mutate) { return store.updateEvents(ROOT, mutate, { cap: store.eventCap(cfg) }); }
function recordEvent(ev) { return mutateEvents(function (arr) { arr.push(ev); return true; }); }
// (原 deleteEventByFile 已移除: 删除统一走 /api/events/delete 的 items 定位 —— 没有配图的记录
//  file 是空串, 只按 file 匹配既分不清是哪一条、又会连同其他无图记录一起删掉。)

function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function devName(serial) {
  return devices.devNameOf(cfg, serial);
}
// 设备归属村子(实现统一在 lib/devices.js, 2026-12-23 收敛)
function deviceVillage(serial) { return devices.villageOf(cfg, serial); }

// ---- 萤石推送记录（webhook 收到的 push_log.json，按消息类型分组展示） ----
// push_log 读解析缓存(2026-12-23 P2): 文件 5.6MB, 推送记录页每个请求都整份 parse 太贵。
// 缓存键 = 文件路径 + size + mtimeMs; webhook 写盘是 rename 原子替换, mtime 必变 → 自动失效。
// 返回 arr.slice(): 元素对象共享, 调用方只读不写(buildPushGroups 会把结果塞进新对象)。
let _pushLogCache = null; // { file, size, mtimeMs, value }
function loadPushLog() {
  // 容错: webhook 的 logPush 是「readFileSync → push → writeFileSync 整份覆盖」(**非原子**),
  // 文件现在 4.7MB+, 写入窗口有几十毫秒。这个窗口里 webapp 读到的会是**被截断的 JSON**,
  // 直接 catch 返回 [] → 整个推送记录页瞬间空白(2026-10-08 撞到过一次)。
  // 退而求其次读 .bak(上次成功快照), 宁可少几条也别整页空白。
  const p = path.join(ROOT, "data", "push_log.json");
  const tries = [p, p + ".bak"];
  for (const f of tries) {
    try {
      const st = fs.statSync(f);
      if (_pushLogCache && _pushLogCache.file === f && _pushLogCache.size === st.size && _pushLogCache.mtimeMs === st.mtimeMs) {
        return _pushLogCache.value.slice();
      }
      const arr = JSON.parse(fs.readFileSync(f, "utf8"));
      if (Array.isArray(arr)) {
        _pushLogCache = { file: f, size: st.size, mtimeMs: st.mtimeMs, value: arr };
        return arr.slice();
      }
    } catch (e) { /* 试下一个 */ }
  }
  return [];
}
// captures 抓图按 {村名}_{YYYY}_{MM}_{DD}_{HH}_{mm}_{ss}_{序列号}[_p].jpg 命名(见 lib/capturename.js),
// 推送记录按"同设备 ±2分钟内最近的抓图"关联(与 webhook 复用存图的窗口一致)
function loadCaptureIndex() {
  const idx = {};
  // 两个目录都要扫: 事件图在 captures/, 普通移动侦测的截图在 captures/motion/(见 webhook.js 的分级留存)。
  // 不扫 motion 的话, 推送记录页里占八成以上的移动侦测条目会全部变成"没有关联图"。
  const dirs = [
    { d: path.join(ROOT, "captures"), pre: "/captures/" },
    { d: path.join(ROOT, "captures", "push"), pre: "/captures/push/" },
    { d: path.join(ROOT, "captures", "motion"), pre: "/captures/motion/" }
  ];
  for (const src of dirs) {
    try {
      for (const f of fs.readdirSync(src.d)) {
        if (!/\.jpg$/i.test(f)) continue;
        const meta = capturename.parseCaptureName(f);
        if (!meta) continue; // 缩略图/无法识别的名字: 跳过
        if (!idx[meta.serial]) idx[meta.serial] = [];
        idx[meta.serial].push({ t: meta.t, file: f, pre: src.pre, hd: meta.hd });
      }
    } catch (e) {} // motion/ 还没产生过: 静默跳过
  }
  return idx;
}
function findCapturePic(idx, serial, refMs) {
  const list = idx[serial];
  if (!list || !refMs) return "";
  // 三级优先级: 高清 > 主目录 > 时间最近
  // hd=true: captures/{serial}_{ms}.jpg (ffmpeg 主码流截帧, 3200x1800)
  // hd=false: captures/{serial}_p{ms}.jpg 或 captures/motion/{serial}_p{ms}.jpg (萤石设备端 768x432)
  let best = null;
  for (const x of list) {
    if (Math.abs(x.t - refMs) > 120e3) continue;
    // 计算排序键: (非高清, 非主目录) — 越小越优先
    const key = (x.hd ? 0 : 1) * 2 + (x.pre === "/captures/" ? 0 : 1);
    if (!best || key < best.key || (key === best.key && Math.abs(x.t - refMs) < Math.abs(best.t - refMs))) {
      best = x;
      best.key = key;
    }
  }
  return best ? best.pre + best.file : "";
}
// ---------- 看板"有图才展示"过滤(2026-12-22 东哥要求) ----------
// 背景: 老记录的 events.json 还在, 但图片早被清理脚本删了(tools/cleanup_noperson.js 只留近 15 天,
// 15 天前只保留人形图), 于是推送记录页/有人记录页/实时看板会出现整屏"无图"卡片。
// 这里按**磁盘实际情况**判断, 图不在了就不返回给前端 —— 不动 events.json 数据, 不删历史。
// 为什么按 pic URL 判断而不是按记录里的 file 字段: 前端渲染的就是 pic 这个 URL,
// 它可能指向 captures/push/(永久副本)、captures/motion/(暂存)、captures/mijia/ 或新结构 <序列号>/<日期>/。
const _picExist = new Map(); // picUrl -> { ok, at }
function picExists(pic) {
  const key = String(pic || "");
  if (!key) return false;
  const now = Date.now();
  const hit = _picExist.get(key);
  if (hit && now - hit.at < 300e3) return hit.ok;
  let ok = false;
  let rel = key;
  try {
    if (rel.indexOf("/captures/") === 0) {
      rel = decodeURIComponent(rel.slice("/captures/".length));
      if (rel.indexOf("push/") === 0) ok = fs.existsSync(path.join(ROOT, "captures", "push", rel.slice(5)));
      else if (rel.indexOf("motion/") === 0) ok = fs.existsSync(path.join(ROOT, "captures", "motion", rel.slice(7)));
      else if (rel.indexOf("mijia/") === 0) ok = fs.existsSync(path.join(ROOT, "captures", "mijia", rel.slice(6)));
      else if (rel.indexOf("mijia_hd/") === 0) ok = fs.existsSync(path.join(ROOT, "captures", "mijia_hd", rel.slice(9)));
      else ok = fs.existsSync(capturepaths.resolveEventImage(ROOT, rel));
    } else {
      ok = true; // 外链(萤石云地址等)无法本地判断, 一律视为有图, 免得误杀
    }
  } catch (e) { ok = false; }
  if (_picExist.size > 20000) _picExist.clear(); // 兜底防内存无限涨
  _picExist.set(key, { ok: ok, at: now });
  return ok;
}
// 推送记录页的时间筛选键(与原前端逻辑一致: 按本地日历日, 兼容 "2026-10-06T10:51" 和 "2026/10/6" 两种格式)
function pushDayKey(s) {
  const m = String(s || "").match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  return m ? m[1] + "-" + ("0" + m[2]).slice(-2) + "-" + ("0" + m[3]).slice(-2) : "";
}
function pushDayOffset(off) {
  const d = new Date(); d.setDate(d.getDate() - off);
  return d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
}
// 归一化推送条目的时间展示格式。同一页里时间来自三处, 原生格式各不相同:
//   e.time  = "2026/10/8 09:29:26"  (webhook 收到时刻, toLocaleString zh-CN)
//   alarmTime = "2026-10-08T09:31:29" (v2 推送展平后的本机时间)
//   payload.dateTime = "2026-10-08T09:29:17.000+08:00" (IntelligentTag 真实发生时刻)
// 不统一的话同一天的时间在列表里会呈现三种排版, 也让前端按时间定位条目变得困难。
function normPushTime(s) {
  const raw = String(s == null ? "" : s);
  if (!raw) return "";
  // App 轮询条目的历史遗留: 13 位毫秒数字串(2026-12-20 前的存量记录)
  if (/^\d{13}$/.test(raw)) { const d0 = new Date(Number(raw)); if (!isNaN(d0.getTime())) return d0.getFullYear() + "/" + (d0.getMonth() + 1) + "/" + d0.getDate() + " " + ("0" + d0.getHours()).slice(-2) + ":" + ("0" + d0.getMinutes()).slice(-2) + ":" + ("0" + d0.getSeconds()).slice(-2); }
  // 已经是 "YYYY/M/D HH:mm:ss" 形态就直接截断, 避免时区偏移把时间改掉
  const zh = raw.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (zh) return zh[1] + "/" + Number(zh[2]) + "/" + Number(zh[3]) + " " + zh[4] + ":" + zh[5] + ":" + zh[6];
  const d = new Date(raw);
  if (isNaN(d.getTime())) return raw.slice(0, 19);
  return d.getFullYear() + "/" + (d.getMonth() + 1) + "/" + d.getDate() + " " +
    ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2) + ":" + ("0" + d.getSeconds()).slice(-2);
}
function buildPushGroups(limit, offset, typeFilter, deviceFilter, personFilter, dayFilter) {
  // 展示"移动侦测"(含 VMD/video_motion/10002)、"人形检测"、"宠物侦测"和"车辆检测"四个分类, 其他全过滤
  // limit/offset 用于分页; typeFilter 可选: "all"/"motiondetect"/"human"/"pet"/"vehicle" 服务端类型筛选
  // deviceFilter 可选: "all" / 村名("双溪村"/"木山村") / **设备 serial**(按具体设备筛)
  // personFilter 可选: "all"/"yes"(有人)/"no"(无人)/"none"(无AI结论)
  // dayFilter 可选: "all"/"today"/"yesterday"/"before"/"date:YYYY-MM-DD"(与有人记录页日期选择器一致)
  // person/day 必须在服务端筛: 之前"时间"在浏览器里只筛当前页, 分页却按服务端全量算,
  // 出现"筛选出2条却有39页"的错位(2026-10-07 用户截图实测) —— 四个筛选现在全部进服务端, 总数/页码恒一致
  const VISIBLE = { "motiondetect": "移动侦测", "human": "人形检测", "pet": "宠物侦测", "vehicle": "车辆检测" };
  // 人形状: 萤石上报人形的 4 种格式。但 **IntelligentTag 不能整包算人形** ——
  // 它是"多标签"上报, 标签藏在 payload.intelligentTag.tags 里, 2026-10-08 实测 1889 条构成:
  //   pet 1046(全是双溪村 CP1) / human 833 / abnormal_voice 10。
  // 把 1889 条全塞进人形状 = 宠物报警混进人形状, 白名单就白加了。必须按真实标签分流。
  // PeopleDetectionEvent(400) payload 恒为字符串 "null", 无法再细分, 按人形算(与 webhook.js 一致)。
  // 它们是「没消息类排查三步」第 2 步唯一能证明"设备端到底有没有发"的证据, 之前全部命中
  // else continue 被丢弃 —— 导致 events.json 有记录、push_log.json 有原文, 但推送记录页查不到
  // (09:29 双溪村 CP1 实例)。
  const HUMAN_TYPES = /^(SmartHumanDet|PeopleDetectionEvent|intelligentDetection)$/;
  // IntelligentTag 的真实标签解析: 返回 "human"/"pet"/"voice"/"" (无标签或解析失败)。
  // 判据与 webhook.js:667 的 /human|person|people|人形|^人$/i 保持一致, 否则看板与推送链路口径会分叉。
  function intelligentTagKind(payload) {
    if (!payload) return "";
    let pr = null;
    try { pr = JSON.parse(payload); } catch (e) { return ""; }
    const arr = (pr && pr.intelligentTag && Array.isArray(pr.intelligentTag.tags)) ? pr.intelligentTag.tags : [];
    const types = arr.map(function (t) { return String((t && t.type) || ""); });
    if (types.some(function (t) { return /human|person|people|人形|^人$/i.test(t); })) return "human";
    if (types.some(function (t) { return /pet/i.test(t); })) return "pet";
    if (types.some(function (t) { return /voice/i.test(t); })) return "voice";
    return "";
  }
  // IntelligentTag 是**活动片段型上报**, 不是"每次活动一条"(2026-10-08 实测 733 组同毫秒双报/1466 条):
  // 对一次持续活动, 萤石在活动期间每 ~30 秒就重推一次, payload.intelligentTag 里
  //   startTime 固定不变(活动开始), endTime 不断往后延(活动还在持续)。
  // 例: 同一 basic.dateTime=16:56:06 的两条, endTime 分别是 16:56:41 与 16:59:23。
  // 所以 **basic.dateTime(上报时刻)不是活动标识, startTime 才是** ——
  // 用上报时刻去重会把同一次活动算成多条, 看板成对刷屏且看起来像"重复数据"。
  // 返回 { startMs, endMs, uuid }; 解析不出时 startMs 退回 0(调用方按上报时刻处理, 不做归并)。
  function intelligentTagActivity(payload) {
    const empty = { startMs: 0, endMs: 0, uuid: "" };
    if (!payload) return empty;
    let pr = null;
    try { pr = JSON.parse(payload); } catch (e) { return empty; }
    const info = (pr && pr.intelligentTag) || {};
    const uuid = String((pr && pr.basic && pr.basic.UUID) || "");
    const s = info.startTime ? new Date(String(info.startTime)).getTime() : 0;
    const en = info.endTime ? new Date(String(info.endTime)).getTime() : 0;
    return { startMs: isNaN(s) ? 0 : s, endMs: isNaN(en) ? 0 : en, uuid: uuid };
  }
  // 人形状即使命中, 也要能配上图才展示(与移动侦测共用下面 it.pic 的过滤)——
  // IntelligentTag 故意不带 picUrl(设备本地 fileid 取不到), 无图条目对排查没有价值。
  const logs = loadPushLog(); // 全部日志(按时间正序, 最旧在前)
  const groups = {}, order = [];
  for (const e of logs) {
    let body = e.body || e;
    try { if (typeof body === "string") body = JSON.parse(body); if (body && body.body) body = body.body; } catch (err) {}
    if (!body || typeof body !== "object") continue;
    const rawType = String(body.alarmType || body.type || body.eventType || body.msgType || body.identifier || body.messageType || "unknown");
    // 归类: motiondetect/10002/video_motion 合并到移动侦测; IntelligentTag 按真实标签分流到人形/宠物/丢弃;
  // SmartHumanDet/PeopleDetectionEvent/intelligentDetection → 人形; pet/PetDetection → 宠物侦测; VehicleDet/CarDet/SmartVehicleDet → 车辆检测
    let key = "";
    if (rawType === "VMD" || /^video_motion/i.test(rawType)) continue; // VMD高频噪音已不落盘, 历史遗留记录也不再展示
    if (rawType === "IntelligentTag") {
      // 多标签上报, 必须解 payload 才知道是人还是宠物(见 intelligentTagKind 注释)
      const kind = intelligentTagKind(body.payload);
      if (kind === "human") key = "human";
      else if (kind === "pet") key = "pet";
      else continue; // abnormal_voice 等非人物活动类型
    }
    else if (rawType === "motiondetect" || rawType === "10002" || rawType === "15008") key = "motiondetect"; // 15008 异声并入移动侦测组(文本显示「有异声」)
    else if (rawType === "15003" || /pet/i.test(rawType)) key = "pet"; // App 数字码: 15003 宠物出现
    else if (HUMAN_TYPES.test(rawType)) key = "human";
    // 兜底: 155xx 报警码(15504 人形检测 / 15506 人形侦测 / 15505 区域入侵…)。这两台设备当前
    // 不推 155 码(2026-10-08 实测 18750 条里一条都没有), 但这里仍按下述兜底归类,
    // 说明文档/其它型号设备可能上报 —— 一旦萤石改格式, 别静默丢掉人物活动事件。
    else if (/^155\d\d$/.test(rawType) || /SmartHuman|HumanDet|PeopleDet|intelligentDet/i.test(rawType)) key = "human";
    else if (/pet/i.test(rawType)) key = "pet";
    else if (/vehicle|car/i.test(rawType)) key = "vehicle";
    else continue; // 声音/存储状态/上下线/红外切换/开关心跳... 全部丢弃
    const serial = String(body.devSerial || body.serial || body.deviceId || "?");
    let time = String(body.alarmTime || body.time || "");
    const text = String(body.describe || body.content || body.text || body.title || body.channelName || ""); // title: App轮询消息的标题(有人出现/宠物出现/有异声)
    // IntelligentTag 没有 alarmTime: 真实发生时间只存在于 payload.basic.dateTime(ISO 串)。
    // 必须**优先于 e.time**(webhook 收到时刻)取, 否则展示时间会比 events.json 里的事件晚几秒~几十秒
    // (2026-10-08 实测: payload 是 09:29:17, webhook 09:29:26 才收到), 排查时按时间找不到对应记录。
    if (!time && body.payload && String(body.payload).indexOf("dateTime") >= 0) {
      const m = String(body.payload).match(/"dateTime":"([^"]+)"/);
      if (m) time = m[1];
    }
    if (!time) time = String(e.time || e.ts || "");
    time = normPushTime(time);
    // 用于关联抓图的毫秒时间戳: 优先 body 里的报警时间(ISO/毫秒), 否则退回 webhook 收到时间
    let tsMs = 0;
    const tRaw = body.alarmTime || body.time || time;
    if (tRaw) {
      const n = Number(tRaw);
      if (isFinite(n) && n > 0) tsMs = n < 1e12 ? n * 1000 : n;
      else { const d = new Date(String(tRaw)); if (!isNaN(d.getTime())) tsMs = d.getTime(); }
    }
    if (!tsMs) tsMs = Number(e.ts) || 0;
    if (!groups[key]) { groups[key] = { type: key, name: VISIBLE[key], count: 0, items: [] }; order.push(key); }
    groups[key].count++;
    // act: IntelligentTag 的活动片段标识(startTime/endTime/UUID), 供后面按活动归并;
    // 其他类型为 null。durable 表示这条是否"值得长期留存" —— 宠物组只有带独立 pet_detection
    // 报文(自带截图)的那条才留, IntelligentTag(pet) 同活动的片段一律丢弃(见下方宠物归并)。
    const act = rawType === "IntelligentTag" ? intelligentTagActivity(body.payload) : null;
    groups[key].items.push({
      time: time.slice(0, 19), serial: serial, devName: devName(serial), text: text.slice(0, 120),
      tsMs: tsMs, rawType: rawType, act: act, merged: 1,
      picFile: e.picFile || "", // 推送记录页专用图(captures/push/, 永久保留)
    });
  }
  // ---------- IntelligentTag 活动片段归并 ----------
  // 一次持续活动被萤石每 ~30s 重推一次(startTime 相同、endTime 延伸), 直接展示会成对刷屏。
  // 归并规则: 同设备 + 同 startTime(缺失时退化为同 basic.dateTime) 的多条合成一条,
  // 以**最后一条**(endTime 最晚)为代表, 并记录合并条数与活动时长, 展示成"持续 N 秒"。
  for (const gk of Object.keys(groups)) {
    const g = groups[gk];
    if (!g.items.length) continue;
    const byAct = {}, kept = [];
    for (const it of g.items) {
      const aid = it.act && it.act.startMs ? ("s" + it.act.startMs) : ("d" + it.tsMs);
      const k2 = it.serial + "@" + aid;
      const prev = byAct[k2];
      if (prev) {
        prev.merged++;
        // 保留活动时长更长的那条作为代表(它的 endTime 最晚, 也最接近"活动仍在继续")
        const prevDur = (prev.act && prev.act.endMs ? prev.act.endMs : prev.tsMs) - (prev.act && prev.act.startMs ? prev.act.startMs : prev.tsMs);
        const curDur = (it.act && it.act.endMs ? it.act.endMs : it.tsMs) - (it.act && it.act.startMs ? it.act.startMs : it.tsMs);
        if (curDur > prevDur || it.tsMs > prev.tsMs) {
          prev.merged--; it.merged = prev.merged + 1; byAct[k2] = it;
        }
      } else byAct[k2] = it;
    }
    for (const k2 in byAct) kept.push(byAct[k2]);
    // 只有存在真实重复(merged>1)的组才需要重排, 避免无谓改变原有顺序
    if (kept.length !== g.items.length) {
      g.items = kept;
      // 活动时长(秒)展示: endTime-startTime。endTime 缺失/早于 startTime(设备时钟漂移)时不算时长,
      // 免得显示「持续 0 秒」这种反直觉的数字 —— 前端只在 durSec>0 时才渲染。
      for (const it of g.items) {
        if (it.merged > 1 && it.act && it.act.startMs) {
          const end = (it.act.endMs && it.act.endMs > it.act.startMs) ? it.act.endMs : 0;
          if (end) it.durSec = Math.round((end - it.act.startMs) / 1000);
        }
      }
    }
  }
  // 固定按白名单顺序展示: 人形检测 → 移动侦测 → 宠物侦测 → 车辆检测(人形最重要, 排最前)
  const capIdx = loadCaptureIndex();
    // 宠物组内去重: 同一次宠物活动会被萤石双报 —— IntelligentTag(payload 带 pet 标签, 无截图)
  // 与独立的 PetDetection/pet_detection(带截图)。2026-10-08 实测 ±10s 内重合 93.6%、
  // ±5s 内 80.7%, 直接并列展示会让同一只猫出现两遍。同设备 ±15s 只留一条, 优先留带独立
  // pet_detection 报文的(它才有截图和 AI 结论)。
  // 注: IntelligentTag 内部的**同活动片段**已在上一步按 startTime 归并, 这里只处理
  // "标签报文 vs 独立报文"这一层的重复(两者 startTime 不同, 归并键不同)。
  if (groups.pet && groups.pet.items.length > 1) {
    const hasShot = function (it) { return it.rawType === "PetDetection" || it.rawType === "pet_detection"; };
    const sorted = groups.pet.items.slice().sort(function (a, b) {
      const d = (hasShot(b) ? 1 : 0) - (hasShot(a) ? 1 : 0); // 带截图的优先
      return d !== 0 ? d : a.tsMs - b.tsMs;
    });
    const kept = [];
    for (const it of sorted) {
      const dup = kept.find(function (k) { return k.serial === it.serial && Math.abs(k.tsMs - it.tsMs) <= 15e3; });
      if (dup) {
        dup.merged += it.merged; // 被丢弃的条目数要累加到保留条目上, 否则"合并 N 条"会少算
        if (it.act && it.act.endMs && it.act.endMs > (dup.act && dup.act.endMs ? dup.act.endMs : 0)) dup.act = it.act;
        continue;
      }
      kept.push(it);
    }
    groups.pet.items = kept;
  }
  // AI结论来自 events.json: 优先取"同一张抓图"对应事件的判读, 否则取同设备±90秒同活动事件
  // (90秒与 webhook 的同活动去重窗口一致; 文件精确命中的事件代表分析的就是这张图, 最可信)
  const events = loadEvents();
  const evByFile = {}, evBySerial = {};
  for (const ev of events) {
    if (ev.file) evByFile[ev.file] = ev;
    if (ev.serial) (evBySerial[ev.serial] = evBySerial[ev.serial] || []).push(ev);
  }
  // 每组 items 按时间倒序(tsMs, 不用字符串—— 月/日不补零会让字典序错乱), 补齐 pic/person/ai
  const full = ["human", "motiondetect", "pet", "vehicle"].filter(function(k){ return groups[k]; }).map(function(t){
    const g = groups[t];
    g.items.sort(function (a, b) { return (b.tsMs || 0) - (a.tsMs || 0); });
    // count 必须是**归并后**的条目数(页头"X 条"和分组头"X / Y 条"都靠它), 否则同一活动
    // 合并成一条后会出现"显示 1 条但写着 6 条"的自相矛盾。原始报文数另存 rawCount 供排查。
    g.rawCount = g.count;
    g.count = g.items.length;
    for (const it of g.items) {
      // 图文同源(2026-09-29): 先按"同设备±90秒(有AI结论优先, 同分取时间最近)"定事件,
      // 配图直接用**事件自己的 file** —— AI 分析的就是事件 file 那张图, 展示它才保证结论与画面一致。
      // (事故: 旧逻辑先按"就近抓图"独立选图、再反查事件, 选到的抓图与事件实际分析的图不是同一张,
      //  出现"图里有人、AI结论无人"的错位)
      let ev = null;
      if (evBySerial[it.serial]) {
        let best = null;
        for (const e of evBySerial[it.serial]) {
          if (!e.ts || !it.tsMs || Math.abs(e.ts - it.tsMs) > 90e3) continue;
          const usable = e.ai && e.ai !== "(点击AI分析)" && e.ai !== "(等待分析...)";
          const score = (usable ? 0 : 1e9) + Math.abs(e.ts - it.tsMs); // 有AI结论的优先, 同分取时间最近
          if (!best || score < best.score) best = { e: e, score: score };
        }
        ev = best ? best.e : null;
      }
      const nearbyPic = findCapturePic(capIdx, it.serial, it.tsMs);
      // 时间窗没命中事件时退回按图反查(旧路径兼容: 抓图文件名精确对应某条事件)
      if (!ev && nearbyPic) ev = evByFile[path.basename(nearbyPic)] || null;
      // 配图: 事件有自己的图就用它; 事件无图(抓图/截图全失败)才用就近抓图兜底 ——
      // 兜底场景事件本身没有AI结论(无图不分析), 不存在"结论与画面不符"
      // 推送记录页专用图优先(captures/push/, 永久保留); 否则事件自己的图, 再否则就近抓图
      it.pic = it.picFile ? ("/captures/push/" + encodeURIComponent(it.picFile))
              : (ev && ev.file) ? ("/captures/" + encodeURIComponent(ev.file))
              : nearbyPic;
      it.ai = ev && ev.ai && ev.ai !== "(点击AI分析)" ? String(ev.ai).trim() : "";
      // person 三态(2026-10-08 修): 原来 it.person 只取 ev.person===true 得到的布尔,
      // 于是 personFilter=none(无AI结论) **恒为 0 条** —— 筛选按钮点了永远空白。
      // 根因: events.json 的 person 只有 true/false 两态(实测 1154 true / 3747 false, 无第三态),
      // 「无AI结论」这条记录在 events.json 里是 person=true + ai 是占位文案, 跟"AI判有人"长得一样。
      // 正确的三态判据是 **ai 字段有没有真结论**:
      //   hasAi=false → null (无AI结论: 设备端人形标签直通, 或压根没跑过 AI)
      //   hasAi=true  → ev.person===true ? true : false
      const hasAi = !!(it.ai && it.ai !== "(点击AI分析)" && it.ai !== "(等待分析...)");
      it.hasAi = hasAi;
      it.person = !ev ? null : (hasAi ? (ev.person === true) : null);
      it.pushed = ev ? ev.pushed === true : false;   // 推送状态对齐 events.json 的 pushed 字段
      it.file = ev ? (ev.file || "") : "";          // 关联的抓图文件名, 供前端"未推送"按钮定位
      it.provider = ev ? (ev.provider || "") : "";  // AI分析模型名, 供前端卡片展示
      it.veh = ev ? (ev.veh || 0) : 0;             // 车辆标记
      // ⚠️ **不要 delete it.tsMs**(2026-10-08 修): 下面第 ~473 行构建 flat 时要用它做全局排序键,
      // 先删掉会让 flat 里全是 undefined → 排序退化成 no-op → 实测"全部"视图前 151 页
      // 全被占满人形状、移动侦测永远翻不到(与 :466 注释的设计意图完全相反)。
      // tsMs 是毫秒数字, 外发给前端做数值排序/跨月比较比 time 字符串更可靠。
      delete it.act;                                // 归并用的内部字段, 不外发
    }
    return g;
  });
  // 展平后按**时间全局倒序**(最新在前), 而不是"按组分块 + 组内倒序"。
  // 为什么: 2026-10-08 加了人形状分组后, 它有 1814 条有图条目 / 移动侦测 12672 条,
  // 若按组分块排, "全部"视图的前 19 页全被人形状占满, 移动侦测永远翻不到 ——
  // 而看这个页面的典型场景是"刚才那会儿到底上报了什么", 要的是一条时间线。
  // 各类型仍各自成组渲染(页面按组标题分段), 同一页内组内保持时间倒序。
  // 只保留有关联抓图(pic)的条目: 无截图的移动侦测推送是纯噪音, 不在看板展示
  // 2026-12-22: 再加一道"磁盘上真有这张图"的检查 —— 老记录的文件可能已被清理脚本删掉,
  // 只按 pic 字段存在就展示的话, 页面会出现整屏"无图"卡片。剔除后重算组内条数, 保证组头数字与实际一致。
  for (const gx of full) {
    gx.items = gx.items.filter(function (it) { return it.pic && picExists(it.pic); });
    gx.count = gx.items.length;
  }
  let flat = [];
  for (const g of full) for (const it of g.items) if (it.pic) flat.push({ type: g.type, name: g.name, count: g.count, rawCount: g.rawCount, tsMs: it.tsMs, it: it }); // g.items 已在上一步按"图真在磁盘上"过滤过
  // 排序键必须用 tsMs(毫秒), **不能用 it.time 字符串** ——
  // 时间的月/日不补零("2026/9/30" vs "2026/10/8"), 字典序比较会把 9/30 排到 10/8 后面,
  // 表现为"第 1 页显示 9 月 30 日"而不是最新(2026-10-08 实测)。
  flat.sort(function (a, b) { return (b.tsMs || 0) - (a.tsMs || 0); });
  return finishPushGroups(flat, typeFilter, deviceFilter, personFilter, dayFilter, limit, offset);
}

// 筛选/排序/分页/分组的后半段: 推送记录页(push_log 数据源)与历史回退(events.json 数据源)共用,
// 避免两份逻辑漂移(2026-10-24 抽取自 buildPushGroups)
function finishPushGroups(flat, typeFilter, deviceFilter, personFilter, dayFilter, limit, offset) {
  // 服务端类型筛选(看板点"移动侦测"/"宠物侦测"标签时传 type 参数, 按类型过滤后再分页)
  if (typeFilter && typeFilter !== "all") flat = flat.filter(function(x){ return x.type === typeFilter; });
  // 服务端设备筛选(device 参数, 2026-10-08 支持按**具体设备**筛):
  //   "all"          = 不限
  //   "双溪村"/"木山村" = 按村归并(deviceVillage 从设备名里的村名判断, 新设备只要命名带村名就能自动归对)
  //   其它值(设备 serial) = 只看这一台设备 —— 同村多台设备时必需,
  //     否则同一村里两台机只能"整村一起看", 无法单独查其中一台。
  if (deviceFilter && deviceFilter !== "all") {
    flat = flat.filter(function (x) {
      if (deviceVillage(x.it.serial) === deviceFilter) return true;   // 按村
      return x.it.serial === deviceFilter;                            // 按 serial 指定具体设备
    });
  }
  const grand = flat.length; // 类型+设备筛选后的池子(页面"全量 X 条"展示用)
  // 是否有人筛选(person 三态: true=有人, false=无人, null=无AI结论)
  if (personFilter === "yes") flat = flat.filter(function(x){ return x.it.person === true; });
  else if (personFilter === "no") flat = flat.filter(function(x){ return x.it.person === false; });
  else if (personFilter === "none") flat = flat.filter(function(x){ return x.it.person !== true && x.it.person !== false; });
  // 时间筛选(按条目时间的本地日历日)
  // dayFilter 除 all/today/yesterday/before 外, 还支持 "date:YYYY-MM-DD"(选任意日期, 与有人记录页一致)
  if (dayFilter && dayFilter !== "all") {
    const today = pushDayOffset(0), yesterday = pushDayOffset(1);
    const dateOnly = String(dayFilter).indexOf("date:") === 0 ? pushDayKey(String(dayFilter).slice(5)) : "";
    flat = flat.filter(function(x){
      const k = pushDayKey(x.it.time);
      if (dateOnly) return k === dateOnly;
      if (dayFilter === "today") return k === today;
      if (dayFilter === "yesterday") return k === yesterday;
      if (dayFilter === "before") return !!k && k < yesterday;
      return true;
    });
  }
  const total = flat.length;
  offset = Math.max(0, parseInt(offset, 10) || 0);
  limit = Math.max(1, Math.min(1000, parseInt(limit, 10) || 300));
  const page = flat.slice(offset, offset + limit);
  // 各组"当前筛选下的条数"(2026-12-22 东哥要求: 组头显示"今日 8 条 · 历史 180 条"):
  // 统计范围是**筛选后、分页前**的 flat —— 换页时组头数字不变, 不会出现"翻页数字乱跳"。
  // 历史全量沿用 x.count(该类型归并后的总条数), 两者在建议里分别对应 N 和 M。
  const filteredByType = {};
  for (const x of flat) filteredByType[x.type] = (filteredByType[x.type] || 0) + 1;
  // 按本页首次出现顺序重新聚合 —— flat 已是时间倒序, 所以各组的先后 = 该组最新条目的时间先后,
  // 与全局时间线一致(不再按固定白名单顺序, 否则会出现"时间倒序但组块乱序"的错觉)
  const out = [], byType = {};
  for (const x of page) {
    // rawCount 一并带出: 页头可显示"已合并 N 条原始报文", 排查时能看到归并掉了多少
    if (!byType[x.type]) { byType[x.type] = { type: x.type, name: x.name, count: x.count, rawCount: x.rawCount, filteredCount: filteredByType[x.type] || 0, items: [] }; out.push(byType[x.type]); }
    byType[x.type].items.push(x.it);
  }
  // 人形检测固定排最前(2026-12-22 东哥要求): 其余分组仍按"该组最新条目时间先后", 不打乱原有观感。
  // 只把 human 提到队首, 不用固定白名单全排 —— 否则宠物/移动侦测的相对次序也会被改掉。
  const humanIdx = out.findIndex(function (g) { return g.type === "human"; });
  if (humanIdx > 0) out.unshift(out.splice(humanIdx, 1)[0]);
  return { groups: out, total: total, grand: grand, loaded: page.length };
}

// 历史回退数据源: 所选日期不在 push_log.json 覆盖范围内时(原始报文被 storage.pushLogRetention 裁剪),
// 改用 events.json(长期保存, eventRetention=-1) —— 否则按日期筛选历史会永远查不到
// (2026-10-24 东哥实测: 推送记录页选 2026-10-14 + 双溪村 → 0 条, 但有人记录页明明有 81 条)
function buildPushGroupsFromEvents(limit, offset, typeFilter, deviceFilter, personFilter, dayFilter) {
  // events.json 的 title → 推送记录页的四类口径(与 buildPushGroups 的类型分组保持一致)
  var EVENT_TYPE = {
    "人形检测": "human",
    "本地检测(疑似有人)": "human",
    "告警": "human",
    "本地检测(疑似车辆)": "vehicle",
    "智能侦测": "motiondetect"
  };
  var VISIBLE = { human: "人形检测", motiondetect: "移动侦测", pet: "宠物侦测", vehicle: "车辆检测" };
  var dateOnly = (dayFilter && String(dayFilter).indexOf("date:") === 0) ? pushDayKey(String(dayFilter).slice(5)) : "";
  var flat = [];
  var events = loadEvents();
  var typeAll = {};   // 该类型历史全量(只算磁盘上真有图的), 供组头"历史 N 条"用
  for (var i = 0; i < events.length; i++) {
    var e = events[i];
    var type = EVENT_TYPE[e.title || ""];
    if (!type) continue;                       // 定时存档/定时巡查/实时抓图/Web实时分析 等非推送来源不进推送记录页
    if (e.source === "kanjia") continue;       // 看板主动抓图
    if (!e.file) continue;                        // 与 push_log 数据源一致: 无截图的条目不进推送记录页(纯噪音)
    if (!picExists("/captures/" + encodeURIComponent(e.file))) continue; // 图已被清理(磁盘上没有) → 不展示"无图"卡片(2026-12-22)
    typeAll[type] = (typeAll[type] || 0) + 1;
    var tsMs = Number(e.ts) || 0;
    if (dateOnly && pushDayKey(e.time) !== dateOnly) continue;   // 计数在日期筛选之前做, 所以是全量而非当天
    var hasAi = !!(e.ai && e.ai !== "(点击AI分析)" && e.ai !== "(等待分析...)");
    flat.push({
      type: type, name: VISIBLE[type], count: 0, rawCount: 1, tsMs: tsMs,
      it: {
        time: String(e.time || ""), serial: e.serial || "", devName: e.name || e.serial || "",
        text: "", tsMs: tsMs, rawType: String(e.title || ""), merged: 1,
        pic: e.file ? ("/captures/" + encodeURIComponent(e.file)) : "",
        ai: hasAi ? String(e.ai).trim() : "",
        person: hasAi ? (e.person === true) : null,
        hasAi: hasAi, pushed: e.pushed === true, file: e.file || "",
        provider: e.provider || "", veh: e.veh || 0
      }
    });
  }
  // 每条带上该类型的历史全量(原来写死 count:1 → 组头"历史 1 条"明显是错的)
  for (var k2 = 0; k2 < flat.length; k2++) flat[k2].count = typeAll[flat[k2].type] || flat.length;
  flat.sort(function (a, b) { return (b.tsMs || 0) - (a.tsMs || 0); });
  return finishPushGroups(flat, typeFilter, deviceFilter, personFilter, dayFilter, limit, offset);
}

// push_log.json 是否覆盖某个日期(按条目时间)。用于决定"按日期筛选"时走 push_log 还是回退 events.json
function pushLogHasDate(dateKey) {
  var key = pushDayKey(dateKey);
  if (!key) return false;
  return loadPushLog().some(function (e) {
    var body = e.body || e;
    try { if (typeof body === "string") body = JSON.parse(body); if (body && body.body) body = body.body; } catch (err) {}
    var time = String((body && (body.alarmTime || body.time)) || e.time || "");
    if (!time && body && body.payload && String(body.payload).indexOf("dateTime") >= 0) {
      var m = String(body.payload).match(/"dateTime":"([^"]+)"/);
      if (m) time = m[1];
    }
    return pushDayKey(time) === key;
  });
}

function latestCapture(serial) {
  const dir = path.join(ROOT, "captures");
  let best = null;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.indexOf(serial + "_") !== 0) continue;
      if (!/\.(jpg|jpeg)$/i.test(f)) continue;
      const st = fs.statSync(path.join(dir, f));
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: path.basename(f), mtimeMs: st.mtimeMs };
    }
  } catch (e) {}
  return best;
}

// 米家摄像机无实时流, 展示 captures/mijia/ 下最近一张报警图
function latestMijiaCapture() {
  const root = path.join(ROOT, "captures", "mijia");
  let best = null;
  (function walk(dir) {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(jpg|jpeg)$/i.test(ent.name)) {
        try {
          const st = fs.statSync(full);
          if (!best || st.mtimeMs > best.mtimeMs) {
            best = { file: path.relative(root, full).split(path.sep).join("/"), mtimeMs: st.mtimeMs };
          }
        } catch (e) {}
      }
    }
  })(root);
  return best;
}

const _capInflight = {}; // 同设备并发抓图去重
async function doCapture(serial, forceNew) {
  if (!serial) serial = ((cfg.devices || [])[0] || {}).serial;
  if (!serial) throw new Error("没有可用的设备");
  if (serial === "mijia") {
    const m = latestMijiaCapture();
    if (m) {
      return { file: m.file, time: new Date(m.mtimeMs).toLocaleString("zh-CN", { hour12: false }),
        url: "/captures/mijia/" + m.file, serial: "mijia", name: devName("mijia"), cached: true, mijia: true };
    }
    throw new Error("米家摄像机暂无报警图");
  }
  if (_capInflight[serial]) {
    try { return await _capInflight[serial]; } catch (e) {}
  }
  const p = (async function() {
  if (!forceNew) {
    const latest = latestCapture(serial);
    if (latest && Date.now() - latest.mtimeMs < 600e3) {
      return { file: latest.file, time: new Date(latest.mtimeMs).toLocaleString("zh-CN",{hour12:false}), url: "/captures/" + latest.file, serial: serial, name: devName(serial), cached: true };
    }
  }
  // 高清抓图: 主码流截帧(3200x1800), 失败自动回落原抓图接口(768x432)
  const fname = capturename.captureFileName(serial, Date.now(), deviceVillage(serial), false);
  const file = path.join(capturepaths.captureSubdir(ROOT, serial, Date.now()), fname);
  await hdcapture.captureHD(client, serial, file);
  return { file: path.basename(file), time: new Date().toLocaleString("zh-CN",{hour12:false}), url: "/captures/" + path.basename(file), serial: serial, name: devName(serial), cached: false, hd: true };
  })();
  _capInflight[serial] = p;
  try { return await p; } finally { delete _capInflight[serial]; }
}

async function doAnalyze(serial, modelName, existFile) {
  let cap;
  if (existFile && fs.existsSync(capturepaths.resolveEventImage(ROOT, existFile))) {
    cap = { file: existFile, time: "当前画面", serial: serial, name: devName(serial) };
  } else {
    cap = await doCapture(serial, true);
  }
  const providers = (cfg.ai.providers || []).filter(function(p){ return p.enabled; });
  let selected = providers[0];
  if (modelName) {
    const found = providers.find(function(p){ return p.name === modelName; });
    if (found) selected = found;
  }
  if (!selected) throw new Error("未找到可用模型");
  const singleCfg = Object.assign({}, cfg.ai, { providers: [selected] });
  const r = await analyzeImage(singleCfg, capturepaths.resolveEventImage(ROOT, cap.file));
  if (!r.ok) throw new Error(r.reason);
  const j = judgePerson(r.content);
  if (!j.matched) console.log("[AI] 结论无法解析(依据=" + j.source + "), 已标记: " + r.content.replace(/\s+/g, " ").slice(0, 60));
  // 如果该文件已有记录则更新，否则新增(放在同一个事务里, 避免"读完"到"写入"之间被别的进程插入)
  const nowStr = new Date().toLocaleString("zh-CN",{hour12:false});
  await mutateEvents(function (eventsArr) {
    var existing = eventsArr.find(function(e){ return e.file === cap.file; });
    if (existing) {
      existing.ai = r.content;
      existing.person = j.person;
      existing.abnormal = j.abnormal;
      existing.provider = providerLabel(selected.name);
      existing.time = nowStr;
      return true;
    }
    eventsArr.push({ ts: Date.now(), time: nowStr, serial: serial, name: devName(serial), file: cap.file, title: "Web实时分析", provider: providerLabel(selected.name), ai: r.content, person: j.person, abnormal: j.abnormal, pushed: false });
    return true;
  });
  // matched 一并返回: 前端据此区分"AI判了无人"与"AI输出没读懂", 避免把后者显示成"无人"
  return { file: cap.file, ai: r.content, provider: providerLabel(selected.name), person: j.person, abnormal: j.abnormal, matched: j.matched, time: new Date().toLocaleString("zh-CN",{hour12:false}) };
}

// ---- 萤石报警检测 ----
function loadAlarmState() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, "data", "alarm_state.json"), "utf8")); }
  catch (e) { return { seenAlarms: [], lastQuery: {} }; }
}
function saveAlarmState(s) {
  fs.mkdirSync(path.join(ROOT, "data"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "data", "alarm_state.json"), JSON.stringify(s, null, 2));
}

async function checkDeviceAlarms(serial) {
  const state = loadAlarmState();
  const end = Date.now();
  // 从上次查询时间开始查（首次则回退30分钟），一条不漏也不浪费配额
  const last = (state.lastQuery || {})[serial];
  const start = last || (end - 30 * 60 * 1000);
  const results = [];
  try {
    const al = await client.alarms(serial, start, end, 20);
    if (al.code !== "200") return { ok: false, error: "报警查询失败 code=" + al.code + " " + (al.msg || "") };
    const fresh = (al.data || []).filter(function(a){ return state.seenAlarms.indexOf(a.alarmId) < 0; });
    fresh.reverse();
    // 每次最多处理5条，防止抓图+AI分析耗时过长；剩余下次查询再处理
    const limited = fresh.slice(0, 5);
    for (const a of limited) {
      state.seenAlarms.push(a.alarmId);
      // 报警检查只做抓图+记录，AI分析由用户手动触发（点"AI分析"按钮），避免阻塞
      // 时间用萤石报警时间(a.alarmTime)，不是系统时间
      // 报警自带截图优先(与 webhook refreshTodayEvents 同策略): 零拉流消耗且画面是报警
      // 时刻的场景; 无自带截图或下载失败才现场抓图兜底(2026-09-29 额度审查)
      var alarmTime = a.alarmTime ? new Date(a.alarmTime).toLocaleString("zh-CN",{hour12:false}) : new Date().toLocaleString("zh-CN",{hour12:false});
      var tsMs = new Date(a.alarmTime).getTime();
      if (!isFinite(tsMs)) tsMs = Date.now();
      var picFile = "";
      if (a.alarmPicUrl) {
        picFile = capturename.captureFileName(serial, tsMs, deviceVillage(serial), true);
        try { await client.downloadTo(a.alarmPicUrl, path.join(ROOT, "captures", picFile)); }
        catch (eD) { picFile = ""; }
      }
      const f = picFile ? { file: picFile, time: alarmTime } : await doCapture(serial, true);
      await recordEvent({ ts: a.alarmTime || Date.now(), time: alarmTime, serial: serial, name: devName(serial), file: f.file, title: ALARM_TYPE_NAMES[a.alarmType] || "移动侦测", provider: "", ai: "(点击AI分析)", person: false, abnormal: false, pushed: false });
      results.push({ file: f.file, time: f.time, person: false, abnormal: false, provider: "", ai: "(点击AI分析)" });
    }
    state.seenAlarms = state.seenAlarms.slice(-200);
    if (!state.lastQuery) state.lastQuery = {};
    state.lastQuery[serial] = end;
    saveAlarmState(state);
  } catch (e) { return { ok: false, error: e.message }; }
  return { ok: true, count: results.length, events: results };
}

const _alarmInflight = {}; // 同设备报警检测并发锁
async function checkAllAlarms() {
  const targets = (cfg.devices || []).filter(function(d){ return d.watch; });
  // 多设备并行查询，不再串行等待
  const tasks = targets.map(function(t) {
    if (_alarmInflight[t.serial]) return Promise.resolve({ serial: t.serial, name: t.name, error: "正在检测中" });
    _alarmInflight[t.serial] = true;
    return checkDeviceAlarms(t.serial).then(function(r) {
      delete _alarmInflight[t.serial];
      return r.ok ? { serial: t.serial, name: t.name, count: r.count, events: r.events || [] } : { serial: t.serial, name: t.name, error: r.error };
    }).catch(function(e) {
      delete _alarmInflight[t.serial];
      return { serial: t.serial, name: t.name, error: e.message };
    });
  });
  return Promise.all(tasks);
}

// 萤石报警类型映射
const ALARM_TYPE_NAMES = { 10002: "移动侦测", 15003: "宠物侦测", 15008: "异声侦测", 15010: "有人出现", 10120: "有人出现", 15504: "人形检测", 15505: "区域入侵", 15510: "人形检测", 15520: "人形检测" };
// 查询今日"有人"(人形检测15504等智能人型报警)：下载报警自带截图，不实时抓图、不AI分析
// 仅查指定 serial 一台设备（按 web 端当前选中设备）；已存在的 (serial+ts) 自动跳过不重复入库
async function checkTodayPersonAlarms(serial) {
  const allWatch = (cfg.devices || []).filter(function(d){ return d.watch; });
  const targets = serial
    ? allWatch.filter(function(d){ return d.serial === serial; })
    : allWatch;
  const now = Date.now();
  const startOfToday = new Date(); startOfToday.setHours(0,0,0,0);
  const start = startOfToday.getTime();
  var allEvents = loadEvents();
  var existingKeys = new Set(allEvents.map(function(e){ return e.serial + "@" + e.ts; }));
  var captured = 0;
  var perDevice = {}; // serial -> { name, added, exist }
  for (const t of targets) {
    perDevice[t.serial] = { name: t.name, added: 0, exist: 0 };
    if (_alarmInflight[t.serial]) continue;
    _alarmInflight[t.serial] = true;
    try {
      const al = await client.alarms(t.serial, start, now, 50);
      if (al.code !== "200") { console.log("[今日有人] " + t.name + " 查询失败 code=" + al.code); continue; }
      const list = (al.data || []).slice().reverse(); // 旧→新
      for (const a of list) {
        // 只要人形/人员类报警（15504 等 15xxx 智能检测），普通移动侦测(10002)不要
        var typeName = ALARM_TYPE_NAMES[a.alarmType] || ("报警" + a.alarmType);
        if (String(a.alarmType).indexOf("155") !== 0) continue;
        var ts = a.alarmTime || 0;
        if (existingKeys.has(t.serial + "@" + ts)) { perDevice[t.serial].exist++; continue; }
        // 优先下载报警自带截图（报警那一刻的画面）；失败则现场抓图兜底
        var fname = capturename.captureFileName(t.serial, ts, deviceVillage(t.serial), true);
        var ok = false;
        if (a.alarmPicUrl) {
          try { await client.downloadTo(a.alarmPicUrl, path.join(ROOT, "captures", fname)); ok = true; }
          catch(e) { console.log("[今日有人] 截图下载失败,改抓图: " + e.message); }
        }
        if (!ok) { try { const f2 = await doCapture(t.serial, true); fname = f2.file; ok = true; } catch(e2) {} }
        if (!ok) continue;
        var alarmTime = ts ? new Date(ts).toLocaleString("zh-CN",{hour12:false}) : new Date().toLocaleString("zh-CN",{hour12:false});
        await recordEvent({ ts: ts || Date.now(), time: alarmTime, serial: t.serial, name: devName(t.serial), file: fname, title: typeName, provider: "", ai: "(点击AI分析)", person: true, abnormal: false, pushed: false });
        existingKeys.add(t.serial + "@" + ts);
        perDevice[t.serial].added++;
        captured++;
      }
    } catch(e) { console.log("[今日有人] " + t.name + " 查询失败: " + e.message); }
    finally { delete _alarmInflight[t.serial]; }
  }
  return {
    ok: true,
    count: captured,
    scanned: targets.length,
    devices: targets.map(function(t){ return Object.assign({ serial: t.serial }, perDevice[t.serial]); })
  };
}

let _lastEventCount = -1;
function detectNewEvents() {
  const count = loadEvents().length;
  const result = { hasNew: false, newCount: 0 };
  if (_lastEventCount >= 0 && count > _lastEventCount) { result.hasNew = true; result.newCount = count - _lastEventCount; }
  _lastEventCount = count;
  return result;
}
setInterval(detectNewEvents, 30000);

// ---- HTTP ----
// 2026-12-25 拆成 raw + guard 两层: guard 兜住 raw 抛出的所有同步异常,
// 单个请求出错只回 500, 不再冒泡到 http.Server 把整个进程带走。
function makeRawHandler() {
  return function rawHandler(req, res) {
    let u;
    try { u = new URL(req.url || "/", "http://localhost"); }
    catch (e) {
      console.error("[请求拒绝] 非法 URL: " + String(req.url).slice(0, 200));
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    const p = u.pathname;
    if (tokenGate(req, u, res)) return;
    if (p === "/__who") { sendJson(res, 200, { app: APP_NAME, version: VERSION, pid: process.pid }); return; }
    if (p === "/__shutdown") {
      if (u.searchParams.get("pid") === String(process.pid)) {
        sendJson(res, 200, { ok: true });
        console.log("[关闭] 收到新实例接管请求(来源 " + (req.socket && req.socket.remoteAddress || "?") + ")，正在退出...");
        removePidIfMine();
        setTimeout(function() { process.exit(0); }, 300);
      } else { res.writeHead(403); res.end(""); }
      return;
    }
    if (req.method === "GET" && p === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(PAGE);
      return;
    }
    if (req.method === "GET" && p === "/health") { sendJson(res, 200, { ok: true, app: APP_NAME, version: VERSION, pid: process.pid }); return; }
    if (req.method === "GET" && p === "/api/models") {
      const models = (cfg.ai.providers || []).filter(function(pr){ return pr.enabled; })
        .map(function(pr){ return { name: pr.name, model: pr.model, label: providerLabel(pr.name) + " · " + pr.model }; });
      sendJson(res, 200, { models: models });
      return;
    }
    if (req.method === "GET" && p === "/api/devices") {
      const devs = (cfg.devices || []).filter(function(d){ return !d.hidden; })
        .map(function(d){ return { serial: d.serial, name: d.name, watch: !!d.watch, ptz: !!d.ptz, philips: !!d.philips }; });
      sendJson(res, 200, { devices: devs });
      return;
    }
// ---- 萤石 App 登录态(2026-12-22): 只读查询 + 点击续期 ----
const APP_SESSION_FILE = path.join(ROOT, "data", "app_session.json");
const RENEW_TOOL = path.join(ROOT, "tools", "ys7app_renew.js");
function readAppSessionFile() {
  try { return JSON.parse(fs.readFileSync(APP_SESSION_FILE, "utf8")); } catch (e) { return null; }
}
function sessionStatus() {
  const j = readAppSessionFile();
  if (!j || !j.exp) return { ok: false, leftSec: null, exp: null, source: "", updatedAt: null };
  return { ok: j.exp > Date.now(), leftSec: Math.round((j.exp - Date.now()) / 1000), exp: j.exp, source: j.source || "", updatedAt: j.updatedAt || null };
}
let _renewProc = null; // 续期进行中(全局去重, 连点只跑一次)
function startRenew() {
  if (_renewProc) return _renewProc;
  _renewProc = new Promise(function (resolve) {
    console.log("[续期] 看板点击续期, 执行 tools/ys7app_renew.js --force");
    const child = require("child_process").spawn(process.execPath, [RENEW_TOOL, "--force"], { cwd: ROOT, windowsHide: true });
    let out = "";
    // 与计划任务同一份日志, 事后排查只看一个文件
    const logPath = path.join(ROOT, "data", "logs", "ys7app_renew.log");
    let logStream = null;
    try { fs.mkdirSync(path.dirname(logPath), { recursive: true }); logStream = fs.createWriteStream(logPath, { flags: "a" }); } catch (e) {}
    const closeLog = function () { try { if (logStream) logStream.end(); } catch (e) {} };
    const onData = function (b) { out += String(b); try { if (logStream) logStream.write(String(b)); } catch (e) {} };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(function () { try { child.kill(); } catch (e) {} }, 15 * 60e3); // 续期含模拟器自启+等待, 最多 15 分钟
    child.on("close", function (code) {
      clearTimeout(timer);
      closeLog();
      console.log("[续期] 结束 code=" + code + "\n" + out.split(/\r?\n/).filter(Boolean).slice(-6).join("\n"));
      resolve({ code: code, out: out });
    });
    child.on("error", function (e) { clearTimeout(timer); closeLog(); resolve({ code: -1, out: "启动失败: " + e.message }); });
  }).then(function (r) { _renewProc = null; return r; });
  return _renewProc;
}

// 2026-12-23: 续期只在 session 真正过期后才执行。
// 萤石 App 只在过期后才用 rfSessionId 静默换新 session；未过期时冷启动 App 不会换（iat 不变），
// 提前点续期只会白拉模拟器且必然失败 → 这里未过期直接返回，不打扰。
async function doRenewSession() {
  const before = sessionStatus();
  if (before.leftSec != null && before.leftSec > 0) {
    return Object.assign({ renewed: false, message: "登录态还剩 " + Math.round(before.leftSec / 60) + " 分钟，未过期无需续期（App 只在过期后才换新）" }, sessionStatus());
  }
  // 过期但不在夜间窗口(0:00-6:00): 自动续期会等到窗口内再续（把新过期时间定到 0 点）；手动点则立即续
  const h = new Date().getHours();
  const _ns = Number(process.env.RENEW_NIGHT_START || 21), _ne = Number(process.env.RENEW_NIGHT_END || 23);
  const night = (_ns >= _ne) ? true : (h >= _ns && h < _ne);
  const autoWait = !night && (process.env.RENEW_NIGHT_OFF !== "1");
  const r = await startRenew();
  const after = sessionStatus();
  const tail = String(r.out || "").split(/\r?\n/).filter(Boolean).slice(-3).join(" / ");
  const renewed = after.leftSec != null && after.leftSec > 60;
  return Object.assign({
    renewed: renewed,
    code: r.code,
    message: renewed ? ("已续期，剩余 " + Math.round(after.leftSec / 60) + " 分钟" + (autoWait ? "（本次为手动续期；自动续期会等到 0 点后才执行）" : ""))
           : (r.code === 0 ? "已检查，无需续期" : ("续期失败：" + (tail || ("退出码 " + r.code)))),
    log: String(r.out || "").split(/\r?\n/).filter(Boolean).slice(-6)
  }, sessionStatus());
}

    if (req.method === "GET" && p === "/api/session") { sendJson(res, 200, sessionStatus()); return; }
    if (req.method === "POST" && p === "/api/session/renew") {
      (async function() {
        try { sendJson(res, 200, await doRenewSession()); }
        catch (e) { sendJson(res, 500, { error: e.message }); }
      })();
      return;
    }

    if (req.method === "GET" && p === "/api/stats") {
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const evts = loadEvents().filter(function(e){ return (e.ts || 0) >= todayStart && e.source !== "kanjia"; });
      const personEvts = evts.filter(function(e){ return e.person === true; });
      const aiEvts = evts.filter(function(e){ return e.ai && e.ai !== "(点击AI分析)" && e.ai !== "(等待分析...)"; });
      const deviceCount = (cfg.devices || []).filter(function(d){ return d.watch && !d.hidden; }).length;
      const lastEvt = evts.length ? evts[evts.length - 1] : null;
      sendJson(res, 200, {
        personToday: personEvts.length,
        totalToday: evts.length,
        deviceCount: deviceCount,
        aiAnalyzed: aiEvts.length,
        aiRate: evts.length ? Math.round(aiEvts.length / evts.length * 100) : 0,
        lastTime: lastEvt ? lastEvt.time : ""
      });
      return;
    }
    if (req.method === "GET" && p === "/api/events/changed") { sendJson(res, 200, detectNewEvents()); return; }
    if (req.method === "GET" && p === "/api/push-log") {
      const limit = parseInt(u.searchParams.get("limit") || "300", 10);
      const offset = parseInt(u.searchParams.get("offset") || "0", 10);
      const type = u.searchParams.get("type") || "all";
      const device = u.searchParams.get("device") || "all"; // all/双溪村/木山村
      const person = u.searchParams.get("person") || "all"; // all/yes/no/none
      const day = u.searchParams.get("day") || "all";       // all/today/yesterday/before/date:YYYY-MM-DD
      // 选了具体日期但 push_log.json 没覆盖到(原始报文被 pushLogRetention 裁掉) → 回退 events.json 全量历史
      const useEvents = String(day).indexOf("date:") === 0 && !pushLogHasDate(String(day).slice(5));
      const r = useEvents
        ? buildPushGroupsFromEvents(limit, offset, type, device, person, day)
        : buildPushGroups(limit, offset, type, device, person, day);
      sendJson(res, 200, { total: r.total, grand: r.grand, loaded: r.loaded, hasMore: offset + r.loaded < r.total, groups: r.groups });
      return;
    }
    // 有人记录专用接口: 从 events.json 读取(支持长期历史, 远超过 push_log 的200条限制)
    if (req.method === "GET" && p === "/api/person-events") {
      const day = u.searchParams.get("day") || "all";
      const village = u.searchParams.get("village") || "all"; // all/双溪村/木山村
      const limit = parseInt(u.searchParams.get("limit") || "200", 10);
      const offset = parseInt(u.searchParams.get("offset") || "0", 10);
      // 时间范围(本地时区): all=不限; today=今天; yesterday=昨天; before=前天及更早; date:YYYY-MM-DD=指定日期
      let tsStart = 0, tsEnd = Infinity;
      if (day === "today" || day === "yesterday" || day === "before" || day.indexOf("date:") === 0) {
        const base = new Date();
        if (day === "yesterday") base.setDate(base.getDate() - 1);
        const d0 = new Date(base.getFullYear(), base.getMonth(), base.getDate()); // 目标"今天"00:00
        if (day === "today" || day === "yesterday") {
          tsStart = d0.getTime();
          tsEnd = tsStart + 86400000; // +1天
        } else if (day === "before") {
          tsEnd = d0.getTime(); // 今天00:00之前(即排除今/昨)
        } else {
          // date:YYYY-MM-DD —— 用户选择的任意日期
          const m = day.slice(5).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
          if (m) {
            const p0 = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
            tsStart = p0.getTime();
            tsEnd = tsStart + 86400000;
          }
        }
      }
      let events = loadEvents().filter(function(e){
        if (e.source === "kanjia") return false; // 排除看家主动抓图
        if (e.person !== true) return false;
        if (!e.file || !picExists("/captures/" + encodeURIComponent(e.file))) return false; // 图已被清理的记录不展示(2026-12-22)
        if (village !== "all" && deviceVillage(e.serial) !== village) return false; // 按村筛选
        const t = e.ts || 0;
        if (t < tsStart || t >= tsEnd) return false; // 时间范围筛选
        return true;
      });
      const total = events.length;
      // 分页(limit 上限 500, 数据量大时保证渲染性能)
      const page = events.slice().sort(function (a, b) { return (b.ts || eventTimeKey(b.time)) - (a.ts || eventTimeKey(a.time)); }).slice(offset, offset + limit);
      // 转为与推送记录一致的格式, 复用 renderPersonRecords
      const items = page.map(function(e){
        const d = new Date(e.ts || 0);
        return {
          ts: e.ts || 0, // 带上时间戳, 前端排序/分组用(避免字符串排序错乱)
          time: e.time || d.toLocaleString("zh-CN", { hour12: false }),
          devName: e.name || e.serial || "",
          serial: e.serial || "",
          person: !!e.person,
          ai: e.ai || "",
          pic: e.file ? ("/captures/" + encodeURIComponent(e.file)) : "", // 高清原图(保存即3200x1800主码流截帧), 前端懒加载
          origin: e.file ? ("/captures/" + encodeURIComponent(e.file)) : "", // 灯箱同用原图
          provider: e.provider || "",
          file: e.file || "",
          pushed: !!e.pushed
        };
      });
      sendJson(res, 200, { total: total, loaded: items.length, groups: [{ name: "有人活动", type: "person", count: items.length, items: items }] });
      return;
    }
    if (req.method === "POST" && p === "/api/events/delete") {
      let body = "";
      req.on("data", function(chunk){ body += chunk; });
      req.on("end", async function() {
        try {
          const d = JSON.parse(body);
          // 定位一条记录: 有 file 就按 file 比; **没有 file 的**(萤石人形标签消息不带截图、
          // 兜底抓图又失败时记录里 file 是空串, 看板上显示"无截图")只能按 设备+时间戳 比。
          // 以前这里直接拿空 file 去 indexOf, 会一次删掉所有无图记录 —— 典型的过度删除。
          function sameEvent(e, it) {
            if (it && it.file) return e.file === it.file;
            if (!it || !it.ts) return false; // 既没有 file 也没有 ts: 不匹配任何记录, 绝不误删
            return String(e.serial || "") === String(it.serial || "") && Number(e.ts) === Number(it.ts);
          }
          const items = (Array.isArray(d.items) && d.items.length) ? d.items
            : (Array.isArray(d.files) ? d.files.map(function (f) { return { file: f }; })
              : (d.file ? [{ file: d.file }] : null));
          if (!items) { sendJson(res, 400, { error: "缺少 file / files / items 参数" }); return; }
          const r = await mutateEvents(function (arr) {
            let n = 0;
            for (let i = arr.length - 1; i >= 0; i--) {
              if (items.some(function (it) { return sameEvent(arr[i], it); })) { arr.splice(i, 1); n++; }
            }
            return n > 0;
          });
          sendJson(res, r.ok ? 200 : 500, r.ok ? { ok: true, deleted: items.length } : { error: "写入被占用，请重试" });
        } catch (e) { sendJson(res, 500, { error: e.message }); }
      });
      return;
    }
    if (req.method === "POST" && p === "/api/events/delete-all") {
      (async function () {
        const r = await mutateEvents(function (arr) { arr.length = 0; return true; });
        if (!r.ok) { sendJson(res, 500, { error: "写入被占用，请重试" }); return; }
        saveAlarmState({ seenAlarms: [], lastQuery: {} }); // 同步清空，避免删完后查不到
        _lastEventCount = loadEvents().length;
        sendJson(res, 200, { ok: true });
      })();
      return;
    }
    // 有记录的日期清单(2026-12-22): 给看板自绘日期选择器画"有记录"绿点用
    // kind=push(萤石推送记录) / person(有人记录) / mijia(米家) / philips(秀萍鸡笼)
    // 只回日期键(YYYY-MM-DD), 不含条数 —— 前端只需要"这天有没有记录"
    if (req.method === "GET" && p === "/api/record-dates") {
      const kind = String(u.searchParams.get("kind") || "push");
      const set = {};
      const addTime = function (s) { const k = pushDayKey(s); if (k) set[k] = 1; };
      try {
        // 口径与各页面保持一致(2026-12-22): 只有"图还在磁盘上"的记录才进看板, 所以绿点也按这个口径点,
        // 不能出现"有绿点但点进去一条都没有"的尴尬。
        const evHasPic = function (e) { return !!(e && e.file && picExists("/captures/" + encodeURIComponent(e.file))); };
        if (kind === "push") {
          // 两条口径都算(与页面一致):
          // (a) events 回退源: 按日期回查时 push_log 不覆盖该日, 页面用 buildPushGroupsFromEvents → 这几类有图事件;
          // (b) push_log 源: 该条在 ±90s 内有同设备且图还在的 events(页面的配图就是按这个关联的), 或有永久副本 picFile。
          const EV_TITLES = { "人形检测": 1, "本地检测(疑似有人)": 1, "告警": 1, "本地检测(疑似车辆)": 1, "智能侦测": 1 };
          const bySerial = {};
          for (const e of loadEvents()) {
            if (e.source === "kanjia" || !evHasPic(e)) continue;
            if (EV_TITLES[e.title || ""]) addTime(e.time);
            if (e.serial) (bySerial[e.serial] = bySerial[e.serial] || []).push(Number(e.ts) || 0);
          }
          for (const pe of loadPushLog()) {
            let body = pe.body || pe;
            try { if (typeof body === "string") body = JSON.parse(body); } catch (err) {}
            if (!body || typeof body !== "object") continue;
            if (pe.picFile && picExists("/captures/push/" + encodeURIComponent(pe.picFile))) { addTime(body.alarmTime || body.time || pe.time || ""); continue; }
            const serial = String(body.devSerial || body.serial || body.deviceId || "");
            const rawT = body.alarmTime || body.time || pe.time || "";
            const tms = Number(rawT) > 0 ? (Number(rawT) < 1e12 ? Number(rawT) * 1000 : Number(rawT)) : new Date(String(rawT)).getTime();
            if (!isNaN(tms) && (bySerial[serial] || []).some(function (t) { return Math.abs(t - tms) <= 90e3; })) addTime(rawT);
          }
        } else if (kind === "person") {
          for (const e of loadEvents()) { if (e.person === true && e.source !== "kanjia" && evHasPic(e)) addTime(e.time); }
        } else if (kind === "mijia") {
          let arr = [];
          try { arr = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "mijia_events.json"), "utf8")) || []; } catch (eM) {}
          for (const e of arr) {
            const mf = e.hdFile || e.imgFile;
            if (!mf || !picExists("/captures/mijia/" + encodeURIComponent(mf))) continue;
            if (e.time) addTime(e.time);
            else if (e.createTime) { const d = new Date(e.createTime); addTime(d.getFullYear() + "/" + (d.getMonth() + 1) + "/" + d.getDate()); }
          }
        } else if (kind === "philips") {
          for (const e of loadEvents()) { if (e.source === "philips" && evHasPic(e)) addTime(e.time); }
        }
      } catch (eD) { console.log("[有记录日期] " + kind + " 统计失败: " + eD.message); }
      sendJson(res, 200, { kind: kind, dates: Object.keys(set).sort() });
      return;
    }
    if (req.method === "GET" && p === "/api/events") {
      const person = u.searchParams.get("person") || "all";
      // events.json 物理顺序不可靠(webhook 追加写入, 米家同步时又整体排过序),
      // 这里统一按事件时间降序输出, 保证实时看板最新报警在最前
      let arr = loadEvents().slice().sort(function (a, b) { return eventTimeKey(b.time) - eventTimeKey(a.time); });
      // 只看磁盘上真有图的记录(2026-12-22 东哥要求): 图被清理掉的老记录不再以"无图"卡片出现
      arr = arr.filter(function(e){ return e.file && picExists("/captures/" + encodeURIComponent(e.file)); });
      if (person === "yes") arr = arr.filter(function(e){ return e.person === true; });
      if (person === "no") arr = arr.filter(function(e){ return e.person === false; });
      const limit = parseInt(u.searchParams.get("limit") || "100", 10);
      arr = arr.slice(0, Math.max(1, Math.min(500, limit)));
      sendJson(res, 200, { count: arr.length, events: arr.map(function (e) {
        return Object.assign({}, e, { videoUrl: e.video ? ("/videos/" + e.video) : "" });
      }) });
      return;
    }
    if (req.method === "GET" && p === "/api/mijia-events") {
      let arr = [];
      try { arr = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "mijia_events.json"), "utf8")) || []; } catch (e) {}
      // 文件本身已按 createTime 倒序(新→旧)存储, 直接取前 N 条 = 最新记录
      arr = arr.slice();
      // 图已不存在的记录不展示(2026-12-22 东哥要求: 看板上不要"无图"卡片)
      arr = arr.filter(function(e){ return (e.hdFile || e.imgFile) && picExists("/captures/mijia/" + encodeURIComponent((e.hdFile || e.imgFile))); });
      const limit = parseInt(u.searchParams.get("limit") || "200", 10);
      arr = arr.slice(0, Math.max(1, Math.min(1000, limit)));
      sendJson(res, 200, {
        count: arr.length,
        events: arr.map(function(e) {
          const pic = (e.hdFile || e.imgFile) ? ("/captures/mijia/" + (e.hdFile || e.imgFile)) : "";
          return Object.assign({}, e, { pic: pic, videoUrl: e.videoFile ? ("/videos/" + e.videoFile) : "", videoSize: e.videoSize || 0 });
        })
      });
      return;
    }
    if (req.method === "GET" && p === "/api/philips-events") {
      let arr = [];
      try { arr = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "events.json"), "utf8")) || []; } catch (e) {}
      arr = arr.filter(function(e) { return e.source === "philips"; });
      arr = arr.slice();
      // 图已不存在的记录不展示(同上)
      arr = arr.filter(function(e){ return e.file && picExists("/captures/" + encodeURIComponent(e.file)); });
      const limit = parseInt(u.searchParams.get("limit") || "200", 10);
      arr = arr.slice(0, Math.max(1, Math.min(1000, limit)));
      sendJson(res, 200, {
        count: arr.length,
        events: arr.map(function(e) {
          const pic = e.file ? ("/captures/" + e.file) : "";
          const videoUrl = e.video ? ("/videos/philips/" + e.video) : "";
          return Object.assign({}, e, { pic: pic, videoUrl: videoUrl });
        })
      });
      return;
    }
    if (req.method === "GET" && p === "/api/capture") {
      (async function() {
        try { sendJson(res, 200, Object.assign(await doCapture(u.searchParams.get("serial"), u.searchParams.get("force") === "1"), { session: sessionStatus() })); }
        catch(e) { sendJson(res, 500, { error: e.message }); }
      })();
      return;
    }
    if (req.method === "GET" && p === "/api/analyze") {
      (async function() {
        try { sendJson(res, 200, await doAnalyze(u.searchParams.get("serial"), u.searchParams.get("model"), u.searchParams.get("file"))); }
        catch(e) { sendJson(res, 500, { error: e.message }); }
      })();
      return;
    }
    if (req.method === "GET" && p === "/api/alarms/check") {
      (async function() {
        try {
          const serial = u.searchParams.get("serial");
          sendJson(res, 200, serial ? await checkDeviceAlarms(serial) : await checkAllAlarms());
        } catch(e) { sendJson(res, 500, { error: e.message }); }
      })();
      return;
    }
    if (req.method === "GET" && p === "/api/alarms/check-today") {
      (async function() {
        try {
          // ?serial=xxx 可选：不传/为空 = 全部 watch 设备；传了 = 只查当前选中那一台
          const serial = u.searchParams.get("serial") || "";
          sendJson(res, 200, await checkTodayPersonAlarms(serial));
        } catch(e) { sendJson(res, 500, { error: e.message }); }
      })();
      return;
    }
    // 米家报警视频(9s mp4): HTTP Range 分片, 供看板灯箱 <video> 播放
    if (videoserve.serveMijiaVideo(ROOT, req, res, p)) return;
    if (req.method === "GET" && p.indexOf("/captures/") === 0) {
      let rel;
      try { rel = decodeURIComponent(p.slice("/captures/".length)); }
      catch (e) { res.writeHead(400); res.end(""); return; } // 畸形百分号编码: 拒绝请求, 不能让异常冒泡崩掉整个服务
      // 移动侦测暂存图在 captures/motion/ 子目录(见 webhook.js 的分级留存), 单独放行
      // 推送记录页专用图在 captures/push/ 子目录(2026-10-24 起, 永久保留)
      let dir = path.join(ROOT, "captures");
      if (rel.indexOf("push/") === 0) { dir = path.join(ROOT, "captures", "push"); rel = rel.slice("push/".length); }
      else if (rel.indexOf("motion/") === 0) { dir = path.join(ROOT, "captures", "motion"); rel = rel.slice("motion/".length); }
      else if (rel.indexOf("mijia_hd/") === 0) {
        const sub = rel.slice("mijia_hd/".length);
        if (sub.indexOf("..") >= 0 || !capturename.safeImageName(path.basename(sub))) { res.writeHead(400); res.end(""); return; }
        fs.readFile(path.join(ROOT, "captures", "mijia_hd", sub), function(err3, buf3) {
          if (err3) { res.writeHead(404); res.end(""); return; }
          res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "max-age=600" });
          res.end(buf3);
        });
        return;
      }
      else if (rel.indexOf("mijia/") === 0) {
        // 米家报警图在 captures/mijia/<日期>/ 下(永久保留), 需保留日期子目录
        const sub = rel.slice("mijia/".length);
        if (sub.indexOf("..") >= 0 || !capturename.safeImageName(path.basename(sub))) { res.writeHead(400); res.end(""); return; }
        fs.readFile(path.join(ROOT, "captures", "mijia", sub), function(err2, buf2) {
          if (err2) { res.writeHead(404); res.end(""); return; }
          res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "max-age=600" });
          res.end(buf2);
        });
        return;
      }
      const name = path.basename(rel); // basename 兜底防路径穿越
      if (!capturename.safeImageName(name)) { res.writeHead(400); res.end(""); return; }
      fs.readFile(capturepaths.resolveEventImage(ROOT, name), function(err, buf) {
        if (err) { res.writeHead(404); res.end(""); return; }
        res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "max-age=600" });
        res.end(buf);
      });
      return;
    }
    // 单用户推送: 只推给 config.push.selfOpenid, 不推其他人
    // 调用 pushTestTemplate 构造完整字段(kw3=AI结论/kw4=报警类型/kw5=现场照片/detailUrl=详情链接)
    // 解决单用户推送只传 first/keyword1/keyword2/remark 导致 AI分析/报警类型/现场照片/详情链接全空白的问题
    if (req.method === "POST" && p === "/api/push-single") {
      let body = "";
      req.on("data", function(chunk){ body += chunk; });
      req.on("end", async function() {
        try {
          const d = JSON.parse(body);
          const selfOpenid = cfg.push && cfg.push.selfOpenid;
          if (!selfOpenid) { sendJson(res, 400, { error: "未配置 push.selfOpenid，请在 config.json 中填写你自己的微信 openid" }); return; }
          const file = d.file || "";
          const serial = d.serial || "";
          const ai = d.ai || "";
          const person = d.person;
          // 标题格式统一"监控-事件"(2026-12-03 东哥要求): 设备短名-事件, 如"木山村前门-有人移动"
          const _place = String(d.name || serial || "监控").split("-")[0].trim() || "监控";
          const _ev = d.title || (person === true ? "有人来了" : person === false ? "无人" : "监控");
          const title = _place + "-" + _ev;
          const _tplKey = (String(_place).indexOf("双溪村") === 0 ? "双溪村" : _place) + "-" + _ev;
          const _tplId = ((cfg.wxTest || {}).templates || {})[_tplKey] || (cfg.wxTest || {}).templateId || "";
          const time = d.time || new Date().toLocaleString("zh-CN", { hour12: false });
          const devName = d.name || serial || "";
          // 构造完整字段(与 webhook.js pushTestTemplate 调用保持一致)
          let kw3 = "";
          if (ai) {
            const lines = String(ai).split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
            const head = person === true ? "🟢 有人" : person === false ? "⚪ 无人" : (lines[0] || "结论未识别").slice(0, 8);
            const why = (lines.filter(function (l) { return l.indexOf("依据") >= 0; })[0] || "")
              .replace(/^依据[:：]?\s*/, "").split(/[，。；！？]/)[0].replace(/[，。；！？]$/, "").slice(0, 16);
            kw3 = (head + (why ? "：" + why : "")).slice(0, 30);
          } else {
            kw3 = "⏳ AI未判读，详见看板";
          }
          const kw4 = d.alarmType || (person === true || person === false ? "人形检测" : "移动侦测");
          const kw5 = file ? "✅ 有现场照片" : "❌ 未取到照片";
          // 详情链接(点击卡片跳转)
          const pubBase = String(((cfg.wxTest || {}).publicBase) || "").replace(/\/$/, "");
          let detailUrl = "";
          if (file && pubBase) detailUrl = pubBase + "/detail?file=" + encodeURIComponent(file);
          else if (pubBase) detailUrl = pubBase + "/today" + (serial ? "?serial=" + encodeURIComponent(serial) : "");
          const remark = detailUrl ? (file ? "点击查看现场照片与 AI 分析 👉" : "本次未取到照片，点击查看今日记录 👉") : "本次未取到照片（内网穿透未开启）";
          // 调用 pushTestTemplate 只推给 selfOpenid
          const r = await pushTestTemplate(title, time, title, remark, detailUrl, true, { allowOid: function(oid) { return oid === selfOpenid; }, serial: serial, kw3: kw3, kw4: kw4, kw5: kw5, tplId: _tplId }); // keyword2=监控-事件; tplId=按事件选的后台模板
          if (!r) { sendJson(res, 500, { error: "推送失败" }); return; }
          // 推送成功后更新 pushed 字段
          if (file) {
            const mr = await mutateEvents(function(arr) {
              const ev = arr.find(function(e){ return e.file === file; });
              if (ev && !ev.pushed) { ev.pushed = true; return true; }
              return false;
            });
            if (!mr.ok) console.log("[push-single] 更新 pushed 字段失败: " + (mr.error && mr.error.message));
          }
          sendJson(res, 200, { ok: true, detail: "推送给 " + selfOpenid.slice(0, 6) });
        } catch (e) { sendJson(res, 500, { error: e.message }); }
      });
      return;
    }
    res.writeHead(404);
    res.end("");
  };
}

// guard 层: 兜住 raw handler 的同步异常(路由里 fs / 解码 / JSON 解析等), 回 500 不崩进程
function makeHandler() {
  const rawHandler = makeRawHandler();
  return function guardedHandler(req, res) {
    try {
      rawHandler(req, res);
    } catch (e) {
      const msg = (e && e.stack) ? e.stack : String(e);
      console.error("[请求异常已兜住] " + (req && req.method ? req.method : "?") + " " + String(req && req.url).slice(0, 300) + "\n" + msg);
      try {
        if (res && !res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end('{"error":"服务器内部错误"}');
        } else if (res) { res.end(); }
      } catch (e2) { /* 连接已断, 忽略 */ }
    }
  };
}

let currentServer = null;
let _bindRetry = 0; // 8790 被占时的接管重试次数上限, 防止两个实例互抢时无限重启
function startServer(retry) {
  currentServer = http.createServer(makeHandler());
  currentServer.once("error", function(err) {
    if (err.code === "EADDRINUSE" && retry && _bindRetry < 3) {
      _bindRetry++;
      console.log("[启动] 端口 " + PORT + " 被占用(第 " + _bindRetry + "/3 次)，尝试接管后重试...");
      (async function() {
        try { await shutdownOldInstance(); } catch (e) {}
        setTimeout(function(){ startServer(true); }, 800);
      })();
    } else {
      console.error("[启动失败] " + err.message + "（重试 " + _bindRetry + " 次后放弃）");
      _writeErrLog("[启动失败] " + err.message + "（重试 " + _bindRetry + " 次后放弃）");
      removePidIfMine(); // 启动失败必须清掉 pid, 否则残留死 pid 会让下次启动误判
      process.exit(1);
    }
  });
  currentServer.listen(PORT, function() {
    console.log("=== 报警看板已启动 v" + VERSION + " (PID " + process.pid + ") ===");
    console.log("地址: http://localhost:" + PORT + "/");
    console.log("功能: 实时抓图 / AI分析 / 查报警 / 模型切换 / 历史报警(可删除)");
  });
}

// 注意: 这里必须带 .catch —— 否则 cleanupStaleInstance 里任何异常都会让 promise 拒绝,
// startServer 永远不执行, 进程活着却不监听 8790(比崩溃更难查)。
cleanupStaleInstance().then(function() { startServer(true); }).catch(function(e) {
  console.error("[启动] cleanupStaleInstance 异常, 仍尝试启动: " + (e && e.message ? e.message : e));
  startServer(true);
});

// 启动时自动抓一轮所有在线设备的画面
setTimeout(async function() {
  const targets = (cfg.devices || []).filter(function(d){ return d.watch; });
  for (const t of targets) {
    try {
      const latest = latestCapture(t.serial);
      if (latest && Date.now() - latest.mtimeMs < 600e3) {
        console.log("[启动抓图] " + t.name + " 已有缓存，跳过");
        continue;
      }
      await doCapture(t.serial, true);
      console.log("[启动抓图] " + t.name + " OK");
    } catch(e) {
      console.log("[启动抓图] " + t.name + " 失败: " + e.message);
    }
  }
}, 1500);

function gracefulExit() {
  console.log("\n正在关闭...");
  removePidIfMine();
  try { if (currentServer) currentServer.close(); } catch (e) {}
  setTimeout(function() { process.exit(0); }, 800);
}

process.on("SIGINT", gracefulExit);
process.on("SIGTERM", gracefulExit);
process.on("exit", function() { removePidIfMine(); }); // 任何退出路径都清 pid(含 uncaught 兜底后的正常退出)
