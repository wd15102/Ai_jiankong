// philips_monitor.js — 飞利浦 IoT 摄像头报警轮询服务
//
// 飞利浦 App 无开放 Webhook推送, 报警事件需主动轮询:
//   POST https://push.philipsiot.com/v3/icp/tag/getMsgWithTags
//
// 流程: 轮询今日报警 → 新事件下载图片 → 设备端人形检测直接采信 → 写入events.json → 推送微信(仅东哥)
// 用法: node philips_monitor.js [轮询秒数，默认60]
const fs = require("fs");
const path = require("path");
const philips = require("./lib/philips");
const store = require("./lib/store");
const capturename = require("./lib/capturename");
const capturepaths = require("./lib/capturepaths");
const push = require("./lib/push");

const ROOT = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
// 公网详情链接需要带 token(与 webhook.js 同一套鉴权)
const _pg = require("./lib/publicgate").createPublicGate(cfg, function () { return true; });
const tokUrl = _pg.tokUrl;
const POLL_SEC = Number(process.argv[2]) || 60;

// 飞利浦设备配置
const P = cfg.philips;
if (!P || !P.tk) { console.error("config.json 缺少 philips 配置块（tk/did/userId）"); process.exit(1); }
if (!P.did) { console.error("config.json 缺少 philips.did（设备ID）"); process.exit(1); }
if (!P.userId) { console.error("config.json 缺少 philips.userId（用户ID，base64加密）"); process.exit(1); }

const DEVICE_NAME = P.deviceName || "飞利浦监控";
const DEVICE_SERIAL = "philips"; // 用固定标识, did 用于 API 调用

// 已处理事件ID集合（防止重复处理）
let processedIds = new Set();
try {
  const state = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "philips_state.json"), "utf8"));
  processedIds = new Set(state.processedIds || []);
  // 清理过期ID（保留最近200条）
  if (processedIds.size > 200) {
    const arr = Array.from(processedIds);
    processedIds = new Set(arr.slice(-200));
  }
} catch (e) {}

function saveState() {
  fs.mkdirSync(path.join(ROOT, "data"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "data", "philips_state.json"),
    JSON.stringify({ processedIds: Array.from(processedIds) }, null, 2));
}

function ts() { return new Date().toLocaleTimeString("zh-CN", { hour12: false }); }

function deviceVillage() {
  // 飞利浦设备暂不分组（后续可按名称前缀扩展）
  return "";
}

// 下载报警图片到 captures 目录
async function downloadAlarmImage(imgUrl, serial) {
  if (!imgUrl) return "";
  const now = Date.now();
  const fname = capturename.captureFileName(serial, now, deviceVillage(), false);
  const file = path.join(capturepaths.captureSubdir(ROOT, serial, now), fname);
  try {
    const bytes = await philips.downloadImage(imgUrl, file);
    console.log("  图片已保存: " + fname + " (" + (bytes / 1024).toFixed(1) + " KB)");
    return fname;
  } catch (e) {
    console.log("  图片下载失败: " + e.message);
    return "";
  }
}

// SD卡视频走P2P SDK直连摄像头(无HTTP API), 开通云存储后 videoUrl 有值即可下载
const { execFile } = require("child_process");
const ADB = "adb";
const DEVICE = "127.0.0.1:7555";
const APP_PKG = "com.tphp.philips.iot";

async function downloadAlarmVideo(videoUrl, serial) {
  if (!videoUrl) return "";
  try {
    const now = Date.now();
    const dateStr = new Date(now).getFullYear() + "-" +
      String(new Date(now).getMonth() + 1).padStart(2, "0") + "-" +
      String(new Date(now).getDate()).padStart(2, "0");
    const fname = "philips_" + dateStr + "_" + now + ".mp4";
    const file = path.join(capturepaths.captureSubdir(ROOT, serial, now), fname);
    const bytes = await philips.downloadImage(videoUrl, file);
    console.log("  视频已保存: " + fname + " (" + (bytes / 1024 / 1024).toFixed(1) + " MB)");
    return "philips/" + dateStr + "/" + fname;
  } catch (e) {
    console.log("  视频下载失败: " + e.message);
    return "";
  }
}


// 飞利浦设备端已自带人形检测(etype=7/tagNames含人形), 无需AI复核
// person 直接采信设备端标签, 与萤石设备端人形标签直通逻辑一致
function isDeviceHuman(alarm) {
  const tagNames = alarm.tagNames || [];
  return tagNames.indexOf("人形") >= 0 || alarm.etype === 7;
}

