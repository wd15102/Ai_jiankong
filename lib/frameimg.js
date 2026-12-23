// lib/frameimg.js — 本地帧差检测的公共图像层（人形检测 / 车辆检测共用）
//
// 2026-12-23 从 lib/motiondetect.js 与 lib/vehicledetect.js 抽出来: 这两个模块原本各抄了一份
// 灰度加载/模糊/连通域/背景参考图读写, 只差一点 —— 连通域的质心口径不同:
//   · 人形检测要**像素坐标**质心(拿它和上次命中位置比距离, 判"同一位置的静态伪影")
//   · 车辆检测要**0~1 比例**质心(判"blob 是否落在画面下 2/3 的路面")
// 所以 componentsLabeled 多了一个 norm 参数, 默认像素口径(与历史行为完全一致)。
"use strict";

const fs = require("fs");
const path = require("path");
const { Jimp } = require("jimp");

// 分析分辨率(16:9 降采样): 足够刻画人形/车辆轮廓, 单张处理几十毫秒
const W = 320, H = 180;
const PX = W * H;

const NORM_PX = "px";        // 质心/尺寸用像素坐标
const NORM_RATIO = "ratio";  // 质心用 0~1 画面比例(车辆检测用)

// JPEG -> W×H 灰度数组(Float32)
async function loadGray(file) {
  const img = await Jimp.read(file);
  img.resize({ w: W, h: H }); // jimp v1: resize 需对象参数(新版已不支持 resize(w,h) 位置参数)
  const d = img.bitmap.data;
  const g = new Float32Array(PX);
  for (let i = 0, p = 0; i < PX; i++, p += 4) g[i] = (d[p] + d[p + 1] + d[p + 2]) / 3;
  return g;
}

// 3x3 盒式模糊(水平+垂直两遍), 抑制 JPEG 噪声与传感器噪点
function blur3(g) {
  const tmp = new Float32Array(PX);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      let s = 0, n = 0;
      for (let k = -1; k <= 1; k++) { const xx = x + k; if (xx >= 0 && xx < W) { s += g[row + xx]; n++; } }
      tmp[row + x] = s / n;
    }
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      let s = 0, n = 0;
      for (let k = -1; k <= 1; k++) { const yy = y + k; if (yy >= 0 && yy < H) { s += tmp[yy * W + x]; n++; } }
      g[y * W + x] = s / n;
    }
  }
}

// 带标号的连通域(4 邻域洪水填充): label 图输出每个像素的 blob 序号(>=1), 返回 blob 列表(顺序与标号一致)
// minArea: 小于该面积的连通域丢弃(滤噪点)
// norm: NORM_RATIO 时质心/尺寸归一化到 0~1, 否则用像素坐标(默认, 与老实现一致)
function componentsLabeled(mask, label, minArea, norm) {
  const stack = new Int32Array(PX);
  const blobs = [];
  const ratioNorm = norm === NORM_RATIO;
  let cur = 0;
  for (let i = 0; i < PX; i++) {
    if (!mask[i] || label[i]) continue;
    cur++;
    let sp = 0; stack[sp++] = i; label[i] = cur;
    let area = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % W, y = (p - x) / W;
      area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < W - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && mask[p - W] && !label[p - W]) { label[p - W] = cur; stack[sp++] = p - W; }
      if (y < H - 1 && mask[p + W] && !label[p + W]) { label[p + W] = cur; stack[sp++] = p + W; }
    }
    if (area >= minArea) {
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      const b = { area: area, bw: bw, bh: bh, aspect: bh / bw, fill: area / (bw * bh), lb: cur };
      if (ratioNorm) { b.cx = (x0 + x1) / 2 / W; b.cy = (y0 + y1) / 2 / H; }
      else { b.cx = (x0 + x1) / 2; b.cy = (y0 + y1) / 2; }
      blobs.push(b);
    }
  }
  return blobs;
}

function refDir(root) { return path.join(root, "data", "refs"); }
function refPath(root, serial) { return path.join(refDir(root), serial + ".gray"); }

// 用一张图重写背景参考(灰度降采样, 二进制存储)
async function refreshRefFrom(root, serial, file) {
  const g = await loadGray(file);
  fs.mkdirSync(refDir(root), { recursive: true });
  fs.writeFileSync(refPath(root, serial), Buffer.from(g.buffer, g.byteOffset, g.length * 4));
}

// 读背景参考; 文件缺失/长度不对 -> null
function loadRef(root, serial) {
  try {
    const buf = fs.readFileSync(refPath(root, serial));
    if (buf.length !== PX * 4) return null;
    // 拷贝到新 ArrayBuffer 保证 4 字节对齐(fs Buffer 来自池, 偏移可能不对齐), 再零拷贝视图化
    const aligned = new Uint8Array(buf).slice().buffer;
    return new Float32Array(aligned, 0, PX);
  } catch (e) { return null; }
}

module.exports = {
  W: W, H: H, PX: PX, NORM_PX: NORM_PX, NORM_RATIO: NORM_RATIO,
  loadGray: loadGray, blur3: blur3, componentsLabeled: componentsLabeled,
  refDir: refDir, refPath: refPath, refreshRefFrom: refreshRefFrom, loadRef: loadRef
};
