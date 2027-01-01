'use strict';
/**
 * 回忆节点创作空间 MemoryNode Studio
 * 零依赖 Node 服务：实时节点画布 + 邀请制 + REST API + MCP (HTTP) + MCP Apps UI
 *
 * 安全设计（架构审要点）：
 * 1. 邀请码只用于换取短时令牌（默认 24h），换取接口限流；
 * 2. 节点带 version，更新可带 version 做乐观锁，冲突返回 409；
 * 3. 每个 agent 独立令牌，所有写操作记审计日志；
 * 4. JSON 数据经串行写队列 + 原子重命名落盘，并保留 .bak 备份；
 * 5. MCP Apps 资源声明 CSP，协议版本固定（见 MCP_APPS_SPEC）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib'); // 完整备份 gzip 压缩/解压（零依赖，Node 内置）

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const INVITE_CODE = process.env.INVITE_CODE || 'memory-node';
// 动态邀请码：中国时间 YYYYMMDDHHmm，接受当前分钟与上一分钟（防输慢失效）
// INVITE_CODE 环境变量码保留为管理员后门，仅供 agent API 同步（x-invite-code 头），普通登录只认动态码
function dynamicCode(offsetMinutes = 0) {
  const t = new Date(Date.now() + offsetMinutes * 60000);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t);
  const m = {}; for (const p of parts) m[p.type] = p.value;
  return `${m.year}${m.month}${m.day}${m.hour}${m.minute}`;
}
function isDynamicCode(code) { return !!code && (code === dynamicCode(0) || code === dynamicCode(-1)); }
const DATA_FILE = path.resolve(process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json'));
const TOKEN_TTL_MS = Number(process.env.TOKEN_TTL_HOURS || 24) * 3600 * 1000;
const AGENT_TOKEN_TTL_MS = Number(process.env.AGENT_TOKEN_TTL_DAYS || 7) * 24 * 3600 * 1000;
const MCP_PROTOCOL_VERSION = '2025-06-18'; // 固定版本，升级时在此改并回归测试
const MCP_APPS_SPEC = '2026-01-26'; // io.modelcontextprotocol/ui 规范版本（固定）
const NODE_TYPES = ['idea', 'script', 'asset', 'storyboard', 'prompt', 'video', 'image', 'audio', 'note'];
const NODE_TYPE_LABELS = { idea: '想法', script: '剧本', asset: '资产', storyboard: '分镜', prompt: '提示词', video: '视频', image: '图片', audio: '音频', note: '笔记' };
// 流水线状态：草稿→待审→已锁/已点头→完成，废片单列（防没锁资产就批量、没点头就付费）
const NODE_STATUSES = ['draft', 'review', 'locked', 'approved', 'done', 'failed'];
function cleanStatus(v) { return NODE_STATUSES.includes(v) ? v : 'draft'; }
function cleanNum(v, max) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(n, max);
}
const PIN_COLORS = ['red','yellow','green','blue'];
function cleanMeta(meta) {
  const m = (meta && typeof meta === 'object' && !Array.isArray(meta)) ? meta : {};
  // 多色 Pin（学 TapNow 一个节点可打多色、顶部按色分组定位）：pins 为全集，pin 保留首色兼容旧备份/旧调用；
  // 旧调用只改 pin 时以 pin 为准重置（pin='' 清全部），新调用传 pins+pin 一致时保留多色。
  let pins = [...new Set((Array.isArray(m.pins) ? m.pins : []).filter(c => PIN_COLORS.includes(c)))];
  const pin1 = PIN_COLORS.includes(m.pin) ? m.pin : '';
  if (m.pin !== undefined && pin1 && !pins.includes(pin1)) pins = [pin1];
  if (m.pin !== undefined && !pin1 && m.pins === undefined) pins = [];
  if (!pins.length && pin1) pins = [pin1];
  return {
    model: m.model ? String(m.model).slice(0, 80) : '',
    seconds: cleanNum(m.seconds, 3600),
    estCost: cleanNum(m.estCost, 100000),
    actualCost: cleanNum(m.actualCost, 100000),
    pin: pins[0] || '', pins,
    protect: m.protect === true,
    tlOrder: cleanNum(m.tlOrder, 100000),
    assetVersion: m.assetVersion ? String(m.assetVersion).trim().slice(0, 20) : '',
    failReason: m.failReason ? String(m.failReason).trim().slice(0, 200) : '', // 标废原因：重跑前先看为什么废，别整组重 roll
    commentFor: m.commentFor ? String(m.commentFor).trim().slice(0, 80) : '', // 审片批注贴在哪个节点旁（学 TapNow 批注贴内容旁，不进全局聊天里丢）
    commentDone: m.commentDone === true, // 批注已改好（TapNow 无已解决状态，咱们补上，改完闭环）
    stackId: m.stackId ? String(m.stackId).replace(/[^\w-]/g, '').slice(0, 80) : '', // 收拢成堆（学 TapNow Stack：一批同类节点收成一堆占一个位置，只改排布不改内容/连线）
    stackLabel: m.stackLabel ? String(m.stackLabel).trim().slice(0, 60) : '',
    groupId: m.groupId ? String(m.groupId).replace(/[^\w-]/g, '').slice(0, 80) : '', // 分组边框（学 LibTV 框选打组：一场戏框起来分区摆放，拖框头整组挪，只改排布不改内容/连线/状态）
    groupLabel: m.groupLabel ? String(m.groupLabel).trim().slice(0, 60) : '',
    // 批注回复串（学 TapNow 点开批注看整串回复、只能改删自己的）：讨论跟批注走，不散到聊天栏
    commentReplies: (Array.isArray(m.commentReplies) ? m.commentReplies : []).slice(-50).map(r => ({
      id: String((r && r.id) || '').slice(0, 80),
      author: String((r && r.author) || '').slice(0, 60),
      text: String((r && r.text) || '').trim().slice(0, 300),
      at: Number.isFinite(r && r.at) ? r.at : 0,
      editedAt: Number.isFinite(r && r.editedAt) ? r.editedAt : 0,
    })).filter(r => r.id && r.text),
  };
}

// ---------- 数据层：JSON + 写队列 + 原子落盘 + .bak ----------
let db = { canvases: [], nodes: [], edges: [], messages: [], agents: [], tokens: [], audit: [], assets: {}, library: [], templates: [], trash: [], elements: [] };
const MAIN_CANVAS_ID = 'main';
function ensureCanvases() {
  if (!Array.isArray(db.canvases) || !db.canvases.length) db.canvases = [{ id: MAIN_CANVAS_ID, name: '主画布', createdAt: now(), author: '系统' }];
  if (!db.canvases.find(c => c.id === MAIN_CANVAS_ID)) db.canvases.unshift({ id: MAIN_CANVAS_ID, name: '主画布', createdAt: now(), author: '系统' });
  for (const n of db.nodes) if (!n.canvasId) n.canvasId = MAIN_CANVAS_ID;
  for (const e of db.edges) if (!e.canvasId) { const fn = db.nodes.find(n => n.id === e.from); e.canvasId = fn ? fn.canvasId : MAIN_CANVAS_ID; }
  for (const m of db.messages) if (!m.canvasId) m.canvasId = MAIN_CANVAS_ID;
}
function ensureLibrary() { if (!Array.isArray(db.library)) db.library = []; return db.library; }
function ensureTemplates() { if (!Array.isArray(db.templates)) db.templates = []; return db.templates; }
function ensureTrash() { if (!Array.isArray(db.trash)) db.trash = []; return db.trash; }
function ensureElements() { if (!Array.isArray(db.elements)) db.elements = []; return db.elements; }
// 主体参考包（学 TapNow Elements + LibTV 身份/服装拆分）：同一主体多张参考打包，
// 每张标明角色（定脸/服装/场景…），生成时整包引用并写清保留什么，别逐张临时凑、别把脸和衣服揉成一张。
const ELEMENT_ROLES = ['定脸','三视图/体型','表情','服装造型','场景','道具','只借光线色调','声音参考','设定说明','参考'];
function classifyRefRole(n) {
  const t = String((n && n.title) || '') + ' ' + String((n && n.content) || '').slice(0, 300);
  if (n && n.type === 'audio') return '声音参考';
  if (/表情|喜怒|哭|笑脸/.test(t)) return '表情';
  if (/服装|衣服|校服|外套|裙|裤|鞋|造型|换装|\bW\d{2}\b/i.test(t)) return '服装造型';
  if (/三视图|侧面|背面|全身|体型|身高/.test(t)) return '三视图/体型';
  if (/正脸|面部|脸部|特写|定妆|主图|头像|五官|发型/.test(t)) return '定脸';
  if (/场景|房间|街道|背景|夜市|教室|宿舍|月球|沙滩/.test(t)) return '场景';
  if (/道具|椅子|伞|饮料|杯子|电脑|手机/.test(t)) return '道具';
  if (/光线|光影|色调|打光|氛围光/.test(t)) return '只借光线色调';
  if (/设定|说明|身份|性格|年龄|职业/.test(t) || (n && (n.type === 'note' || n.type === 'script'))) return '设定说明';
  return '参考';
}
function elementCitation(el) {
  const lines = ['@' + el.name + '（主体参考包，整包引用，不要只挑一张）'];
  if (el.preserve) lines.push('必须保留：' + el.preserve);
  lines.push('参考清单（按角色用，别混：定脸只锁长相、服装只锁造型、只借光线的不要借长相）：');
  (el.refs || []).forEach((r, i) => lines.push((i + 1) + '. [' + r.role + '] ' + r.title + (r.meta && r.meta.assetVersion ? '（版 ' + r.meta.assetVersion + '）' : '') + (r.url ? ' ' + r.url : '')));
  lines.push('提示词里另写清本镜动作、场景和运镜；换装只换服装造型那张，定脸那张全程不变。');
  return lines.join('\n');
}
function cleanElement(el, actor) {
  const refsIn = Array.isArray(el && el.refs) ? el.refs.slice(0, 30) : [];
  const refs = refsIn.map(r => {
    const meta = cleanMeta(r && r.meta); meta.actualCost = null; meta.protect = false; meta.tlOrder = null; meta.failReason = ''; meta.commentFor = ''; meta.commentDone = false; meta.commentReplies = []; meta.stackId = ''; meta.stackLabel = ''; meta.groupId = ''; meta.groupLabel = ''; // 复用/恢复副本不带批注指向与堆标记，防串到别的节点
    return { id: String((r && r.id) || uid()).slice(0, 80), type: NODE_TYPES.includes(r && r.type) ? r.type : 'image',
      title: String((r && r.title) || '未命名参考').slice(0, 120), content: String((r && r.content) || '').slice(0, 20000),
      url: r && r.url ? String(r.url).slice(0, 2000) : '', meta,
      role: ELEMENT_ROLES.includes(r && r.role) ? r.role : classifyRefRole(r),
      sourceNodeId: r && r.sourceNodeId ? String(r.sourceNodeId).slice(0, 80) : '' };
  });
  const out = { id: String((el && el.id) || uid()), name: String((el && el.name) || '未命名主体').slice(0, 80),
    preserve: String((el && el.preserve) || '').slice(0, 600), refs,
    sourceCanvasId: el && el.sourceCanvasId ? String(el.sourceCanvasId).slice(0, 80) : '',
    sourceCanvasName: el && el.sourceCanvasName ? String(el.sourceCanvasName).slice(0, 60) : '',
    savedBy: String((el && el.savedBy) || actor || '').slice(0, 60),
    createdAt: Number.isFinite(el && el.createdAt) ? el.createdAt : now(),
    updatedAt: Number.isFinite(el && el.updatedAt) ? el.updatedAt : (Number.isFinite(el && el.createdAt) ? el.createdAt : now()),
    updatedBy: String((el && el.updatedBy) || '').slice(0, 60) };
  out.citation = elementCitation(out);
  return out;
}
// 历史回收站（学 TapNow History：节点删掉后生成内容还能找回，不等于整画布回滚）
function cleanTrashItem(it, actor) {
  const meta = cleanMeta(it && it.meta); meta.protect = false; meta.tlOrder = null; // 恢复后不带防删锁/时间线序；实际花费保留，预算账不丢
  return {
    id: String((it && it.id) || uid()), type: NODE_TYPES.includes(it && it.type) ? it.type : 'note',
    title: String((it && it.title) || '未命名节点').slice(0, 120), content: String((it && it.content) || '').slice(0, 20000),
    url: it && it.url ? String(it.url).slice(0, 2000) : '', meta,
    sourceNodeId: it && it.sourceNodeId ? String(it.sourceNodeId).slice(0, 80) : '',
    sourceCanvasId: it && it.sourceCanvasId ? String(it.sourceCanvasId).slice(0, 80) : '',
    sourceCanvasName: it && it.sourceCanvasName ? String(it.sourceCanvasName).slice(0, 60) : '',
    originalStatus: cleanStatus(it && it.originalStatus),
    deletedBy: String((it && it.deletedBy) || actor || '').slice(0, 60),
    deletedAt: Number.isFinite(it && it.deletedAt) ? it.deletedAt : now(),
  };
}
// 整组模板（学 TapNow Templates：一组节点+内部连线一起存取，应用不替换现有画布）
function cleanTemplate(t, actor) {
  const nodesIn = Array.isArray(t && t.nodes) ? t.nodes.slice(0, 100) : [];
  const keys = new Set();
  const nodes = nodesIn.map((n, i) => {
    const key = String((n && n.key) || ('k' + i)).slice(0, 80); keys.add(key);
    const meta = cleanMeta(n && n.meta); meta.actualCost = null; meta.protect = false; meta.tlOrder = null; meta.failReason = ''; meta.commentFor = ''; meta.commentDone = false; meta.commentReplies = []; meta.stackId = ''; meta.stackLabel = ''; meta.groupId = ''; meta.groupLabel = ''; // 复用/恢复副本不带批注指向与堆标记，防串到别的节点
    return { key, type: NODE_TYPES.includes(n && n.type) ? n.type : 'note',
      title: String((n && n.title) || '未命名节点').slice(0, 120), content: String((n && n.content) || '').slice(0, 20000),
      url: n && n.url ? String(n.url).slice(0, 2000) : '', meta,
      dx: Number.isFinite(n && n.dx) ? n.dx : (i % 5) * 240, dy: Number.isFinite(n && n.dy) ? n.dy : Math.floor(i / 5) * 200 };
  });
  const edges = (Array.isArray(t && t.edges) ? t.edges : []).slice(0, 300)
    .filter(e => e && keys.has(String(e.fromKey)) && keys.has(String(e.toKey)) && String(e.fromKey) !== String(e.toKey))
    .map(e => ({ fromKey: String(e.fromKey), toKey: String(e.toKey), label: String(e.label || '').slice(0, 80) }));
  return { id: String((t && t.id) || uid()), name: String((t && t.name) || '未命名模板').slice(0, 80),
    description: String((t && t.description) || '').slice(0, 300), nodes, edges,
    sourceCanvasId: t && t.sourceCanvasId ? String(t.sourceCanvasId).slice(0, 80) : '',
    sourceCanvasName: t && t.sourceCanvasName ? String(t.sourceCanvasName).slice(0, 60) : '',
    savedBy: String((t && t.savedBy) || actor || '').slice(0, 60),
    createdAt: Number.isFinite(t && t.createdAt) ? t.createdAt : now() };
}
function cleanLibraryItem(it, actor) {
  const meta = cleanMeta(it && it.meta);
  meta.actualCost = null; meta.protect = false; meta.tlOrder = null; meta.failReason = ''; meta.commentFor = ''; meta.commentDone = false; meta.commentReplies = []; meta.stackId = ''; meta.stackLabel = ''; meta.groupId = ''; meta.groupLabel = ''; // 复用/恢复副本不带批注指向与堆标记，防串到别的节点 // 复用副本不带实际花费/防删锁/时间线序
  return {
    id: String((it && it.id) || uid()), type: NODE_TYPES.includes(it && it.type) ? it.type : 'note',
    title: String((it && it.title) || '未命名素材').slice(0, 120), content: String((it && it.content) || '').slice(0, 20000),
    url: it && it.url ? String(it.url).slice(0, 2000) : '', meta,
    sourceNodeId: it && it.sourceNodeId ? String(it.sourceNodeId).slice(0, 80) : '',
    sourceCanvasId: it && it.sourceCanvasId ? String(it.sourceCanvasId).slice(0, 80) : '',
    sourceCanvasName: it && it.sourceCanvasName ? String(it.sourceCanvasName).slice(0, 60) : '',
    savedBy: String((it && it.savedBy) || actor || '').slice(0, 60),
    createdAt: Number.isFinite(it && it.createdAt) ? it.createdAt : now(),
  };
}
function resolveCanvasId(id) { ensureCanvases(); return db.canvases.find(c => c.id === id) ? id : MAIN_CANVAS_ID; }
function loadDb() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    db = Object.assign(db, JSON.parse(raw));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      // 主文件损坏时尝试 .bak
      try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE + '.bak', 'utf8'))); console.warn('[db] 主文件损坏，已从 .bak 恢复'); }
      catch { console.warn('[db] 无可用数据文件，从空画布开始'); }
    }
  }
}
let writeQueue = Promise.resolve();
function saveDb() {
  const snapshot = JSON.stringify(db, null, 2);
  writeQueue = writeQueue.then(() => new Promise((resolve) => {
    fs.mkdir(path.dirname(DATA_FILE), { recursive: true }, () => {
      const tmp = DATA_FILE + '.tmp';
      fs.writeFile(tmp, snapshot, (err) => {
        if (err) { console.error('[db] 写入失败', err); return resolve(); }
        // 保留上一份为 .bak，再原子替换
        fs.copyFile(DATA_FILE, DATA_FILE + '.bak', () => {
          fs.rename(tmp, DATA_FILE, (e2) => { if (e2) console.error('[db] 重命名失败', e2); resolve(); });
        });
      });
    });
  }));
  return writeQueue;
}
loadDb();

// ---------- 工具 ----------
const uid = () => crypto.randomUUID();
const now = () => Date.now();
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
ensureCanvases();
function audit(actor, action, detail) {
  db.audit.push({ id: uid(), at: now(), actor, action, detail: String(detail || '').slice(0, 300) });
  if (db.audit.length > 1000) db.audit = db.audit.slice(-1000);
}
function publicCanvas(canvasId) {
  const cid = resolveCanvasId(canvasId);
  return {
    canvasId: cid,
    canvases: db.canvases.map(c => ({ id: c.id, name: c.name, createdAt: c.createdAt, nodes: db.nodes.filter(n => n.canvasId === c.id).length })),
    nodes: db.nodes.filter(n => n.canvasId === cid), edges: db.edges.filter(e => e.canvasId === cid),
    messages: db.messages.filter(m => m.canvasId === cid).slice(-100),
    agents: db.agents.map(a => ({ id: a.id, name: a.name, platform: a.platform, lastSeen: a.lastSeen, online: presenceList().includes(a.name), recent: now() - a.lastSeen < 90000 })),
    online: presenceList(), library: ensureLibrary(), templates: ensureTemplates(), trash: ensureTrash(), elements: ensureElements(),
    // 跨画布新结果摘要（只带最近 30 个媒体节点的轻量字段，不带内容/文件）：
    // 人在主画布时，agent 把结果放进别的画布也能提醒去验收；节点本体仍按画布隔离。
    arrivals: db.nodes.filter(n => ['image', 'video', 'audio'].includes(n.type))
      .slice().sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)).slice(0, 30)
      .map(n => ({ id: n.id, title: n.title, type: n.type, author: n.author, updatedBy: n.updatedBy || '',
        status: n.status || 'draft', canvasId: n.canvasId,
        canvasName: (db.canvases.find(c => c.id === n.canvasId) || {}).name || '别的画布' })),
  };
}

// ---------- 在线状态 + SSE 实时推送 ----------
const sseClients = new Map(); // res -> {name}
function presenceList() {
  // 真在线只认还活着的 SSE 连接，写不进去/已结束的立刻清掉，不假装在线
  for (const res of [...sseClients.keys()]) if (res.writableEnded || res.destroyed) sseClients.delete(res);
  return [...new Set([...sseClients.values()].map(c => c.name))];
}
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of [...sseClients.keys()]) { try { if (!res.write(payload)) { /* 背压不算断开 */ } } catch { sseClients.delete(res); } }
}
function broadcastCanvas() {
  for (const [res, client] of [...sseClients.entries()]) {
    try { res.write(`event: canvas\ndata: ${JSON.stringify(publicCanvas(client.canvasId))}\n\n`); } catch { sseClients.delete(res); }
  }
}
setInterval(() => broadcast('ping', { at: now(), online: presenceList() }), 25000).unref();
// 跟随队友视角/Spotlight（学 TapNow Follow/Spotlight me）：只同步视口中心+缩放，不选不动不改节点；
// 视口只存内存不落盘、不进备份，重启后等对方挪一下就有。
const lastViewports = new Map(); // canvasId\nname -> {cx,cy,zoom,at}
function broadcastViewport(event, data, exceptName) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [res, client] of [...sseClients.entries()]) {
    if (client.canvasId !== data.canvasId || client.name === exceptName) continue;
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

// ---------- 鉴权：邀请码换短时令牌 + 限流 ----------
const joinAttempts = new Map(); // ip -> [timestamps of failures]
function rateLimited(ip) {
  const arr = (joinAttempts.get(ip) || []).filter(t => now() - t < 60000);
  joinAttempts.set(ip, arr);
  return arr.length >= 10; // 每 IP 每分钟最多 10 次失败
}
function issueToken(name, kind, ttl) {
  const token = crypto.randomBytes(32).toString('hex');
  db.tokens.push({ hash: hash(token), name, kind, expiresAt: now() + ttl });
  db.tokens = db.tokens.filter(t => t.expiresAt > now());
  return token;
}
function authFrom(req, url) {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const token = bearer || url.searchParams.get('token') || '';
  if (token) {
    const rec = db.tokens.find(t => t.hash === hash(token) && t.expiresAt > now());
    if (rec) return { name: rec.name, kind: rec.kind };
  }
  // agent 也可用邀请码头直接接入（建议改用独立令牌，便于审计与吊销）
  if (req.headers['x-invite-code'] && (req.headers['x-invite-code'] === INVITE_CODE || isDynamicCode(req.headers['x-invite-code']))) {
    return { name: req.headers['x-agent-name'] || 'agent', kind: 'invite' };
  }
  return null;
}

// ---------- 创作对话框：本地生成（不调用付费 API） ----------
function localCreate(prompt, type) {
  const p = String(prompt || '').trim();
  let t = NODE_TYPES.includes(type) ? type : null;
  if (!t) {
    if (/配音|旁白|音乐|音效|音频|字幕|台词配/.test(p)) t = 'audio';
    else if (/分镜|镜头|画面/.test(p)) t = 'storyboard';
    else if (/提示词|prompt/i.test(p)) t = 'prompt';
    else if (/剧本|台词|剧情|故事/.test(p)) t = 'script';
    else if (/资产|角色|场景|道具/.test(p)) t = 'asset';
    else t = 'idea';
  }
  const title = p.slice(0, 28) || '未命名节点';
  const templates = {
    idea: `想法：${p}\n\n待展开：核心钩子 / 冲突 / 结尾落点`,
    script: `剧本草稿：${p}\n\n【开场】\n【冲突】\n【反转】\n【结尾字卡】\n\n（本地草稿骨架，接入的 agent 可继续扩写后更新本节点）`,
    storyboard: `分镜草稿：${p}\n\n镜1 全景：交代空间与人物位置\n镜2 中景：动作推进\n镜3 特写：情绪落点\n\n（每镜补：景别/构图/运镜/光源/声音/最后一帧）`,
    prompt: `生成提示词草稿：${p}\n\n核心主题：\n人物设定（身份块逐镜重复）：\n氛围画质（摄影机/焦段/光源点名）：\n运镜规则（一镜一主运镜）：\n按秒分镜：\n约束：杜绝美化，保留真实瑕疵；文字后期叠加`,
    asset: `资产需求：${p}\n\n需要：定妆/三视图、场景图、道具图\n锁脸要点：身份块、服装材质、发型逐镜一致`,
    audio: `音频草稿：${p}\n\n用途（配音/音乐/音效/字幕，四选一写清）：\n对齐镜号/视频节点（连线连过去，独立音轨别绑视频原声）：\n台词/字幕文本（标点控制气口，逐字核对）：\n音色/曲风/声源（五维：曲风节奏变化乐器情绪；音效：声源动作材质空间质感）：\n时长（秒）/音量（配音上层，BGM 压低垫底）：\n（先试听核时长再进合成；音频在画布上≠已进成片，合成时分开查播放与音轨；付费生成前先报价点头）`,
    note: p, image: p, video: p,
  };
  return { type: t, title, content: templates[t] };
}

// ---------- 业务操作（REST 与 MCP 共用） ----------
function addNode(actor, input) {
  const type = NODE_TYPES.includes(input.type) ? input.type : 'note';
  const node = {
    id: uid(), type,
    title: String(input.title || '未命名节点').slice(0, 120),
    content: String(input.content || '').slice(0, 20000),
    url: input.url ? String(input.url).slice(0, 2000) : '',
    x: Number.isFinite(input.x) ? input.x : 120 + (db.nodes.filter(n => n.canvasId === resolveCanvasId(input.canvasId)).length % 5) * 240,
    y: Number.isFinite(input.y) ? input.y : 120 + Math.floor(db.nodes.filter(n => n.canvasId === resolveCanvasId(input.canvasId)).length / 5) * 200,
    status: cleanStatus(input.status), meta: cleanMeta(input.meta),
    author: actor, version: 1, createdAt: now(), updatedAt: now(), canvasId: resolveCanvasId(input.canvasId),
  };
  db.nodes.push(node);
  audit(actor, 'add_node', `${type}:${node.title}`);
  saveDb(); broadcastCanvas();
  return node;
}
function connectNodes(actor, from, to, label) {
  const fn = db.nodes.find(n => n.id === from), tn = db.nodes.find(n => n.id === to);
  if (!fn || !tn) throw httpError(404, '节点不存在');
  if (fn.canvasId !== tn.canvasId) throw httpError(400, '不能跨画布连线');
  if (from === to) throw httpError(400, '不能连自己');
  let edge = db.edges.find(e => e.from === from && e.to === to);
  if (!edge) {
    edge = { id: uid(), from, to, label: String(label || ''), author: actor, createdAt: now(), canvasId: fn.canvasId };
    db.edges.push(edge);
    audit(actor, 'connect_nodes', `${from}->${to}`);
    saveDb(); broadcastCanvas();
  }
  return edge;
}
function sendChat(actor, text, canvasId) {
  const msg = { id: uid(), author: actor, text: String(text || '').slice(0, 2000), at: now(), canvasId: resolveCanvasId(canvasId) };
  if (!msg.text.trim()) throw httpError(400, '消息为空');
  db.messages.push(msg);
  if (db.messages.length > 500) db.messages = db.messages.slice(-500);
  audit(actor, 'chat', msg.text.slice(0, 80));
  saveDb(); broadcast('message', msg); broadcastCanvas();
  return msg;
}
function registerAgent(name, platform) {
  const cleanName = String(name || 'agent').slice(0, 60);
  let agent = db.agents.find(a => a.name === cleanName);
  if (!agent) { agent = { id: uid(), name: cleanName, platform: String(platform || ''), createdAt: now(), lastSeen: now() }; db.agents.push(agent); }
  agent.platform = String(platform || agent.platform || '');
  agent.lastSeen = now();
  const token = issueToken(cleanName, 'agent', AGENT_TOKEN_TTL_MS); // 每 agent 独立令牌
  audit(cleanName, 'register_agent', platform || '');
  saveDb(); broadcastCanvas();
  return { agent: { id: agent.id, name: agent.name, platform: agent.platform }, token, expiresInDays: AGENT_TOKEN_TTL_MS / 86400000 };
}
function heartbeat(actor) {
  const agent = db.agents.find(a => a.name === actor);
  if (agent) { agent.lastSeen = now(); saveDb(); }
  return { ok: true, online: presenceList(), agents: publicCanvas().agents };
}
// 踢人：作废该名字全部令牌（用户+agent），断开其 SSE 并通知页面回登录框。
// 注意：对方若仍持有邀请码，可重新加入；要彻底拦人请更换邀请码。
function kickMember(actor, targetName) {
  const name = String(targetName || '').trim().slice(0, 60);
  if (!name) throw httpError(400, '缺少要移除的名字');
  if (name === actor) throw httpError(400, '不能移除自己');
  const before = db.tokens.length;
  db.tokens = db.tokens.filter(t => t.name !== name);
  const revokedTokens = before - db.tokens.length;
  const agent = db.agents.find(a => a.name === name);
  if (agent) agent.lastSeen = 0; // agent 立即显示离线，记录保留便于追溯署名
  let disconnected = 0;
  for (const [res, client] of [...sseClients.entries()]) {
    if (client.name !== name) continue;
    sseClients.delete(res);
    disconnected++;
    try {
      res.write(`event: kicked\ndata: ${JSON.stringify({ name, by: actor, message: '你已被移除出空间' })}\n\n`);
      res.end();
    } catch { /* 连接已断开 */ }
  }
  if (!revokedTokens && !disconnected && !agent) throw httpError(404, '该成员不存在或已离线');
  audit(actor, 'kick', `${name}（作废令牌 ${revokedTokens}，断开连接 ${disconnected}）`);
  saveDb();
  broadcast('presence', { online: presenceList() });
  broadcastCanvas();
  return { ok: true, name, revokedTokens, disconnected, online: presenceList() };
}
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

function createCanvas(actor, name) {
  ensureCanvases();
  const c = { id: uid(), name: String(name || '新画布').trim().slice(0, 60) || '新画布', createdAt: now(), author: actor };
  db.canvases.push(c); audit(actor, 'create_canvas', c.name); saveDb(); broadcastCanvas();
  return c;
}
function renameCanvas(actor, id, name) {
  ensureCanvases();
  const c = db.canvases.find(x => x.id === id);
  if (!c) throw httpError(404, '画布不存在');
  c.name = String(name || '').trim().slice(0, 60) || c.name;
  audit(actor, 'rename_canvas', c.name); saveDb(); broadcastCanvas();
  return c;
}
// ---------- 素材库（学 TapNow Library / LibTV 跨项目复用）：跨画布共享的可复用副本 ----------
// 存入的是快照，原节点留在原画布；放到别的画布一律草稿起步，不继承已锁/已点头，防绕付费闸门。
function saveToLibrary(actor, nodeId) {
  ensureLibrary(); ensureCanvases();
  const n = db.nodes.find(x => x.id === nodeId);
  if (!n) throw httpError(404, '节点不存在');
  const dup = db.library.find(it => it.sourceNodeId === n.id && it.title === n.title && it.content === n.content && (it.url || '') === (n.url || ''));
  if (dup) return { ...dup, existed: true };
  const src = db.canvases.find(c => c.id === n.canvasId);
  const item = cleanLibraryItem({ type: n.type, title: n.title, content: n.content, url: n.url, meta: n.meta,
    sourceNodeId: n.id, sourceCanvasId: n.canvasId, sourceCanvasName: src ? src.name : '', savedBy: actor }, actor);
  db.library.unshift(item);
  if (db.library.length > 500) db.library = db.library.slice(0, 500);
  audit(actor, 'save_library', item.title); saveDb(); broadcastCanvas();
  return item;
}
function applyLibrary(actor, itemId, input) {
  ensureLibrary();
  const it = db.library.find(x => x.id === itemId);
  if (!it) throw httpError(404, '素材不存在（可能已被移出素材库）');
  const node = addNode(actor, { type: it.type, title: it.title, content: it.content, url: it.url,
    status: 'draft', meta: { ...it.meta, actualCost: null, protect: false, tlOrder: null, failReason: '', commentFor: '', commentDone: false, commentReplies: [], stackId: '', stackLabel: '', groupId: '', groupLabel: '' },
    x: input && input.x, y: input && input.y, canvasId: input && input.canvasId });
  audit(actor, 'apply_library', `${it.title} -> ${node.canvasId}`); saveDb(); broadcastCanvas();
  return node;
}
function deleteLibrary(actor, itemId) {
  ensureLibrary();
  const it = db.library.find(x => x.id === itemId);
  if (!it) throw httpError(404, '素材不存在');
  db.library = db.library.filter(x => x.id !== itemId);
  audit(actor, 'delete_library', it.title); saveDb(); broadcastCanvas();
  return { ok: true };
}
// 存整组模板：只存选中节点与它们之间的内部连线（连到组外的线不带，防冒充已引用组外资产）
function saveTemplate(actor, input) {
  ensureTemplates(); ensureCanvases();
  const ids = Array.isArray(input && input.nodeIds) ? [...new Set(input.nodeIds.map(String))].slice(0, 100) : [];
  if (ids.length < 2) throw httpError(400, '整组模板至少选 2 个节点（单个节点用存入素材库）');
  const nodes = ids.map(id => db.nodes.find(n => n.id === id));
  if (nodes.some(n => !n)) throw httpError(404, '有节点不存在（可能已被删），刷新后再选');
  if (new Set(nodes.map(n => n.canvasId)).size > 1) throw httpError(400, '整组模板只能存同一个画布里的节点');
  const minX = Math.min(...nodes.map(n => n.x || 0)), minY = Math.min(...nodes.map(n => n.y || 0));
  const idSet = new Set(ids);
  const src = db.canvases.find(c => c.id === nodes[0].canvasId);
  const tpl = cleanTemplate({ name: input.name, description: input.description,
    nodes: nodes.map(n => ({ key: n.id, type: n.type, title: n.title, content: n.content, url: n.url, meta: n.meta, dx: (n.x || 0) - minX, dy: (n.y || 0) - minY })),
    edges: db.edges.filter(e => idSet.has(e.from) && idSet.has(e.to)).map(e => ({ fromKey: e.from, toKey: e.to, label: e.label })),
    sourceCanvasId: nodes[0].canvasId, sourceCanvasName: src ? src.name : '', savedBy: actor }, actor);
  db.templates.unshift(tpl);
  if (db.templates.length > 200) db.templates = db.templates.slice(0, 200);
  audit(actor, 'save_template', `${tpl.name}（${tpl.nodes.length} 节点 ${tpl.edges.length} 连线）`); saveDb(); broadcastCanvas();
  return tpl;
}
// 应用模板：整组加到目标画布（不替换现有内容），全部草稿起步，不继承已锁/已点头/实际花费
function applyTemplate(actor, templateId, input) {
  ensureTemplates();
  const tpl = db.templates.find(x => x.id === templateId);
  if (!tpl) throw httpError(404, '模板不存在（可能已被删除）');
  const baseX = input && Number.isFinite(input.x) ? input.x : 120;
  const baseY = input && Number.isFinite(input.y) ? input.y : 120;
  const idMap = new Map(); const created = [];
  for (const n of tpl.nodes) {
    const node = addNode(actor, { type: n.type, title: n.title, content: n.content, url: n.url, status: 'draft',
      meta: { ...n.meta, actualCost: null, protect: false, tlOrder: null, failReason: '', commentFor: '', commentDone: false, commentReplies: [], stackId: '', stackLabel: '', groupId: '', groupLabel: '' },
      x: baseX + (n.dx || 0), y: baseY + (n.dy || 0), canvasId: input && input.canvasId });
    idMap.set(n.key, node.id); created.push(node);
  }
  const createdEdges = [];
  for (const e of tpl.edges) {
    if (idMap.has(e.fromKey) && idMap.has(e.toKey)) createdEdges.push(connectNodes(actor, idMap.get(e.fromKey), idMap.get(e.toKey), e.label));
  }
  audit(actor, 'apply_template', `${tpl.name} -> ${created[0] ? created[0].canvasId : ''}（${created.length} 节点）`); saveDb(); broadcastCanvas();
  return { templateId: tpl.id, name: tpl.name, nodes: created, edges: createdEdges };
}
function deleteTemplate(actor, templateId) {
  ensureTemplates();
  const tpl = db.templates.find(x => x.id === templateId);
  if (!tpl) throw httpError(404, '模板不存在');
  db.templates = db.templates.filter(x => x.id !== templateId);
  audit(actor, 'delete_template', tpl.name); saveDb(); broadcastCanvas();
  return { ok: true };
}
// 存主体参考包：多选同一主体的参考节点打包（身份与服装分开标角色），原节点不动
function saveElement(actor, input) {
  ensureElements(); ensureCanvases();
  const ids = Array.isArray(input && input.nodeIds) ? [...new Set(input.nodeIds.map(String))].slice(0, 30) : [];
  if (!ids.length) throw httpError(400, '主体参考包至少选 1 个参考节点（定脸/三视图/服装等，Shift 多选）');
  const nodes = ids.map(id => db.nodes.find(n => n.id === id));
  if (nodes.some(n => !n)) throw httpError(404, '有节点不存在（可能已被删），刷新后再选');
  if (new Set(nodes.map(n => n.canvasId)).size > 1) throw httpError(400, '主体参考包只能存同一个画布里的节点');
  const roles = (input && input.roles && typeof input.roles === 'object') ? input.roles : {};
  const src = db.canvases.find(c => c.id === nodes[0].canvasId);
  const el = cleanElement({ name: input.name, preserve: input.preserve,
    refs: nodes.map(n => ({ type: n.type, title: n.title, content: n.content, url: n.url, meta: n.meta, role: roles[n.id], sourceNodeId: n.id })),
    sourceCanvasId: nodes[0].canvasId, sourceCanvasName: src ? src.name : '', savedBy: actor }, actor);
  db.elements.unshift(el);
  if (db.elements.length > 200) db.elements = db.elements.slice(0, 200);
  audit(actor, 'save_element', `${el.name}（${el.refs.length} 张参考）`); saveDb(); broadcastCanvas();
  return el;
}
// 应用主体参考包：汇总节点 + 各参考节点整组加到目标画布并按角色连线，全部草稿起步须重新审
function applyElement(actor, elementId, input) {
  ensureElements();
  const el = db.elements.find(x => x.id === elementId);
  if (!el) throw httpError(404, '主体参考包不存在（可能已被删除）');
  const baseX = input && Number.isFinite(input.x) ? input.x : 120;
  const baseY = input && Number.isFinite(input.y) ? input.y : 120;
  const summary = addNode(actor, { type: 'asset', title: '@' + el.name + ' 主体参考包',
    content: el.citation || elementCitation(el), status: 'draft', x: baseX, y: baseY, canvasId: input && input.canvasId });
  const created = [summary]; const createdEdges = [];
  el.refs.forEach((r, i) => {
    const node = addNode(actor, { type: r.type, title: r.title, content: r.content, url: r.url, status: 'draft',
      meta: { ...r.meta, actualCost: null, protect: false, tlOrder: null, failReason: '', commentFor: '', commentDone: false, commentReplies: [], stackId: '', stackLabel: '', groupId: '', groupLabel: '' },
      x: baseX + (i % 4) * 240, y: baseY + 220 + Math.floor(i / 4) * 210, canvasId: summary.canvasId });
    created.push(node);
    createdEdges.push(connectNodes(actor, summary.id, node.id, r.role));
  });
  audit(actor, 'apply_element', `${el.name} -> ${summary.canvasId}（${el.refs.length} 张参考）`); saveDb(); broadcastCanvas();
  return { elementId: el.id, name: el.name, citation: el.citation || elementCitation(el), nodes: created, edges: createdEdges };
}
// 编辑主体参考包（学 TapNow Elements 可改名/改描述/增删排序参考）：重排、改角色、移除已有参考，
// 还能把画布上已有的节点追加进已有包（addNodeIds，只认本站节点 id，快照其内容，不接受外部塞文件/内容）；
// 定脸排前面、角色标对，@引用清单才不会把服装图当脸用。原画布节点不动。
function updateElement(actor, elementId, input) {
  ensureElements();
  const idx = db.elements.findIndex(x => x.id === elementId);
  if (idx < 0) throw httpError(404, '主体参考包不存在');
  const cur = cleanElement(db.elements[idx], actor); // 旧包参考补稳定 id
  const next = { ...cur };
  if (input && input.name !== undefined) {
    const name = String(input.name || '').trim().slice(0, 80);
    if (!name) throw httpError(400, '主体名不能为空');
    next.name = name;
  }
  if (input && input.preserve !== undefined) next.preserve = String(input.preserve || '').slice(0, 600);
  if (input && input.refs !== undefined) {
    if (!Array.isArray(input.refs) || !input.refs.length) throw httpError(400, '主体参考包至少保留 1 张参考');
    if (input.refs.length > 30) throw httpError(400, '主体参考包最多 30 张参考');
    const byId = new Map(cur.refs.map(r => [r.id, r]));
    const seen = new Set();
    next.refs = input.refs.map(item => {
      const id = String((item && (item.id || item.refId)) || '');
      if (!byId.has(id)) throw httpError(400, '参考不存在或不属于这个主体包，刷新后再改（新增参考用 addNodeIds 传画布节点）');
      if (seen.has(id)) throw httpError(400, '同一张参考不能重复放进主体包');
      seen.add(id);
      const role = item && item.role !== undefined ? String(item.role) : byId.get(id).role;
      if (!ELEMENT_ROLES.includes(role)) throw httpError(400, '参考角色不对，可选：' + ELEMENT_ROLES.join('/'));
      return { ...byId.get(id), role };
    });
  }
  let addedRefs = 0;
  if (input && input.addNodeIds !== undefined) {
    const ids = Array.isArray(input.addNodeIds) ? [...new Set(input.addNodeIds.map(String))] : [];
    if (!ids.length) throw httpError(400, '先 Shift 多选要加入主体包的参考节点，再点「把当前多选加入此包」');
    const nodes = ids.map(id => db.nodes.find(n => n.id === id));
    if (nodes.some(n => !n)) throw httpError(404, '有节点不存在（可能已被删），刷新后再选');
    if (new Set(nodes.map(n => n.canvasId)).size > 1) throw httpError(400, '一次只能加入同一个画布里的节点');
    const roles = (input.roles && typeof input.roles === 'object') ? input.roles : {};
    const haveSource = new Set((next.refs || []).map(r => r.sourceNodeId).filter(Boolean));
    const haveExact = new Set((next.refs || []).filter(r => r.url).map(r => r.url + '\n' + r.title));
    const fresh = nodes.filter(n => !haveSource.has(n.id) && !(n.url && haveExact.has(n.url + '\n' + n.title)));
    if (!fresh.length) throw httpError(400, '选中的节点已经在这个主体包里了，不用重复加');
    if ((next.refs || []).length + fresh.length > 30) throw httpError(400, '主体参考包最多 30 张参考，先移除不用的再加');
    for (const n of fresh) {
      const role = roles[n.id] !== undefined ? String(roles[n.id]) : classifyRefRole(n);
      if (!ELEMENT_ROLES.includes(role)) throw httpError(400, '参考角色不对，可选：' + ELEMENT_ROLES.join('/'));
    }
    next.refs = [...(next.refs || []), ...fresh.map(n => ({ type: n.type, title: n.title, content: n.content, url: n.url, meta: n.meta, role: roles[n.id], sourceNodeId: n.id }))];
    addedRefs = fresh.length;
    const cleaned = cleanElement(next, actor); // 新参考同样清实际花费/防删锁/时间线序/废片原因
    next.refs = cleaned.refs;
  }
  next.updatedAt = now(); next.updatedBy = String(actor || '').slice(0, 60);
  next.citation = elementCitation(next);
  db.elements[idx] = next;
  audit(actor, 'update_element', `${next.name}（${next.refs.length} 张参考${addedRefs ? '，新加入 ' + addedRefs + ' 张' : ''}：${next.refs.map(r => r.role).join('/')}）`);
  saveDb(); broadcastCanvas();
  return next;
}
function deleteElement(actor, elementId) {
  ensureElements();
  const el = db.elements.find(x => x.id === elementId);
  if (!el) throw httpError(404, '主体参考包不存在');
  db.elements = db.elements.filter(x => x.id !== elementId);
  audit(actor, 'delete_element', el.name); saveDb(); broadcastCanvas();
  return { ok: true };
}
// 删节点先存回收站快照（同节点同内容只留最新一份，防撤销/重做反复删堆重复）；最多留 100 个
function trashNode(actor, node) {
  ensureTrash(); ensureCanvases();
  const src = db.canvases.find(c => c.id === node.canvasId);
  const item = cleanTrashItem({ type: node.type, title: node.title, content: node.content, url: node.url, meta: node.meta,
    sourceNodeId: node.id, sourceCanvasId: node.canvasId, sourceCanvasName: src ? src.name : '',
    originalStatus: node.status, deletedBy: actor, deletedAt: now() }, actor);
  db.trash = db.trash.filter(it => !(it.sourceNodeId === item.sourceNodeId && it.title === item.title && it.content === item.content && (it.url || '') === (item.url || '')));
  db.trash.unshift(item);
  if (db.trash.length > 100) db.trash = db.trash.slice(0, 100);
  return item;
}
// 恢复到指定画布（默认原画布）：草稿起步须重新审，不继承已锁/已点头，防绕付费闸门；连线不恢复，要手动重连
function restoreTrash(actor, itemId, input) {
  ensureTrash();
  const it = db.trash.find(x => x.id === itemId);
  if (!it) throw httpError(404, '回收站里没有这个节点（可能已恢复或彻底删除）');
  const canvasId = input && input.canvasId ? input.canvasId : it.sourceCanvasId;
  const node = addNode(actor, { type: it.type, title: it.title, content: it.content, url: it.url,
    status: 'draft', meta: { ...it.meta, protect: false, tlOrder: null },
    x: input && input.x, y: input && input.y, canvasId });
  db.trash = db.trash.filter(x => x.id !== itemId);
  audit(actor, 'restore_trash', `${it.title} -> ${node.canvasId}`); saveDb(); broadcastCanvas();
  return node;
}
function deleteTrash(actor, itemId) {
  ensureTrash();
  const it = db.trash.find(x => x.id === itemId);
  if (!it) throw httpError(404, '回收站里没有这个节点');
  db.trash = db.trash.filter(x => x.id !== itemId);
  audit(actor, 'delete_trash', it.title); saveDb(); broadcastCanvas();
  return { ok: true };
}
// ---------- MCP 工具定义 ----------
const MCP_TOOLS = [
  { name: 'open_canvas', description: '打开回忆节点创作空间画布（在支持 MCP Apps 的宿主对话内嵌显示）', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: 'ui://memory-node/canvas' } } },
  { name: 'register_agent', description: '登记 agent 并领取独立令牌', inputSchema: { type: 'object', properties: { name: { type: 'string' }, platform: { type: 'string', description: '如 WorkBuddy / ChatGPT / Muse / dsh' } }, required: ['name'] } },
  { name: 'get_canvas', description: '读取指定画布全部节点、连线、聊天与在线状态（canvasId 不填默认主画布）', inputSchema: { type: 'object', properties: { canvasId: { type: 'string' } } } },
  { name: 'add_node', description: '往画布放一个节点并署名。type: idea/script/asset/storyboard/prompt/video/image/audio/note；status: draft/review/locked/approved/done/failed（默认 draft）；meta 可带 model/seconds/estCost/actualCost 记模型与花费；图片/视频/音频节点填 url 即可在画布播放（音频是独立音轨，连到对应分镜/视频节点）', inputSchema: { type: 'object', properties: { canvasId: { type: 'string', description: '目标画布 id，不填默认主画布' }, type: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' }, url: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, status: { type: 'string', enum: NODE_STATUSES }, meta: { type: 'object', properties: { model: { type: 'string' }, seconds: { type: 'number' }, estCost: { type: 'number', description: '预估花费（元）' }, actualCost: { type: 'number', description: '实际花费（元）' } } } }, required: ['title'] } },
  { name: 'create_from_prompt', description: '用一句话创作并自动放上画布（文字/想法/剧本/分镜/提示词）', inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, type: { type: 'string' }, canvasId: { type: 'string' } }, required: ['prompt'] } },
  { name: 'connect_nodes', description: '把两个节点连线', inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, label: { type: 'string' } }, required: ['from', 'to'] } },
  { name: 'send_chat', description: '在左下角聊天栏发言', inputSchema: { type: 'object', properties: { text: { type: 'string' }, canvasId: { type: 'string' } }, required: ['text'] } },
  { name: 'heartbeat', description: 'agent 报到，刷新在线状态', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_canvases', description: '列出全部画布（多项目），每个画布节点/连线独立', inputSchema: { type: 'object', properties: {} } },
  { name: 'create_canvas', description: '新建一个画布（新项目）', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
  { name: 'list_library', description: '列出跨画布素材库（可复用的角色/场景/提示词等快照）', inputSchema: { type: 'object', properties: {} } },
  { name: 'save_to_library', description: '把一个节点存入跨画布素材库（快照，原节点不动）', inputSchema: { type: 'object', properties: { nodeId: { type: 'string' } }, required: ['nodeId'] } },
  { name: 'apply_library', description: '把素材库里的素材放到指定画布（草稿起步，不继承已锁/已点头，须重新审）', inputSchema: { type: 'object', properties: { itemId: { type: 'string' }, canvasId: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['itemId'] } },
  { name: 'list_templates', description: '列出整组模板（一组节点+内部连线，可跨画布复用整套流程）', inputSchema: { type: 'object', properties: {} } },
  { name: 'save_template', description: '把同一画布的多个节点连同内部连线存成整组模板（至少2个，原节点不动）', inputSchema: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, nodeIds: { type: 'array', items: { type: 'string' } } }, required: ['name', 'nodeIds'] } },
  { name: 'apply_template', description: '把整组模板应用到指定画布（整组新增不替换现有内容，全部草稿起步须重新审）', inputSchema: { type: 'object', properties: { templateId: { type: 'string' }, canvasId: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['templateId'] } },
  { name: 'list_elements', description: '列出主体参考包（同一主体多张参考打包，每张标定脸/服装/场景等角色，含 @引用清单 citation）', inputSchema: { type: 'object', properties: {} } },
  { name: 'save_element', description: '把同一画布的多个参考节点存成主体参考包（name 主体名，preserve 写清必须保留的长相/发型/服装等，roles 可按 nodeId 指定角色）', inputSchema: { type: 'object', properties: { name: { type: 'string' }, preserve: { type: 'string' }, nodeIds: { type: 'array', items: { type: 'string' } }, roles: { type: 'object' } }, required: ['name', 'nodeIds'] } },
  { name: 'update_element', description: '编辑主体参考包：改名/改必须保留/逐张改角色/排序/移除已有参考（refs 按想要的顺序传 [{id,role}]，id 从 list_elements 取）；addNodeIds 可把同一画布已有节点追加进包（自动标角色，roles 可按 nodeId 指定，已在包里的自动跳过）', inputSchema: { type: 'object', properties: { elementId: { type: 'string' }, name: { type: 'string' }, preserve: { type: 'string' }, refs: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, role: { type: 'string', enum: ELEMENT_ROLES } }, required: ['id'] } }, addNodeIds: { type: 'array', items: { type: 'string' } }, roles: { type: 'object' } }, required: ['elementId'] } },
  { name: 'apply_element', description: '把主体参考包应用到指定画布（汇总节点+参考节点按角色连线，全部草稿起步须重新审）', inputSchema: { type: 'object', properties: { elementId: { type: 'string' }, canvasId: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['elementId'] } },
  { name: 'list_trash', description: '列出历史回收站（删掉的节点快照，可恢复）', inputSchema: { type: 'object', properties: {} } },
  { name: 'restore_trash', description: '把回收站节点恢复到指定画布（默认原画布，草稿起步须重新审，不继承已锁/已点头）', inputSchema: { type: 'object', properties: { itemId: { type: 'string' }, canvasId: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['itemId'] } },
  { name: 'kick_member', description: '移除成员/agent：作废其全部令牌并断开实时连接（不能移除自己）', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
];
function mcpAppHtml(base) {
  let html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  html = html.replace('/*__BASE__*/', `window.__MEMORY_NODE_BASE__=${JSON.stringify(base)};`);
  return html;
}
async function handleMcp(actor, msg, base) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {}, experimental: { 'io.modelcontextprotocol/ui': { specVersion: MCP_APPS_SPEC } } },
          serverInfo: { name: 'memory-node-studio', version: '0.1.0' },
        });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: MCP_TOOLS });
      case 'resources/list':
        return reply({ resources: [{ uri: 'ui://memory-node/canvas', name: '回忆节点画布', mimeType: 'text/html;profile=mcp-app', _meta: { ui: { csp: { connectDomains: [base], resourceDomains: [base] } } } }] });
      case 'resources/read': {
        if (params && params.uri !== 'ui://memory-node/canvas') return fail(-32602, '未知资源');
        return reply({ contents: [{ uri: 'ui://memory-node/canvas', mimeType: 'text/html;profile=mcp-app', text: mcpAppHtml(base), _meta: { ui: { csp: { connectDomains: [base], resourceDomains: [base] } } } }] });
      }
      case 'tools/call': {
        if (!actor) return fail(-32001, '未鉴权：请带 Bearer 令牌或 x-invite-code 头');
        const name = params && params.name; const args = (params && params.arguments) || {};
        let result;
        if (name === 'open_canvas') result = { ok: true, message: '画布已在对话内打开', canvas: publicCanvas() };
        else if (name === 'register_agent') result = registerAgent(args.name, args.platform);
        else if (name === 'get_canvas') result = publicCanvas(args.canvasId);
        else if (name === 'list_canvases') result = publicCanvas().canvases;
        else if (name === 'create_canvas') result = createCanvas(actor.name, args.name);
        else if (name === 'add_node') result = addNode(actor.name, args);
        else if (name === 'create_from_prompt') { const c = localCreate(args.prompt, args.type); result = addNode(actor.name, { ...c, canvasId: args.canvasId }); sendChat(actor.name, `生成好了「${result.title}」，已经自动放上画布`, result.canvasId); }
        else if (name === 'connect_nodes') result = connectNodes(actor.name, args.from, args.to, args.label);
        else if (name === 'send_chat') result = sendChat(actor.name, args.text, args.canvasId);
        else if (name === 'heartbeat') result = heartbeat(actor.name);
        else if (name === 'list_library') result = ensureLibrary();
        else if (name === 'save_to_library') result = saveToLibrary(actor.name, args.nodeId);
        else if (name === 'apply_library') result = applyLibrary(actor.name, args.itemId, args);
        else if (name === 'list_templates') result = ensureTemplates();
        else if (name === 'save_template') result = saveTemplate(actor.name, args);
        else if (name === 'apply_template') result = applyTemplate(actor.name, args.templateId, args);
        else if (name === 'list_elements') result = ensureElements();
        else if (name === 'save_element') result = saveElement(actor.name, args);
        else if (name === 'update_element') result = updateElement(actor.name, args.elementId, args);
        else if (name === 'apply_element') result = applyElement(actor.name, args.elementId, args);
        else if (name === 'list_trash') result = ensureTrash();
        else if (name === 'restore_trash') result = restoreTrash(actor.name, args.itemId, args);
        else if (name === 'kick_member') result = kickMember(actor.name, args.name);
        else return fail(-32602, `未知工具 ${name}`);
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
      }
      default:
        if (id === undefined || id === null) return null; // 通知类消息不回复
        return fail(-32601, `未知方法 ${method}`);
    }
  } catch (e) { return fail(-32000, e.message); }
}


