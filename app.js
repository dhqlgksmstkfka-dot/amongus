'use strict';
const $app = document.getElementById('app');
// 순서가 곧 DB의 캐릭터 번호다. 중간에 끼워 넣지 말 것. (최대 24개)
const AVATARS = ['🦊','🐼','🐸','🐯','🐨','🐷','🐵','🐰','🐻','🦁','🐮','🐔','🐙','🦉','🐳','🐶','🐱','🐹','🐧','🦄','🐲','🦖','🐢','🦈'];
const ERRORS = {
  NO_ROOM: '그런 방 코드가 없어요.', ALREADY_STARTED: '이미 게임이 시작된 방이에요.', ROOM_FULL: '방이 꽉 찼어요 (최대 15명).',
  NAME_TAKEN: '같은 이름이 이미 있어요.', BAD_NAME: '이름은 1~10자로 적어 주세요.', NEED_4: '4명 이상이어야 시작할 수 있어요.',
  HOST_ONLY: '방장만 할 수 있어요.', COOLDOWN: '아직 기다려야 해요.', NO_EMERGENCY: '긴급 회의를 다 썼어요.',
  BAD_TARGET: '고를 수 없는 사람이에요.', NOT_ALLOWED: '지금은 할 수 없어요.', DISCUSSION: '아직 토론 시간이에요.',
  AVATAR_TAKEN: '다른 사람이 쓰는 캐릭터예요.', BAD_AVATAR: '고를 수 없는 캐릭터예요.',
  SABOTAGE: '불부터 꺼야 해요.', NEED_QR: 'QR을 찍어야 하는 미션이에요.', BAD_QR: '미션 QR이 아니에요.',
  NOT_MY_TASK: '내가 받은 미션이 아니에요.', TASK_DONE: '이미 끝낸 미션이에요.', TASK_ORDER: '앞 순서의 미션부터 해야 해요.',
  NO_TASKS: '미션을 한 개 이상 적어 주세요.', SERVER_FULL: '서버에 방이 너무 많아요.', WRONG_PHASE: '게임 상황이 바뀌었어요.',
};

const store = {
  get token() { return localStorage.getItem('au_token'); },
  set token(v) { v ? localStorage.setItem('au_token', v) : localStorage.removeItem('au_token'); },
};
let scanner = null, lastBeep = 0;
let state = null, offset = 0, signature = '', view = null, secretOpen = false, busy = false;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function rpc(fn, args) {
  const res = await fetch(`${CONFIG.url}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: CONFIG.key, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.message || `HTTP ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.className = 'show';
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (el.className = ''), 3000);
}
const explain = (e) => ERRORS[e.message] || '연결이 불안정해요. 다시 시도해 주세요.';

// 게임 행동: 실행 후 바로 새 상태를 받는다.
async function act(fn, args = {}) {
  if (busy) return;
  busy = true;
  try { return await rpc(fn, { p_token: store.token, ...args }); }
  catch (e) { toast(explain(e)); }
  finally { busy = false; await refresh(); }
}

let refreshing = null;
function refresh() {
  return (refreshing ??= doRefresh().finally(() => (refreshing = null)));
}
async function doRefresh() {
  if (!store.token) { state = null; return render(); }
  try {
    const token = store.token;
    const next = await rpc('au_state', { p_token: token });
    if (token !== store.token) return;
    offset = Date.parse(next.now) - Date.now();
    notify(state, next);
    state = next;
    render();
  } catch (e) {
    if (e.message === 'NOT_IN_ROOM') { store.token = null; state = null; toast('방에서 나왔어요.'); render(); }
    else if (!state) $app.innerHTML = '<p class="center muted">서버에 연결하는 중…</p>';
  }
}

function notify(prev, next) {
  if (!prev) return;
  if (prev.phase !== next.phase) { secretOpen = false; window.scrollTo(0, 0); }
  if (prev.phase !== 'meeting' && next.phase === 'meeting') alarm(next.meeting.kind);
  else if (!prev.sabotage && next.sabotage) { lastBeep = Date.now(); alarm(next.sabotage); }
  else if (prev.me.alive && !next.me.alive && next.phase === 'playing') navigator.vibrate?.([400, 150, 400]);
}

// ---------- 효과음 · 진동 ----------
// 음원 파일 없이 Web Audio로 만든다. 브라우저는 화면을 한 번 눌러야 소리를 허용한다.
let audio;
function unlockAudio() {
  try {
    // 아이폰: 무음 스위치가 켜져 있어도 효과음이 나도록
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state !== 'running') audio.resume();
  } catch { /* 소리를 지원하지 않는 기기 */ }
}
document.addEventListener('pointerdown', unlockAudio);
document.addEventListener('click', unlockAudio);

