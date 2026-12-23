// lib/store.js — 跨进程安全的 JSON 存储(文件锁 + 读-改-写事务)
//
// 要解决的问题:
//   data/events.json 被 webhook.js / webapp.js / monitor.js 三个**独立进程**同时读写。
//   原来的写法是「读全量 -> 改 -> 写全量」, 两个进程交错执行时, 后写的会把先写的整份覆盖掉:
//     P1 读(459条) ... P2 读(459条) -> P1 写(460条) -> P2 写(460条)   # P1 那条永久丢失
//   「先写 .tmp 再改名」只保证读方看到的是完整文件, 不保证「不丢更新」——这是两件事。
//   实测对照(6进程×120条): 无锁只落盘 16/720 条。
//
// 这里补上跨进程文件锁, 并把「读-改-写」收敛成一个事务:
//   加锁 -> 重新读最新内容 -> mutate(arr) 原地改 -> 原子落盘 -> 解锁
//
// 两条硬约束:
//   1) mutate 必须是**同步函数**, 且不能在里面 await。需要异步准备(下载图片/调 AI)就先做完,
//      最后用 updateJson/updateEvents 一次性提交 —— 在"读"和"写"之间夹 await 正是原来丢数据的根因。
//   2) 拿不到锁时返回 ok:false, 调用方**必须**处理。静默丢弃和静默覆盖一样都是 bug。
//
// 另外修掉一个隐性竞态: 原来三个进程共用同一个临时文件名 `events.json.tmp`,
// 并发写时两个进程往同一个 tmp 里交错写, 谁先改名谁就把对方的半截内容发布出去。现在 tmp 名带 pid。
const fs = require("fs");
const path = require("path");
const os = require("os");

const LOCK_TIMEOUT_MS = 10000; // 等锁上限。事务体是纯同步代码, 正常持锁在毫秒级, 真等这么久说明异常
const LOCK_STALE_MS = 8000;    // 只在「无法判断持锁进程是否存活」时才按年龄抢锁
const DEFAULT_EVENT_CAP = 20000; // events.json 默认保留条数(≈90天), 与截图保留期对齐
const HOST = os.hostname();

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// 判断 pid 是否存活: 用于识别"崩溃/被强杀后残留的锁", 避免误抢活进程的锁
function pidAlive(pid) {
  const n = Number(pid);
  if (!n || n <= 0) return false;
  try { process.kill(n, 0); return true; }
  catch (e) { return e.code === "EPERM"; } // EPERM = 进程存在但无信号权限
}

// 解析失败时把损坏内容留档(保留原行为)。
// 加 60 秒节流: 避免文件损坏后每个读方各留一份档、短时间内刷出一堆 .corrupt 文件。
const _lastBackup = {};
function backupCorrupt(file) {
  try {
    const now = Date.now();
    if (_lastBackup[file] && now - _lastBackup[file] < 60e3) return;
    _lastBackup[file] = now;
    if (fs.existsSync(file) && fs.statSync(file).size > 0) {
      fs.copyFileSync(file, file + ".corrupt." + now);
      console.log("[store] " + path.basename(file) + " 解析失败, 已留档 " + path.basename(file) + ".corrupt." + now);
    }
  } catch (e) {}
}

function readJson(file, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v === null || v === undefined ? fallback : v;
  } catch (e) {
    if (e.code !== "ENOENT") backupCorrupt(file); // 文件不存在是正常的首次启动, 不算损坏
    return fallback;
  }
}

// 原子落盘: 先写临时文件再改名, 读方要么看到完整旧内容要么看到完整新内容
function writeJsonAtomic(file, value, indent) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const content = JSON.stringify(value, null, indent === undefined ? 1 : indent);
  const tmp = file + ".tmp." + process.pid; // 带 pid: 三个进程各有各的 tmp, 不再互相踩
  fs.writeFileSync(tmp, content);
  try { fs.renameSync(tmp, file); }
  catch (e) {
    // Windows 上目标被占用(杀软扫描/索引/别的进程正在读)时 rename 可能失败 -> 退回原地直写
    try { fs.writeFileSync(file, content); } finally { try { fs.unlinkSync(tmp); } catch (e2) {} }
  }
}

