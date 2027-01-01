-- 숨은 배신자: 현실에서 하는 추리 게임.
-- 테이블은 private 스키마에 두고, 브라우저는 public.au_* 함수만 호출한다.
-- 플레이어 식별은 참가할 때 받는 비밀 토큰으로 한다.

create schema if not exists private;

create table private.rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  host_id uuid,
  phase text not null default 'lobby' check (phase in ('lobby','playing','meeting','result','ended')),
  settings jsonb not null default '{}'::jsonb,
  winner text check (winner in ('crew','impostor')),
  meeting jsonb,
  last_result jsonb,
  phase_started_at timestamptz not null default now(),
  emergency_ready_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table private.players (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references private.rooms(id) on delete cascade,
  token uuid not null unique default gen_random_uuid(),
  name text not null,
  role text check (role in ('crew','impostor')),
  alive boolean not null default true,
  known_dead boolean not null default false,  -- 회의에서 공개된 사망
  kill_ready_at timestamptz,
  report_ready_at timestamptz,
  emergencies_used int not null default 0,
  last_seen timestamptz not null default now(),
  joined_at timestamptz not null default clock_timestamp(),
  unique (room_id, name)
);

create table private.tasks (
  id bigint generated always as identity primary key,
  player_id uuid not null references private.players(id) on delete cascade,
  title text not null,
  done boolean not null default false
);
create index on private.tasks (player_id);

create table private.votes (
  voter_id uuid primary key references private.players(id) on delete cascade,
  target_id uuid references private.players(id) on delete cascade  -- null = 건너뛰기
);
create index on private.votes (target_id);

alter table private.rooms enable row level security;
alter table private.players enable row level security;
alter table private.tasks enable row level security;
alter table private.votes enable row level security;

create function private.default_settings() returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'impostors', 0,            -- 0 = 인원수에 맞춰 자동
    'tasks_per_player', 4,
    'kill_cooldown', 45,
    'discussion_sec', 90,
    'voting_sec', 45,
    'emergency_per_player', 1,
    'emergency_cooldown', 30,
    'reveal_role', true,
    'tasks', jsonb_build_array(
      '거실: 쿠션 3개 탑 쌓기', '주방: 컵에 물 따라 옮기기', '현관: 신발 짝 맞추기',
      '방: 책 5권 키 순서로 꽂기', '욕실: 수건 개기', '복도: 제자리 뛰기 20번',
      '탁자: 카드 한 벌 색깔 나누기', '창가: 밖에 보이는 것 3개 말하기'))
$$;

-- 토큰 확인. 방 행을 잠가서 같은 방의 요청을 순서대로 처리한다.
create function private.auth(p_token uuid) returns private.players
language plpgsql set search_path = '' as $$
declare me private.players;
begin
  select * into me from private.players where token = p_token;
  if not found then raise exception 'NOT_IN_ROOM'; end if;
  perform 1 from private.rooms where id = me.room_id for update;
  -- 잠금을 기다리는 동안 바뀌었을 수 있으니 다시 읽는다.
  select * into me from private.players where id = me.id;
  if not found then raise exception 'NOT_IN_ROOM'; end if;
  return me;
end $$;

create function private.check_win(p_room uuid) returns boolean language plpgsql set search_path = '' as $$
declare v_crew int; v_imp int; v_total int; v_done int; v_winner text;
begin
  select count(*) filter (where role = 'crew' and alive), count(*) filter (where role = 'impostor' and alive)
    into v_crew, v_imp from private.players where room_id = p_room;
  select count(*), count(*) filter (where t.done) into v_total, v_done
    from private.tasks t join private.players p on p.id = t.player_id
   where p.room_id = p_room and p.role = 'crew';
  if v_imp = 0 then v_winner := 'crew';
  elsif v_imp >= v_crew then v_winner := 'impostor';
  elsif v_total > 0 and v_done = v_total then v_winner := 'crew';
  end if;
  if v_winner is null then return false; end if;
  update private.rooms set phase = 'ended', winner = v_winner, phase_started_at = now() where id = p_room;
  return true;