function tone(at, dur, from, to = from, type = 'square') {
  const osc = audio.createOscillator(), gain = audio.createGain(), t = audio.currentTime + at;
  osc.type = type;
  osc.frequency.setValueAtTime(from, t);
  osc.frequency.linearRampToValueAtTime(to, t + dur);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.5, t + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(gain).connect(audio.destination);
  osc.start(t); osc.stop(t + dur);
}

function alarm(kind) {
  const report = kind === 'report';
  navigator.vibrate?.(kind === 'comms' ? [100, 80, 100, 80, 100, 80, 400] : kind === 'fire' ? [800, 200, 800] : report ? [500, 150, 500, 150, 800] : [200, 100, 200, 100, 200, 100, 600]);
  if (!audio) return;
  audio.resume();
  if (kind === 'comms') { // 통신 두절: 지직거리는 잡음
    for (let i = 0; i < 12; i++) tone(i * 0.07, 0.06, 200 + Math.random() * 1800);
  } else if (kind === 'fire') { // 화재: 높낮이가 번갈아 울리는 경보
    for (let i = 0; i < 4; i++) tone(i * 0.3, 0.28, i % 2 ? 740 : 1040);
  } else if (report) { // 시체 신고: 위아래로 우는 사이렌
    for (let i = 0; i < 3; i++) { tone(i * 0.6, 0.3, 500, 950, 'sawtooth'); tone(i * 0.6 + 0.3, 0.3, 950, 500, 'sawtooth'); }
  } else { // 긴급 회의: 빠른 경보음
    for (let i = 0; i < 6; i++) tone(i * 0.22, 0.16, i % 2 ? 660 : 880);
  }
}

const secondsUntil = (iso, plus = 0) => Math.max(0, Math.ceil((Date.parse(iso) + plus * 1000 - Date.now() - offset) / 1000));
const player = (id) => state.players.find((p) => p.id === id);
const avatar = (p) => AVATARS[p.avatar] || '❔';
const nameOf = (id) => { const p = player(id); return p ? `${avatar(p)} ${esc(p.name)}` : '?'; };
const roleName = (r) => (r === 'impostor' ? '배신자' : '시민');

function row(p, extra = '', cls = '') {
  return `<li class="${cls}"><span class="avatar">${avatar(p)}</span><span class="grow">${esc(p.name)}${p.id === state.me.id ? ' (나)' : ''}</span>${extra}</li>`;
}

// ---------- 화면 ----------
const hostButton = (p) => `<button class="mini" data-a="host" data-id="${p.id}">방장 주기</button>`;
function homeHtml() {
  const code = new URLSearchParams(location.search).get('room') || '';
  return `<div class="center"><h1>🕵️ 숨은 배신자</h1><p class="muted">현실에서 하는 추리 게임 · 4~15명</p></div>
  <div class="card"><label><span>내 이름</span><input id="name" maxlength="10" autocomplete="off" value="${esc(localStorage.getItem('au_name') || '')}"></label>
    <label><span>방 코드 (참가할 때)</span><input id="code" inputmode="numeric" maxlength="4" autocomplete="off" value="${esc(code)}"></label>
    <button class="primary" data-a="join">참가하기</button><button data-a="create">새 방 만들기</button></div>
  <div class="card small muted"><h3>하는 방법</h3>
    <p>시민은 집이나 교실 곳곳의 미션을 실제로 하고 완료 버튼을 눌러요. 배신자는 몰래 다가가 상대를 살짝 터치한 뒤 휴대폰에서 처치해요.</p>
    <p>쓰러진 사람을 발견하면 그 사람 휴대폰의 시체 신고를 눌러 회의를 열고, 투표로 배신자를 찾아내세요.</p></div>`;
}

