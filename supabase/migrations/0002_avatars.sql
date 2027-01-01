-- 캐릭터 선택: 한 방에서 같은 캐릭터는 한 명만.
alter table private.players add column avatar int;

update private.players p set avatar = x.n
  from (select id, row_number() over (partition by room_id order by joined_at) - 1 as n from private.players) x
 where x.id = p.id;

alter table private.players add constraint players_avatar_unique unique (room_id, avatar);

-- 새로 들어온 사람에게는 남는 캐릭터를 하나 배정한다.
create function private.assign_avatar() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.avatar is null then
    select min(n) into new.avatar from generate_series(0, 23) n
     where not exists (select 1 from private.players where room_id = new.room_id and avatar = n);
  end if;
  return new;
end $$;
revoke all on function private.assign_avatar() from public, anon, authenticated;
create trigger players_assign_avatar before insert on private.players
  for each row execute function private.assign_avatar();

create function public.au_set_avatar(p_token uuid, p_avatar int) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players;
begin
  me := private.auth(p_token);
  if (select phase from private.rooms where id = me.room_id) <> 'lobby' then raise exception 'WRONG_PHASE'; end if;
  if p_avatar is null or p_avatar < 0 or p_avatar > 23 then raise exception 'BAD_AVATAR'; end if;
  if exists (select 1 from private.players where room_id = me.room_id and avatar = p_avatar and id <> me.id) then
    raise exception 'AVATAR_TAKEN';
  end if;
  update private.players set avatar = p_avatar where id = me.id;
end $$;

create or replace function public.au_state(p_token uuid) returns jsonb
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
      'id', p.id, 'name', p.name, 'avatar', p.avatar,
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