end $$;

create function private.start_meeting(p_room uuid, p_caller uuid, p_kind text, p_body uuid)
returns void language plpgsql set search_path = '' as $$
declare v_new jsonb;
begin
  select coalesce(jsonb_agg(id), '[]'::jsonb) into v_new
    from private.players where room_id = p_room and not alive and not known_dead;
  update private.players set known_dead = true where room_id = p_room and not alive;
  delete from private.votes v using private.players p where v.voter_id = p.id and p.room_id = p_room;
  update private.rooms set phase = 'meeting', phase_started_at = now(), last_result = null,
    meeting = jsonb_build_object('caller', p_caller, 'kind', p_kind, 'body', p_body, 'new_dead', v_new)
   where id = p_room;
end $$;

create function private.tally(p_room uuid) returns void language plpgsql set search_path = '' as $$
declare v_target uuid; v_top int; v_ties int; v_skip int; v_ejected private.players; v_votes jsonb; v_reveal boolean;
begin
  select coalesce(jsonb_agg(jsonb_build_object('voter', v.voter_id, 'target', v.target_id)), '[]'::jsonb),
         count(*) filter (where v.target_id is null)
    into v_votes, v_skip
    from private.votes v join private.players p on p.id = v.voter_id where p.room_id = p_room;

  with c as (
    select v.target_id, count(*)::int as n from private.votes v join private.players p on p.id = v.voter_id
     where p.room_id = p_room and v.target_id is not null group by v.target_id)
  select c.target_id, c.n, (select count(*) from c c2 where c2.n = c.n)::int into v_target, v_top, v_ties
    from c order by c.n desc limit 1;

  if v_top is not null and v_ties = 1 and v_top > v_skip then
    update private.players set alive = false, known_dead = true where id = v_target returning * into v_ejected;
  end if;
  select (settings->>'reveal_role')::boolean into v_reveal from private.rooms where id = p_room;

  update private.rooms set phase = 'result', phase_started_at = now(),
    last_result = jsonb_build_object('ejected', v_ejected.id, 'tie', coalesce(v_ties > 1, false), 'votes', v_votes,
      'role', case when v_reveal then v_ejected.role end)
   where id = p_room;
end $$;

-- 시간이 지나면 넘어가는 단계 처리 (요청이 들어올 때마다 확인)
create function private.advance(p_room uuid) returns void language plpgsql set search_path = '' as $$
declare r private.rooms; v_elapsed numeric; v_alive int; v_voted int; v_cd int;
begin
  select * into r from private.rooms where id = p_room;
  v_elapsed := extract(epoch from now() - r.phase_started_at);
  if r.phase = 'meeting' then
    select count(*), count(v.voter_id) into v_alive, v_voted
      from private.players p left join private.votes v on v.voter_id = p.id
     where p.room_id = p_room and p.alive;
    if v_voted >= v_alive
       or v_elapsed >= (r.settings->>'discussion_sec')::int + (r.settings->>'voting_sec')::int then
      perform private.tally(p_room);
    end if;
  elsif r.phase = 'result' and v_elapsed >= 10 then
    if not private.check_win(p_room) then
      v_cd := (r.settings->>'kill_cooldown')::int;
      update private.players set kill_ready_at = now() + make_interval(secs => v_cd) where room_id = p_room;
      update private.rooms set phase = 'playing', meeting = null, phase_started_at = now(),
        emergency_ready_at = now() + make_interval(secs => (r.settings->>'emergency_cooldown')::int)
       where id = p_room;
    end if;
  end if;
end $$;

create function private.clean_name(p_name text) returns text language plpgsql immutable set search_path = '' as $$
declare v text := btrim(coalesce(p_name, ''));
begin
  if char_length(v) < 1 or char_length(v) > 10 then raise exception 'BAD_NAME'; end if;
  return v;