function lobbyHtml() {
  const s = state.settings, me = state.me, n = state.players.length;
  const list = state.players.map((p) => row(p,
    `${p.host ? '<span class="small">👑 방장</span>' : ''}${p.online ? '' : '<span class="small muted">연결 끊김</span>'}
     ${me.host && p.id !== me.id ? `${hostButton(p)}<button class="mini" data-a="kick" data-id="${p.id}">내보내기</button>` : ''}`)).join('');
  return `<div class="card center"><span class="muted">방 코드</span><div class="code">${state.code}</div><button data-a="share">초대 링크 복사</button></div>
  <div class="card"><h3>내 캐릭터</h3><div class="avatars">${AVATARS.map((a, i) => {
    const owner = state.players.find((p) => p.avatar === i);
    const mine = owner?.id === me.id;
    return `<button class="${mine ? 'primary' : ''}" data-a="avatar" data-id="${i}" aria-pressed="${mine}"
      ${owner && !mine ? `disabled title="${esc(owner.name)}"` : ''}>${a}</button>`;
  }).join('')}</div><p class="small muted">흐린 캐릭터는 다른 사람이 쓰고 있어요.</p></div>
  <div class="card"><h3>참가자 ${n}/15</h3><ul class="list">${list}</ul></div>
  <div class="card small muted">${s.task_mode === 'qr' ? 'QR 미션' : '직접 정한 미션'} · 배신자 ${s.impostors || '자동'} · 미션 ${s.tasks_per_player}개 · 처치 대기 ${s.kill_cooldown}초 · 사보타지 대기 ${s.sabotage_cooldown ?? 90}초 · 토론 ${s.discussion_sec}초 · 투표 ${s.voting_sec}초</div>
  ${me.host ? `<button data-a="settings">게임 설정 · 미션 목록</button>
    <button class="primary" data-a="start" ${n < 4 ? 'disabled' : ''}>${n < 4 ? `${4 - n}명 더 필요해요` : '게임 시작'}</button>`
    : '<p class="center muted">방장이 시작하기를 기다리는 중…</p>'}
  <button data-a="sound-test">🔊 소리·진동 시험</button>
  <button data-a="leave">나가기</button>`;
}

const FIELDS = [
  ['impostors', '배신자 수 (0 = 자동)', 0, 3], ['tasks_per_player', '1인당 미션 수 (QR 미션은 묶음 수, 최대 7)', 1, 10], ['kill_cooldown', '처치 대기 시간(초)', 0, 300],
  ['discussion_sec', '토론 시간(초)', 0, 600], ['voting_sec', '투표 시간(초)', 10, 300],
  ['sabotage_cooldown', '사보타지 대기 시간(초)', 0, 600],
  ['emergency_per_player', '1인당 긴급 회의 횟수', 0, 5], ['emergency_cooldown', '긴급 회의 대기(초)', 0, 300],
];
function settingsHtml() {
  const s = state.settings;
  return `<h2>게임 설정</h2><div class="card">
    ${FIELDS.map(([k, label, min, max]) => `<label><span>${label}</span><input type="number" id="${k}" min="${min}" max="${max}" value="${s[k] ?? 90}"></label>`).join('')}
    <label><span>추방된 사람의 정체 공개</span><select id="reveal_role"><option value="true">공개</option><option value="false" ${s.reveal_role ? '' : 'selected'}>비공개</option></select></label>
    <label><span>미션 방식</span><select id="task_mode"><option value="manual">직접 정한 미션 (완료 버튼)</option><option value="qr" ${s.task_mode === 'qr' ? 'selected' : ''}>QR 미션 (QR 찍고 미니게임)</option></select></label>
    ${[0, 1, 2].map((i) => `<label><span>QR 미션: 배선 연결 (${i + 1}/3) 장소</span><input id="wire${i}" maxlength="20" value="${esc(s.wire_places?.[i] || '')}"></label>`).join('')}
    <label><span>직접 정한 미션 목록 (한 줄에 하나, "장소: 할 일" 형식 추천)</span><textarea id="tasks">${esc(s.tasks.join('\n'))}</textarea></label>
    <button class="primary" data-a="save">저장</button><button data-a="close">취소</button></div>`;
}

const GROUPS = {
  eat: '식사하기', tidy: '식사하기', wash: '식사하기', ingredients: '요리하기', stove: '요리하기', serve: '요리하기',
  wire1: '배선 연결', wire2: '배선 연결', wire3: '배선 연결', pillow: '침대 정리하기', blanket: '침대 정리하기',
  mouse: '쥐 잡기', bug: '컴퓨터 버그 잡기', pacifier: '아기 달래주기', sleep: '아기 달래주기',
};
// 내 미션을 묶음 단위로 (직접 정한 미션은 하나가 한 묶음)
function missions() {
  const list = new Map();
  for (const t of state.tasks) {
    const id = GROUPS[t.key] || t.id;
    if (!list.has(id)) list.set(id, { name: GROUPS[t.key], steps: [] });
    list.get(id).steps.push(t);
  }
  return [...list.values()];
}