function lockPath(file) { return file + ".lock"; }

// 事务进行中的文件集合: 用于拦截"mutate 里又调 updateJson"这种会自锁死的重入
const _inTxn = new Set();

// 抢锁: 用 O_CREAT|O_EXCL 原子创建锁文件, 三个进程中只有一个能成功
// 注意 Windows 的坑: 文件已存在时 openSync("wx") 返回的是 EPERM 而不是 EEXIST
// (Node 在 Windows 上 O_CREAT|O_EXCL 的已知行为), 必须一并当作"被占用"重试,
// 否则会把正常的锁竞争误判成致命错误 -> 静默丢事件(实测 6 进程压测每轮丢 1~2 条)。
const BUSY_CODES = { EEXIST: 1, EPERM: 1, EACCES: 1, EBUSY: 1 };
let _selfStealLogged = false; // "回收本进程遗留锁" 只提示一次, 避免高频并发下刷屏
function newToken() {
  return process.pid + "@" + HOST + "@" + Date.now() + "@" + Math.random().toString(36).slice(2, 8);
}
// 解析锁文件内容 -> { pid, host }
function parseLock(info) {
  const p = String(info || "").split("@");
  return { pid: p[0] || "", host: p[1] || "" };
}
// 删除"确认是自己的"锁: 先比对内容, 内容变了说明已被别人接手, 不能删
function unlinkIfMine(lp, token) {
  try {
    if (fs.readFileSync(lp, "utf8") !== token) return "changed";
    fs.unlinkSync(lp);
    return "ok";
  } catch (e) {
    return e.code === "ENOENT" ? "ok" : "err";
  }
}