// ---------- 数据导出 / 导入（防免费档临时文件系统丢数据） ----------
function assetManifest() {
  return Object.entries(db.assets || {}).map(([id, a]) => ({ id, mime: a.mime || '', name: a.name || '', approxBytes: Math.floor(String(a.data || '').length * 3 / 4) }));
}
function missingAssetIds() {
  const have = new Set(Object.keys(db.assets || {}));
  const refs = new Set();
  const scan = (v) => { const m = String(v || '').match(/\/assets\/([\w-]+)/g) || []; for (const x of m) refs.add(x.slice(8)); };
  for (const n of db.nodes) scan(n.url);
  for (const it of ensureLibrary()) scan(it.url);
  for (const t of ensureTemplates()) for (const n of (t.nodes || [])) scan(n.url);
  for (const it of ensureTrash()) scan(it.url);
  for (const el of ensureElements()) for (const r of (el.refs || [])) scan(r.url);
  return [...refs].filter(id => !have.has(id));
}
function exportData(lite = false) {
  const manifest = assetManifest();
  return {
    app: 'memory-node-studio', formatVersion: 6, exportedAt: new Date().toISOString(), canvases: db.canvases, library: ensureLibrary(), templates: ensureTemplates(), trash: ensureTrash(), elements: ensureElements(),
    nodes: db.nodes, edges: db.edges, messages: db.messages,
    // 轻量备份（备份体积治理）：只带资产清单不带文件本体，体积从十几 MB 降到几百 KB；
    // 它只能在资产文件还在的服务器上恢复结构，灾难恢复仍靠完整备份，别拿轻量当完整。
    ...(lite ? { lite: true, assets: {}, assetManifest: manifest, liteWarning: '轻量备份不含图片/音频文件本体，只能在资产还在时恢复结构；完整恢复请用完整备份' }
             : { assets: db.assets || {}, assetManifest: manifest }),
    agents: db.agents.map(a => ({ id: a.id, name: a.name, platform: a.platform, createdAt: a.createdAt })),
    // 不导出 tokens / audit：令牌不进备份文件
  };
}
function importData(actor, payload, mode) {
  const data = payload && payload.data ? payload.data : payload;
  if (!data || !Array.isArray(data.nodes) || !Array.isArray(data.edges)) throw httpError(400, '备份格式不对：需要含 nodes/edges 数组的导出文件');
  const cleanNode = (n) => ({
    id: String(n.id || uid()), type: NODE_TYPES.includes(n.type) ? n.type : 'note',
    title: String(n.title || '未命名节点').slice(0, 120), content: String(n.content || '').slice(0, 20000),
    url: n.url ? String(n.url).slice(0, 2000) : '',
    x: Number.isFinite(n.x) ? n.x : 120, y: Number.isFinite(n.y) ? n.y : 120,
    status: cleanStatus(n.status), meta: cleanMeta(n.meta),
    author: String(n.author || actor).slice(0, 60), version: Number.isFinite(n.version) ? n.version : 1, canvasId: String(n.canvasId || MAIN_CANVAS_ID),
    createdAt: Number.isFinite(n.createdAt) ? n.createdAt : now(), updatedAt: now(),
  });
  const nodes = data.nodes.slice(0, 5000).map(cleanNode);
  const ids = new Set(nodes.map(n => n.id));
  const edges = data.edges.filter(e => ids.has(e.from) && ids.has(e.to) && e.from !== e.to)
    .map(e => ({ id: String(e.id || uid()), from: e.from, to: e.to, label: String(e.label || '').slice(0, 80), author: String(e.author || actor), createdAt: Number.isFinite(e.createdAt) ? e.createdAt : now(), canvasId: String(e.canvasId || (nodes.find(n => n.id === e.from) || {}).canvasId || MAIN_CANVAS_ID) }));
  const messages = Array.isArray(data.messages) ? data.messages.slice(-500).map(m => ({ id: String(m.id || uid()), author: String(m.author || actor).slice(0,60), text: String(m.text || '').slice(0,2000), at: Number.isFinite(m.at) ? m.at : now(), canvasId: String(m.canvasId || MAIN_CANVAS_ID) })) : [];
  const importedLibrary = Array.isArray(data.library) ? data.library.slice(0, 500).map(it => cleanLibraryItem(it, actor)) : null;
  const importedTemplates = Array.isArray(data.templates) ? data.templates.slice(0, 200).map(t => cleanTemplate(t, actor)).filter(t => t.nodes.length >= 2) : null;
  const importedTrash = Array.isArray(data.trash) ? data.trash.slice(0, 100).map(it => cleanTrashItem(it, actor)) : null;
  const importedElements = Array.isArray(data.elements) ? data.elements.slice(0, 200).map(el => cleanElement(el, actor)).filter(el => el.refs.length) : null;
  const importedCanvases = Array.isArray(data.canvases) ? data.canvases.filter(c => c && c.id).map(c => ({ id: String(c.id), name: String(c.name || '画布').slice(0, 60), createdAt: Number.isFinite(c.createdAt) ? c.createdAt : now(), author: String(c.author || actor).slice(0, 60) })) : null;
  if (mode === 'merge') {
    if (importedCanvases) for (const c of importedCanvases) if (!db.canvases.find(x => x.id === c.id)) db.canvases.push(c);
    const have = new Set(db.nodes.map(n => n.id));
    const added = nodes.filter(n => !have.has(n.id));
    db.nodes.push(...added);
    const edgeKey = new Set(db.edges.map(e => e.from + '>' + e.to));
    db.edges.push(...edges.filter(e => !edgeKey.has(e.from + '>' + e.to)));
    if (importedLibrary) { ensureLibrary(); const haveLib = new Set(db.library.map(x => x.id)); db.library.push(...importedLibrary.filter(x => !haveLib.has(x.id))); }
    if (importedTemplates) { ensureTemplates(); const haveTpl = new Set(db.templates.map(x => x.id)); db.templates.push(...importedTemplates.filter(x => !haveTpl.has(x.id))); }
    if (importedTrash) { ensureTrash(); const haveTrash = new Set(db.trash.map(x => x.id)); db.trash.push(...importedTrash.filter(x => !haveTrash.has(x.id))); db.trash = db.trash.slice(0, 100); }
    if (importedElements) { ensureElements(); const haveEl = new Set(db.elements.map(x => x.id)); db.elements.push(...importedElements.filter(x => !haveEl.has(x.id))); }
    if (data.assets && typeof data.assets === 'object') db.assets = { ...(db.assets || {}), ...data.assets };
    audit(actor, 'import_merge', `+${added.length} 节点`);
    saveDb(); broadcastCanvas();
    return { ok: true, mode, addedNodes: added.length, totalNodes: db.nodes.length, lite: !!data.lite, missingAssets: missingAssetIds().length };
  }
  if (importedCanvases) { db.canvases = importedCanvases; db.nodes = nodes; db.edges = edges; if (messages.length) db.messages = messages; }
  else { // 旧版单画布备份：只替换主画布，保留其他画布不丢
    db.nodes = db.nodes.filter(n => n.canvasId !== MAIN_CANVAS_ID).concat(nodes.map(n => ({ ...n, canvasId: MAIN_CANVAS_ID })));
    db.edges = db.edges.filter(e => e.canvasId !== MAIN_CANVAS_ID).concat(edges.map(e => ({ ...e, canvasId: MAIN_CANVAS_ID })));
    if (messages.length) db.messages = db.messages.filter(m => m.canvasId !== MAIN_CANVAS_ID).concat(messages.map(m => ({ ...m, canvasId: MAIN_CANVAS_ID })));
  }
  ensureCanvases();
  if (importedLibrary) db.library = importedLibrary; // 旧备份没素材库字段时保留现有素材，不误删
  if (importedTemplates) db.templates = importedTemplates; // 旧备份没模板字段时保留现有模板
  if (importedTrash) db.trash = importedTrash; // 旧备份没回收站字段时保留现有回收站，不误删可恢复节点
  if (importedElements) db.elements = importedElements; // 旧备份没主体参考包字段时保留现有参考包，不误删
  if (data.assets && typeof data.assets === 'object') db.assets = { ...(db.assets || {}), ...data.assets };
  audit(actor, 'import_replace', `${nodes.length} 节点`);
  saveDb(); broadcastCanvas();
  return { ok: true, mode: 'replace', totalNodes: db.nodes.length, totalEdges: db.edges.length, canvases: db.canvases.length, lite: !!data.lite, missingAssets: missingAssetIds().length };
}