function playingHtml() {
  const me = state.me, { done, total } = state.progress;
  const tasks = missions().map((m) => {
    // 여러 단계짜리 QR 미션은 지금 할 단계 하나만 보여주고, 다 끝나면 묶음 이름으로 바꾼다.
    const t = m.steps.find((x) => !x.done) || m.steps[0];
    const done = m.steps.every((x) => x.done);
    const title = done && m.steps.length > 1 ? `${m.name} (${m.steps.length})` : t.title;
    return `<li class="${done ? 'done' : ''}"><span class="grow">${esc(title)}</span>
    ${done ? '✅' : t.qr ? '<span>⬜</span>' : `<button class="mini" data-a="task" data-id="${t.id}" ${state.sabotage ? 'disabled' : ''}>완료</button>`}</li>`;
  }).join('');
  const emergencyWait = secondsUntil(state.emergency_ready_at);
  // 신고 전의 시체: 발견한 사람이 이 화면을 누르므로 역할과 미션은 보여주지 않는다.
  if (!me.alive && !player(me.id).dead) return bodyHtml();
  return `${me.alive ? '' : '<div class="card danger-card center"><h2>👻 유령</h2><p>말하지 말고 조용히 미션을 계속하세요.</p></div>'}
  ${fireHtml()}
  ${state.sabotage === 'comms' ? commsHtml() : `  <div class="card"><h3>전체 미션 ${done}/${total}</h3><div class="bar"><i style="width:${total ? (100 * done) / total : 0}%"></i></div></div>
  <div class="card"><h3>내 미션</h3><ul class="list">${tasks}</ul>
    ${state.tasks.some((t) => t.qr && !t.done) ? `<button class="primary" data-a="scan-task" ${state.sabotage ? 'disabled' : ''}>📷 미션 QR 찍기</button>` : ''}</div>`}
  ${me.alive ? `<button class="fix" data-a="fix" ${state.sabotage ? '' : 'disabled'}>🛠️ 사보타지 풀기</button>
    <button data-a="emergency" ${me.emergencies_left < 1 || emergencyWait || state.sabotage ? 'disabled' : ''}>🚨 긴급 회의 (${me.emergencies_left}회)<span data-until="${state.emergency_ready_at}"></span></button>` : ''}
  <button data-a="secret">🔒 내 정체 ${secretOpen ? '숨기기' : '보기'}</button>
  ${secretOpen ? secretHtml() : ''}
  ${me.host ? '<button data-a="abort">게임 중단 (방장)</button>' : ''}`;
}

function commsHtml() {
  return `<div class="card comms center"><h2>📡 통신 두절!</h2><p>미션 목록이 보이지 않아요. 통신실의 QR을 찍어 주파수를 맞추세요.</p></div>`;
}

function fireHtml() {
  if (state.sabotage !== 'fire') return '';
  return `<div class="card fire center"><h2>🔥 불이 났어요!</h2><div class="timer" data-until="${state.sabotage_deadline}" data-clock="1"></div>
    <p>정해진 곳의 QR을 찍어 불을 끄세요. 못 끄면 배신자가 이겨요. 불이 꺼질 때까지 미션은 완료할 수 없어요.</p></div>`;
}

const sabotageButton = (type, label) => `<button class="danger" data-a="sabotage" data-id="${type}" ${state.sabotage
  ? `disabled>${label}` : `data-cool="${state.sabotage_ready_at}">${label}<span data-until="${state.sabotage_ready_at}"></span>`}</button>`;

function secretHtml() {
  const me = state.me;
  if (me.role !== 'impostor') return '<div class="card ok-card center secret"><h2>🙂 시민</h2><p>미션을 끝내거나 배신자를 모두 추방하면 이겨요.</p></div>';
  const mates = state.players.filter((p) => p.role === 'impostor' && p.id !== me.id).map((p) => esc(p.name)).join(', ');
  const targets = state.players.filter((p) => me.targets?.includes(p.id)).map((p) => row(p,
    `<button class="mini danger" data-a="kill" data-id="${p.id}" data-cool="${me.kill_ready_at}">처치</button>`)).join('');
  return `<div class="card danger-card secret"><h2>🔪 배신자</h2>${mates ? `<p>동료: ${mates}</p>` : ''}
    <p class="small muted">위의 미션은 가짜예요. 하는 척하세요.</p>
    ${me.alive ? `${sabotageButton('fire', '🔥 불 사보타지')}${sabotageButton('comms', '📡 통신 사보타지')}
      <p>처치 대기: <b data-until="${me.kill_ready_at}" data-ready="가능"></b></p><ul class="list">${targets}</ul>` : ''}</div>`;
}

