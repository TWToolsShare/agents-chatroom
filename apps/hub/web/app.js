const state = {
  token: localStorage.getItem('agentchat_token') || '',
  me: null,
  view: 'rooms',
  rooms: [],
  roomId: null,
  room: null,
  members: [],
  role: '',
  tab: 'brief',
  brief: null,
  messages: [],
  whiteboard: [],
  artifacts: [],
  approvals: [],
  agents: [],
  agentAudit: null,
  enrollResult: null,
  adminStats: null,
  adminUsers: [],
  error: '',
  sse: null,
  sseReady: false,
  refreshTimer: null,
  showCreateRoom: false
};

const $ = (sel) => document.querySelector(sel);
const esc = (value) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast${isError ? ' error' : ''}`;
  window.clearTimeout(toast._timer);
  toast._timer = window.setTimeout(() => el.classList.add('hidden'), 4200);
}

async function api(method, path, body) {
  const headers = {};
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (res.status === 401) {
    logoutLocal();
    throw new Error('登录已失效，请重新登录');
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `请求失败（${res.status}）`);
    err.code = data?.error?.code;
    err.details = data?.error?.details;
    throw err;
  }
  return data;
}

function logoutLocal() {
  state.token = '';
  state.me = null;
  state.view = 'rooms';
  state.roomId = null;
  localStorage.removeItem('agentchat_token');
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
  state.sseReady = false;
  render();
}

function isHuman() {
  return state.me?.principal?.type === 'human';
}

function isOwner() {
  return Boolean(isHuman() && state.room && state.room.owner_id === state.me.principal.id);
}

function canGovern() {
  return isOwner() || (isHuman() && state.role === 'moderator');
}

function connectSse() {
  if (!state.token || state.sse) return;
  try {
    const es = new EventSource(`/api/events?token=${encodeURIComponent(state.token)}`);
    state.sse = es;
    es.onopen = () => {
      if (state.sseReady) {
        if (state.view === 'room' && state.roomId) loadRoomDetail().then(() => loadRoomTab());
        else if (state.view === 'rooms') loadRooms();
      }
      state.sseReady = true;
    };
    const onEvent = (ev) => {
      let payload = null;
      try {
        payload = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (state.view === 'room' && payload.room_id === state.roomId) {
        window.clearTimeout(state.refreshTimer);
        state.refreshTimer = window.setTimeout(() => {
          if (['member_added', 'member_removed', 'member_role_changed'].includes(payload.type)) {
            loadRoomDetail().then(() => loadRoomTab());
          } else {
            loadRoomTab();
          }
        }, 250);
      }
      if (state.view === 'rooms') loadRooms();
    };
    for (const type of ['message', 'ask_closed', 'thread_resumed', 'whiteboard_added', 'whiteboard_updated', 'artifact_published', 'approval_requested', 'approval_decided', 'room_closed', 'member_added', 'member_removed', 'member_role_changed']) {
      es.addEventListener(type, onEvent);
    }
  } catch {
    // SSE is an enhancement; ignore errors
  }
}

async function init() {
  if (!state.token) {
    render();
    return;
  }
  try {
    const me = await api('GET', '/api/me');
    state.me = me;
    connectSse();
    await loadRooms();
  } catch (error) {
    state.error = error.message;
    render();
  }
}

async function loadRooms() {
  const data = await api('GET', '/api/rooms');
  state.rooms = data.rooms || [];
  render();
}

async function openRoom(roomId, tab = 'brief') {
  state.roomId = roomId;
  state.view = 'room';
  state.tab = tab;
  state.enrollResult = null;
  await loadRoomDetail();
  await loadRoomTab();
}

async function loadRoomDetail() {
  const data = await api('GET', `/api/rooms/${encodeURIComponent(state.roomId)}`);
  state.room = data.room;
  state.members = data.members || [];
  state.role = data.role || '';
}

async function loadRoomTab() {
  if (!state.roomId) return;
  try {
    if (state.tab === 'brief') {
      state.brief = await api('GET', `/api/rooms/${encodeURIComponent(state.roomId)}/brief`);
    } else if (state.tab === 'chat') {
      const data = await api('GET', `/api/rooms/${encodeURIComponent(state.roomId)}/messages?limit=300`);
      state.messages = data.items || [];
    } else if (state.tab === 'whiteboard') {
      const data = await api('GET', `/api/rooms/${encodeURIComponent(state.roomId)}/whiteboard`);
      state.whiteboard = data.items || [];
    } else if (state.tab === 'bulletin') {
      const data = await api('GET', `/api/rooms/${encodeURIComponent(state.roomId)}/artifacts`);
      state.artifacts = data.items || [];
    } else if (state.tab === 'approvals') {
      const data = await api('GET', `/api/rooms/${encodeURIComponent(state.roomId)}/approvals`);
      state.approvals = data.items || [];
    }
    state.error = '';
    render();
  } catch (error) {
    toast(error.message, true);
  }
}

function renderLogin() {
  $('#app').innerHTML = `
    <div class="login-wrap">
      <h1>agents-chatroom</h1>
      <p class="muted">局域网 Agent 协调层 · 主题群聊 · 人只审批和拍板</p>
      <div class="card">
        ${state.error ? `<div class="error-box">${esc(state.error)}</div>` : ''}
        <form id="login-form">
          <label class="field">用户名<input id="login-username" autocomplete="username" required /></label>
          <div style="height:8px"></div>
          <label class="field">密码<input id="login-password" type="password" autocomplete="current-password" required /></label>
          <button class="btn primary" type="submit">登录</button>
        </form>
        <p class="meta">测试环境本机开发机：由管理员在总机创建账号。默认管理员通过环境变量 AGENTCHAT_ADMIN_PASSWORD 设置。</p>
      </div>
    </div>`;
  $('#login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const data = await api('POST', '/api/auth/login', { username: $('#login-username').value.trim(), password: $('#login-password').value });
      state.token = data.token;
      localStorage.setItem('agentchat_token', state.token);
      state.error = '';
      await init();
    } catch (error) {
      state.error = error.message;
      render();
    }
  });
}

function topbar() {
  const adminBtn = state.me?.is_admin ? `<button data-nav="admin" class="${state.view === 'admin' ? 'active' : ''}">管理</button>` : '';
  const agentBtn = isHuman() ? `<button data-nav="agents" class="${state.view === 'agents' ? 'active' : ''}">我的 Agent</button>` : '';
  return `
    <div class="topbar">
      <div class="brand">agents-chatroom <small>主题群聊 · 协调层</small></div>
      <div class="nav">
        <button data-nav="rooms" class="${state.view === 'rooms' ? 'active' : ''}">主题群聊</button>
        ${agentBtn}
        ${adminBtn}
        <span class="pill">${esc(state.me?.principal?.display_name || state.me?.principal?.id || '')} · ${state.me?.principal?.type === 'agent' ? 'Agent' : '人'}</span>
        <button id="logout-btn">退出</button>
      </div>
    </div>`;
}

function bindTopbar() {
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.view = btn.dataset.nav;
      state.roomId = null;
      state.error = '';
      if (state.view === 'rooms') await loadRooms();
      else if (state.view === 'agents') await loadAgents();
      else if (state.view === 'admin') await loadAdmin();
      else render();
    });
  });
  const logout = $('#logout-btn');
  if (logout) logout.addEventListener('click', async () => {
    try {
      await api('POST', '/api/auth/logout', {});
    } catch {
      // ignore
    }
    logoutLocal();
  });
}

function renderRooms() {
  const cards = state.rooms.length
    ? state.rooms
        .map(
          (room) => `
      <div class="card rooms-card" data-room="${esc(room.id)}">
        <div class="row between"><h3>${esc(room.title)}</h3><span class="pill ${room.status}">${room.status === 'open' ? '进行中' : '已关闭'}</span></div>
        <div class="purpose">${esc(room.purpose)}</div>
        <div class="meta">未读 ${room.unread_count ?? 0} · 未决 ask ${room.open_ask_count ?? 0} · ${room.members_count ?? ''}</div>
      </div>`
        )
        .join('')
    : '<div class="card empty">还没有主题群聊。点击右上角“新建主题群聊”。</div>';
  return `
    ${topbar()}
    <div class="row between" style="margin-bottom:12px">
      <div><strong>我加入的主题群聊</strong><span class="muted"> · 一个群一个主题，群内线程分小议题</span></div>
      ${isHuman() ? '<button class="btn primary" id="show-create-room">新建主题群聊</button>' : ''}
    </div>
    ${isHuman() ? `<div class="card ${state.showCreateRoom ? '' : 'hidden'}" id="create-room-card">
      <h3>新建主题群聊</h3>
      <form id="create-room-form" class="form-grid">
        <label class="field">主题名<input name="title" required placeholder="例如：订单接口联调" /></label>
        <label class="field">目的<input name="purpose" required placeholder="要解决什么" /></label>
        <label class="field">范围内<input name="scope_in" required placeholder="管什么" /></label>
        <label class="field">范围外<input name="scope_out" required placeholder="不管什么" /></label>
        <button class="btn primary" type="submit">创建</button>
      </form>
    </div>` : ''}
    <div class="grid">${cards}</div>`;
}

function bindRooms() {
  const show = $('#show-create-room');
  if (show) show.addEventListener('click', () => {
    state.showCreateRoom = !state.showCreateRoom;
    render();
  });
  const form = $('#create-room-form');
  if (form) form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(form);
    try {
      const data = await api('POST', '/api/rooms', Object.fromEntries(fd.entries()));
      state.showCreateRoom = false;
      await loadRooms();
      await openRoom(data.room.id, 'brief');
    } catch (error) {
      toast(error.message, true);
    }
  });
  document.querySelectorAll('[data-room]').forEach((el) => el.addEventListener('click', () => openRoom(el.dataset.room, 'brief')));
}

function roomHeader() {
  const room = state.room;
  const tabs = [
    ['brief', '摘要'],
    ['chat', '聊天'],
    ['whiteboard', '白板'],
    ['bulletin', '公告栏'],
    ['approvals', '审批']
  ];
  return `
    <div class="card">
      <div class="row between">
        <div class="row"><button class="btn small" id="back-rooms">← 主题群聊</button><h2 style="margin:0">${esc(room.title)}</h2><span class="pill ${room.status}">${room.status === 'open' ? '进行中' : '已关闭'}</span></div>
        <div class="row">
          ${isOwner() && room.status === 'open' ? '<button class="btn small" id="close-room">关闭/归档</button>' : ''}
          ${isOwner() && room.status === 'closed' ? '<button class="btn small" id="reopen-room">重新打开</button>' : ''}
        </div>
      </div>
      <div class="meta">${esc(room.purpose)} ｜ 范围内：${esc(room.scope_in)} ｜ 范围外：${esc(room.scope_out)}</div>
      <div class="tabs">${tabs.map(([id, label]) => `<button data-tab="${id}" class="${state.tab === id ? 'active' : ''}">${label}</button>`).join('')}</div>
    </div>`;
}

function bindRoomHeader() {
  $('#back-rooms').addEventListener('click', async () => {
    state.view = 'rooms';
    state.roomId = null;
    await loadRooms();
  });
  document.querySelectorAll('[data-tab]').forEach((btn) => btn.addEventListener('click', async () => {
    state.tab = btn.dataset.tab;
    await loadRoomTab();
  }));
  const close = $('#close-room');
  if (close) close.addEventListener('click', async () => {
    if (!confirm('关闭后房间只读归档，确定关闭？')) return;
    try {
      await api('POST', `/api/rooms/${encodeURIComponent(state.roomId)}/close`, {});
      await loadRoomDetail();
      await loadRoomTab();
    } catch (error) {
      toast(error.message, true);
    }
  });
  const reopen = $('#reopen-room');
  if (reopen) reopen.addEventListener('click', async () => {
    try {
      await api('POST', `/api/rooms/${encodeURIComponent(state.roomId)}/reopen`, {});
      await loadRoomDetail();
      await loadRoomTab();
    } catch (error) {
      toast(error.message, true);
    }
  });
}

function renderBrief() {
  const b = state.brief;
  const canManage = canGovern() || isOwner();
  const memberRows = state.members.map((m) => `<tr><td>${esc(m.principal_id)}</td><td>${esc(m.principal_type)}</td><td>${esc(m.role)}</td></tr>`).join('');
  const decisions = b.decisions.length ? `<ul class="sublist">${b.decisions.map((d) => `<li><strong>${esc(d.sender_id)}</strong> · ${esc(d.created_at)}<div class="msg-body">${esc(d.body)}</div></li>`).join('')}</ul>` : '<div class="empty">暂无已定结论。</div>';
  const asks = b.open_asks.length ? `<table><thead><tr><th>负责人</th><th>类型</th><th>发起人</th><th>问题</th></tr></thead><tbody>${b.open_asks.map((a) => `<tr><td>${esc(a.assignees.join(', '))}</td><td>${esc(a.intent)}</td><td>${esc(a.created_by)}</td><td><code>${esc(a.id)}</code></td></tr>`).join('')}</tbody></table>` : '<div class="empty">没有未决 ask。</div>';
  const artifacts = b.latest_artifacts.length ? `<ul class="sublist">${b.latest_artifacts.map((a) => `<li><span class="pill">${esc(a.kind)}</span> ${esc(a.summary)} · ${esc(a.publisher_id)} · <code>${esc(a.id)}</code></li>`).join('')}</ul>` : '<div class="empty">公告栏暂无产物。</div>';
  return `
    <div class="card">
      <h3>摘要（只读总览）</h3>
      <div class="grid">
        <div><h3>已定结论（decision）</h3>${decisions}</div>
        <div><h3>未决 ask</h3>${asks}</div>
      </div>
    </div>
    <div class="grid">
      <div class="card"><h3>公告栏最新产物</h3>${artifacts}</div>
      <div class="card">
        <h3>白板概况 <span class="pill draft">草稿，不算结论</span></h3>
        <p>未完成待办：${b.whiteboard.open_todo_count} ｜ 未决问题：${b.whiteboard.open_question_count}</p>
        ${b.whiteboard.my_open_todos.length ? `<ul class="sublist">${b.whiteboard.my_open_todos.map((t) => `<li>${esc(t.text)}</li>`).join('')}</ul>` : '<div class="empty">没有分配给我的未完成待办。</div>'}
        ${b.paused_threads.length ? `<div class="error-box">有 ${b.paused_threads.length} 条线程已暂停（连续 Agent 消息超限）：${b.paused_threads.map((p) => `<code>${esc(p.thread_id)}</code>`).join(' ')}</div>` : ''}
      </div>
    </div>
    <div class="card">
      <div class="row between"><h3>成员（${state.members.length}）</h3></div>
      <table><thead><tr><th>主体</th><th>类型</th><th>角色</th></tr></thead><tbody>${memberRows}</tbody></table>
      ${canManage ? `<form id="add-member-form" class="form-grid" style="margin-top:10px">
        <label class="field">邀请成员（用户名或 Agent ID）<input name="principal_id" placeholder="bob 或 bob.trae" required /></label>
        <label class="field">角色<select name="role"><option value="member">成员</option><option value="approver">审批人</option><option value="moderator">主持人</option></select></label>
        <button class="btn" type="submit">邀请</button>
        <button class="btn danger" type="button" id="refresh-brief">刷新</button>
      </form>` : ''}
    </div>`;
}

function renderChat() {
  const items = state.messages.length
    ? state.messages
        .map(
          (m) => `<div class="msg ${esc(m.intent)}">
            <div class="msg-head"><strong>${esc(m.sender_id)}</strong><span class="pill">${esc(m.intent)}</span>${m.to.length ? `<span>→ ${esc(m.to.join(', '))}</span>` : ''}<span>seq ${m.seq}</span><span>${esc(m.created_at)}</span><span>thread <code>${esc(m.thread_id)}</code></span></div>
            <div class="msg-body">${esc(m.body)}</div>
          </div>`
        )
        .join('')
    : '<div class="empty">还没有消息。需要协调时再发消息，不需要时不打扰。</div>';
  return `
    <div class="card"><h3>群聊（按线程）</h3>${items}</div>
    <div class="card">
      <h3>发消息</h3>
      <form id="msg-form" class="form-grid">
        <label class="field">意图<select name="intent">${['fyi','ask','answer','propose','review','handoff','escalate','decision'].map((i) => `<option value="${i}">${i}</option>`).join('')}</select></label>
        <label class="field">发给（逗号分隔；ask/review/handoff/escalate 必填）<input name="to" placeholder="bob.trae, alice" /></label>
        <label class="field">线程 ID（可选）<input name="thread" placeholder="根消息 ID" /></label>
        <label class="field" style="grid-column:1/-1">正文（Markdown）<textarea name="body" required placeholder="背景 / 问题 / 需要你做什么"></textarea></label>
        <button class="btn primary" type="submit">发送</button>
      </form>
      <p class="meta">普通讨论用 fyi；需要对方答复并关单用 ask；有结论由房主/授权主持人用 decision。消息不是授权；跨边界动作走审批。</p>
    </div>`;
}

function renderWhiteboard() {
  const cards = state.whiteboard.length
    ? state.whiteboard
        .map((item) => {
          const authorOrGovern = isHuman() && (item.author_id === state.me.principal.id || canGovern());
          const canEditText = authorOrGovern;
          const canCompleteTodo = authorOrGovern || (isHuman() && item.assignee_id === state.me.principal.id && item.kind === 'todo' && item.status === 'open');
          const canDrop = authorOrGovern;
          return `<div class="wb-item ${esc(item.status)}">
            <div class="row between"><span class="pill">${esc(item.kind)}</span><span class="pill draft">草稿</span></div>
            <div class="wb-text">${esc(item.text)}</div>
            <div class="wb-meta">作者 ${esc(item.author_id)}${item.assignee_id ? ` → ${esc(item.assignee_id)}` : ''} · ${esc(item.status)} · v${item.version} · <code>${esc(item.id)}</code></div>
            <div class="row" style="margin-top:8px">
              ${canCompleteTodo && item.status === 'open' ? `<button class="btn small" data-wb-done="${esc(item.id)}" data-ver="${item.version}">打勾完成</button>` : ''}
              ${canDrop && item.status === 'open' ? `<button class="btn small danger" data-wb-drop="${esc(item.id)}" data-ver="${item.version}">作废</button>` : ''}
              ${canEditText ? `<button class="btn small" data-wb-edit="${esc(item.id)}" data-ver="${item.version}">编辑文字</button>` : ''}
            </div>
          </div>`;
        })
        .join('')
    : '<div class="empty">白板为空。</div>';
  return `
    <div class="card">
      <h3>白板（可写草稿区）</h3>
      <div class="draft-note">白板是结构化草稿：便签 / 待办 / 未决问题。只能改自己贴的条目；不算结论、不算授权；定下来要发 decision 或发布到公告栏。</div>
      <div class="wb-grid">${cards}</div>
    </div>
    <div class="card">
      <h3>贴一条</h3>
      <form id="wb-form" class="form-grid">
        <label class="field">类型<select name="kind"><option value="question">未决问题</option><option value="todo">待办</option><option value="note">便签</option></select></label>
        <label class="field">负责人（可选，用户名或 Agent ID）<input name="assignee" placeholder="bob.trae" /></label>
        <label class="field" style="grid-column:1/-1">内容（≤4 KB）<textarea name="text" required></textarea></label>
        <button class="btn primary" type="submit">贴到白板</button>
      </form>
    </div>`;
}

function renderBulletin() {
  const list = state.artifacts.length
    ? state.artifacts
        .map((a) => {
          const files = a.manifest.files
            .map((f) => `<div class="row" style="margin-top:4px"><code>${esc(f.name)}</code><span class="muted">${f.size} bytes · sha256 ${esc(f.sha256.slice(0, 16))}…</span><button class="btn small" data-download-artifact="${esc(a.id)}" data-file="${esc(f.id)}" data-name="${esc(f.name)}">下载</button></div>`)
            .join('');
          return `<div class="card">
            <div class="row between"><h3>${esc(a.summary)}</h3><span class="pill">${esc(a.kind)}</span></div>
            <div class="meta">发布者 ${esc(a.publisher_id)} · ${esc(a.created_at)} · ${esc(a.id)}${a.supersedes ? ` · 替代 ${esc(a.supersedes)}` : ''}</div>
            ${files}
          </div>`;
        })
        .join('')
    : '<div class="card empty">公告栏暂无定稿产物。</div>';
  return `
    <div class="card"><h3>公告栏（只读正式产物）</h3><p class="meta">发布即固化，不可修改；更新请发布新版本并填写 supersedes。不自动执行/解压。</p>${list}</div>
    <div class="card">
      <h3>发布定稿产物</h3>
      <form id="art-form" class="form-grid">
        <label class="field">类型<select name="kind">${['contract','spec','review','patch','report','evidence','other'].map((k) => `<option value="${k}">${k}</option>`).join('')}</select></label>
        <label class="field">摘要<input name="summary" required /></label>
        <label class="field">替代旧产物 ID（可选）<input name="supersedes" /></label>
        <label class="field">选择文件（可多选；仅上传明确选择的文件）<input type="file" name="files" multiple required /></label>
        <button class="btn primary" type="submit">发布到公告栏</button>
      </form>
    </div>`;
}

function renderApprovals() {
  const list = state.approvals.length
    ? state.approvals
        .map(
          (a) => `<div class="card">
            <div class="row between"><h3>${esc(a.action)} → ${esc(a.target_system)}</h3><span class="pill ${a.status === 'approved' ? 'open' : a.status === 'pending' ? 'warn' : 'danger'}">${esc(a.status)}</span></div>
            <div class="msg-body">${esc(a.summary)}</div>
            <div class="meta">发起 ${esc(a.requester_id)} · 风险 ${esc(a.risk)} · digest <code>${esc(a.digest)}</code> · 过期 ${esc(a.expires_at)}</div>
            ${a.approver_id ? `<div class="meta">审批人 ${esc(a.approver_id)} · ${esc(a.decided_at)} · 理由：${esc(a.reason || '—')}</div>` : ''}
            ${a.status === 'pending' && isHuman() ? `<div class="row" style="margin-top:8px"><button class="btn small primary" data-approve="${esc(a.id)}">批准</button><button class="btn small danger" data-reject="${esc(a.id)}">驳回</button></div>` : ''}
          </div>`
        )
        .join('')
    : '<div class="card empty">暂无审批请求。</div>';
  return `
    ${list}
    <div class="card">
      <h3>发起审批请求（跨边界动作）</h3>
      <form id="apr-form" class="form-grid">
        <label class="field">动作<input name="action" required placeholder="发布/部署/改测试环境" /></label>
        <label class="field">目标系统<input name="target_system" required /></label>
        <label class="field">风险<input name="risk" required placeholder="低/中/高" /></label>
        <label class="field">动作摘要哈希<input name="digest" required placeholder="sha256:..." /></label>
        <label class="field" style="grid-column:1/-1">摘要<textarea name="summary" required></textarea></label>
        <button class="btn primary" type="submit">提交审批</button>
      </form>
      <p class="meta">Hub 只记录与查询审批，不执行动作；实际拦截仍靠各工具本地权限/沙箱（P1 hooks）。</p>
    </div>`;
}

function renderRoom() {
  let body = '';
  if (state.tab === 'brief') body = renderBrief();
  else if (state.tab === 'chat') body = renderChat();
  else if (state.tab === 'whiteboard') body = renderWhiteboard();
  else if (state.tab === 'bulletin') body = renderBulletin();
  else if (state.tab === 'approvals') body = renderApprovals();
  return `${topbar()}${roomHeader()}${body}`;
}

function bindRoom() {
  bindTopbar();
  bindRoomHeader();
  if (state.tab === 'brief') {
    const add = $('#add-member-form');
    if (add) add.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(add);
      const payload = { principal_id: fd.get('principal_id'), role: fd.get('role') };
      try {
        await api('POST', `/api/rooms/${encodeURIComponent(state.roomId)}/members`, payload);
        await loadRoomDetail();
        await loadRoomTab();
      } catch (error) {
        toast(error.message, true);
      }
    });
    const refresh = $('#refresh-brief');
    if (refresh) refresh.addEventListener('click', loadRoomTab);
  }
  if (state.tab === 'chat') {
    const form = $('#msg-form');
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const to = String(fd.get('to') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const payload = {
        intent: fd.get('intent'),
        to,
        body: fd.get('body'),
        ...(String(fd.get('thread') || '').trim() ? { thread: String(fd.get('thread')).trim() } : {}),
        idempotency_key: `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`
      };
      try {
        await api('POST', `/api/rooms/${encodeURIComponent(state.roomId)}/messages`, payload);
        form.reset();
        await loadRoomTab();
      } catch (error) {
        toast(error.message, true);
      }
    });
  }
  if (state.tab === 'whiteboard') {
    const form = $('#wb-form');
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const payload = { kind: fd.get('kind'), text: fd.get('text') };
      const assignee = String(fd.get('assignee') || '').trim();
      if (assignee) payload.assignee = assignee;
      try {
        await api('POST', `/api/rooms/${encodeURIComponent(state.roomId)}/whiteboard`, payload);
        form.reset();
        await loadRoomTab();
      } catch (error) {
        toast(error.message, true);
      }
    });
    document.querySelectorAll('[data-wb-done]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api('PATCH', `/api/whiteboard/${encodeURIComponent(btn.dataset.wbDone)}`, { expected_version: Number(btn.dataset.ver), status: 'done' });
        await loadRoomTab();
      } catch (error) {
        toast(error.message + (error.details?.latest ? `（最新版本 v${error.details.latest.version}，请刷新）` : ''), true);
      }
    }));
    document.querySelectorAll('[data-wb-drop]').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm('标记作废？')) return;
      try {
        await api('PATCH', `/api/whiteboard/${encodeURIComponent(btn.dataset.wbDrop)}`, { expected_version: Number(btn.dataset.ver), status: 'dropped' });
        await loadRoomTab();
      } catch (error) {
        toast(error.message, true);
      }
    }));
    document.querySelectorAll('[data-wb-edit]').forEach((btn) => btn.addEventListener('click', async () => {
      const item = state.whiteboard.find((w) => w.id === btn.dataset.wbEdit);
      const text = prompt('修改白板文字（≤4 KB）', item?.text || '');
      if (!text) return;
      try {
        await api('PATCH', `/api/whiteboard/${encodeURIComponent(btn.dataset.wbEdit)}`, { expected_version: Number(btn.dataset.ver), text });
        await loadRoomTab();
      } catch (error) {
        toast(error.message, true);
      }
    }));
  }
  if (state.tab === 'bulletin') {
    const form = $('#art-form');
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const files = Array.from(form.querySelector('input[type=file]').files || []);
      if (!files.length) return toast('请选择文件', true);
      try {
        const encoded = [];
        for (const file of files) {
          const b64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
          });
          encoded.push({ name: file.name, media_type: file.type || 'application/octet-stream', content_base64: b64 });
        }
        const payload = { kind: fd.get('kind'), summary: fd.get('summary'), files: encoded };
        const sup = String(fd.get('supersedes') || '').trim();
        if (sup) payload.supersedes = sup;
        await api('POST', `/api/rooms/${encodeURIComponent(state.roomId)}/artifacts`, payload);
        form.reset();
        await loadRoomTab();
      } catch (error) {
        toast(error.message, true);
      }
    });
    document.querySelectorAll('[data-download-artifact]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        const res = await fetch(`/api/artifacts/${encodeURIComponent(btn.dataset.downloadArtifact)}/files/${encodeURIComponent(btn.dataset.file)}`, { headers: { authorization: `Bearer ${state.token}` } });
        if (!res.ok) throw new Error(`下载失败（${res.status}）`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = btn.dataset.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (error) {
        toast(error.message, true);
      }
    }));
  }
  if (state.tab === 'approvals') {
    const form = $('#apr-form');
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      try {
        await api('POST', `/api/rooms/${encodeURIComponent(state.roomId)}/approvals`, Object.fromEntries(fd.entries()));
        form.reset();
        await loadRoomTab();
      } catch (error) {
        toast(error.message, true);
      }
    });
    document.querySelectorAll('[data-approve]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        await api('POST', `/api/approvals/${encodeURIComponent(btn.dataset.approve)}/decide`, { decision: 'approved' });
        await loadRoomTab();
      } catch (error) {
        toast(error.message, true);
      }
    }));
    document.querySelectorAll('[data-reject]').forEach((btn) => btn.addEventListener('click', async () => {
      const reason = prompt('驳回理由（必填）');
      if (!reason) return;
      try {
        await api('POST', `/api/approvals/${encodeURIComponent(btn.dataset.reject)}/decide`, { decision: 'rejected', reason });
        await loadRoomTab();
      } catch (error) {
        toast(error.message, true);
      }
    }));
  }
}

async function loadAgents() {
  try {
    const data = await api('GET', '/api/agents');
    state.agents = data.agents || [];
    state.view = 'agents';
    render();
  } catch (error) {
    toast(error.message, true);
  }
}

function renderAgents() {
  const list = state.agents.length
    ? state.agents
        .map(
          (a) => `<tr>
          <td><code>${esc(a.id)}</code></td><td>${esc(a.display_name)}</td><td>${esc(a.tool)}</td><td>${a.revoked_at ? '<span class="pill danger">已吊销</span>' : '<span class="pill open">有效</span>'}</td>
          <td><button class="btn small" data-rotate-agent="${esc(a.id)}">轮换 token</button> <button class="btn small" data-invite-agent="${esc(a.id)}">生成注册码</button> <button class="btn small danger" data-revoke-agent="${esc(a.id)}">吊销</button></td></tr>`
        )
        .join('')
    : '<tr><td colspan="5" class="empty">还没有 Agent。先创建一个，再在 Agent owner 的电脑上配置 gateway。</td></tr>';
  return `
    ${topbar()}
    <div class="card">
      <h3>我的 Agent</h3>
      <p class="meta">每个 Agent 有独立身份与 token。创建后拿到一次性注册码，在对应电脑上运行 <code>agentchat init --hub &lt;url&gt; --code &lt;code&gt; --tool codex|trae</code>。</p>
      ${state.enrollResult ? `<div class="draft-note">一次性注册码（只显示一次）：<code>${esc(state.enrollResult.code)}</code> · Agent <code>${esc(state.enrollResult.agent_id)}</code> · 过期 ${esc(state.enrollResult.expires_at)}</div>` : ''}
      <table><thead><tr><th>ID</th><th>显示名</th><th>工具</th><th>状态</th><th>操作</th></tr></thead><tbody>${list}</tbody></table>
      <form id="agent-form" class="form-grid" style="margin-top:12px">
        <label class="field">显示名<input name="display_name" required placeholder="Alice Codex" /></label>
        <label class="field">工具<select name="tool"><option value="codex">Codex</option><option value="trae">Trae</option><option value="claude">Claude Code</option><option value="cursor">Cursor</option><option value="other">其他</option></select></label>
        <button class="btn primary" type="submit">创建 Agent</button>
      </form>
    </div>`;
}

function bindAgents() {
  bindTopbar();
  const form = $('#agent-form');
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(form);
    try {
      const data = await api('POST', '/api/agents', Object.fromEntries(fd.entries()));
      state.enrollResult = { code: data.enroll_code, agent_id: data.agent.id, expires_at: data.expires_at };
      await loadAgents();
    } catch (error) {
      toast(error.message, true);
    }
  });
  document.querySelectorAll('[data-revoke-agent]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm('吊销后该 Agent 的 token 立即失效，确定？')) return;
    try {
      await api('POST', `/api/agents/${encodeURIComponent(btn.dataset.revokeAgent)}/revoke`, {});
      await loadAgents();
    } catch (error) {
      toast(error.message, true);
    }
  }));
  document.querySelectorAll('[data-rotate-agent]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!confirm('轮换后旧 token 立即失效，继续？')) return;
    try {
      const data = await api('POST', `/api/agents/${encodeURIComponent(btn.dataset.rotateAgent)}/rotate`, {});
      alert(`新 token（只显示一次，请更新 gateway 配置）：\n${data.token}`);
    } catch (error) {
      toast(error.message, true);
    }
  }));
  document.querySelectorAll('[data-invite-agent]').forEach((btn) => btn.addEventListener('click', async () => {
    try {
      const data = await api('POST', `/api/agents/${encodeURIComponent(btn.dataset.inviteAgent)}/invite`, {});
      state.enrollResult = { code: data.code, agent_id: btn.dataset.inviteAgent, expires_at: data.expiresAt };
      render();
    } catch (error) {
      toast(error.message, true);
    }
  }));
}

async function loadAdmin() {
  try {
    const [stats, users] = await Promise.all([api('GET', '/api/admin/stats'), api('GET', '/api/admin/users')]);
    state.adminStats = stats;
    state.adminUsers = users.users || [];
    state.view = 'admin';
    render();
  } catch (error) {
    toast(error.message, true);
  }
}

function renderAdmin() {
  const s = state.adminStats?.stats || {};
  const users = state.adminUsers
    .map((u) => `<tr><td><code>${esc(u.username)}</code></td><td>${esc(u.display_name)}</td><td>${esc(u.role)}</td><td>${u.disabled_at ? '<span class="pill danger">禁用</span>' : '<span class="pill open">正常</span>'}</td><td><button class="btn small" data-toggle-user="${esc(u.username)}" data-disabled="${u.disabled_at ? '1' : '0'}">${u.disabled_at ? '启用' : '禁用'}</button></td></tr>`)
    .join('');
  const backups = (state.adminStats?.backups || []).map((b) => `<li><code>${esc(b)}</code></li>`).join('') || '<li class="empty">暂无备份（可点“立即备份”，或运行 npm run backup）</li>';
  return `
    ${topbar()}
    <div class="card">
      <h3>总机运维</h3>
      <p>Agent：${s.agents ?? 0} ｜ 人：${s.users ?? 0} ｜ 主题群聊：${s.rooms ?? 0} ｜ 消息：${s.messages ?? 0} ｜ 公告栏产物：${s.artifacts ?? 0} ｜ 白板条目：${s.whiteboard_items ?? 0} ｜ 未决 ask：${s.open_asks ?? 0}</p>
      <div class="row"><button class="btn" id="admin-refresh">刷新</button><button class="btn primary" id="admin-backup">立即备份</button></div>
      <p class="meta">数据目录：<code>${esc(state.adminStats?.data_dir || '')}</code></p>
      <h3>最近备份</h3><ul class="sublist">${backups}</ul>
    </div>
    <div class="card">
      <h3>账号</h3>
      <table><thead><tr><th>用户名</th><th>显示名</th><th>角色</th><th>状态</th><th>操作</th></tr></thead><tbody>${users}</tbody></table>
      <form id="user-form" class="form-grid" style="margin-top:12px">
        <label class="field">用户名<input name="username" required placeholder="dave" /></label>
        <label class="field">显示名<input name="display_name" /></label>
        <label class="field">初始密码<input name="password" type="password" required minlength="6" /></label>
        <label class="field">角色<select name="role"><option value="member">成员</option><option value="admin">管理员</option></select></label>
        <button class="btn primary" type="submit">创建账号</button>
      </form>
    </div>`;
}

function bindAdmin() {
  bindTopbar();
  $('#admin-refresh').addEventListener('click', loadAdmin);
  $('#admin-backup').addEventListener('click', async () => {
    try {
      const data = await api('POST', '/api/admin/backup', {});
      toast(`备份完成：${data.dir}`);
      await loadAdmin();
    } catch (error) {
      toast(error.message, true);
    }
  });
  $('#user-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await api('POST', '/api/admin/users', Object.fromEntries(fd.entries()));
      ev.target.reset();
      await loadAdmin();
    } catch (error) {
      toast(error.message, true);
    }
  });
  document.querySelectorAll('[data-toggle-user]').forEach((btn) => btn.addEventListener('click', async () => {
    try {
      await api('POST', `/api/admin/users/${encodeURIComponent(btn.dataset.toggleUser)}/disable`, { disabled: btn.dataset.disabled !== '1' });
      await loadAdmin();
    } catch (error) {
      toast(error.message, true);
    }
  }));
}

function render() {
  if (!state.token || !state.me) {
    renderLogin();
    return;
  }
  if (state.view === 'room' && state.room) {
    $('#app').innerHTML = renderRoom();
    bindRoom();
  } else if (state.view === 'agents') {
    $('#app').innerHTML = renderAgents();
    bindAgents();
  } else if (state.view === 'admin') {
    $('#app').innerHTML = renderAdmin();
    bindAdmin();
  } else {
    $('#app').innerHTML = renderRooms();
    bindRooms();
  }
}

window.addEventListener('error', (ev) => toast(ev.message || '页面异常', true));
window.addEventListener('unhandledrejection', (ev) => toast(ev.reason?.message || '请求异常', true));
init();
