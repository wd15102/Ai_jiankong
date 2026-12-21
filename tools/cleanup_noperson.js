// 清理无人物活动的历史记录 v2（2026-12-20 东哥要求：只保留有人的图和记录）
// 规则:
//   近 15 天 → 全部保留(含 App 消息的非人形记录)
//   15 天前 → 只保留「有人出现」人形事件的图(含同秒连拍), 其余图和 events 条目全清
//   每次运行只清最早的 15 个有文件的天, 滚动式
// 用法: node tools/cleanup_noperson.js [dry]
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const capturename = require("../lib/capturename");
const store = require("../lib/store");
const ROOT = path.join(__dirname, "..");
const CAP = path.join(ROOT, "captures");
const DRY = process.argv[2] === "dry";
const DAYS_PER_RUN = 15;
const RECENT_KEEP_MS = 15 * 86400e3;

const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8")); } catch (e) { return {}; } })();
const events = store.readEvents(ROOT);

// 人形(person=true)事件的 (serial, ts) 集合 —— 同秒连拍(±2s)视为同一组
const recentCut = Date.now() - RECENT_KEEP_MS;
const personShots = [];
for (const e of events) {
  if (e.person === true && e.ts && e.serial) personShots.push({ serial: e.serial, ts: e.ts });
}
function isKeep(serial, tsMs) {
  if (tsMs > recentCut) return true;              // 近 15 天全保
  for (const s of personShots) {
    if (s.serial === serial && Math.abs(s.ts - tsMs) <= 2000) return true;  // 人形图+同秒连拍
  }
  return false;
}

function thumbOf(name) {
  const h = crypto.createHash("md5").update(path.basename(name) + "_w600").digest("hex").slice(0, 12);
  return path.join(CAP, "thumb_" + h + ".jpg");
}

const dirs = ["BG6569629", "BK2385850", "push"].map(d => path.join(CAP, d));
const pending = [];
let kept = 0, keptSize = 0, unparsed = 0;
for (const dir of dirs) {
  let files = [];
  try { files = fs.readdirSync(dir, { recursive: true }); } catch (e) { continue; }
  for (const rel of files) {
    if (!/\.jpg$/i.test(rel)) continue;
    const f = path.basename(rel);
    const meta = capturename.parseCaptureName(f);
    if (!meta) { unparsed++; continue; }
    const full = path.join(dir, rel);
    let size = 0; try { size = fs.statSync(full).size; } catch (e) { continue; }
    if (isKeep(meta.serial, meta.t)) { kept++; keptSize += size; continue; }
    pending.push({ file: full, name: f, serial: meta.serial, tsMs: meta.t, size: size });
  }
}

// 只清「早于近15天界线」的, 按天分组取最早 15 个天
const byDay = {};
for (const p of pending) {
  if (p.tsMs > recentCut) continue;   // 近期的不在清理范围(理论上 isKeep 已滤)
  const d = new Date(p.tsMs);
  const key = d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
  (byDay[key] = byDay[key] || []).push(p);
}
const dayKeys = Object.keys(byDay).sort(function (a, b) {
  const pa = a.split("-").map(Number), pb = b.split("-").map(Number);
  return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
});
const cut = dayKeys.slice(0, DAYS_PER_RUN);
let delFiles = [], delSize = 0;
for (const k of cut) for (const p of byDay[k]) { delFiles.push(p); delSize += p.size; }

console.log("== 保留 ==", kept, "个文件,", (keptSize / 1048576).toFixed(1), "MB");
console.log("== 可清理(15天前且无人物) ==", pending.length, "个文件,", (pending.reduce((s, p) => s + p.size, 0) / 1048576).toFixed(1), "MB");
console.log("== 本轮清理 ==", "最早 " + cut.length + " 天(" + (cut[0] || "-") + " ~ " + (cut[cut.length - 1] || "-") + "):", delFiles.length, "个文件,", (delSize / 1048576).toFixed(1), "MB");
console.log("   后续天数留给下次:", dayKeys.slice(DAYS_PER_RUN).length, "天");
console.log("   无法解析命名(跳过):", unparsed);
console.log("== 本轮各天 ==");
for (const k of cut) console.log("  " + k + ": " + byDay[k].length + " 个, " + (byDay[k].reduce((s, p) => s + p.size, 0) / 1048576).toFixed(1) + " MB");

if (!DRY) {
  let n = 0, bytes = 0, thumbs = 0;
  for (const p of delFiles) {
    try { fs.unlinkSync(p.file); n++; bytes += p.size; } catch (e) {}
    try { fs.unlinkSync(thumbOf(p.name)); thumbs++; } catch (e) {}
  }
  console.log("== 已删除 ==", n, "个文件, 释放", (bytes / 1048576).toFixed(1), "MB, 缩略图", thumbs);
  // events 清理: 15 天前且非人形(或无 ts)的条目删; 近 15 天全留
  const delNames = new Set(delFiles.map(p => p.name));
  const r = store.updateEvents(ROOT, function (arr) {
    const kept2 = arr.filter(function (e) {
      if (e.ts && e.ts > recentCut) return true;              // 近 15 天全留
      if (e.person === true) return true;                     // 人形记录全留
      return false;                                            // 其余(15天前非人形)删
    });
    return kept2.length !== arr.length ? kept2 : false;
  }, { cap: store.eventCap(cfg) });
  console.log("events 清理:", r && r.written ? "完成" : "无改动");
}