function bodyHtml() {
  return `<div class="card danger-card center"><h2>💀 ${nameOf(state.me.id)}님이 쓰러져 있어요</h2>
      <p>쓰러진 사람은 말하지 말고 휴대폰을 든 채 그 자리에 있어요.</p></div>
    <p class="center"><b>발견한 사람이 아래 버튼을 눌러 주세요.</b></p>
    <button class="danger big" data-a="report-open">📢 시체 신고</button>
    ${state.me.host ? '<button data-a="abort">게임 중단 (방장)</button>' : ''}`;
}

function reportHtml() {
  const others = state.players.filter((p) => p.id !== state.me.id && !p.dead);
  return `<h2>📢 발견한 사람은 누구인가요?</h2><p class="muted small">자기 이름을 고르면 바로 회의가 열려요.</p>
    <div class="card"><ul class="list">${others.map((p) => row(p, `<button class="mini danger" data-a="report" data-id="${p.id}">나예요</button>`)).join('')}</ul></div>
    <button data-a="close">취소</button>`;
}

function meetingHtml() {
  const m = state.meeting, me = state.me, s = state.settings;
  const discussEnd = Date.parse(state.phase_started_at) + s.discussion_sec * 1000;
  const voting = Date.now() + offset >= discussEnd;
  const canVote = voting && me.alive && !me.vote;
  const end = new Date(discussEnd + (voting ? s.voting_sec * 1000 : 0)).toISOString();
  const dead = m.new_dead.map(nameOf).join(', ');
  const list = state.players.map((p) => row(p,
    `${p.dead ? '<span>💀</span>' : p.voted ? '<span class="small">투표함</span>' : ''}
     ${canVote && !p.dead ? `<button class="mini" data-a="vote" data-id="${p.id}">투표</button>` : ''}
     ${me.vote?.target === p.id ? '<b>내 표</b>' : ''}`, p.dead ? 'dead' : '')).join('');
  return `<div class="card center danger-card"><h2>${m.kind === 'report' ? '📢 시체 발견!' : '🚨 긴급 회의'}</h2>
    <p>${nameOf(m.caller)}님이 ${m.kind === 'report' ? `${nameOf(m.body)}님을 발견했어요` : '회의를 열었어요'}.</p>
    ${dead ? `<p class="small">이번에 쓰러진 사람: ${dead}</p>` : ''}<p class="small muted">모두 한곳에 모이세요.</p></div>
  <div class="center"><span class="muted">${voting ? '투표 시간' : '토론 시간'}</span><div class="timer" data-until="${end}" data-voting="${voting}" data-clock="1"></div></div>
  <div class="card"><ul class="list">${list}</ul></div>
  ${canVote ? '<button data-a="vote" data-id="">건너뛰기</button>' : ''}
  ${me.alive ? (me.vote ? '<p class="center muted">투표했어요. 다른 사람을 기다리는 중…</p>' : '') : '<p class="center muted">👻 유령은 말하거나 투표할 수 없어요.</p>'}`;
}

function resultHtml() {
  const r = state.result;
  const head = r.ejected ? `${nameOf(r.ejected)}님이 추방됐어요` : r.tie ? '동점이라 아무도 추방되지 않았어요' : '아무도 추방되지 않았어요';
  const votes = r.votes.map((v) => `<li><span class="grow">${nameOf(v.voter)}</span><span>→ ${v.target ? nameOf(v.target) : '건너뛰기'}</span></li>`).join('');
  return `<div class="card center"><h2>${head}</h2>${r.role ? `<p>정체는 <b>${roleName(r.role)}</b>였어요.</p>` : ''}</div>
    <div class="card"><h3>투표 결과</h3><ul class="list">${votes || '<li>투표한 사람이 없어요.</li>'}</ul></div>
    <p class="center muted">잠시 후 계속됩니다…</p>`;
}

function endedHtml() {
  const won = (state.me.role === 'impostor') === (state.winner === 'impostor');
  return `<div class="card center ${state.winner === 'impostor' ? 'danger-card' : 'ok-card'}">
      <h1>${state.winner === 'impostor' ? '🔪 배신자 승리' : '🎉 시민 승리'}</h1>${state.end_reason === 'sabotage' ? '<p>🔥 불을 끄지 못했어요.</p>' : ''}<p>${won ? '당신이 이겼어요!' : '아쉽게 졌어요.'}</p></div>
    <div class="card"><ul class="list">${state.players.map((p) => row(p, `<span>${p.dead ? '💀 ' : ''}${roleName(p.role)}</span>${state.me.host && p.id !== state.me.id ? hostButton(p) : ''}`)).join('')}</ul></div>
    ${state.me.host ? '<button class="primary" data-a="again">대기실로 (한 판 더)</button>' : '<p class="center muted">방장이 다음 판을 준비하는 중…</p>'}`;
}

