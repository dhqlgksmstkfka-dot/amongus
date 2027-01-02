-- 통신 사보타지. 한 번에 하나만 울린다.
-- 통신은 제한 시간이 없으므로 sabotage_deadline 을 'infinity' 로 둔다(기존의 "사보타지 중" 검사가 그대로 적용된다).
-- QR 값: private.secrets 에 'comms_qr' = 'hidden-comms:<무작위>' 를 직접 넣는다.
alter table private.rooms add column sabotage_type text check (sabotage_type in ('fire', 'comms'));

create or replace function private.on_phase_change() returns trigger language plpgsql set search_path = '' as $$
begin
  new.sabotage_deadline := null;
  new.sabotage_type := null;
  if new.phase = 'playing' then new.sabotage_ready_at := now() + private.sabotage_cooldown(new.settings); end if;
  if new.phase in ('lobby', 'playing') then new.end_reason := null; end if;
  return new;
end $$;

drop function public.au_sabotage(uuid);
create function public.au_sabotage(p_token uuid, p_type text default 'fire') returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  if me.role <> 'impostor' or not me.alive then raise exception 'NOT_ALLOWED'; end if;
  if p_type not in ('fire', 'comms') then raise exception 'NOT_ALLOWED'; end if;
  if r.sabotage_deadline is not null or r.sabotage_ready_at > now() then raise exception 'COOLDOWN'; end if;
  update private.rooms set sabotage_type = p_type,
    sabotage_deadline = case when p_type = 'fire' then now() + interval '60 seconds' else 'infinity'::timestamptz end
   where id = r.id;
end $$;

create or replace function public.au_fix(p_token uuid, p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' or r.sabotage_deadline is null then raise exception 'WRONG_PHASE'; end if;
  if not me.alive then raise exception 'NOT_ALLOWED'; end if;
  if not exists (select 1 from private.secrets where key = r.sabotage_type || '_qr' and value = p_code) then
    return jsonb_build_object('ok', false);
  end if;
  update private.rooms set sabotage_deadline = null, sabotage_type = null,
    sabotage_ready_at = now() + private.sabotage_cooldown(settings) where id = r.id;
  return jsonb_build_object('ok', true);
end $$;

-- 미니게임을 시작하기 전에, 지금 울리는 사보타지의 QR이 맞는지 확인한다.
create or replace function public.au_check_qr(p_token uuid, p_code text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare me private.players;
begin
  me := private.auth(p_token);
  return exists (select 1 from private.secrets s join private.rooms r on r.id = me.room_id
                  where s.key = r.sabotage_type || '_qr' and s.value = p_code);
end $$;

alter function public.au_state(uuid) rename to au_state_v10;
alter function public.au_state_v10(uuid) set schema private;
create function public.au_state(p_token uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb; r private.rooms;
begin
  s := private.au_state_v10(p_token);
  select * into r from private.rooms where id = (select room_id from private.players where token = p_token);
  return s || jsonb_build_object(
    'sabotage', case when r.phase = 'playing' then r.sabotage_type end,
    'sabotage_deadline', case when r.phase = 'playing' and r.sabotage_type = 'fire' then r.sabotage_deadline end);
end $$;

revoke all on all functions in schema private from public, anon, authenticated;