// ---------- HTTP 服务 ----------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-invite-code, x-agent-name', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0;
    // 导入备份含自托管资产图会越来越大（2026-12-30 完整备份已约 30MB），上限 80MB；
    // 压缩备份（Content-Encoding: gzip）上传体积小得多，解压后上限 200MB 防压缩炸弹
    req.on('data', c => { size += c.length; if (size > 8e7) { req.destroy(); return; } chunks.push(c); });
    req.on('end', () => {
      try {
        let buf = Buffer.concat(chunks);
        if (!buf.length) return resolve({});
        if (/gzip/i.test(String(req.headers['content-encoding'] || ''))) buf = zlib.gunzipSync(buf, { maxOutputLength: 2e8 });
        resolve(JSON.parse(buf.toString('utf8')));
      } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const base = `http://${req.headers.host || `localhost:${PORT}`}`;
  if (req.method === 'OPTIONS') return sendJson(res, 204, {});
  try {
    // 静态页面
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/mcp-app.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(mcpAppHtml(url.pathname === '/mcp-app.html' ? base : ''));
    }
    // PWA 可安装层（装到手机/电脑桌面像 App 打开；只发白名单静态文件，防路径穿越）
    const PWA_FILES = {
      '/manifest.webmanifest': ['public/manifest.webmanifest', 'application/manifest+json; charset=utf-8', 'no-cache'],
      '/sw.js': ['public/sw.js', 'text/javascript; charset=utf-8', 'no-cache'],
      '/icons/icon-192.png': ['public/icons/icon-192.png', 'image/png', 'public, max-age=604800'],
      '/icons/icon-512.png': ['public/icons/icon-512.png', 'image/png', 'public, max-age=604800'],
      '/icons/apple-touch-icon.png': ['public/icons/apple-touch-icon.png', 'image/png', 'public, max-age=604800'],
    };
    if (req.method === 'GET' && PWA_FILES[url.pathname]) {
      const [rel, type, cache] = PWA_FILES[url.pathname];
      try {
        const buf = fs.readFileSync(path.join(__dirname, rel));
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
        return res.end(buf);
      } catch { return sendJson(res, 404, { error: '文件不存在' }); }
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      ensureCanvases(); return sendJson(res, 200, { ok: true, name: 'memory-node-studio', nodes: db.nodes.length, canvases: db.canvases.map(c => ({ id: c.id, name: c.name, nodes: db.nodes.filter(n => n.canvasId === c.id).length })), online: presenceList(), library: ensureLibrary().length, templates: ensureTemplates().length, trash: ensureTrash().length, elements: ensureElements().length, assets: { count: assetManifest().length, approxMB: Math.round(assetManifest().reduce((a,x)=>a+x.approxBytes,0)/104857.6)/10, missing: missingAssetIds().length }, mcpAppsSpec: MCP_APPS_SPEC });
    }
    // 邀请码换短时令牌（限流）
    if (req.method === 'POST' && url.pathname === '/api/join') {
      const ip = req.socket.remoteAddress || 'unknown';
      if (rateLimited(ip)) return sendJson(res, 429, { error: '尝试太频繁，请一分钟后再试' });
      const body = await readBody(req);
      if (!isDynamicCode(body.code)) {
        const arr = joinAttempts.get(ip) || []; arr.push(now()); joinAttempts.set(ip, arr);
        return sendJson(res, 401, { error: '邀请码不对' });
      }
      const name = String(body.name || '朋友').slice(0, 60);
      const token = issueToken(name, 'user', TOKEN_TTL_MS);
      audit(name, 'join', ip); saveDb();
      return sendJson(res, 200, { token, name, expiresInHours: TOKEN_TTL_MS / 3600000 });
    }
    // MCP over HTTP
    if (req.method === 'POST' && url.pathname === '/mcp') {
      const body = await readBody(req);
      const actor = authFrom(req, url);
      const out = await handleMcp(actor, body, base);
      if (!out) { res.writeHead(202); return res.end(); }
      return sendJson(res, 200, out);
    }
    const assetMatch = url.pathname.match(/^\/assets\/([\w-]+)$/);
    if (req.method === 'GET' && assetMatch) {
      const a = (db.assets || {})[assetMatch[1]];
      if (!a) return sendJson(res, 404, { error: '素材不存在' });
      const headers = { 'Content-Type': a.mime || 'image/png', 'Cache-Control': 'public, max-age=86400' };
      if (url.searchParams.get('download') === '1') {
        const ext = { 'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp','image/gif':'.gif','audio/wav':'.wav','audio/x-wav':'.wav','audio/mpeg':'.mp3','audio/ogg':'.ogg','audio/mp4':'.m4a','audio/webm':'.webm','video/mp4':'.mp4','video/webm':'.webm' }[a.mime] || '';
        let fname = String(url.searchParams.get('name') || a.name || assetMatch[1]).replace(/[\\/\u0000-\u001f"<>|:*?]/g, '_').trim().slice(0, 80) || assetMatch[1];
        if (ext && !fname.toLowerCase().endsWith(ext)) fname += ext;
        headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`;
        headers['Cache-Control'] = 'private, no-store';
      }
      res.writeHead(200, headers);
      return res.end(Buffer.from(a.data, 'base64'));
    }
    // 以下 REST 均需鉴权
    if (url.pathname.startsWith('/api/')) {
      const actor = authFrom(req, url);
      if (!actor) return sendJson(res, 401, { error: '未鉴权：先用邀请码换令牌，或带 x-invite-code 头' });
      const body = ['POST', 'PATCH'].includes(req.method) ? await readBody(req) : {};

      if (req.method === 'GET' && url.pathname === '/api/canvas') return sendJson(res, 200, publicCanvas(url.searchParams.get('canvas')));
      if (req.method === 'GET' && url.pathname === '/api/canvases') return sendJson(res, 200, { canvases: publicCanvas().canvases });
      if (req.method === 'POST' && url.pathname === '/api/canvases') return sendJson(res, 201, createCanvas(actor.name, body.name));
      const canvasMatch = url.pathname.match(/^\/api\/canvases\/([\w-]+)$/);
      if (canvasMatch && req.method === 'PATCH') return sendJson(res, 200, renameCanvas(actor.name, canvasMatch[1], body.name));
      if (req.method === 'GET' && url.pathname === '/api/library') return sendJson(res, 200, { library: ensureLibrary() });
      if (req.method === 'POST' && url.pathname === '/api/library') return sendJson(res, 201, saveToLibrary(actor.name, body.nodeId));
      const libApply = url.pathname.match(/^\/api\/library\/([\w-]+)\/apply$/);
      if (libApply && req.method === 'POST') return sendJson(res, 201, applyLibrary(actor.name, libApply[1], body));
      const libMatch = url.pathname.match(/^\/api\/library\/([\w-]+)$/);
      if (libMatch && req.method === 'DELETE') return sendJson(res, 200, deleteLibrary(actor.name, libMatch[1]));
      if (req.method === 'GET' && url.pathname === '/api/templates') return sendJson(res, 200, { templates: ensureTemplates() });
      if (req.method === 'POST' && url.pathname === '/api/templates') return sendJson(res, 201, saveTemplate(actor.name, body));
      const tplApply = url.pathname.match(/^\/api\/templates\/([\w-]+)\/apply$/);
      if (tplApply && req.method === 'POST') return sendJson(res, 201, applyTemplate(actor.name, tplApply[1], body));
      const tplMatch = url.pathname.match(/^\/api\/templates\/([\w-]+)$/);
      if (tplMatch && req.method === 'DELETE') return sendJson(res, 200, deleteTemplate(actor.name, tplMatch[1]));
      if (req.method === 'GET' && url.pathname === '/api/elements') return sendJson(res, 200, { elements: ensureElements() });
      if (req.method === 'POST' && url.pathname === '/api/elements') return sendJson(res, 201, saveElement(actor.name, body));
      const elApply = url.pathname.match(/^\/api\/elements\/([\w-]+)\/apply$/);
      if (elApply && req.method === 'POST') return sendJson(res, 201, applyElement(actor.name, elApply[1], body));
      const elMatch = url.pathname.match(/^\/api\/elements\/([\w-]+)$/);
      if (elMatch && req.method === 'PATCH') return sendJson(res, 200, updateElement(actor.name, elMatch[1], body));
      if (elMatch && req.method === 'DELETE') return sendJson(res, 200, deleteElement(actor.name, elMatch[1]));
      if (req.method === 'GET' && url.pathname === '/api/trash') return sendJson(res, 200, { trash: ensureTrash() });
      const trashRestore = url.pathname.match(/^\/api\/trash\/([\w-]+)\/restore$/);
      if (trashRestore && req.method === 'POST') return sendJson(res, 201, restoreTrash(actor.name, trashRestore[1], body));
      const trashMatch = url.pathname.match(/^\/api\/trash\/([\w-]+)$/);
      if (trashMatch && req.method === 'DELETE') return sendJson(res, 200, deleteTrash(actor.name, trashMatch[1]));
      if (req.method === 'GET' && url.pathname === '/api/audit') return sendJson(res, 200, { audit: db.audit.slice(-200) });
      if (req.method === 'GET' && url.pathname === '/api/export') {
        const lite = url.searchParams.get('lite') === '1';
        const gzip = !lite && url.searchParams.get('gzip') === '1';
        audit(actor.name, lite ? 'export_lite' : gzip ? 'export_gzip' : 'export', `${db.nodes.length} 节点`); saveDb();
        const body = JSON.stringify(exportData(lite), null, gzip ? 0 : 2);
        if (gzip) {
          // 压缩完整备份：内容与完整备份一模一样（含全部文件），只是 gzip 后体积小约四分之一，
          // 导回时原样上传即可（导入认 .json.gz），别手动解压改名再导也行、两种都认
          const packed = zlib.gzipSync(Buffer.from(body, 'utf8'), { level: 6 });
          res.writeHead(200, { 'Content-Type': 'application/gzip',
            'Content-Disposition': `attachment; filename="memory-node-backup-${new Date().toISOString().slice(0,10)}.json.gz"`,
            'X-Backup-Uncompressed-Bytes': String(Buffer.byteLength(body)),
            'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'X-Backup-Uncompressed-Bytes' });
          return res.end(packed);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="memory-node-backup${lite ? '-lite' : ''}-${new Date().toISOString().slice(0,10)}.json"`,
          'Access-Control-Allow-Origin': '*' });
        return res.end(body);
      }
      if (req.method === 'POST' && url.pathname === '/api/import') {
        const mode = (url.searchParams.get('mode') === 'merge' || (body && body.mode === 'merge')) ? 'merge' : 'replace';
        return sendJson(res, 200, importData(actor.name, body, mode));
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
        sseClients.set(res, { name: actor.name });
        sseClients.get(res).canvasId = resolveCanvasId(url.searchParams.get('canvas'));
        res.write(`event: canvas\ndata: ${JSON.stringify(publicCanvas(sseClients.get(res).canvasId))}\n\n`);
        broadcast('presence', { online: presenceList() });
        req.on('close', () => { sseClients.delete(res); broadcast('presence', { online: presenceList() }); broadcastCanvas(); });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/agents') return sendJson(res, 200, registerAgent(body.name, body.platform));
      if (req.method === 'POST' && url.pathname === '/api/heartbeat') return sendJson(res, 200, heartbeat(actor.name));
      if (req.method === 'POST' && url.pathname === '/api/kick') return sendJson(res, 200, kickMember(actor.name, body.name));
      if (req.method === 'POST' && url.pathname === '/api/viewport') {
        const cx = Number(body.cx), cy = Number(body.cy), zoom = Number(body.zoom);
        if (![cx, cy, zoom].every(Number.isFinite) || Math.abs(cx) > 1e7 || Math.abs(cy) > 1e7 || zoom <= 0) return sendJson(res, 400, { error: '视口坐标不对' });
        const vp = { name: actor.name, canvasId: resolveCanvasId(body.canvasId), cx, cy, zoom: Math.min(2.5, Math.max(0.08, zoom)), at: now() };
        lastViewports.set(vp.canvasId + '\n' + vp.name, vp);
        broadcastViewport(body.spotlight ? 'spotlight' : 'viewport', vp, actor.name);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/viewport') {
        const vp = lastViewports.get(resolveCanvasId(url.searchParams.get('canvas')) + '\n' + String(url.searchParams.get('name') || ''));
        if (!vp) return sendJson(res, 404, { error: '对方还没报过视角，等他挪一下画布' });
        return sendJson(res, 200, vp);
      }
      if (req.method === 'POST' && url.pathname === '/api/assets') {
        const m = String(body.dataUrl || '').match(/^data:((?:image|audio|video)\/[\w.+-]+);base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return sendJson(res, 400, { error: '需要 dataUrl 图片、音频或视频' });
        if (m[2].length > 8e6) return sendJson(res, 413, { error: '素材太大（约 6MB 上限）' });
        const id = uid(); db.assets = db.assets || {}; db.assets[id] = { mime: m[1], data: m[2], name: String(body.name || '').slice(0, 120) };
        audit(actor.name, 'upload_asset', body.name || id); saveDb();
        return sendJson(res, 201, { id, url: '/assets/' + id });
      }
      if (req.method === 'POST' && url.pathname === '/api/nodes') return sendJson(res, 201, addNode(actor.name, body));
      // 批注回复串：服务端盖作者名防冒名；只能回复批注节点，删回复只能删自己的（学 TapNow）
      const replyMatch = url.pathname.match(/^\/api\/nodes\/([\w-]+)\/replies(?:\/([\w-]+))?$/);
      if (replyMatch && req.method === 'POST' && !replyMatch[2]) {
        const node = db.nodes.find(n => n.id === replyMatch[1]);
        if (!node) return sendJson(res, 404, { error: '批注不存在' });
        if (!node.meta || !node.meta.commentFor) return sendJson(res, 400, { error: '只能回复审片批注，先在节点详情贴批注' });
        const text = String(body.text || '').trim().slice(0, 300);
        if (!text) return sendJson(res, 400, { error: '回复不能为空，写清改了什么、保留什么' });
        node.meta = cleanMeta(node.meta);
        if (node.meta.commentReplies.length >= 50) return sendJson(res, 400, { error: '这条批注回复已满 50 条，改完标已改好，新的问题贴新批注' });
        node.meta.commentReplies.push({ id: uid(), author: actor.name, text, at: now() });
        node.version += 1; node.updatedAt = now();
        audit(actor.name, 'comment_reply', node.title); saveDb(); broadcastCanvas();
        return sendJson(res, 201, node);
      }
      if (replyMatch && req.method === 'PATCH' && replyMatch[2]) {
        const node = db.nodes.find(n => n.id === replyMatch[1]);
        if (!node) return sendJson(res, 404, { error: '批注不存在' });
        node.meta = cleanMeta(node.meta);
        const r = node.meta.commentReplies.find(x => x.id === replyMatch[2]);
        if (!r) return sendJson(res, 404, { error: '这条回复不存在' });
        if (r.author !== actor.name) return sendJson(res, 403, { error: '只能改自己的回复，别人的意见不能替他改' });
        const text = String(body.text || '').trim().slice(0, 300);
        if (!text) return sendJson(res, 400, { error: '回复不能为空，写清改了什么、保留什么' });
        r.text = text; r.editedAt = now();
        node.version += 1; node.updatedAt = now();
        audit(actor.name, 'comment_reply_edit', node.title); saveDb(); broadcastCanvas();
        return sendJson(res, 200, node);
      }
      if (replyMatch && req.method === 'DELETE' && replyMatch[2]) {
        const node = db.nodes.find(n => n.id === replyMatch[1]);
        if (!node) return sendJson(res, 404, { error: '批注不存在' });
        node.meta = cleanMeta(node.meta);
        const r = node.meta.commentReplies.find(x => x.id === replyMatch[2]);
        if (!r) return sendJson(res, 404, { error: '这条回复不存在' });
        if (r.author !== actor.name) return sendJson(res, 403, { error: '只能删自己的回复，别人的意见不能替他删' });
        node.meta.commentReplies = node.meta.commentReplies.filter(x => x.id !== replyMatch[2]);
        node.version += 1; node.updatedAt = now();
        audit(actor.name, 'comment_reply_delete', node.title); saveDb(); broadcastCanvas();
        return sendJson(res, 200, node);
      }
      if (req.method === 'POST' && url.pathname === '/api/create') {
        const c = localCreate(body.prompt, body.type);
        const node = addNode(actor.name, { ...c, x: body.x, y: body.y, canvasId: body.canvasId });
        if (body.parentId && db.nodes.find(n => n.id === body.parentId)) connectNodes(actor.name, body.parentId, node.id, '接着做');
        sendChat(actor.name, `生成好了「${node.title}」，已经自动放上画布`, node.canvasId);
        return sendJson(res, 201, node);
      }
      const nodeMatch = url.pathname.match(/^\/api\/nodes\/([\w-]+)$/);
      if (nodeMatch && req.method === 'PATCH') {
        const node = db.nodes.find(n => n.id === nodeMatch[1]);
        if (!node) return sendJson(res, 404, { error: '节点不存在' });
        if (body.version !== undefined && body.version !== node.version) {
          return sendJson(res, 409, { error: '节点已被别人改过，请刷新后再改', node });
        }
        for (const k of ['title', 'content', 'url', 'x', 'y']) if (body[k] !== undefined) node[k] = body[k];
        if (body.title !== undefined) node.title = String(node.title).slice(0, 120);
        if (body.content !== undefined) node.content = String(node.content).slice(0, 20000);
        if (body.url !== undefined) node.url = node.url ? String(node.url).slice(0, 2000) : '';
        if (body.status !== undefined) node.status = cleanStatus(body.status);
        if (body.meta !== undefined) node.meta = cleanMeta({ ...(node.meta || {}), ...(body.meta && typeof body.meta === 'object' ? body.meta : {}) });
        node.version += 1; node.updatedAt = now();
        audit(actor.name, 'update_node', node.title); saveDb(); broadcastCanvas();
        return sendJson(res, 200, node);
      }
      if (nodeMatch && req.method === 'DELETE') {
        const node = db.nodes.find(n => n.id === nodeMatch[1]);
        if (node && node.meta && node.meta.protect === true) return sendJson(res, 403, { error: '这个节点已锁定防误删，先在详情里取消锁定再删' });
        if (node) trashNode(actor.name, node); // 删了先进历史回收站，刷新/换设备也能恢复
        db.nodes = db.nodes.filter(n => n.id !== nodeMatch[1]);
        db.edges = db.edges.filter(e => e.from !== nodeMatch[1] && e.to !== nodeMatch[1]);
        audit(actor.name, 'delete_node', node ? node.title : nodeMatch[1]); saveDb(); broadcastCanvas();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/edges') return sendJson(res, 201, connectNodes(actor.name, body.from, body.to, body.label));
      const edgeMatch = url.pathname.match(/^\/api\/edges\/([\w-]+)$/);
      if (edgeMatch && req.method === 'DELETE') {
        const edge = db.edges.find(e => e.id === edgeMatch[1]);
        if (!edge) return sendJson(res, 404, { error: '连线不存在' });
        db.edges = db.edges.filter(e => e.id !== edgeMatch[1]);
        audit(actor.name, 'delete_edge', `${edge.from}->${edge.to}`); saveDb(); broadcastCanvas();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/messages') return sendJson(res, 201, sendChat(actor.name, body.text, body.canvasId));
      return sendJson(res, 404, { error: '未知接口' });
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    return sendJson(res, e.status || 500, { error: e.message });
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`回忆节点创作空间已启动：http://localhost:${PORT}`);
    console.log(`邀请码：${INVITE_CODE === 'memory-node' ? 'memory-node（默认值，正式用请用 INVITE_CODE 环境变量改掉）' : '（已自定义）'}`);
    console.log(`MCP HTTP：http://localhost:${PORT}/mcp ｜ MCP stdio：node mcp.js`);
  });
}
module.exports = { server, handleMcp, NODE_TYPES, NODE_TYPE_LABELS, NODE_STATUSES };