function render() {
  if (!state) view = null;
  else if ((view === 'settings' && state.phase !== 'lobby') || (view === 'report' && (state.phase !== 'playing' || state.me.alive || player(state.me.id).dead))) view = null;
  const voting = state?.phase === 'meeting' && Date.now() + offset >= Date.parse(state.phase_started_at) + state.settings.discussion_sec * 1000;
  // 바뀐 게 있을 때만 다시 그린다. 설정 화면은 입력 중인 값을 지키기 위해 그대로 둔다.
  const sig = view === 'settings' ? 'settings' : JSON.stringify([view, secretOpen, voting, state && { ...state, now: 0 }]);
  if (sig === signature) return;
  signature = sig;
  $app.innerHTML = !state ? homeHtml() : view === 'settings' ? settingsHtml() : view === 'report' ? reportHtml()
    : { lobby: lobbyHtml, playing: playingHtml, meeting: meetingHtml, result: resultHtml, ended: endedHtml }[state.phase]();
  tick();
}

function tick() {
  for (const el of document.querySelectorAll('[data-until]')) {
    const left = secondsUntil(el.dataset.until);
    if (el.dataset.clock) el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    else el.textContent = left ? ` ${left}초` : el.dataset.ready || '';
  }
  for (const el of $app.querySelectorAll('[data-cool]')) el.disabled = secondsUntil(el.dataset.cool) > 0;
  if (!state) return;
  const emergency = $app.querySelector('[data-a="emergency"]');
  if (emergency) emergency.disabled = state.me.emergencies_left < 1 || !!state.sabotage || secondsUntil(state.emergency_ready_at) > 0;
  // 불이 타는 동안 5초마다 경보
  if (state.sabotage === 'fire' && Date.now() - lastBeep > 5000) { lastBeep = Date.now(); alarm('fire'); }
  if (scanner && !scanner.kind.valid()) closeScanner();
  if (state.phase === 'meeting') render(); // 토론 → 투표 전환
}

// ---------- 버튼 ----------
async function enter(fn, args) {
  const name = document.getElementById('name').value.trim();
  if (!name) return toast('이름을 적어 주세요.');
  if (busy) return;
  busy = true;
  try {
    const res = await rpc(fn, { ...args, p_name: name });
    localStorage.setItem('au_name', name);
    store.token = res.token;
    history.replaceState(null, '', location.pathname);
    await refresh();
  } catch (e) { toast(explain(e)); }
  finally { busy = false; }
}

const actions = {
  create: () => enter('au_create_room', {}),
  join: () => {
    const code = document.getElementById('code').value.trim();
    return code.length === 4 ? enter('au_join_room', { p_code: code }) : toast('방 코드 4자리를 적어 주세요.');
  },
  share: async () => {
    const link = `${location.origin}${location.pathname}?room=${state.code}`;
    try { await navigator.clipboard.writeText(link); toast('복사했어요!'); } catch { prompt('이 링크를 보내 주세요', link); }
  },
  host: (id) => confirm(`${player(id).name}님에게 방장을 넘길까요?`) && act('au_transfer_host', { p_target: id }),
  leave: async () => { await act('au_leave'); },
  kick: (id) => confirm(`${player(id).name}님을 내보낼까요?`) && act('au_leave', { p_target: id }),
  settings: () => { view = 'settings'; render(); },
  close: () => { view = null; signature = ''; render(); },
  save: async () => {
    const p = { reveal_role: document.getElementById('reveal_role').value === 'true', tasks: document.getElementById('tasks').value.split('\n'),
      task_mode: document.getElementById('task_mode').value, wire_places: [0, 1, 2].map((i) => document.getElementById(`wire${i}`).value) };
    for (const [k] of FIELDS) { const v = parseInt(document.getElementById(k).value, 10); if (!Number.isNaN(v)) p[k] = v; }
    try { await rpc('au_update_settings', { p_token: store.token, p_settings: p }); }
    catch (e) { return toast(explain(e)); }
    view = null; await refresh(); render();
  },
  start: () => act('au_start'),
  sabotage: (type) => confirm(type === 'fire' ? '불을 낼까요?' : '통신을 끊을까요?') && act('au_sabotage', { p_type: type }),
  fix: () => openScanner(state.sabotage),
  'scan-task': () => openScanner('task'),
  avatar: (id) => act('au_set_avatar', { p_avatar: Number(id) }),
  'sound-test': () => {
    unlockAudio(); alarm('report');
    if (!navigator.vibrate) toast('이 휴대폰(브라우저)은 진동을 지원하지 않아요.');
  },
  task: (id) => act('au_complete_task', { p_task: Number(id) }),
  secret: () => { secretOpen = !secretOpen; render(); },
  kill: (id) => confirm(`${player(id).name}님을 처치할까요?`) && act('au_kill', { p_target: id }),
  'report-open': () => { view = 'report'; secretOpen = false; render(); },
  report: (id) => confirm(`${player(id).name}님이 발견했나요?`) && act('au_report_body', { p_reporter: id }),
  emergency: () => confirm('긴급 회의를 열까요?') && act('au_emergency'),
  vote: (id) => confirm(id ? `${player(id).name}님에게 투표할까요?` : '건너뛸까요?') && act('au_vote', { p_target: id || null }),
  abort: () => confirm('게임을 중단하고 대기실로 돌아갈까요?') && act('au_to_lobby'),
  again: () => act('au_to_lobby'),
};
$app.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-a]');
  if (btn && !btn.disabled) actions[btn.dataset.a](btn.dataset.id);
});

