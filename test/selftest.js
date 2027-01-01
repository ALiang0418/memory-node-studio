'use strict';
/* 自测：启动服务 → 健康检查 → 邀请码鉴权 → 加节点/聊天/连线 → SSE 实时推送 → MCP HTTP 与 stdio */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
const CODE = 'test-invite-code'; // 管理员后门码（仅 x-invite-code 头）
function dynamicCode(offsetMinutes = 0) {
  const t = new Date(Date.now() + offsetMinutes * 60000);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t);
  const m = {}; for (const p of parts) m[p.type] = p.value;
  return `${m.year}${m.month}${m.day}${m.hour}${m.minute}`;
}
const dataFile = path.join(os.tmpdir(), `memory-node-test-${Date.now()}.json`);
let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('  ✓', name); }
  else { failed++; console.log('  ✗', name, extra); }
}
async function req(pathname, opts = {}) {
  const r = await fetch(BASE + pathname, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', INVITE_CODE: CODE, DATA_FILE: dataFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', d => { serverLog += d; });
  server.stderr.on('data', d => { serverLog += d; });
  try {
    for (let i = 0; i < 50; i++) { try { const h = await req('/health'); if (h.data.ok) break; } catch { await sleep(100); } }

    console.log('[健康检查]');
    const health = await req('/health');
    check('GET /health ok', health.status === 200 && health.data.ok === true, JSON.stringify(health.data));
    const page = await fetch(BASE + '/');
    const html = await page.text();
    check('画布页面含聊天栏与创作对话框', html.includes('聊天栏') && html.includes('createBar'));

    console.log('[邀请码鉴权]');
    const noAuth = await req('/api/canvas');
    check('无令牌读画布被拒 401', noAuth.status === 401);
    const badJoin = await req('/api/join', { method: 'POST', body: JSON.stringify({ name: '路人', code: 'wrong' }) });
    check('错误邀请码被拒 401', badJoin.status === 401);
    const join = await req('/api/join', { method: 'POST', body: JSON.stringify({ name: 'ALiang', code: dynamicCode(0) }) });
    check('动态码（当前分钟）换短时令牌', join.status === 200 && !!join.data.token && join.data.expiresInHours === 24);
    const prevJoin = await req('/api/join', { method: 'POST', body: JSON.stringify({ name: '上一分钟', code: dynamicCode(-1) }) });
    check('动态码（上一分钟）可登录', prevJoin.status === 200 && !!prevJoin.data.token);
    const adminJoin = await req('/api/join', { method: 'POST', body: JSON.stringify({ name: '后门试探', code: CODE }) });
    check('管理员码不能普通登录', adminJoin.status === 401);
    const auth = { Authorization: 'Bearer ' + join.data.token };

    console.log('[节点 / 聊天 / 连线 / 版本号]');
    const n1 = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'idea', title: '第一颗星', content: '朋友都是记忆上的节点' }) });
    check('加节点署名+version=1', n1.status === 201 && n1.data.author === 'ALiang' && n1.data.version === 1);
    const created = await req('/api/create', { method: 'POST', headers: auth, body: JSON.stringify({ prompt: '写一个分镜：出租屋夜', parentId: n1.data.id }) });
    check('创作对话框生成分镜节点自动上画布', created.status === 201 && created.data.type === 'storyboard');
    const canvas1 = await req('/api/canvas', { headers: auth });
    check('生成节点已连线到父节点', canvas1.data.edges.some(e => e.from === n1.data.id && e.to === created.data.id));
    const cv = await req('/api/canvases', { method: 'POST', headers: auth, body: JSON.stringify({ name: '开篇' }) });
    check('新建画布', cv.status === 201 && !!cv.data.id && cv.data.name === '开篇');
    const nCv = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'idea', title: '外星人', canvasId: cv.data.id }) });
    const mainCv = await req('/api/canvas', { headers: auth });
    const subCv = await req('/api/canvas?canvas=' + cv.data.id, { headers: auth });
    check('多画布隔离：新画布节点不串主画布', nCv.data.canvasId === cv.data.id && subCv.data.nodes.length === 1 && !mainCv.data.nodes.some(n => n.id === nCv.data.id) && mainCv.data.canvases.length === 2);
    const cross = await req('/api/edges', { method: 'POST', headers: auth, body: JSON.stringify({ from: n1.data.id, to: nCv.data.id }) });
    check('跨画布连线被拒', cross.status === 400);
    const ren = await req('/api/canvases/' + cv.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ name: '开篇·外星人' }) });
    check('重命名画布', ren.status === 200 && ren.data.name === '开篇·外星人');
    const chat = await req('/api/messages', { method: 'POST', headers: auth, body: JSON.stringify({ text: '开张了' }) });
    check('聊天发送', chat.status === 201 && chat.data.author === 'ALiang');
    const stale = await req('/api/nodes/' + n1.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ title: '改名', version: 99 }) });
    check('旧版本号更新被拒 409', stale.status === 409);
    const fresh = await req('/api/nodes/' + n1.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ title: '第一颗星（改）', version: 1 }) });
    check('正确版本号更新成功 version=2', fresh.status === 200 && fresh.data.version === 2);
    const video = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'video', title: '成片', url: 'https://example.com/a.mp4' }) });
    check('视频节点 URL 嵌入', video.status === 201 && video.data.url.includes('.mp4'));
    check('新节点默认 status=draft 且 meta 为空', video.data.status === 'draft' && video.data.meta && video.data.meta.model === '' && video.data.meta.estCost === null);

    console.log('[流水线状态 / meta / 预算]');
        check('顶栏整理：常用一行+工具菜单分组+流水线筛选第二层+面板关闭', html.includes('id="toolsBtn"') && html.includes('id="toolsMenu"') && html.includes('创作查看') && html.includes('导出与接入') && html.includes('id="subbar"') && html.includes('id="filterToggle"') && html.includes('panelClose') && html.includes('id="checkBtn"') && html.includes('id="undoBtn"') && html.includes('Apple HIG') && html.includes('backdrop-filter:blur(20px)') && html.includes('min-height:44px'));
    check('极简模式+多画布：简洁/完整切换、画布切换器、新建/重命名、警告小红点', html.includes('body.simple') && html.includes('当前简洁模式，点切完整模式') && html.includes('id="canvasSelect"') && html.includes('新建画布') && html.includes('重命名画布') && html.includes('warnDot') && html.includes('mn_mode') && html.includes('mn_canvas'));
    check('第三轮精修：细透明滚动条/去嵌套边框/字号五级/面板互斥/同操作单入口/真在线', html.includes('::-webkit-scrollbar-thumb') && html.includes('scrollbar-color:transparent') && html.includes('--fs-display:28px') && html.includes('--fs-body:15px') && html.includes('closeAllPanels') && html.includes('openPanelOnly') && html.includes('最近活跃的 agent（不算在线）') && !html.includes('id="menuPipelineBtn"') && !html.includes('id="addNodeBtn"') && (html.match(/id="pipelineBtn"/g) || []).length === 1 && (html.match(/id="checkBtn"/g) || []).length === 1);
    check('第四轮回归：工具菜单点击处理存在、常用操作常驻顶栏、简洁模式不藏常用按钮', html.includes("$('toolsBtn').onclick") && html.includes("m.classList.toggle('open', willOpen)") && html.includes("$('filterToggle').onclick") && html.indexOf('id="pipelineBtn"') < html.indexOf('id="toolsMenu"') && html.indexOf('id="checkBtn"') < html.indexOf('id="toolsMenu"') && html.indexOf('id="chatBtn"') < html.indexOf('id="toolsMenu"') && html.indexOf('id="modeBtn"') < html.indexOf('id="toolsMenu"') && !html.includes('body.simple #pipelineBtn') && !html.includes('body.simple #checkBtn'));
    check('画布切换器显眼：顶栏带「切换画布」标签胶囊+工具菜单切换画布列表+首次提示', html.includes('class="canvasSwitch"') && html.includes('>切换画布</span>') && html.includes('id="canvasMenuList"') && html.includes('mn_canvas_hint') && html.includes('个节点）</button>'));
    check('页面含流水线条与建流水线按钮', html.includes('id="pipeline"') && html.includes('建流水线') && html.includes('未锁资产') && html.includes('未点头'));
    check('页面含节点搜索/状态筛选/导出分镜表/一致性检查', html.includes('id="searchInput"') && html.includes('Ctrl+K') && html.includes('id="statusFilter"') && html.includes('导出分镜表') && html.includes('一致性检查') && html.includes('提示词四段式自查') && html.includes('没连已锁资产'));
    check('页面含主体库/分镜宫格/时间线/风格卡/引用显示', html.includes('主体库') && html.includes('分镜宫格') && html.includes('待重跑') && html.includes('id="timeline"') && html.includes('风格卡 · 写实克制') && html.includes('引用了谁'));
    const shot = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'storyboard', title: '镜07 分镜卡', status: 'review', meta: { model: 'Seedance Mini', seconds: 5, estCost: 2.5 } }) });
    check('带 status/meta 建节点', shot.status === 201 && shot.data.status === 'review' && shot.data.meta.model === 'Seedance Mini' && shot.data.meta.seconds === 5 && shot.data.meta.estCost === 2.5 && shot.data.meta.actualCost === null);
    const approved = await req('/api/nodes/' + shot.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ status: 'approved', meta: { actualCost: 2.48 }, version: shot.data.version }) });
    check('PATCH 改状态已点头+实际花费（meta 合并保留模型）', approved.status === 200 && approved.data.status === 'approved' && approved.data.meta.actualCost === 2.48 && approved.data.meta.model === 'Seedance Mini' && approved.data.meta.estCost === 2.5);
    const badStatus = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'note', title: '非法状态', status: 'hacked', meta: { seconds: -3, estCost: 'abc', model: 'x'.repeat(200) } }) });
    check('非法 status 清洗为 draft、坏数字清空、模型截断', badStatus.data.status === 'draft' && badStatus.data.meta.seconds === null && badStatus.data.meta.estCost === null && badStatus.data.meta.model.length === 80);
    const badPatch = await req('/api/nodes/' + badStatus.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ status: 'nope', version: badStatus.data.version }) });
    check('PATCH 非法 status 清洗为 draft', badPatch.status === 200 && badPatch.data.status === 'draft');
    const pinned = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'asset', title: '定妆照防删', meta: { pin: 'red', protect: true, assetVersion: 'v2' } }) });
    check('Pin 颜色标记+锁定防误删写入 meta', pinned.status === 201 && pinned.data.meta.pin === 'red' && pinned.data.meta.protect === true && pinned.data.meta.assetVersion === 'v2');
    const badPin = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'note', title: '坏标记', meta: { pin: 'pink;evil', protect: 'yes' } }) });
    check('非法 pin/protect 清洗', badPin.data.meta.pin === '' && badPin.data.meta.protect === false);
    const multiPin = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'note', title: '多色标记', meta: { pins: ['yellow','blue','yellow','pink'] } }) });
    check('多色 Pin 存全集去重清洗、pin 为首色兼容旧数据', multiPin.status === 201 && JSON.stringify(multiPin.data.meta.pins) === '["yellow","blue"]' && multiPin.data.meta.pin === 'yellow');
    const multiPinPatch = await req('/api/nodes/' + multiPin.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ meta: { protect: true }, version: multiPin.data.version }) });
    check('PATCH 改别的字段不丢多色 Pin', JSON.stringify(multiPinPatch.data.meta.pins) === '["yellow","blue"]');
    const legacyPinPatch = await req('/api/nodes/' + multiPin.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ meta: { pin: 'red' }, version: multiPinPatch.data.version }) });
    check('旧调用只改 pin 时以 pin 为准重置多色', JSON.stringify(legacyPinPatch.data.meta.pins) === '["red"]' && legacyPinPatch.data.meta.pin === 'red');
    check('首页含多色 Pin 组条/名单定位/详情多选', html.includes('renderPinBar') && html.includes('openPinList') && html.includes('data-dpin') && html.includes('一个节点可打多色'));
    const delProtected = await req('/api/nodes/' + pinned.data.id, { method: 'DELETE', headers: auth });
    check('锁定节点删除被拒 403', delProtected.status === 403);
    const unprotect = await req('/api/nodes/' + pinned.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ meta: { protect: false }, version: pinned.data.version }) });
    const delAfter = await req('/api/nodes/' + pinned.data.id, { method: 'DELETE', headers: auth });
    check('取消锁定后可删、pin 在 PATCH 合并保留', unprotect.data.meta.pin === 'red' && unprotect.data.meta.assetVersion === 'v2' && delAfter.status === 200);
    check('首页含 Pin/锁定防误删文案', html.includes('颜色标记 Pin') && html.includes('锁定防误删'));
    check('首页含 Shift 多选批量标记/Pin组条/F看全图', html.includes('batchBar') && html.includes('批量加标记') && html.includes('已锁/已点头不批量') && html.includes('id="pinBar"') && html.includes('看全图 F'));
    check('首页含 Shift 框选与整组拖动', html.includes('id="boxSel"') && html.includes('finishBoxSelect') && html.includes('整组一起挪') && html.includes('dragging.group'));

    console.log('[SSE 实时推送]');
    const sseText = await new Promise(async (resolve) => {
      const ctrl = new AbortController();
      const r = await fetch(BASE + '/api/events?token=' + join.data.token, { signal: ctrl.signal });
      const reader = r.body.getReader();
      let buf = '';
      const timer = setTimeout(() => { ctrl.abort(); resolve(buf); }, 4000);
      (async () => {
        await sleep(300);
        await req('/api/messages', { method: 'POST', headers: auth, body: JSON.stringify({ text: '实时消息测试' }) });
      })();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += Buffer.from(value).toString();
          if (buf.includes('实时消息测试')) { clearTimeout(timer); ctrl.abort(); resolve(buf); break; }
        }
      } catch { resolve(buf); }
    });
    check('SSE 收到实时聊天推送', sseText.includes('实时消息测试'));
    check('SSE 含在线人数', sseText.includes('ALiang'));

    console.log('[agent 独立令牌 + 审计]');
    const reg = await req('/api/agents', { method: 'POST', headers: { 'x-invite-code': CODE }, body: JSON.stringify({ name: 'WorkBuddy小助手', platform: 'WorkBuddy' }) });
    check('agent 登记领独立令牌', reg.status === 200 && !!reg.data.token);
    const agentNode = await req('/api/nodes', { method: 'POST', headers: { Authorization: 'Bearer ' + reg.data.token }, body: JSON.stringify({ type: 'script', title: '她写的剧本', content: '…' }) });
    check('agent 用独立令牌加节点并署名', agentNode.status === 201 && agentNode.data.author === 'WorkBuddy小助手');
    const audit = await req('/api/audit', { headers: auth });
    check('审计日志有记录', audit.data.audit.length >= 5 && audit.data.audit.some(a => a.action === 'add_node'));


    console.log('[踢人 / 移除成员]');
    check('页面含在线成员面板与移除按钮', html.includes('presencePanel') && html.includes('移除') && html.includes('你已被移除出空间'));
    const kickNoAuth = await req('/api/kick', { method: 'POST', body: JSON.stringify({ name: 'WorkBuddy小助手' }) });
    check('未鉴权踢人被拒 401', kickNoAuth.status === 401);
    const kickSelf = await req('/api/kick', { method: 'POST', headers: auth, body: JSON.stringify({ name: 'ALiang' }) });
    check('不能移除自己 400', kickSelf.status === 400);
    const kickGhost = await req('/api/kick', { method: 'POST', headers: auth, body: JSON.stringify({ name: '不存在的人' }) });
    check('移除不存在成员 404', kickGhost.status === 404);
    const kickAgent = await req('/api/kick', { method: 'POST', headers: auth, body: JSON.stringify({ name: 'WorkBuddy小助手' }) });
    check('移除 agent 作废令牌', kickAgent.status === 200 && kickAgent.data.revokedTokens >= 1, JSON.stringify(kickAgent.data));
    const agentAfterKick = await req('/api/canvas', { headers: { Authorization: 'Bearer ' + reg.data.token } });
    check('被移除 agent 令牌失效 401', agentAfterKick.status === 401);
    const canvasAfterAgentKick = await req('/api/canvas', { headers: auth });
    check('被移除 agent 显示离线', canvasAfterAgentKick.data.agents.find(a => a.name === 'WorkBuddy小助手').online === false);
    // 成员在线时被踢：SSE 收到 kicked 并断开，令牌失效，在线列表消失
    const guest = await req('/api/join', { method: 'POST', body: JSON.stringify({ name: '访客乙', code: dynamicCode(0) }) });
    const guestAuth = { Authorization: 'Bearer ' + guest.data.token };
    const kickedSse = await new Promise(async (resolve) => {
      const ctrl = new AbortController();
      const r = await fetch(BASE + '/api/events?token=' + guest.data.token, { signal: ctrl.signal });
      const reader = r.body.getReader();
      let buf = '';
      const timer = setTimeout(() => { ctrl.abort(); resolve(buf); }, 5000);
      (async () => {
        await sleep(300);
        const k = await req('/api/kick', { method: 'POST', headers: auth, body: JSON.stringify({ name: '访客乙' }) });
        check('移除在线成员断开 SSE', k.status === 200 && k.data.disconnected >= 1 && k.data.revokedTokens >= 1, JSON.stringify(k.data));
        check('踢人后在线列表无访客乙', !k.data.online.includes('访客乙'));
      })();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += Buffer.from(value).toString();
          if (buf.includes('event: kicked')) { /* 等服务端关流 */ }
        }
      } catch { /* abort */ }
      clearTimeout(timer); resolve(buf);
    });
    check('被踢者 SSE 收到 kicked 事件', kickedSse.includes('event: kicked') && kickedSse.includes('你已被移除出空间'));
    const guestAfterKick = await req('/api/canvas', { headers: guestAuth });
    check('被移除成员令牌失效 401', guestAfterKick.status === 401);
    const auditKick = await req('/api/audit', { headers: auth });
    check('踢人记审计', auditKick.data.audit.some(a => a.action === 'kick' && a.actor === 'ALiang' && a.detail.includes('访客乙')));

    console.log('[数据导出 / 导入]');
    const noAuthExport = await req('/api/export');
    check('未鉴权导出被拒 401', noAuthExport.status === 401);
    const exp = await req('/api/export', { headers: auth });
    check('导出含节点/连线且不含令牌', exp.status === 200 && exp.data.nodes.length >= 4 && exp.data.edges.length >= 1 && !JSON.stringify(exp.data).includes('tokens'));
    const impBad = await req('/api/import', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'replace', data: { foo: 1 } }) });
    check('坏备份导入被拒 400', impBad.status === 400);
    const imp = await req('/api/import', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'replace', data: exp.data }) });
    check('导入覆盖恢复成功', imp.status === 200 && imp.data.totalNodes === exp.data.nodes.length);
    const impMerge = await req('/api/import', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'merge', data: exp.data }) });
    check('导入 merge 不重复加节点', impMerge.status === 200 && impMerge.data.addedNodes === 0);
    const lite = await req('/api/export?lite=1', { headers: auth });
    check('轻量备份不含资产本体只带清单', lite.status === 200 && lite.data.lite === true && Object.keys(lite.data.assets || {}).length === 0 && Array.isArray(lite.data.assetManifest) && lite.data.nodes.length === exp.data.nodes.length);
    const impLite = await req('/api/import', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'replace', data: lite.data }) });
    check('轻量备份导入保留现有资产并报缺失数', impLite.status === 200 && impLite.data.lite === true && typeof impLite.data.missingAssets === 'number');
    check('页面含轻量备份入口与缺图提醒', html.includes('exportLiteBtn') && html.includes('不含图片/音频文件本体'));
    const gzRes = await fetch(BASE + '/api/export?gzip=1', { headers: auth });
    const gzBuf = Buffer.from(await gzRes.arrayBuffer());
    const gzData = JSON.parse(zlib.gunzipSync(gzBuf).toString('utf8'));
    check('压缩完整备份是 gzip 且内容与完整备份一致', gzRes.status === 200 && gzBuf[0] === 0x1f && gzBuf[1] === 0x8b && gzData.nodes.length === exp.data.nodes.length && (gzRes.headers.get('content-disposition') || '').includes('.json.gz'));
    const impGz = await fetch(BASE + '/api/import?mode=replace', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/gzip', 'Content-Encoding': 'gzip' }, body: gzBuf });
    const impGzData = await impGz.json().catch(() => ({}));
    check('压缩备份原样上传导回成功', impGz.status === 200 && impGzData.totalNodes === exp.data.nodes.length, JSON.stringify(impGzData));
    const impBadGz = await fetch(BASE + '/api/import?mode=replace', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/gzip', 'Content-Encoding': 'gzip' }, body: Buffer.from('not-a-gzip') });
    check('坏压缩包导入被拒 400 不冲画布', impBadGz.status === 400);
    check('页面含压缩备份入口与 .gz 导入', html.includes('exportGzipBtn') && html.includes('.json.gz') && html.includes("Content-Encoding': 'gzip'"));
    const canvasAfter = await req('/api/canvas', { headers: auth });
    check('导入后全部画布节点齐全', canvasAfter.data.canvases.reduce((a,c)=>a+c.nodes,0) === exp.data.nodes.length && exp.data.canvases.length >= 2);
    const shotAfter = canvasAfter.data.nodes.find(n => n.title === '镜07 分镜卡');
    check('导出导入保留 status/meta', !!shotAfter && shotAfter.status === 'approved' && shotAfter.meta.model === 'Seedance Mini' && shotAfter.meta.actualCost === 2.48);
    check('render.yaml 存在且含 free/healthCheck', (() => { try { const y = fs.readFileSync(path.join(__dirname, '..', 'render.yaml'), 'utf8'); return y.includes('plan: free') && y.includes('healthCheckPath: /health') && y.includes('sync: false'); } catch { return false; } })());
    check('页面含小地图/复制节点（副本重置草稿）', html.includes('id="minimap"') && html.includes('renderMinimap') && html.includes('duplicateNode') && html.includes("status:'draft'") && html.includes('不能继承已锁'));
    check('页面含 Ctrl+C/Ctrl+V 复制粘贴整链（内部连线/草稿起步/截图粘贴优先）', html.includes('id="batchCopy"') && html.includes('id="pasteBtn"') && html.includes('copySelectedNodes') && html.includes('pasteNodes') && html.includes('nodeClipboard') && html.includes('截图后 Ctrl+V 仍优先贴图') && html.includes('粘贴复制的节点 Ctrl+V'));
    check('页面含双击空白加节点/建下游（草稿起步）', html.includes('id="quickAdd"') && html.includes('quickAddPos') && html.includes('NEXT_TYPE') && html.includes('dDownstream') && html.includes('双击画布空白处'));
    check('页面含空状态/头像/导出按钮', html.includes('画布还是空的') && html.includes('avatars') && html.includes('exportBtn'));
    check('页面含时间线拖拽排序持久化（只调顺序不动源节点）', html.includes('byTimeline') && html.includes('saveTimelineOrder') && html.includes('tlOrder') && html.includes('拖片段左右调序'));
    check('页面含版本对比/资产版本号/四件套粗查（选定稿版别混用旧版）', html.includes('id="batchCompare"') && html.includes('openCompare') && html.includes('assetVersion') && html.includes('subjectKit') && html.includes('四件套粗查') && html.includes('旧版归档'));
    check('页面含撤销/重做（只撤自己的操作，不用整画布快照）', html.includes('id="undoBtn"') && html.includes('id="redoBtn"') && html.includes('runHistory') && html.includes('recordHistory') && html.includes('只撤自己的，不动朋友的改动') && html.includes('idRemap'));
    const edgeDel = await req('/api/edges', { method: 'POST', headers: auth, body: JSON.stringify({ from: n1.data.id, to: video.data.id, label: '撤销测试连线' }) });
    const edgeGone = await req('/api/edges/' + edgeDel.data.id, { method: 'DELETE', headers: auth });
    const edgeGone2 = await req('/api/edges/' + edgeDel.data.id, { method: 'DELETE', headers: auth });
    check('删除连线接口（撤销连线用）：删掉后 404', edgeDel.status === 201 && edgeGone.status === 200 && edgeGone2.status === 404);
    check('页面含下游影响提示/标下游待重审（只打标记不改状态）', html.includes('id="dImpact"') && html.includes('id="dMarkStale"') && html.includes('改这里会影响全部下游') && html.includes("meta:{ pin:'red' }") && html.includes('不动已锁/已点头'));
    check('页面含开工三步自查（确认镜头/准备资产/合成提示词，只查不改）', html.includes('id="checkBtn"') && html.includes('buildPreflight') && html.includes('确认镜头') && html.includes('准备资产') && html.includes('合成提示词') && html.includes('先补完再谈付费生成') && html.includes('开工三步自查'));
    check('页面含新手引导（可跳过可重看，只本机记看过不塞教程节点）', html.includes('id="tour"') && html.includes('TOUR_STEPS') && html.includes('mn_tour_done') && html.includes('？新手引导') && html.includes('先锁资产，再谈生成') && html.includes('没点头不生成'));
    check('页面含拖文件/粘贴上画布（学 TapNow 拖拽 Ctrl+V 成节点，草稿起步）', html.includes('id="dropHint"') && html.includes('handleDroppedFiles') && html.includes('fileToNode') && html.includes('Ctrl+V 粘贴成节点') && html.includes('草稿待审'));
    const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const up = await req('/api/assets', { method: 'POST', headers: auth, body: JSON.stringify({ dataUrl: png1x1, name: '拖入参考图.png' }) });
    const assetGet = up.data.url ? await fetch(BASE + up.data.url) : null;
    check('拖入图片自托管上传并可取回（/api/assets → /assets/:id 200）', up.status === 201 && !!up.data.url && assetGet && assetGet.status === 200);
    const upVideo = await req('/api/assets', { method: 'POST', headers: auth, body: JSON.stringify({ dataUrl: 'data:video/mp4;base64,AAAA', name: '探针.mp4' }) });
    check('视频自托管上传（/api/assets 接受 video/mp4）', upVideo.status === 201 && !!upVideo.data.url);
    const badUp = await req('/api/assets', { method: 'POST', headers: auth, body: JSON.stringify({ dataUrl: 'data:text/plain;base64,aGk=' }) });
    check('非图片 dataUrl 上传被拒 400', badUp.status === 400);
    check('页面含批量下载源文件（多选逐个下本站文件，外链跳过防跳走画布）', html.includes('id="batchDownload"') && html.includes('downloadableSelected') && html.includes('批量下载源文件') && html.includes('外链跳过'));
    const dlGet = up.data.url ? await fetch(BASE + up.data.url + '?download=1&name=' + encodeURIComponent('主角定妆/正脸')) : null;
    check('源文件下载带附件头与清洗后文件名（斜杠换下划线、补扩展名）', !!dlGet && dlGet.status === 200 && decodeURIComponent(dlGet.headers.get('content-disposition') || '').includes('attachment') && decodeURIComponent(dlGet.headers.get('content-disposition') || '').includes('主角定妆_正脸.png'), dlGet && dlGet.headers.get('content-disposition'));
    check('页面含单节点下载源文件（详情+大图都能下单个，手机不用多选，外链不直接下）', html.includes('id="dDownload"') && html.includes('id="lbDownload"') && html.includes('downloadNodeSource') && html.includes('下载这一格源文件') && html.includes('先点保存再下载'));
    check('页面含宫格单格放大预览/上一格下一格/回宫格（逐格审不用反复定位）', html.includes('data-preview') && html.includes('放大预览') && html.includes('id="lbPrev"') && html.includes('id="lbNext"') && html.includes('回宫格') && html.includes('lbStep'));
    check('页面含预览内标废/取消重跑（点两次确认防误触，只标问题这一格）', html.includes('id="lbFailToggle"') && html.includes('lbFailArmed') && html.includes('再点一次确认标废') && html.includes('只标问题这一格') && html.includes('disarmLbFail'));
    check('页面含标废附原因（预览填原因+快捷词/待重跑清单改原因/详情字段/导出带原因）', html.includes('id="lbFailReason"') && html.includes('data-failchip') && html.includes('data-failreason') && html.includes('id="dFailReason"') && html.includes('废片原因') && html.includes('没填废片原因'));
    const failNode = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'video', title: '镜99 废片', status: 'failed', meta: { failReason: '  床位漂移；半支笔敲键盘  ' } }) });
    check('废片原因存入 meta 并清洗空白', failNode.status === 201 && failNode.data.meta.failReason === '床位漂移；半支笔敲键盘', JSON.stringify(failNode.data));
    const failLib = await req('/api/library', { method: 'POST', headers: auth, body: JSON.stringify({ nodeId: failNode.data.id }) });
    check('废片存入素材库不带废片原因（副本别继承）', failLib.status === 201 && failLib.data.meta.failReason === '', JSON.stringify(failLib.data));
    await req('/api/library/' + failLib.data.id, { method: 'DELETE', headers: auth });
    check('页面含废片原因分类统计（点类别筛选/自查报最多一类/导出带统计）', html.includes('failReasonStats') && html.includes('data-failcat') && html.includes('废片原因分类统计') && html.includes('最多一类是'));
    check('页面含手机底部抽屉下滑收起（贴底/把手/滑过72px收起，桌面不生效）', html.includes('手机端底部抽屉') && html.includes('closeSheet') && html.includes('dy > 72') && html.includes('innerWidth > 860') && html.includes('72dvh'));
    check('页面含抽屉半展开/全展开两档（点把手切换/上滑全展开/全展开下滑先回半展开）', html.includes('sheetFull') && html.includes('抽屉两档') && html.includes("classList.toggle('sheetFull')") && html.includes('dy < -48') && html.includes('calc(100dvh - 64px)'));
    check('页面含音频/独立音轨（拖入成节点、连镜头、合成别漏音轨）', html.includes('id="audioTrack"') && html.includes('独立音轨') && html.includes("audio:'音频'") && html.includes('音频未连分镜/视频'));
    const wavHead = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
    const upAudio = await req('/api/assets', { method: 'POST', headers: auth, body: JSON.stringify({ dataUrl: wavHead, name: '配音试听.wav' }) });
    const audioGet = upAudio.data.url ? await fetch(BASE + upAudio.data.url) : null;
    check('拖入音频自托管上传并可取回（audio/wav 200）', upAudio.status === 201 && !!upAudio.data.url && audioGet && audioGet.status === 200 && (audioGet.headers.get('content-type') || '').includes('audio/wav'));
    const audioNode = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'audio', title: '镜01 配音', content: '用途：配音\n台词/字幕：你好', url: upAudio.data.url, status: 'draft' }) });
    check('音频节点类型不被降级成笔记', audioNode.status === 201 && audioNode.data.type === 'audio');
    check('页面含字幕导出 SRT（台词行/时间码/估时校时提示）', html.includes('id="srtBtn"') && html.includes('buildSrt') && html.includes('导出字幕 SRT') && html.includes('对着配音校时') && html.includes('subtitleLines'));
    check('页面含字幕校时回写（贴回 SRT 预览匹配/确认才写/没匹配不硬塞）', html.includes('id="srtImportBtn"') && html.includes('字幕校时回写') && html.includes('parseSrt') && html.includes('planSrtWriteback') && html.includes('预览匹配') && html.includes('确认回写') && html.includes('不会硬塞'));

    console.log('[素材库跨画布复用]');
    check('页面含素材库（存入/放到当前画布/L 快捷键，草稿起步不继承已锁）', html.includes('id="libraryPanel"') && html.includes('素材库 · 跨画布复用') && html.includes('id="dLibrary"') && html.includes('id="batchLibrary"') && html.includes('renderLibrary') && html.includes('放到当前画布') && html.includes("ev.key.toLowerCase() !== 'l'"));
    const libSave = await req('/api/library', { method: 'POST', headers: auth, body: JSON.stringify({ nodeId: shot.data.id }) });
    check('存入素材库（快照带来源画布，实际花费清零）', libSave.status === 201 && libSave.data.title === '镜07 分镜卡' && libSave.data.sourceCanvasName === '主画布' && libSave.data.meta.actualCost === null && libSave.data.meta.model === 'Seedance Mini', JSON.stringify(libSave.data));
    const libDup = await req('/api/library', { method: 'POST', headers: auth, body: JSON.stringify({ nodeId: shot.data.id }) });
    check('相同快照不重复存', libDup.status === 201 && libDup.data.existed === true && libDup.data.id === libSave.data.id);
    const libList = await req('/api/library', { headers: auth });
    check('素材库列表只有一份', libList.status === 200 && libList.data.library.length === 1);
    const libApply = await req('/api/library/' + libSave.data.id + '/apply', { method: 'POST', headers: auth, body: JSON.stringify({ canvasId: cv.data.id, x: 10, y: 20 }) });
    check('素材放到别的画布：草稿起步不继承已点头/实际花费', libApply.status === 201 && libApply.data.canvasId === cv.data.id && libApply.data.status === 'draft' && libApply.data.meta.actualCost === null && libApply.data.meta.model === 'Seedance Mini', JSON.stringify(libApply.data));
    const expLib = await req('/api/export', { headers: auth });
    check('导出备份含素材库', expLib.status === 200 && Array.isArray(expLib.data.library) && expLib.data.library.length === 1 && expLib.data.formatVersion === 6);
    const oldBackup = { ...expLib.data }; delete oldBackup.library;
    const impOld = await req('/api/import', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'replace', data: oldBackup }) });
    const libAfterOld = await req('/api/library', { headers: auth });
    check('旧备份（无素材库字段）导入不误删素材库', impOld.status === 200 && libAfterOld.data.library.length === 1);
    const libDel = await req('/api/library/' + libSave.data.id, { method: 'DELETE', headers: auth });
    const libApplyGone = await req('/api/library/' + libSave.data.id + '/apply', { method: 'POST', headers: auth, body: JSON.stringify({ canvasId: cv.data.id }) });
    check('移出素材库后取用 404（画布节点不动）', libDel.status === 200 && libApplyGone.status === 404);

    console.log('[整组模板存取]');
    check('页面含整组模板（存为整组模板/应用到当前画布/内部连线保留）', html.includes('id="batchTemplate"') && html.includes('存为整组模板') && html.includes('id="templateList"') && html.includes('应用到当前画布') && html.includes('renderTemplates') && html.includes('内部连线保留'));
    const tplOne = await req('/api/templates', { method: 'POST', headers: auth, body: JSON.stringify({ name: '单个', nodeIds: [n1.data.id] }) });
    check('整组模板至少2个节点（单个被拒400）', tplOne.status === 400);
    const tplCross = await req('/api/templates', { method: 'POST', headers: auth, body: JSON.stringify({ name: '跨画布', nodeIds: [n1.data.id, nCv.data.id] }) });
    check('跨画布节点不能存同一模板400', tplCross.status === 400);
    const tplSave = await req('/api/templates', { method: 'POST', headers: auth, body: JSON.stringify({ name: '开篇三件套', nodeIds: [n1.data.id, created.data.id, shot.data.id] }) });
    check('存整组模板（3节点+内部连线，实际花费清零）', tplSave.status === 201 && tplSave.data.nodes.length === 3 && tplSave.data.edges.length >= 1 && tplSave.data.nodes.every(n => n.meta.actualCost === null), JSON.stringify(tplSave.data).slice(0, 300));
    const tplApply = await req('/api/templates/' + tplSave.data.id + '/apply', { method: 'POST', headers: auth, body: JSON.stringify({ canvasId: cv.data.id, x: 500, y: 500 }) });
    check('模板应用到别的画布：整组草稿+内部连线重建+相对位置保留', tplApply.status === 201 && tplApply.data.nodes.length === 3 && tplApply.data.nodes.every(n => n.canvasId === cv.data.id && n.status === 'draft') && tplApply.data.edges.length === tplSave.data.edges.length && tplApply.data.nodes.some(n => n.x >= 500), JSON.stringify(tplApply.data).slice(0, 300));
    const expTpl = await req('/api/export', { headers: auth });
    check('导出备份含整组模板', expTpl.status === 200 && Array.isArray(expTpl.data.templates) && expTpl.data.templates.length === 1);
    const oldNoTpl = { ...expTpl.data }; delete oldNoTpl.templates;
    const impNoTpl = await req('/api/import', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'replace', data: oldNoTpl }) });
    const tplAfterOld = await req('/api/templates', { headers: auth });
    check('旧备份（无模板字段）导入不误删模板', impNoTpl.status === 200 && tplAfterOld.data.templates.length === 1);
    const tplDel = await req('/api/templates/' + tplSave.data.id, { method: 'DELETE', headers: auth });
    const tplApplyGone = await req('/api/templates/' + tplSave.data.id + '/apply', { method: 'POST', headers: auth, body: JSON.stringify({}) });
    check('删模板后应用404（画布节点不动）', tplDel.status === 200 && tplApplyGone.status === 404);

    console.log('[历史回收站]');
    check('页面含历史回收站（删掉找回/恢复草稿/彻底删除）', html.includes('id="trashBtn"') && html.includes('data-lib-tab="trash"') && html.includes('renderTrash') && html.includes('恢复到当前画布') && html.includes('会进历史回收站'));
    check('素材库四页签（素材/主体包/整组模板/回收站一次只看一类+计数+回收站直达）', ['library','elements','templates','trash'].every(t => html.includes('data-lib-tab="' + t + '"') && html.includes('data-lib-section="' + t + '"') && html.includes('data-lib-count="' + t + '"')) && html.includes('setLibraryTab') && html.includes('updateLibraryTabCounts') && html.includes("setLibraryTab('trash')") && html.includes('.libSection.on'));
    check('回收站按类型/画布筛选+日期分组+多选一起恢复下载', html.includes('id="trashFilters"') && html.includes('data-trash-type') && html.includes('data-trash-scope') && html.includes('trashDayLabel') && html.includes('一起恢复到当前画布') && html.includes('trashBatchDownload'));
    const trashNode = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'image', title: '误删的定妆图', content: '主角正脸 v2', status: 'locked', meta: { model: 'Seedream', actualCost: 0.13, assetVersion: 'v2' } }) });
    const trashDel = await req('/api/nodes/' + trashNode.data.id, { method: 'DELETE', headers: auth });
    const trashList = await req('/api/trash', { headers: auth });
    const trashItem = (trashList.data.trash || []).find(it => it.title === '误删的定妆图');
    check('删节点进回收站（带来源画布/删前状态/实际花费保留）', trashDel.status === 200 && !!trashItem && trashItem.sourceCanvasName === '主画布' && trashItem.originalStatus === 'locked' && trashItem.meta.actualCost === 0.13, JSON.stringify(trashItem));
    const expTrash = await req('/api/export', { headers: auth });
    check('导出备份含回收站', expTrash.status === 200 && Array.isArray(expTrash.data.trash) && expTrash.data.trash.some(it => it.id === trashItem.id));
    const oldNoTrash = { ...expTrash.data }; delete oldNoTrash.trash;
    const impNoTrash = await req('/api/import', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'replace', data: oldNoTrash }) });
    const trashAfterOld = await req('/api/trash', { headers: auth });
    check('旧备份（无回收站字段）导入不误删回收站', impNoTrash.status === 200 && trashAfterOld.data.trash.some(it => it.id === trashItem.id));
    const trashRestore = await req('/api/trash/' + trashItem.id + '/restore', { method: 'POST', headers: auth, body: JSON.stringify({ canvasId: cv.data.id, x: 30, y: 40 }) });
    check('恢复到别的画布：草稿起步不继承已锁，版本号/实际花费保留', trashRestore.status === 201 && trashRestore.data.canvasId === cv.data.id && trashRestore.data.status === 'draft' && trashRestore.data.meta.assetVersion === 'v2' && trashRestore.data.meta.actualCost === 0.13, JSON.stringify(trashRestore.data));
    const trashRestoreGone = await req('/api/trash/' + trashItem.id + '/restore', { method: 'POST', headers: auth, body: JSON.stringify({}) });
    check('恢复后回收站快照移除，再恢复404', trashRestoreGone.status === 404);
    const trashNode2 = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'note', title: '真不要了', content: '删干净' }) });
    await req('/api/nodes/' + trashNode2.data.id, { method: 'DELETE', headers: auth });
    const trashList2 = await req('/api/trash', { headers: auth });
    const trashItem2 = (trashList2.data.trash || []).find(it => it.title === '真不要了');
    const trashPurge = await req('/api/trash/' + trashItem2.id, { method: 'DELETE', headers: auth });
    const trashPurgeGone = await req('/api/trash/' + trashItem2.id + '/restore', { method: 'POST', headers: auth, body: JSON.stringify({}) });
    check('彻底删除后恢复404', trashPurge.status === 200 && trashPurgeGone.status === 404);

    console.log('[主体参考包 Elements]');
    check('页面含主体参考包（存为主体参考包/复制 @引用清单/身份服装拆分）', html.includes('id="batchElement"') && html.includes('存为主体参考包') && html.includes('id="elementList"') && html.includes('复制 @引用清单') && html.includes('renderElements') && html.includes('换装只换服装那张') && html.includes('data-el-role') && html.includes('data-el-move') && html.includes('改名/必须保留') && html.includes('patchElement') && html.includes('data-el-addselected') && html.includes('把当前多选加入此包') && html.includes('elementAddIds') && html.includes('把选中节点加入此包') && html.includes('data-el-create-single') && html.includes('用选中节点新建主体参考包'));
    const elFace = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'image', title: '主角正脸定妆', content: '纯白背景正脸特写', status: 'locked', meta: { assetVersion: 'v2', actualCost: 0.13 } }) });
    const elOutfit = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'image', title: '主角校服 W01', content: '蓝黄校服正面', status: 'locked' }) });
    const elScene = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'image', title: '宿舍场景', content: '夜里宿舍背景', status: 'locked' }) });
    const elSave = await req('/api/elements', { method: 'POST', headers: auth, body: JSON.stringify({ name: '主角', preserve: '棕色扎发、蓝黄校服不能改', nodeIds: [elFace.data.id, elOutfit.data.id, elScene.data.id] }) });
    check('存主体参考包（角色自动分类定脸/服装造型/场景，实际花费清零）', elSave.status === 201 && elSave.data.refs.map(r => r.role).join('/') === '定脸/服装造型/场景' && elSave.data.refs.every(r => r.meta.actualCost === null), JSON.stringify(elSave.data).slice(0, 300));
    check('@引用清单含主体名/必须保留/按角色清单', !!elSave.data.citation && elSave.data.citation.includes('@主角') && elSave.data.citation.includes('必须保留：棕色扎发') && elSave.data.citation.includes('[定脸] 主角正脸定妆') && elSave.data.citation.includes('[服装造型]'));
    const elCross = await req('/api/elements', { method: 'POST', headers: auth, body: JSON.stringify({ name: '跨画布主体', nodeIds: [elFace.data.id, nCv.data.id] }) });
    check('跨画布节点不能存同一主体包400', elCross.status === 400);
    const elApply = await req('/api/elements/' + elSave.data.id + '/apply', { method: 'POST', headers: auth, body: JSON.stringify({ canvasId: cv.data.id, x: 700, y: 700 }) });
    check('主体包应用到别的画布：汇总+参考整组草稿+按角色连线', elApply.status === 201 && elApply.data.nodes.length === 4 && elApply.data.nodes.every(n => n.canvasId === cv.data.id && n.status === 'draft') && elApply.data.edges.length === 3 && elApply.data.edges.some(e => e.label === '定脸') && elApply.data.nodes[0].title.includes('@主角'), JSON.stringify(elApply.data).slice(0, 300));
    const expEl = await req('/api/export', { headers: auth });
    check('导出备份含主体参考包', expEl.status === 200 && Array.isArray(expEl.data.elements) && expEl.data.elements.length === 1 && expEl.data.elements[0].refs.length === 3);
    const oldNoEl = { ...expEl.data }; delete oldNoEl.elements;
    const impNoEl = await req('/api/import', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'replace', data: oldNoEl }) });
    const elAfterOld = await req('/api/elements', { headers: auth });
    check('旧备份（无主体包字段）导入不误删主体包', impNoEl.status === 200 && elAfterOld.data.elements.length === 1);
    const elRefs = elSave.data.refs;
    check('主体包参考带稳定 id（逐张编辑对位）', elRefs.every(r => !!r.id) && new Set(elRefs.map(r => r.id)).size === 3);
    const elPatch = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ name: '主角定稿', preserve: '棕色扎发不能改，换装只换服装', refs: [{ id: elRefs[1].id, role: '服装造型' }, { id: elRefs[0].id, role: '定脸' }, { id: elRefs[2].id, role: '只借光线色调' }] }) });
    check('主体包逐张改角色/排序/改名（引用清单同步更新）', elPatch.status === 200 && elPatch.data.name === '主角定稿' && elPatch.data.refs.map(r => r.role).join('/') === '服装造型/定脸/只借光线色调' && elPatch.data.citation.includes('@主角定稿') && elPatch.data.citation.includes('1. [服装造型]') && elPatch.data.citation.includes('[只借光线色调] 宿舍场景'), JSON.stringify(elPatch.data).slice(0, 300));
    const elPatchBadRole = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ refs: [{ id: elRefs[0].id, role: '乱标' }] }) });
    const elPatchUnknown = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ refs: [{ id: 'no-such-ref', role: '定脸' }] }) });
    const elPatchEmpty = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ refs: [] }) });
    const elPatchDup = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ refs: [{ id: elRefs[0].id }, { id: elRefs[0].id }] }) });
    check('主体包编辑拦截乱角色/未知参考/空包/重复参考', elPatchBadRole.status === 400 && elPatchUnknown.status === 400 && elPatchEmpty.status === 400 && elPatchDup.status === 400);
    const elPatchRemove = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ refs: [{ id: elRefs[0].id, role: '定脸' }, { id: elRefs[1].id, role: '服装造型' }] }) });
    check('主体包移除单张参考（剩定脸+服装，画布原节点不动）', elPatchRemove.status === 200 && elPatchRemove.data.refs.length === 2 && !elPatchRemove.data.citation.includes('宿舍场景'));
    const elExpr = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'image', title: '主角表情图', content: '喜怒哀乐表情', status: 'locked', meta: { actualCost: 0.2 } }) });
    const elAdd = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ addNodeIds: [elExpr.data.id, elFace.data.id] }) });
    check('主体包追加画布节点（新参考自动标表情、已在包里的跳过、花费清零）', elAdd.status === 200 && elAdd.data.refs.length === 3 && elAdd.data.refs[2].title === '主角表情图' && elAdd.data.refs[2].role === '表情' && elAdd.data.refs[2].meta.actualCost === null && elAdd.data.citation.includes('[表情] 主角表情图'), JSON.stringify(elAdd.data).slice(0, 300));
    const elAddDup = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ addNodeIds: [elExpr.data.id] }) });
    const elAddUnknown = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ addNodeIds: ['no-such-node'] }) });
    const elAddCross = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ addNodeIds: [elExpr.data.id, nCv.data.id] }) });
    const elAddBadRole = await req('/api/elements/' + elSave.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ addNodeIds: [elScene.data.id], roles: { [elScene.data.id]: '乱标' } }) });
    check('主体包追加拦截全重复/未知节点/跨画布混加/乱角色', elAddDup.status === 400 && elAddUnknown.status === 404 && elAddCross.status === 400 && elAddBadRole.status === 400);
    const elSingle = await req('/api/elements', { method: 'POST', headers: auth, body: JSON.stringify({ name: '单选主角', preserve: '手机单选先建包', nodeIds: [elScene.data.id] }) });
    check('主体包单选建包（手机不用 Shift，先一张后逐个追加）', elSingle.status === 201 && elSingle.data.refs.length === 1 && elSingle.data.refs[0].role === '场景', JSON.stringify(elSingle.data).slice(0, 300));
    const elSingleDel = await req('/api/elements/' + elSingle.data.id, { method: 'DELETE', headers: auth });
    check('单选主体包可删除（不影响原包）', elSingleDel.status === 200);
    const elDel = await req('/api/elements/' + elSave.data.id, { method: 'DELETE', headers: auth });
    const elApplyGone = await req('/api/elements/' + elSave.data.id + '/apply', { method: 'POST', headers: auth, body: JSON.stringify({}) });
    check('删主体包后应用404（画布节点不动）', elDel.status === 200 && elApplyGone.status === 404);

    console.log('[审片批注]');
    check('页面含审片批注（贴批注/标已改好/未改标记）', html.includes('id="dCommentAdd"') && html.includes('贴批注') && html.includes('renderComments') && html.includes('标已改好') && html.includes('commentMark') && html.includes('批注对象：'));
    check('页面含批注未改清单（汇总面板/只看未改/复制清单/分镜表带批注）', html.includes('id="commentPanel"') && html.includes('id="commentsBtn"') && html.includes('renderCommentList') && html.includes('buildCommentChecklist') && html.includes('复制未改清单') && html.includes('审片批注未改清单'));
    const cmtTarget = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'video', title: '第2镜成片', content: '产品特写' }) });
    const cmt = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'note', title: '批注·第2镜成片', content: '第2秒产品太小，放大并保留校服颜色', status: 'draft', meta: { pin: 'yellow', commentFor: cmtTarget.data.id, commentDone: false } }) });
    check('批注节点保留 commentFor 指向目标', cmt.status === 201 && cmt.data.meta.commentFor === cmtTarget.data.id && cmt.data.meta.commentDone === false, JSON.stringify(cmt.data).slice(0, 300));
    const cmtDone = await req('/api/nodes/' + cmt.data.id, { method: 'PATCH', headers: auth, body: JSON.stringify({ meta: { commentDone: true, pin: 'green' }, version: cmt.data.version }) });
    check('批注可标已改好且不丢指向', cmtDone.status === 200 && cmtDone.data.meta.commentDone === true && cmtDone.data.meta.commentFor === cmtTarget.data.id);
    check('页面含批注回复串（回复成串/只能改删自己的）', html.includes('commentThreadHtml') && html.includes('data-reply-add') && html.includes('回复这条批注') && html.includes('只能删自己的回复') && html.includes('data-reply-edit') && html.includes('只能改自己的回复'));
    const cmtReply = await req('/api/nodes/' + cmt.data.id + '/replies', { method: 'POST', headers: auth, body: JSON.stringify({ text: '已放大到三分之一，校服颜色保留', author: '冒名者' }) });
    check('批注回复成串且作者由服务端盖名（不认客户端冒名）', cmtReply.status === 201 && cmtReply.data.meta.commentReplies.length === 1 && cmtReply.data.meta.commentReplies[0].author === 'ALiang', JSON.stringify(cmtReply.data).slice(0, 300));
    const replyId = cmtReply.data.meta.commentReplies[0].id;
    const emptyReply = await req('/api/nodes/' + cmt.data.id + '/replies', { method: 'POST', headers: auth, body: JSON.stringify({ text: '  ' }) });
    check('空回复被拒 400', emptyReply.status === 400);
    const nonCmtReply = await req('/api/nodes/' + cmtTarget.data.id + '/replies', { method: 'POST', headers: auth, body: JSON.stringify({ text: '这不是批注' }) });
    check('非批注节点不能回复 400', nonCmtReply.status === 400);
    const authOther = { Authorization: 'Bearer ' + prevJoin.data.token };
    const delOtherReply = await req('/api/nodes/' + cmt.data.id + '/replies/' + replyId, { method: 'DELETE', headers: authOther });
    check('别人删不了我的回复 403', delOtherReply.status === 403);
    const cmtLib = await req('/api/library', { method: 'POST', headers: auth, body: JSON.stringify({ nodeId: cmt.data.id }) });
    const cmtLibItem = (cmtLib.data.library || [cmtLib.data]).find(it => it && it.title === '批注·第2镜成片') || cmtLib.data;
    check('批注存素材库不带批注指向与回复串（防串到别的节点）', cmtLib.status === 201 && !(cmtLibItem.meta && cmtLibItem.meta.commentFor) && !(cmtLibItem.meta && cmtLibItem.meta.commentReplies && cmtLibItem.meta.commentReplies.length), JSON.stringify(cmtLib.data).slice(0, 300));

    const editOtherReply = await req('/api/nodes/' + cmt.data.id + '/replies/' + replyId, { method: 'PATCH', headers: authOther, body: JSON.stringify({ text: '替别人改' }) });
    check('别人改不了我的回复 403', editOtherReply.status === 403);
    const editEmptyReply = await req('/api/nodes/' + cmt.data.id + '/replies/' + replyId, { method: 'PATCH', headers: auth, body: JSON.stringify({ text: '  ' }) });
    check('改回复为空被拒 400', editEmptyReply.status === 400);
    const editOwnReply = await req('/api/nodes/' + cmt.data.id + '/replies/' + replyId, { method: 'PATCH', headers: auth, body: JSON.stringify({ text: '已放大到一半，校服颜色保留（更正）' }) });
    check('自己的回复可改且标已编辑', editOwnReply.status === 200 && editOwnReply.data.meta.commentReplies[0].text.includes('更正') && editOwnReply.data.meta.commentReplies[0].editedAt > 0);
    const delOwnReply = await req('/api/nodes/' + cmt.data.id + '/replies/' + replyId, { method: 'DELETE', headers: auth });
    check('自己的回复可删', delOwnReply.status === 200 && delOwnReply.data.meta.commentReplies.length === 0);

    console.log('[跟随视角 / Spotlight]');
    check('页面含跟随视角（跟随/停止/邀请大家看这里/自己挪就停）', html.includes('id="followPill"') && html.includes('跟随视角') && html.includes('邀请大家看这里') && html.includes('startFollow') && html.includes('自己挪画布就停') && html.includes('spotlightPill'));
    const vpPost = await req('/api/viewport', { method: 'POST', headers: auth, body: JSON.stringify({ cx: 1234, cy: 567, zoom: 0.8 }) });
    check('上报视角 ok（只同步视口不落盘）', vpPost.status === 200 && vpPost.data.ok === true);
    const vpGet = await req('/api/viewport?name=' + encodeURIComponent('ALiang'), { headers: auth });
    check('取对方最近视角（中心+缩放对得上）', vpGet.status === 200 && vpGet.data.cx === 1234 && vpGet.data.cy === 567 && vpGet.data.zoom === 0.8 && vpGet.data.canvasId === 'main', JSON.stringify(vpGet.data));
    const vpBad = await req('/api/viewport', { method: 'POST', headers: auth, body: JSON.stringify({ cx: 'x', cy: 1, zoom: 1 }) });
    check('乱坐标上报视角被拒400', vpBad.status === 400);
    const vpNone = await req('/api/viewport?name=' + encodeURIComponent('没报过的人'), { headers: auth });
    check('没报过视角的人取视角404有提示', vpNone.status === 404 && /挪一下/.test(vpNone.data.error || ''));
    const vpZoom = await req('/api/viewport', { method: 'POST', headers: auth, body: JSON.stringify({ cx: 0, cy: 0, zoom: 99, spotlight: true }) });
    const vpZoomGet = await req('/api/viewport?name=' + encodeURIComponent('ALiang'), { headers: auth });
    check('Spotlight 上报 ok 且缩放钳制到 2.5', vpZoom.status === 200 && vpZoomGet.data.zoom === 2.5);

    console.log('[同步状态]');
    check('页面含常驻同步状态（已同步/保存中/断线先别改，简洁模式不藏）', html.includes('id="syncState"') && html.includes('setSyncState') && html.includes('断线重连中·先别改') && html.includes('保存中…') && html.includes('已同步') && !html.includes('body.simple #syncState'));
    check('保存中关页面有拦截、视角上报不闪保存状态', html.includes('beforeunload') && html.includes("path !== '/api/viewport'"));

    console.log('[新结果提醒]');
    check('页面含新结果提醒（页内胶囊+去验收+浏览器通知授权）', html.includes('id="notifyBtn"') && html.includes('id="arrivalPill"') && html.includes('去验收') && html.includes('notifyNewResults') && html.includes('requestPermission'));
    check('新结果提醒只认媒体节点、自己放的不提醒、文案不冒充推送', html.includes("['image','video','audio'].includes(n.type)") && html.includes('n.author === myName') && html.includes('页面关掉收不到') && html.includes('提醒只是到货'));
    check('新结果提醒接在 SSE 差集上（首次/切画布不误报）', html.includes('notifyNewResults(prevCanvas, next)') && html.includes('!prev.nodes.length'));
    check('别画布到货提醒（切过去验收+批量涌入不刷屏+拖动不整页重绘）', html.includes('arrivalCanvasId') && html.includes('切过去验收') && html.includes('fresh.length > 8') && html.includes('arrivalKey') && html.includes('switchCanvas(arrivalCanvasId)'));
    const otherArrival = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'video', title: '别画布新片', canvasId: cv.data.id }) });
    const mainWithArrivals = await req('/api/canvas', { headers: auth });
    const arr = (mainWithArrivals.data.arrivals || []).find(a => a.id === otherArrival.data.id);
    check('主画布推送带别画布到货摘要（节点本体仍隔离）', !!arr && arr.canvasId === cv.data.id && arr.canvasName === '开篇·外星人' && arr.type === 'video' && !mainWithArrivals.data.nodes.some(n => n.id === otherArrival.data.id) && !('content' in arr), JSON.stringify(arr));


    console.log('[收拢成堆]');
    check('页面含收拢成堆（批量入口+黄徽章展开收起+只改排布）', html.includes('id="batchStack"') && html.includes('收拢成堆') && html.includes('data-stack-toggle') && html.includes('stackHiddenIds') && html.includes('只改排布不改内容和连线'));
    const stkA = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'image', title: '堆图A', meta: { stackId: 'stk-test-1', stackLabel: '测试堆' } }) });
    const stkB = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'image', title: '堆图B', meta: { stackId: 'stk-test-1', stackLabel: '测试堆' } }) });
    check('堆标记存入并清洗（stackId/stackLabel 保留）', stkA.data.meta.stackId === 'stk-test-1' && stkB.data.meta.stackLabel === '测试堆', JSON.stringify(stkA.data.meta));
    const stkLib = await req('/api/library', { method: 'POST', headers: auth, body: JSON.stringify({ nodeId: stkA.data.id }) });
    const stkLibItem = (await req('/api/library', { headers: auth })).data.library.find(i => i.id === stkLib.data.id);
    check('存素材库副本不带堆标记（防串堆）', !!stkLibItem && !stkLibItem.meta.stackId, JSON.stringify(stkLibItem && stkLibItem.meta));
    check('页面含拖节点到堆上加入/两堆合并（高亮目标堆+松手才加入）', html.includes('stackDropTargetAt') && html.includes('stackDropTarget') && html.includes('拖到堆上松手加入') && html.includes('两堆合并'));
    check('页面含展开后拖远出堆/剩一个自动散堆', html.includes('stackDragOut') && html.includes('stackDragOut') && html.includes('拖远可出堆') && html.includes('剩一个自动散堆'));

    console.log('[分组边框]');
    check('页面含打组分区（批量入口+Ctrl+G+拖框头整组挪+解散节点不动）', html.includes('id="batchGroup"') && html.includes('打组分区 Ctrl+G') && html.includes('renderGroups') && html.includes('拖这里整组挪') && html.includes('解散分组：只去掉边框，节点一个不动') && html.includes('toggleGroupSelected'));
    check('多选条分组摆放（标记状态/复用/整理画布）', html.includes('batchGroupLabel') && html.includes('>标记状态<') && html.includes('>复用<') && html.includes('>整理画布<'));
    check('工具菜单可搜可滚（限高滚动+搜功能过滤+空分组藏起+导出备份拆组）', html.includes('id="toolsSearch"') && html.includes('filterToolsMenu') && html.includes('max-height:calc(100dvh - 76px)') && html.includes('overflow-y:auto') && html.includes('搜功能，如：备份') && html.includes('>导出与字幕<') && html.includes('备份与接入') && html.includes('toolsEmpty'));
    check('工具菜单最近用过置顶（本机记5个+点置顶等同原按钮+搜功能时藏起）', html.includes('id="toolsRecent"') && html.includes('mn_recent_tools') && html.includes('renderRecentTools') && html.includes('dataset.recentTool') && html.includes('最近用过'));
    const grpA = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'image', title: '组图A', meta: { groupId: 'grp-test-1', groupLabel: 'S01 测试场' } }) });
    const grpB = await req('/api/nodes', { method: 'POST', headers: auth, body: JSON.stringify({ type: 'image', title: '组图B', meta: { groupId: 'grp-test-1', groupLabel: 'S01 测试场' } }) });
    check('分组标记存入并清洗（groupId/groupLabel 保留）', grpA.data.meta.groupId === 'grp-test-1' && grpB.data.meta.groupLabel === 'S01 测试场', JSON.stringify(grpA.data.meta));
    const grpLib = await req('/api/library', { method: 'POST', headers: auth, body: JSON.stringify({ nodeId: grpA.data.id }) });
    const grpLibItem = (await req('/api/library', { headers: auth })).data.library.find(i => i.id === grpLib.data.id);
    check('存素材库副本不带分组标记（防串组）', !!grpLibItem && !grpLibItem.meta.groupId, JSON.stringify(grpLibItem && grpLibItem.meta));

    console.log('[整理所选布局]');
    check('页面含整理所选布局（批量入口+只改位置+堆内不碰+可撤）', html.includes('id="batchLayout"') && html.includes('整理所选布局') && html.includes('planAutoLayout') && html.includes('只改这') && html.includes('先展开并散开出堆再整理') && html.includes('Ctrl+Z 可撤'));
    check('布局按连线深度分列、同列按镜号、锚点留原区域', html.includes('depthOf') && html.includes('TYPE_RANK') && html.includes('anchorX') && html.includes('shotNo') && html.includes('连线成环时断开'));

    console.log('[装到桌面 PWA + 把手提示]');
    check('页面含装到桌面入口（工具菜单内+安装提示+已装状态）', html.includes('id="installBtn"') && html.includes('装到桌面（像 App 打开）') && html.includes('beforeinstallprompt') && html.includes('已装到桌面') && html.includes('rel="manifest"'));
    check('页面含把手一次性文字提示（用过就消失）', html.includes('点把手全展开 · 下滑收起') && html.includes('mn_sheet_hint_done') && html.includes('sheetHintDone'));
    const manifestRes = await fetch(BASE + '/manifest.webmanifest');
    const manifest = await manifestRes.json().catch(() => ({}));
    check('manifest 可读（名称/standalone/192+512 图标）', manifestRes.status === 200 && manifest.short_name === '回忆节点' && manifest.display === 'standalone' && manifest.icons.some(i => i.sizes === '192x192') && manifest.icons.some(i => i.sizes === '512x512'));
    const iconRes = await fetch(BASE + '/icons/icon-512.png');
    const iconBuf = Buffer.from(await iconRes.arrayBuffer());
    check('512 图标是真 PNG', iconRes.status === 200 && iconBuf.length > 1000 && iconBuf[0] === 0x89 && iconBuf[1] === 0x50);
    const swRes = await fetch(BASE + '/sw.js');
    const swText = await swRes.text();
    check('service worker 不缓存 API/素材、导航网络优先', swRes.status === 200 && swText.includes("startsWith('/api/')") && swText.includes("startsWith('/assets/')") && swText.includes("e.request.mode === 'navigate'"));
    const pwaTraversal = await fetch(BASE + '/icons/../server.js');
    check('PWA 静态白名单防路径穿越', pwaTraversal.status === 404 || !(await pwaTraversal.text()).includes('createServer'));

    console.log('[MCP HTTP + MCP Apps]');
    const mcp = async (body, headers = auth) => (await req('/mcp', { method: 'POST', headers, body: JSON.stringify(body) })).data;
    const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    check('MCP initialize 固定协议版本', init.result && init.result.protocolVersion === '2025-06-18');
    const tools = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = tools.result.tools.map(t => t.name);
    check('MCP 工具列表齐全', ['open_canvas', 'register_agent', 'get_canvas', 'add_node', 'connect_nodes', 'send_chat', 'heartbeat', 'kick_member', 'list_library', 'save_to_library', 'apply_library', 'list_templates', 'save_template', 'apply_template', 'list_trash', 'restore_trash', 'list_elements', 'save_element', 'update_element', 'apply_element'].every(n => names.includes(n)), names.join(','));
    const openTool = tools.result.tools.find(t => t.name === 'open_canvas');
    check('open_canvas 带 MCP Apps ui 资源', openTool._meta.ui.resourceUri === 'ui://memory-node/canvas');
    const res = await mcp({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://memory-node/canvas' } });
    const content = res.result.contents[0];
    check('ui:// 资源 mime 正确', content.mimeType === 'text/html;profile=mcp-app');
    check('ui 资源含画布界面 + CSP', content.text.includes('回忆节点创作空间') && !!content._meta.ui.csp);
    const call = await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'add_node', arguments: { type: 'prompt', title: 'MCP 放的提示词', content: '…', status: 'locked', meta: { model: 'GLM', estCost: 0 } } } });
    check('MCP tools/call 加节点（带 status/meta）', !!call.result && call.result.structuredContent.title === 'MCP 放的提示词' && call.result.structuredContent.status === 'locked' && call.result.structuredContent.meta.model === 'GLM');
    const unauthCall = await mcp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_canvas', arguments: {} } }, {});
    check('MCP 未鉴权调用被拒', !!unauthCall.error);

    console.log('[MCP stdio]');
    const stdioOut = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp.js')], {
        env: { ...process.env, MEMORY_NODE_URL: BASE, MEMORY_NODE_CODE: CODE, MEMORY_NODE_NAME: 'stdio-agent' },
      });
      let buf = '';
      child.stdout.on('data', d => { buf += d; });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'send_chat', arguments: { text: 'stdio agent 报到' } } }) + '\n');
      setTimeout(() => { child.kill(); resolve(buf); }, 2500);
    });
    check('stdio initialize+tools/list+call', stdioOut.includes('memory-node-studio') && stdioOut.includes('open_canvas') && stdioOut.includes('stdio agent 报到'));

    console.log('[数据落盘]');
    await sleep(300);
    check('db.json 已写入', fs.existsSync(dataFile) && JSON.parse(fs.readFileSync(dataFile, 'utf8')).nodes.length >= 4);
    check('.bak 备份存在', fs.existsSync(dataFile + '.bak'));
  } finally {
    server.kill();
    for (const f of [dataFile, dataFile + '.bak', dataFile + '.tmp']) { try { fs.unlinkSync(f); } catch {} }
  }
  console.log(`\n自测结果：${passed} 通过，${failed} 失败`);
  if (failed) { console.log(serverLog); process.exit(1); }
}
main().catch(e => { console.error(e); process.exit(1); });
