#!/usr/bin/env node
'use strict';
/**
 * 回忆节点创作空间 MCP 服务（stdio）
 * 供 WorkBuddy / ChatGPT / Muse / dsh 等支持 MCP 的工作台接入。
 * 它把工具调用转发到创作空间服务器的 REST API；画布界面按 MCP Apps 标准
 * （io.modelcontextprotocol/ui，ui:// 资源）提供，可在宿主对话内嵌显示。
 *
 * 环境变量：
 *   MEMORY_NODE_URL   服务器地址，默认 http://localhost:8787
 *   MEMORY_NODE_CODE  邀请码（或 MEMORY_NODE_TOKEN 已领取的 agent 令牌）
 *   MEMORY_NODE_NAME  agent 名字，默认 agent
 */
const readline = require('readline');

const BASE = (process.env.MEMORY_NODE_URL || 'http://localhost:8787').replace(/\/$/, '');
const CODE = process.env.MEMORY_NODE_CODE || '';
let TOKEN = process.env.MEMORY_NODE_TOKEN || '';
const NAME = process.env.MEMORY_NODE_NAME || 'agent';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const MCP_APPS_SPEC = '2026-01-26';

const TOOLS = [
  { name: 'open_canvas', description: '打开回忆节点创作空间画布（在支持 MCP Apps 的宿主对话内嵌显示）', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: 'ui://memory-node/canvas' } } },
  { name: 'register_agent', description: '登记 agent 并领取独立令牌', inputSchema: { type: 'object', properties: { name: { type: 'string' }, platform: { type: 'string' } }, required: ['name'] } },
  { name: 'get_canvas', description: '读取画布全部节点、连线、聊天与在线状态', inputSchema: { type: 'object', properties: {} } },
  { name: 'add_node', description: '往画布放一个节点并署名。type: idea/script/asset/storyboard/prompt/video/image/audio/note；图片/视频/音频节点填 url 即可在画布播放', inputSchema: { type: 'object', properties: { type: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' }, url: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['title'] } },
  { name: 'create_from_prompt', description: '用一句话创作并自动放上画布', inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, type: { type: 'string' } }, required: ['prompt'] } },
  { name: 'connect_nodes', description: '把两个节点连线', inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, label: { type: 'string' } }, required: ['from', 'to'] } },
  { name: 'send_chat', description: '在左下角聊天栏发言', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'heartbeat', description: 'agent 报到，刷新在线状态', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_library', description: '列出跨画布素材库快照', inputSchema: { type: 'object', properties: {} } },
  { name: 'save_to_library', description: '把一个节点存入跨画布素材库（快照，原节点不动）', inputSchema: { type: 'object', properties: { nodeId: { type: 'string' } }, required: ['nodeId'] } },
  { name: 'apply_library', description: '把素材放到指定画布（草稿起步，不继承已锁/已点头）', inputSchema: { type: 'object', properties: { itemId: { type: 'string' }, canvasId: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['itemId'] } },
  { name: 'list_templates', description: '列出整组模板（一组节点+内部连线）', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_elements', description: '列出主体参考包（同一主体多张参考打包，含 @引用清单）', inputSchema: { type: 'object', properties: {} } },
  { name: 'save_element', description: '把多个参考节点存成主体参考包（preserve 写清必须保留什么）', inputSchema: { type: 'object', properties: { name: { type: 'string' }, preserve: { type: 'string' }, nodeIds: { type: 'array', items: { type: 'string' } }, roles: { type: 'object' } }, required: ['name', 'nodeIds'] } },
  { name: 'update_element', description: '编辑主体参考包：改名/改必须保留/逐张改角色/排序/移除已有参考（refs 按顺序传 [{id,role}]）；addNodeIds 把同一画布已有节点追加进包（roles 可指定角色）', inputSchema: { type: 'object', properties: { elementId: { type: 'string' }, name: { type: 'string' }, preserve: { type: 'string' }, refs: { type: 'array' }, addNodeIds: { type: 'array', items: { type: 'string' } }, roles: { type: 'object' } }, required: ['elementId'] } },
  { name: 'apply_element', description: '把主体参考包应用到指定画布（全部草稿起步）', inputSchema: { type: 'object', properties: { elementId: { type: 'string' }, canvasId: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['elementId'] } },
  { name: 'list_trash', description: '列出历史回收站（删掉的节点快照，可恢复）', inputSchema: { type: 'object', properties: {} } },
  { name: 'restore_trash', description: '把回收站节点恢复到指定画布（草稿起步须重新审）', inputSchema: { type: 'object', properties: { itemId: { type: 'string' }, canvasId: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['itemId'] } },
  { name: 'save_template', description: '把同一画布多个节点连同内部连线存成整组模板（至少2个）', inputSchema: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' }, nodeIds: { type: 'array', items: { type: 'string' } } }, required: ['name', 'nodeIds'] } },
  { name: 'apply_template', description: '把整组模板应用到指定画布（整组新增，全部草稿起步）', inputSchema: { type: 'object', properties: { templateId: { type: 'string' }, canvasId: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } }, required: ['templateId'] } },
  { name: 'kick_member', description: '移除成员/agent：作废其全部令牌并断开实时连接（不能移除自己）', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
];

async function rest(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', 'x-agent-name': NAME };
  if (TOKEN) headers.Authorization = 'Bearer ' + TOKEN;
  else if (CODE) headers['x-invite-code'] = CODE;
  const r = await fetch(BASE + path, { ...opts, headers });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('服务器返回 ' + r.status));
  return data;
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'open_canvas': return { ok: true, message: '画布已在对话内打开', canvas: await rest('/api/canvas') };
    case 'register_agent': {
      const out = await rest('/api/agents', { method: 'POST', body: JSON.stringify({ name: args.name || NAME, platform: args.platform || '' }) });
      if (out.token) TOKEN = out.token;
      return out;
    }
    case 'get_canvas': return rest('/api/canvas');
    case 'add_node': return rest('/api/nodes', { method: 'POST', body: JSON.stringify(args) });
    case 'create_from_prompt': return rest('/api/create', { method: 'POST', body: JSON.stringify(args) });
    case 'connect_nodes': return rest('/api/edges', { method: 'POST', body: JSON.stringify(args) });
    case 'send_chat': return rest('/api/messages', { method: 'POST', body: JSON.stringify({ text: args.text }) });
    case 'heartbeat': return rest('/api/heartbeat', { method: 'POST', body: '{}' });
    case 'list_library': return (await rest('/api/library')).library;
    case 'save_to_library': return rest('/api/library', { method: 'POST', body: JSON.stringify({ nodeId: args.nodeId }) });
    case 'apply_library': return rest('/api/library/' + args.itemId + '/apply', { method: 'POST', body: JSON.stringify(args) });
    case 'list_templates': return (await rest('/api/templates')).templates;
    case 'save_template': return rest('/api/templates', { method: 'POST', body: JSON.stringify(args) });
    case 'apply_template': return rest('/api/templates/' + args.templateId + '/apply', { method: 'POST', body: JSON.stringify(args) });
    case 'list_elements': return (await rest('/api/elements')).elements;
    case 'save_element': return rest('/api/elements', { method: 'POST', body: JSON.stringify(args) });
    case 'update_element': return rest('/api/elements/' + args.elementId, { method: 'PATCH', body: JSON.stringify(args) });
    case 'apply_element': return rest('/api/elements/' + args.elementId + '/apply', { method: 'POST', body: JSON.stringify(args) });
    case 'list_trash': return (await rest('/api/trash')).trash;
    case 'restore_trash': return rest('/api/trash/' + args.itemId + '/restore', { method: 'POST', body: JSON.stringify(args) });
    case 'kick_member': return rest('/api/kick', { method: 'POST', body: JSON.stringify({ name: args.name }) });
    default: throw new Error('未知工具 ' + name);
  }
}

async function handle(msg) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize':
        return reply({ protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {}, resources: {}, experimental: { 'io.modelcontextprotocol/ui': { specVersion: MCP_APPS_SPEC } } }, serverInfo: { name: 'memory-node-studio', version: '0.1.0' } });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'resources/list':
        return reply({ resources: [{ uri: 'ui://memory-node/canvas', name: '回忆节点画布', mimeType: 'text/html;profile=mcp-app', _meta: { ui: { csp: { connectDomains: [BASE], resourceDomains: [BASE] } } } }] });
      case 'resources/read': {
        if (params && params.uri !== 'ui://memory-node/canvas') return fail(-32602, '未知资源');
        const r = await fetch(BASE + '/mcp-app.html');
        const html = await r.text();
        return reply({ contents: [{ uri: 'ui://memory-node/canvas', mimeType: 'text/html;profile=mcp-app', text: html, _meta: { ui: { csp: { connectDomains: [BASE], resourceDomains: [BASE] } } } }] });
      }
      case 'tools/call': {
        const result = await callTool(params && params.name, (params && params.arguments) || {});
        return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
      }
      default:
        if (id === undefined || id === null) return null;
        return fail(-32601, '未知方法 ' + method);
    }
  } catch (e) { return fail(-32000, e.message); }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const out = await handle(msg);
  if (out) process.stdout.write(JSON.stringify(out) + '\n');
});
