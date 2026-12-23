// lib/devices.js — 设备归属与命名的唯一实现
//
// 2026-12-23 收敛: 原来 webhook.js / webapp.js / monitor.js 各写一份 deviceVillage(),
// philips_monitor.js 还有一份无参版本; 同名不同签名, 改一处漏三处很容易。
// 现在三个服务都从这里取, 规则只有一份: 设备名里带村名就归属该村(新设备只要命名规范就自动归对)。
"use strict";

// 设备名 -> 村名(按名称里是否出现村名判断)
function villageOfName(name) {
  const s = String(name || "");
  if (s.indexOf("双溪村") >= 0) return "双溪村";
  if (s.indexOf("木山村") >= 0) return "木山村";
  return "";
}

// 按 serial 找设备配置(找不到返回 null)
function findDevice(cfg, serial) {
  return (cfg && cfg.devices ? cfg.devices : []).find(function (d) { return d.serial === serial; }) || null;
}

// serial -> 展示名(查不到就用 serial 本身)
function devNameOf(cfg, serial) {
  const d = findDevice(cfg, serial);
  return d ? d.name : serial;
}

// serial -> 村名
function villageOf(cfg, serial) {
  const d = findDevice(cfg, serial);
  return villageOfName(d ? d.name : serial);
}

// 推送标题用的设备短名: 去掉型号后缀
// (木山村前门-PD1→木山村前门, 双溪村-CP1云台机→双溪村, 双溪村老家-C6H(当前离线)→双溪村老家);
// 查不到设备时用序列号
function shortNameOf(cfg, serial) {
  const d = findDevice(cfg, serial);
  const name = d ? String(d.name) : String(serial || "");
  const short = name.split("-")[0].trim();
  return short || name || String(serial || "");
}

module.exports = { villageOfName: villageOfName, findDevice: findDevice, devNameOf: devNameOf, villageOf: villageOf, shortNameOf: shortNameOf };
