-- 화재 사보타지: 60초 안에 지정한 곳의 QR을 찍지 못하면 배신자 승리.
-- QR의 비밀 값은 저장소에 두지 않고 private.secrets 에 직접 넣는다:
--   insert into private.secrets values ('fire_qr', 'hidden-fire:<긴 무작위 문자열>');
create table private.secrets (key text primary key, value text not null);
alter table private.secrets enable row level security;

alter table private.rooms
  add column sabotage_deadline timestamptz,
  add column sabotage_ready_at timestamptz not null default now(),
  add column end_reason text;

create function private.sabotage_cooldown(s jsonb) returns interval language sql immutable set search_path = '' as $$
  select make_interval(secs => coalesce((s->>'sabotage_cooldown')::int, 90))
$$;

-- 단계가 바뀌면(시작, 회의, 재개, 대기실) 불은 꺼지고 대기 시간이 다시 시작된다.
create function private.on_phase_change() returns trigger language plpgsql set search_path = '' as $$
begin
  new.sabotage_deadline := null;
  if new.phase = 'playing' then new.sabotage_ready_at := now() + private.sabotage_cooldown(new.settings); end if;
  if new.phase in ('lobby', 'playing') then new.end_reason := null; end if;
  return new;
end $$;
create trigger rooms_phase_change before update on private.rooms
  for each row when (old.phase is distinct from new.phase) execute function private.on_phase_change();

alter function private.advance(uuid) rename to advance_phases;
create function private.advance(p_room uuid) returns void language plpgsql set search_path = '' as $$
begin
  update private.rooms set phase = 'ended', winner = 'impostor', end_reason = 'sabotage', phase_started_at = now()
   where id = p_room and phase = 'playing' and sabotage_deadline <= now();
  perform private.advance_phases(p_room);
end $$;

-- 모든 행동 전에 시간 초과부터 반영한다.
create or replace function private.auth(p_token uuid) returns private.players
language plpgsql set search_path = '' as $$
declare me private.players;
begin
  select * into me from private.players where token = p_token;
  if not found then raise exception 'NOT_IN_ROOM'; end if;
  perform 1 from private.rooms where id = me.room_id for update;
  perform private.advance(me.room_id);
  -- 잠금을 기다리는 동안 바뀌었을 수 있으니 다시 읽는다.
  select * into me from private.players where id = me.id;
  if not found then raise exception 'NOT_IN_ROOM'; end if;
  return me;
end $$;

create function public.au_sabotage(p_token uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  if me.role <> 'impostor' or not me.alive then raise exception 'NOT_ALLOWED'; end if;
  if r.sabotage_deadline is not null or r.sabotage_ready_at > now() then raise exception 'COOLDOWN'; end if;
  update private.rooms set sabotage_deadline = now() + interval '60 seconds' where id = r.id;
end $$;

create function public.au_fix(p_token uuid, p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' or r.sabotage_deadline is null then raise exception 'WRONG_PHASE'; end if;
  if not me.alive then raise exception 'NOT_ALLOWED'; end if;
  if not exists (select 1 from private.secrets where key = 'fire_qr' and value = p_code) then
    return jsonb_build_object('ok', false);
  end if;
  update private.rooms set sabotage_deadline = null, sabotage_ready_at = now() + private.sabotage_cooldown(settings)
   where id = r.id;
  return jsonb_build_object('ok', true);
end $$;

-- 화재 중에는 긴급 회의를 열 수 없다. (시체 신고는 가능하고, 회의가 열리면 불은 꺼진다)
create or replace function public.au_emergency(p_token uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  if not me.alive then raise exception 'NOT_ALLOWED'; end if;
  if r.sabotage_deadline is not null then raise exception 'SABOTAGE'; end if;
  if r.emergency_ready_at > now() then raise exception 'COOLDOWN'; end if;
  if me.emergencies_used >= (r.settings->>'emergency_per_player')::int then raise exception 'NO_EMERGENCY'; end if;
  update private.players set emergencies_used = emergencies_used + 1 where id = me.id;
  perform private.start_meeting(r.id, me.id, 'emergency', null);
end $$;

alter function public.au_update_settings(uuid, jsonb) set schema private;
create function public.au_update_settings(p_token uuid, p_settings jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.au_update_settings(p_token, p_settings);  -- 방장·대기실 검사 포함
  if p_settings ? 'sabotage_cooldown' then
    update private.rooms set settings = jsonb_set(settings, '{sabotage_cooldown}',
        to_jsonb(greatest(0, least(600, (p_settings->>'sabotage_cooldown')::int))))
     where id = (select room_id from private.players where token = p_token);
  end if;
end $$;

alter function public.au_state(uuid) set schema private;
create function public.au_state(p_token uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb; r private.rooms;
begin
  s := private.au_state(p_token);
  select * into r from private.rooms where id = (select room_id from private.players where token = p_token);
  return s || jsonb_build_object(
    'sabotage_deadline', case when r.phase = 'playing' then r.sabotage_deadline end,
    'sabotage_ready_at', case when s->'me'->>'role' = 'impostor' then r.sabotage_ready_at end,
    'end_reason', r.end_reason);
end $$;

revoke all on all functions in schema private from public, anon, authenticated;