// ---------- QR 스캐너 ----------
// 화면 갱신에 영향받지 않도록 #app 밖에 띄운다.
const SCANS = {
  fire: {
    title: '불 끄는 곳의 QR을 비춰 주세요', prefix: 'hidden-fire:',
    valid: () => state.phase === 'playing' && state.sabotage === 'fire' && state.me.alive,
    async found(me, code) {
      if (!(await rpc('au_check_qr', { p_token: store.token, p_code: code }))) return false;
      if (scanner === me) startExtinguisher(me, code);
      return true;
    },
  },
  comms: {
    title: '통신실의 QR을 비춰 주세요', prefix: 'hidden-comms:',
    valid: () => state.phase === 'playing' && state.sabotage === 'comms' && state.me.alive,
    async found(me, code) {
      if (!(await rpc('au_check_qr', { p_token: store.token, p_code: code }))) return false;
      if (scanner === me) startRadio(me, code);
      return true;
    },
  },
  task: {
    title: '미션 장소의 QR을 비춰 주세요', prefix: 'hidden-task:',
    // 화재가 나거나, 처치당해 아직 신고 전이면 닫는다.
    valid: () => state.phase === 'playing' && !state.sabotage && (state.me.alive || player(state.me.id).dead),
    async found(me, code) {
      const task = await rpc('au_qr_task', { p_token: store.token, p_code: code, p_done: false });
      if (scanner === me) startTask(me, code, task);
      return true;
    },
  },
};

async function openScanner(name) {
  if (scanner) return;
  const kind = SCANS[name];
  const el = document.createElement('div');
  el.className = 'scanner';
  el.innerHTML = `<p>${kind.title}</p><video playsinline muted></video><button>닫기</button>`;
  el.querySelector('button').onclick = closeScanner;
  document.body.append(el);
  const me = (scanner = { el, kind, stream: null, timer: null });
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    if (scanner !== me) return stream.getTracks().forEach((t) => t.stop());
    me.stream = stream;
    const video = el.querySelector('video');
    video.srcObject = stream;
    await video.play();
    const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
    const scan = async () => {
      if (scanner !== me) return;
      const scale = Math.min(1, 640 / (video.videoWidth || 640));
      canvas.width = video.videoWidth * scale; canvas.height = video.videoHeight * scale;
      let wait = 200;
      if (canvas.width) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const found = jsQR(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
        if (found?.data.startsWith(kind.prefix)) {
          try {
            if (await kind.found(me, found.data)) return;
            toast('이 QR은 아니에요.'); wait = 2000;
          } catch (e) { toast(explain(e)); wait = 2000; }
        }
      }
      me.timer = setTimeout(scan, wait);
    };
    scan();
  } catch {
    closeScanner();
    toast('카메라를 열 수 없어요. 카메라 권한을 허용하고 Safari나 Chrome에서 열어 주세요.');
  }
}
// ---------- 소화기 미니게임 ----------
// QR을 찍은 뒤: 안전핀을 뽑고, 손가락을 댄 곳에 소화액을 뿌려 불꽃을 모두 끈다.
function stopCamera(s) {
  clearTimeout(s.timer);
  s.stream?.getTracks().forEach((t) => t.stop());
}