end $$;

create function public.au_create_room(p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_name text := private.clean_name(p_name); v_code text; v_room uuid; v_player private.players;
begin
  delete from private.rooms where created_at < now() - interval '1 day';
  if (select count(*) from private.rooms) >= 200 then raise exception 'SERVER_FULL'; end if;
  loop
    v_code := lpad(floor(random() * 10000)::int::text, 4, '0');
    insert into private.rooms (code, settings) values (v_code, private.default_settings())
      on conflict (code) do nothing returning id into v_room;
    exit when v_room is not null;
  end loop;
  insert into private.players (room_id, name) values (v_room, v_name) returning * into v_player;
  update private.rooms set host_id = v_player.id where id = v_room;
  return jsonb_build_object('token', v_player.token, 'code', v_code);
end $$;

create function public.au_join_room(p_code text, p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_name text := private.clean_name(p_name); r private.rooms; v_token uuid;
begin
  select * into r from private.rooms where code = btrim(p_code) for update;
  if not found then raise exception 'NO_ROOM'; end if;
  if r.phase <> 'lobby' then raise exception 'ALREADY_STARTED'; end if;
  if (select count(*) from private.players where room_id = r.id) >= 15 then raise exception 'ROOM_FULL'; end if;
  if exists (select 1 from private.players where room_id = r.id and name = v_name) then raise exception 'NAME_TAKEN'; end if;
  insert into private.players (room_id, name) values (r.id, v_name) returning token into v_token;
  return jsonb_build_object('token', v_token, 'code', r.code);
end $$;

create function public.au_state(p_token uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms; v_players jsonb; v_tasks jsonb; v_total int; v_done int; v_end boolean;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  update private.players set last_seen = now() where id = me.id;
  -- 방장이 1분 넘게 연결이 끊기면 다음 사람이 방장이 된다.
  if r.host_id is distinct from me.id and not exists (
       select 1 from private.players where id = r.host_id and last_seen > now() - interval '60 seconds') then
    update private.rooms set host_id = me.id where id = r.id;
  end if;
  perform private.advance(r.id);
  select * into r from private.rooms where id = r.id;
  select * into me from private.players where id = me.id;
  v_end := r.phase = 'ended';

  select jsonb_agg(jsonb_build_object(
      'id', p.id, 'name', p.name,
      'host', p.id = r.host_id,
      'online', p.last_seen > now() - interval '15 seconds',
      'dead', case when v_end then not p.alive else p.known_dead end,
      'role', case when v_end or p.id = me.id or (me.role = 'impostor' and p.role = 'impostor') then p.role end,
      'voted', r.phase = 'meeting' and exists (select 1 from private.votes v where v.voter_id = p.id)
    ) order by p.joined_at)
    into v_players from private.players p where p.room_id = r.id;

  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'done', done) order by id), '[]'::jsonb)
    into v_tasks from private.tasks where player_id = me.id;

  select count(*), count(*) filter (where t.done) into v_total, v_done
    from private.tasks t join private.players p on p.id = t.player_id
   where p.room_id = r.id and p.role = 'crew';

  return jsonb_build_object(
    'now', now(), 'code', r.code, 'phase', r.phase, 'winner', r.winner, 'settings', r.settings,
    'phase_started_at', r.phase_started_at, 'emergency_ready_at', r.emergency_ready_at,
    'meeting', r.meeting, 'result', case when r.phase = 'result' then r.last_result end,
    'progress', jsonb_build_object('done', v_done, 'total', v_total),
    'me', jsonb_build_object('id', me.id, 'host', me.id = r.host_id, 'alive', me.alive, 'role', me.role,
      'kill_ready_at', me.kill_ready_at, 'report_ready_at', me.report_ready_at,
      'emergencies_left', (r.settings->>'emergency_per_player')::int - me.emergencies_used,
      'vote', (select jsonb_build_object('target', target_id) from private.votes where voter_id = me.id),
      -- 살아 있는 배신자에게만: 처치할 수 있는 대상
      'targets', case when me.role = 'impostor' and me.alive then
        (select coalesce(jsonb_agg(id), '[]'::jsonb) from private.players where room_id = r.id and alive and role = 'crew') end),
    'players', v_players, 'tasks', v_tasks);