async function acquireLock(file, timeoutMs, callStartMs) {
  const lp = lockPath(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + (timeoutMs > 0 ? timeoutMs : LOCK_TIMEOUT_MS);
  const token = newToken();
  let waited = 0, spins = 0;
  for (;;) {
    try {
      const fd = fs.openSync(lp, "wx");
      try { fs.writeSync(fd, token); } finally { fs.closeSync(fd); }
      if (waited > 200) console.log("[store] 等锁 " + waited + "ms 后取得 " + path.basename(lp));
      return token;
    } catch (e) {
      if (!BUSY_CODES[e.code]) return false; // 真·致命(路径不可写/磁盘只读等): 不阻塞业务, 由调用方决定
    }
    // 读锁内容, 判断持锁者是否还活着 —— 比单纯看年龄可靠, 不会抢走活进程的锁
    let info = null;
    try { info = fs.readFileSync(lp, "utf8"); }
    catch (e2) { if (e2.code !== "ENOENT") info = ""; } // 读不到(被占用等): info="" 走年龄兜底
    let shouldSteal = false, reason = "";
    if (info === null) {
      // 锁刚被释放(文件已不存在): 立即重试, 不要傻等
      if (Date.now() >= deadline && waited > 0) return false;
      if (++spins > 500) { spins = 0; await sleep(3); }
      continue;
    }
    const lk = parseLock(info);
    let quiet = false;
    if (lk.host === HOST && lk.pid) {
      if (!pidAlive(lk.pid)) { shouldSteal = true; reason = "持锁进程 " + lk.pid + " 已不存在"; }
      else if (lk.pid === String(process.pid)) {
        // ⚠️ 同进程的另一条事务正在持锁(不是"遗留锁") —— 这种情况很常见:
        //   updateJson 第 ~188 行 acquireLock 到第 ~195 行 _inTxn.add 之间有个 await 窗口,
        //   窗口内进来的并发调用过不了 _inTxn 检查, 但能读到本进程持有的锁文件。
        //   早期实现无条件抢锁 → **两个事务体同时执行 → 后写覆盖先写、静默丢数据**
        //   (实测 8 路并发曾落盘 0/8; 同步 mutate 因为事务体瞬间完成而侥幸没暴露)。
        // 正确判据: 锁文件的 mtime 是否早于本次调用开始 —— 早于才可能是上次遗留的脏锁,
        // 否则就是本进程另一条活跃事务, 必须老实等。
        let age = 0;
        try { age = Date.now() - fs.statSync(lp).mtimeMs; } catch (e3) { age = 0; }
        const staleInThisCall = callStartMs > 0 && age > (Date.now() - callStartMs) + 50;
        if (staleInThisCall) { shouldSteal = true; reason = "本进程上次释放失败留下的锁"; quiet = true; }
        // 否则: 本进程另一条事务正持锁 -> **不抢**, 走下面的正常退避等待
        // (不能像之前那样直接 continue: 那样会跳过 waited 累加和 sleep 退化成忙等,
        //  本机 unlinkSync 平均 62ms, 忙等必然把 deadline 等到超时 → 整批失败)
      }
    } else {
      let age = 0;
      try { age = Date.now() - fs.statSync(lp).mtimeMs; } catch (e3) { age = 0; }
      if (age > LOCK_STALE_MS) { shouldSteal = true; reason = "锁已存在 " + Math.round(age / 1000) + "s(无法确认持锁进程)"; }
    }
    if (shouldSteal) {
      // 先改名再删: 避免删掉别的进程在这两步之间刚创建的新锁
      try {
        const g = lp + ".stale." + process.pid; fs.renameSync(lp, g); fs.unlinkSync(g);
        // 自己回收自己的锁是正常自愈, 高频并发下会刷屏 -> 每个进程只提示一次
        if (!quiet || !_selfStealLogged) { console.log("[store] 清理残留锁 " + path.basename(lp) + " (" + reason + ")"); _selfStealLogged = true; }
      } catch (e4) {}
      if (++spins > 500) { spins = 0; await sleep(3); }
      if (Date.now() >= deadline && waited > 0) return false;
      continue;
    }
    if (Date.now() >= deadline && waited > 0) return false;
    const nap = 4 + Math.floor(Math.random() * 16); // 抖动退避, 避免多进程同步重试
    waited += nap;
    await sleep(nap);
  }
}

// 释放锁。Windows 上 unlink 偶发 EPERM(文件被杀软/索引短暂占用), 直接失败会让
// 本进程自己的锁残留、下次抢锁时撞上"持锁者=自己"的僵局, 所以带重试。
async function releaseLock(file, token) {
  const lp = lockPath(file);
  for (let i = 0; i < 6; i++) {
    const r = unlinkIfMine(lp, token);
    if (r === "ok" || r === "changed") return;
    await sleep(3 + i * 3);
  }
  console.log("[store] 释放锁失败(已重试), 残留 " + path.basename(lp) + " 将在下次抢锁时按 pid 自愈");
}

// 事务式读改写(异步)。mutate 必须是同步函数, 返回值约定:
//   false      -> 内容无变化, 跳过写入(省一次落盘)
//   []         -> 用返回的数组整体替换
//   其他返回值 -> 使用 mutate 原地修改后的数组
// 返回 { ok, written, value, error }: ok=false 表示**没拿到锁, 本次改动被放弃**
async function updateJson(file, mutate, opts) {
  opts = opts || {};
  const fallback = opts.fallback === undefined ? [] : opts.fallback;
  const cap = Number(opts.cap) > 0 ? Number(opts.cap) : 0;
  if (_inTxn.has(file)) throw new Error("updateJson 重入: mutate 里不要再调 updateJson/updateEvents (" + path.basename(file) + ")");
  // 抢锁 + 拿到 token后才占位。⚠️ 不要提前 add —— 实测提前 add 会把合法的并发调用
  // 全判成"重入"抛掉(8 路只剩 1 路成功)。真正的并发互斥由 **锁文件** 保证,
  // _inTxn 只是"同事务内重入"的额外护栏, 不承担排队职责。
  const callStart = Date.now();
  const token = await acquireLock(file, opts.lockTimeoutMs, callStart);
  if (!token) {
    const msg = "等待 " + path.basename(file) + ".lock 超时, 放弃本次写入";
    console.log("[store] " + msg);
    return { ok: false, written: false, value: undefined, error: new Error(msg) };
  }
  // 从这里到 releaseLock 之间**不能有 await**: 事务体全同步, 所以本进程不会并发进入同一文件的事务
  _inTxn.add(file);
  let result;
  try {
    let arr = readJson(file, fallback);
    if (fallback instanceof Array && !Array.isArray(arr)) arr = fallback;
    const r = mutate(arr);
    if (r === false) result = { ok: true, written: false, value: r };
    else {
      const next = Array.isArray(r) ? r : arr;
      const capped = cap > 0 && next.length > cap ? next.slice(-cap) : next;
      writeJsonAtomic(file, capped, opts.indent === undefined ? 1 : opts.indent);
      _jsonCache.delete(file); // 本进程刚写过: 立即失效, 别让下一次读拿到旧快照
      result = { ok: true, written: true, value: r };
    }
  } catch (e) {
    console.log("[store] 写入 " + path.basename(file) + " 失败: " + String(e.message).slice(0, 100));
    result = { ok: false, written: false, value: undefined, error: e };
  } finally {
    _inTxn.delete(file);
  }
  await releaseLock(file, token);
  return result;
}

// ---------- events.json 专用封装(三个服务共用同一份文件与同一把锁) ----------
function eventsPath(root) { return path.join(root, "data", "events.json"); }

// 读解析缓存(2026-12-23 P2): events.json 已经 5.4MB / 近万条, 三个服务的每个请求都整份 JSON.parse
// 太浪费(单次 50~120ms, 还是全同步阻塞事件循环)。这里按 **size + mtimeMs** 做缓存键:
// 任何进程写入(改名原子替换)都会让 mtime/size 变化 → 自动失效, 不需要跨进程通知。
// 缓存里数组元素对象是共享的, 所以对外一律返回 a.slice(): 调用方可以放心 sort/push 这个数组,
// 但**不要原地修改元素对象** —— 要改必须走 updateEvents 事务(事务里读最新盘面, 写盘后也会清缓存)。
const _jsonCache = new Map(); // 绝对路径 -> { size, mtimeMs, value }
function readJsonCached(file, fallback) {
  let st = null;
  try { st = fs.statSync(file); } catch (e) { return fallback; }
  const hit = _jsonCache.get(file);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.value;
  const value = readJson(file, fallback);
  if (_jsonCache.size > 32) _jsonCache.clear(); // 兜底: 实际只会缓存几份文件
  _jsonCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, value: value });
  return value;
}
// 读不加锁: 落盘是「改名」原子操作, 读方看到的永远是完整内容(旧或新), 不会读到半截
function readEvents(root) {
  const a = readJsonCached(eventsPath(root), []);
  return Array.isArray(a) ? a.slice() : [];
}

// 保留条数: 统一读 config.json 的 storage.eventRetention
// -1 = 不限制(长期保存); 0/未配置 = 回落默认 20000; >0 = 按条数保留
// (原来 monitor/webapp 里硬编码 20000, 只有 webhook 读配置, 改配置等于没改)
function eventCap(cfg) {
  const n = cfg && cfg.storage && Number(cfg.storage.eventRetention);
  if (n === -1) return -1; // 不限制
  return n > 0 ? n : DEFAULT_EVENT_CAP;
}

async function updateEvents(root, mutate, opts) {
  const merged = Object.assign({ fallback: [], cap: DEFAULT_EVENT_CAP }, opts || {});
  merged.fallback = [];
  return updateJson(eventsPath(root), mutate, merged);
}

module.exports = {
  readJson, writeJsonAtomic, updateJson,
  readEvents, updateEvents, eventsPath, eventCap, readJsonCached,
  sleep, pidAlive, LOCK_TIMEOUT_MS, LOCK_STALE_MS
};