// 推送微信 — 只推东哥
async function pushAlarm(ev) {
  if (!cfg.wxTest || !cfg.wxTest.enabled) return;
  try {
    // 2026-12-09 修: 标题必须带报警类型(人形检测→"有人来了"), 与萤石「地点-事件」格式一致
    const typeLabel = ev.person ? "有人来了" : (ev.title === "移动侦测" ? "画面变动" : String(ev.title || "报警"));
    const title = DEVICE_NAME + "-" + typeLabel;
    const body = ev.person ? "检测到有人活动" : "画面有变化";
    // 只推东哥
    const selfOpenid = cfg.push && cfg.push.selfOpenid;
    if (!selfOpenid) { console.log("  推送跳过: 未配置 selfOpenid"); return; }
    // 2026-12-08 修: 模板消息 url 绝不能为空 —— 微信返回 errcode=0 但点击无反应。
    // 指向本事件详情页 /detail?file=..., 本地图下载失败时回落云端原图直链
    const pubBase = String((cfg.wxTest || {}).publicBase || "").replace(/\/+$/, "");
    let detailUrl = "";
    if (ev.file && pubBase) detailUrl = tokUrl(pubBase + "/detail?file=" + encodeURIComponent(ev.file));
    else if (ev.ezvizPic) detailUrl = ev.ezvizPic;
    const result = await push.pushTestTemplate(
      title,                          // first: 鸡笼-有人来了(带报警类型)
      new Date(ev.ts).toLocaleString("zh-CN", { hour12: false }), // timeStr
      DEVICE_NAME,                     // deviceStr
      (ev.person ? "有人活动" : "画面变动") + (detailUrl ? "\n点击查看现场照片 👉" : ""), // remark
      detailUrl,                       // detailUrl: 事件详情页(点击跳转, 不再为空)
      false,                           // force
      { imageFile: ev.file ? capturepaths.resolveEventImage(ROOT, ev.file) : "",
        allowOid: function(oid) { return oid === selfOpenid; } }
    );
    if (result > 0) {
      console.log("  推送成功(东哥)");
      // 回写 pushed 标记
      store.updateEvents(ROOT, function (arr) {
        var hit = arr.filter(function (e) { return e.source === "philips" && e.serial === DEVICE_SERIAL && Math.abs((e.ts || 0) - (ev.ts || 0)) < 90e3; });
        if (hit.length) { hit[hit.length - 1].pushed = true; return true; }
        return false;
      }, { cap: store.eventCap(cfg) });
    } else {
      console.log("  推送失败(东哥)");
    }
  } catch (e) {
    console.log("  推送异常: " + e.message);
  }
}

// 处理单条报警
async function processAlarm(alarm) {
  const alarmId = alarm.id;
  if (processedIds.has(alarmId)) return;

  const etype = alarm.etype;
  const tagNames = alarm.tagNames || [];
  const isHuman = tagNames.indexOf("人形") >= 0 || etype === 7;
  const isMotion = tagNames.indexOf("移动") >= 0 || etype === 4;

  console.log("\n[" + ts() + "] 新报警: " + alarm.dname + " " + (alarm.tags || "") +
    " 时间=" + new Date(Number(alarm.msgTime)).toLocaleTimeString("zh-CN", { hour12: false }));

  // 下载图片
  const fname = await downloadAlarmImage(alarm.imgPath, DEVICE_SERIAL);

  // 录制SD卡视频(异步, 不阻塞轮询) — 仅人形检测才录制
  var videoRel = "";
  if (isHuman && alarm.videoUrl) {
    downloadAlarmVideo(alarm.videoUrl, DEVICE_SERIAL).then(function(vr) {
      videoRel = vr;
      if (vr) {
        // 回写 video 字段到 events.json
        store.updateEvents(ROOT, function (arr) {
          var hit = arr.filter(function (e) { return e.source === "philips" && e.serial === DEVICE_SERIAL && Math.abs((e.ts || 0) - (Number(alarm.msgTime) || 0)) < 90e3; });
          if (hit.length) { hit[hit.length - 1].video = vr; return true; }
          return false;
        }, { cap: store.eventCap(cfg) });
        console.log("  视频已回写 events.json");
      }
    }).catch(function(e) { console.log("  视频录制异常: " + e.message); });
  }

  // 设备端人形检测直接采信, 不跑AI
  const person = isHuman;

  // 写入 events.json
  const now = Date.now();
  const newRec = {
    ts: Number(alarm.msgTime) || now,
    time: new Date(Number(alarm.msgTime) || now).toLocaleString("zh-CN", { hour12: false }),
    serial: DEVICE_SERIAL,
    name: DEVICE_NAME,
    file: fname,
    title: isHuman ? "人形检测" : (isMotion ? "移动侦测" : (alarm.tags || "报警")),
    provider: "设备端",
    ai: "",
    person: person,
    abnormal: false,
    pushed: false,
    ezvizPic: alarm.imgPath || "",
    veh: 0,
    video: videoRel,
    source: "philips"
  };

  try {
    const commit = await store.updateEvents(ROOT, function (arr) {
      // 去重：同设备±90秒内已有记录则跳过
      var dup = arr.filter(function (e) {
        return e.source !== "kanjia" && e.serial === DEVICE_SERIAL &&
          Math.abs((e.ts || 0) - newRec.ts) < 90e3;
      });
      if (dup.length) return false;
      arr.push(newRec);
      return true;
    }, { cap: store.eventCap(cfg) });

    if (commit.ok && commit.written) {
      console.log("  已记录到 events.json");
      // 推送微信 — 仅人形检测才推送
      if (person) {
        await pushAlarm(newRec);
      }
      processedIds.add(alarmId);
      saveState();
    } else {
      console.log("  重复事件，跳过");
      processedIds.add(alarmId);
      saveState();
    }
  } catch (e) {
    console.log("  写入 events.json 失败: " + e.message);
  }
}

// 轮询主循环
async function pollOnce() {
  try {
    const data = await philips.getTodayAlarms(P.tk, P.userId, P.did);
    const alarms = data.data || [];
    console.log("[" + ts() + "] 轮询到 " + alarms.length + " 条今日报警");

    for (const alarm of alarms) {
      await processAlarm(alarm);
    }
  } catch (e) {
    console.log("[" + ts() + "] 轮询失败: " + e.message);
  }
}

async function main() {
  console.log("=== 飞利浦 IoT 监控轮询服务 ===");
  console.log("设备: " + DEVICE_NAME + " (did=" + DEVICE_SERIAL + ")");
  console.log("轮询间隔: " + POLL_SEC + " 秒");
  console.log("人形检测: 设备端直采(不跑AI)");
  console.log("");

  // 首次立即执行
  await pollOnce();

  // 定时轮询
  setInterval(pollOnce, POLL_SEC * 1000);
  console.log("\n服务运行中... 按 Ctrl+C 停止");
}

main().catch(function (e) {
  console.error("启动失败: " + e.message);
  process.exit(1);
});