end $$;

create function public.au_update_settings(p_token uuid, p_settings jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms; s jsonb; v_key text; v_val int; v_lo int; v_hi int; v_tasks jsonb;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.host_id <> me.id then raise exception 'HOST_ONLY'; end if;
  if r.phase <> 'lobby' then raise exception 'WRONG_PHASE'; end if;
  s := r.settings;
  for v_key, v_lo, v_hi in values ('impostors',0,3), ('tasks_per_player',1,10), ('kill_cooldown',0,300),
      ('discussion_sec',0,600), ('voting_sec',10,300), ('emergency_per_player',0,5), ('emergency_cooldown',0,300) loop
    if p_settings ? v_key then
      v_val := (p_settings->>v_key)::int;
      if v_val is null then raise exception 'BAD_SETTINGS'; end if;
      s := jsonb_set(s, array[v_key], to_jsonb(greatest(v_lo, least(v_hi, v_val))));
    end if;
  end loop;
  if p_settings ? 'reveal_role' then
    s := jsonb_set(s, '{reveal_role}', to_jsonb(coalesce((p_settings->>'reveal_role')::boolean, true)));
  end if;
  if p_settings ? 'tasks' then
    select coalesce(jsonb_agg(t), '[]'::jsonb) into v_tasks from (
      select left(btrim(value), 60) as t from jsonb_array_elements_text(p_settings->'tasks')
       where btrim(value) <> '' limit 40) x;
    if jsonb_array_length(v_tasks) = 0 then raise exception 'NO_TASKS'; end if;
    s := jsonb_set(s, '{tasks}', v_tasks);
  end if;
  update private.rooms set settings = s where id = r.id;
end $$;

create function public.au_start(p_token uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms; n int; v_imp int; p record;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.host_id <> me.id then raise exception 'HOST_ONLY'; end if;
  if r.phase <> 'lobby' then raise exception 'WRONG_PHASE'; end if;
  select count(*) into n from private.players where room_id = r.id;
  if n < 4 then raise exception 'NEED_4'; end if;
  v_imp := (r.settings->>'impostors')::int;
  if v_imp = 0 then v_imp := case when n <= 6 then 1 when n <= 11 then 2 else 3 end; end if;
  -- 배신자가 시민보다 적어야 게임이 성립한다.
  v_imp := least(v_imp, (n - 1) / 2);

  update private.players set role = 'crew', alive = true, known_dead = false, emergencies_used = 0,
    report_ready_at = null, kill_ready_at = now() + make_interval(secs => (r.settings->>'kill_cooldown')::int)
   where room_id = r.id;
  update private.players set role = 'impostor'
   where id in (select id from private.players where room_id = r.id order by random() limit v_imp);

  for p in select id from private.players where room_id = r.id loop
    delete from private.tasks where player_id = p.id;
    insert into private.tasks (player_id, title)
      select p.id, value from jsonb_array_elements_text(r.settings->'tasks')
       order by random() limit (r.settings->>'tasks_per_player')::int;
  end loop;

  update private.rooms set phase = 'playing', winner = null, meeting = null, last_result = null,
    phase_started_at = now(),
    emergency_ready_at = now() + make_interval(secs => (r.settings->>'emergency_cooldown')::int)
   where id = r.id;
end $$;

create function public.au_complete_task(p_token uuid, p_task bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  update private.tasks set done = true where id = p_task and player_id = me.id;
  perform private.check_win(r.id);
end $$;

create function public.au_kill(p_token uuid, p_target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  if me.role <> 'impostor' or not me.alive then raise exception 'NOT_ALLOWED'; end if;
  if me.kill_ready_at > now() then raise exception 'COOLDOWN'; end if;
  update private.players set alive = false
   where id = p_target and room_id = r.id and alive and role = 'crew';
  if not found then raise exception 'BAD_TARGET'; end if;
  update private.players set kill_ready_at = now() + make_interval(secs => (r.settings->>'kill_cooldown')::int)
   where id = me.id;
  perform private.check_win(r.id);
end $$;

-- 시체 신고. 틀린 사람을 고르면 30초 동안 다시 신고할 수 없다(생사 떠보기 방지).
create function public.au_report(p_token uuid, p_body uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  if not me.alive then raise exception 'NOT_ALLOWED'; end if;
  if me.report_ready_at > now() then raise exception 'COOLDOWN'; end if;
  if not exists (select 1 from private.players where id = p_body and room_id = r.id and not alive and not known_dead) then
    update private.players set report_ready_at = now() + interval '30 seconds' where id = me.id;
    return jsonb_build_object('ok', false);  -- 예외를 던지면 대기 시간이 저장되지 않는다.
  end if;
  perform private.start_meeting(r.id, me.id, 'report', p_body);
  return jsonb_build_object('ok', true);
end $$;

create function public.au_emergency(p_token uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  if not me.alive then raise exception 'NOT_ALLOWED'; end if;
  if r.emergency_ready_at > now() then raise exception 'COOLDOWN'; end if;
  if me.emergencies_used >= (r.settings->>'emergency_per_player')::int then raise exception 'NO_EMERGENCY'; end if;
  update private.players set emergencies_used = emergencies_used + 1 where id = me.id;
  perform private.start_meeting(r.id, me.id, 'emergency', null);
end $$;

create function public.au_vote(p_token uuid, p_target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'meeting' then raise exception 'WRONG_PHASE'; end if;
  if not me.alive then raise exception 'NOT_ALLOWED'; end if;
  if now() < r.phase_started_at + make_interval(secs => (r.settings->>'discussion_sec')::int) then
    raise exception 'DISCUSSION';
  end if;
  if p_target is not null and not exists (
       select 1 from private.players where id = p_target and room_id = r.id and alive) then
    raise exception 'BAD_TARGET';
  end if;
  insert into private.votes (voter_id, target_id) values (me.id, p_target) on conflict (voter_id) do nothing;
  perform private.advance(r.id);
end $$;

-- 방장: 대기실로 돌아가기(게임 중이면 중단)
create function public.au_to_lobby(p_token uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.host_id <> me.id then raise exception 'HOST_ONLY'; end if;
  delete from private.tasks t using private.players p where t.player_id = p.id and p.room_id = r.id;
  delete from private.votes v using private.players p where v.voter_id = p.id and p.room_id = r.id;
  update private.players set role = null, alive = true, known_dead = false, emergencies_used = 0 where room_id = r.id;
  update private.rooms set phase = 'lobby', winner = null, meeting = null, last_result = null, phase_started_at = now()
   where id = r.id;
end $$;

-- 대기실에서 나가기, 또는 방장이 내보내기
create function public.au_leave(p_token uuid, p_target uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms; v_target uuid;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  v_target := coalesce(p_target, me.id);
  if v_target <> me.id and r.host_id <> me.id then raise exception 'HOST_ONLY'; end if;
  if r.phase <> 'lobby' then raise exception 'WRONG_PHASE'; end if;
  delete from private.players where id = v_target and room_id = r.id;
  if not exists (select 1 from private.players where room_id = r.id) then
    delete from private.rooms where id = r.id;
  elsif v_target = r.host_id then
    update private.rooms set host_id =
      (select id from private.players where room_id = r.id order by joined_at limit 1) where id = r.id;
  end if;
end $$;

-- au_* 함수만 브라우저(anon)에서 호출할 수 있다.
revoke all on schema private from public, anon, authenticated;
revoke all on all functions in schema private from public, anon, authenticated;
