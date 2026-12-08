// lib/capturepaths.js — captures 路径统一解析与生成
//
// 目录规范(2026-11-19 起): 每台设备的图片/视频按日期归档, 永久保存:
//   captures/<serial>/<YYYY-MM-DD>/<报警截图|高清截帧|视频>.jpg|mp4
// 历史兼容(改路径不裂图, 读取一律走本模块多级回退):
//   - 2026-11-19 之前的事件图平铺在 captures/ 根目录
//   - 缩略图集中在 captures/thumb_<md5>.jpg(与原图文件名 hash 关联, 不随目录变化)
//   - 推送记录图 captures/push/、移动侦测垫图 captures/motion/(短期缓存)
//   - 米家: captures/mijia/<日期>/ 与 captures/mijia/videos/<日期>/
//   - 萤石视频早期曾存 captures/ezviz/videos/<日期>/
"use strict";

const fs = require("fs");
const path = require("path");

let _cn = null;
function cn() { if (!_cn) _cn = require("./capturename"); return _cn; }

function pad2(n) { return (n < 10 ? "0" : "") + n; }

// 日期目录名: YYYY-MM-DD
function dateDir(ms) {
  const d = new Date(ms || Date.now());
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
}

// 新写入目录: captures/<serial>/<YYYY-MM-DD>/ (自动创建), 返回绝对路径
function captureSubdir(root, serial, tsMs) {
  const dir = path.join(root, "captures", String(serial || "unknown"), dateDir(tsMs));
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  return dir;
}

// 事件图片解析: events.file → 磁盘上真实存在的绝对路径。
// 顺序: 带子路径直取 → 新结构 <serial>/<日期>/ → 老位置 captures/ 根 → push/ → motion/。
// 全部不存在时返回老位置路径(让 HTTP 层正常 404)。
function resolveEventImage(root, file) {
  const cap = path.join(root, "captures");
  const f = String(file || "");
  if (!f) return path.join(cap, "__missing__.jpg");
  if (/[\/]/.test(f)) return path.join(cap, f); // 米家等自带子路径: 直接相对 captures 解析
  const m = cn().parseCaptureName(f);
  if (m && m.serial) {
    const newP = path.join(cap, m.serial, dateDir(m.t), f);
    try { if (fs.statSync(newP).isFile()) return newP; } catch (e) {}
  }
  const oldP = path.join(cap, f);
  try { if (fs.statSync(oldP).isFile()) return oldP; } catch (e) {}
  const pushP = path.join(cap, "push", f);
  try { if (fs.statSync(pushP).isFile()) return pushP; } catch (e) {}
  const motionP = path.join(cap, "motion", f);
  try { if (fs.statSync(motionP).isFile()) return motionP; } catch (e) {}
  return oldP;
}

// 视频解析: events.video → 磁盘上真实存在的绝对路径。
// 兼容三种相对格式:
//   "<serial>/<日期>/<f>.mp4"   新结构(萤石, 2026-11-19 起)
//   "<日期>/<f>.mp4"            米家(经 mijia/videos/) 与萤石早期(经 ezviz/videos/)
// 均不存在时返回第一个候选(让 HTTP 层正常 404)。
function resolveVideoAbs(root, videoRel) {
  const cap = path.join(root, "captures");
  const rel = String(videoRel || "").replace(/\\/g, "/");
  const parts = rel.split("/").filter(Boolean);
  let cands = [];
  if (parts.length === 3) {
    cands.push(path.join(cap, parts[0], parts[1], parts[2]));
  } else if (parts.length === 2) {
    cands.push(path.join(cap, "ezviz", "videos", parts[0], parts[1]));
    cands.push(path.join(cap, "mijia", "videos", parts[0], parts[1]));
  } else {
    cands.push(path.join(cap, rel));
  }
  for (const c of cands) {
    try { if (fs.statSync(c).isFile()) return c; } catch (e) {}
  }
  return cands[0];
}

module.exports = { captureSubdir, resolveEventImage, resolveVideoAbs, dateDir };