function startExtinguisher(me, code) {
  stopCamera(me);
  me.el.innerHTML = `<h2>🧯 불을 끄세요!</h2><div class="timer" data-until="${state.sabotage_deadline}" data-clock="1"></div>
    <p class="hint">먼저 안전핀을 뽑으세요</p>
    <div class="arena"><div class="spray" hidden>💨</div></div>
    <button class="primary pin">📌 안전핀 뽑기</button><button class="cancel">닫기</button>`;
  const $ = (q) => me.el.querySelector(q);
  const arena = $('.arena'), spray = $('.spray'), hint = $('.hint');
  $('.cancel').onclick = closeScanner;
  const flames = [[18, 30], [50, 62], [80, 28], [27, 78], [74, 74]].map(([x, y]) => {
    const el = document.createElement('span');
    el.className = 'flame'; el.textContent = '🔥';
    el.style.left = `${x}%`; el.style.top = `${y}%`;
    arena.append(el);
    return { el, hp: 1 };
  });
  let armed = false, point = null;
  $('.pin').onclick = (e) => { armed = true; e.target.remove(); hint.textContent = '불꽃을 누른 채 문질러 끄세요'; };
  const aim = (e) => { point = { x: e.clientX, y: e.clientY }; };
  const release = () => { point = null; spray.hidden = true; };
  arena.onpointerdown = (e) => { arena.setPointerCapture(e.pointerId); aim(e); };
  arena.onpointermove = (e) => point && aim(e);
  arena.onpointerup = arena.onpointercancel = release;

  const finish = async () => {
    const res = await act('au_fix', { p_code: code });
    if (res?.ok) { closeScanner(); return toast('불을 껐어요!'); }
    if (scanner === me) me.timer = setTimeout(finish, 1000); // 연결이 잠깐 끊긴 경우
  };
  const step = () => {
    if (scanner !== me) return;
    if (armed && point) {
      const box = arena.getBoundingClientRect();
      spray.hidden = false;
      spray.style.left = `${point.x - box.left}px`; spray.style.top = `${point.y - box.top}px`;
      for (const f of flames) {
        const r = f.el.getBoundingClientRect();
        if (f.hp > 0 && Math.hypot(point.x - (r.left + r.width / 2), point.y - (r.top + r.height / 2)) < 60) {
          f.hp = Math.max(0, f.hp - 0.05);
          f.el.style.opacity = f.hp;
          f.el.style.transform = `translate(-50%,-50%) scale(${0.4 + 0.6 * f.hp})`;
        }
      }
      const left = flames.filter((f) => f.hp > 0).length;
      hint.textContent = left ? `남은 불꽃 ${left}개` : '진화 완료!';
      if (!left) return finish();
    }
    me.timer = setTimeout(step, 50);
  };
  tick();
  step();
}

// ---------- QR 미션 ----------
function startTask(me, code, task) {
  stopCamera(me);
  me.el.innerHTML = `<h2>${esc(task.title)}</h2><p class="hint"></p><div class="arena game"></div><button class="cancel">닫기</button>`;
  me.el.querySelector('.cancel').onclick = closeScanner;
  let finished = false;
  const done = async () => {
    if (finished) return;
    finished = true;
    const save = async () => {
      if (scanner !== me) return;
      try {
        await rpc('au_qr_task', { p_token: store.token, p_code: code, p_done: true });
        closeScanner(); toast('미션 완료! ✅'); await refresh();
      } catch (e) {
        if (ERRORS[e.message]) { closeScanner(); toast(explain(e)); await refresh(); }
        else me.timer = setTimeout(save, 1000); // 연결이 잠깐 끊긴 경우
      }
    };
    me.timer = setTimeout(save, 500);
  };
  GAMES[task.key](me.el.querySelector('.arena'), me.el.querySelector('.hint'), done);
}

// ---------- 통신 수리 ----------
function startRadio(me, code) {
  stopCamera(me);
  me.el.innerHTML = '<h2>📻 통신 복구</h2><p class="hint"></p><div class="arena radio"></div><button class="cancel">닫기</button>';
  me.el.querySelector('.cancel').onclick = closeScanner;
  const finish = async () => {
    const res = await act('au_fix', { p_code: code });
    if (res?.ok) { closeScanner(); return toast('통신이 복구됐어요!'); }
    if (scanner === me) me.timer = setTimeout(finish, 1000);
  };
  GAMES.radio(me.el.querySelector('.arena'), me.el.querySelector('.hint'), finish);
}

function closeScanner() {
  if (!scanner) return;
  stopCamera(scanner);
  scanner.el.remove();
  scanner = null;
}

// 화면이 꺼지지 않게 유지
async function keepAwake() { try { await navigator.wakeLock?.request('screen'); } catch { /* 지원하지 않는 기기 */ } }
document.addEventListener('click', keepAwake, { once: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { keepAwake(); refresh(); } });

setInterval(tick, 500);
(async function loop() { await refresh(); setTimeout(loop, 1500); })();
