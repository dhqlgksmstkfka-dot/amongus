-- 배신자 확률 조정과 처치 목록 순서 고정.
alter table private.players add column imp_weight double precision not null default 1 check (imp_weight > 0);

create or replace function public.au_start(p_token uuid) returns void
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
  -- 가중치 추첨(중복 없이): 가중치가 클수록 뽑힐 확률이 높다.
  update private.players set role = 'impostor'
   where id in (select id from private.players where room_id = r.id
                 order by -ln(1.0 - random()) / imp_weight limit v_imp);
  -- 이번 배신자는 다음 판 확률을 낮추고, 나머지는 올린다. (0이 되지는 않는다)
  update private.players set imp_weight = case when role = 'impostor' then 0.25 else least(imp_weight + 0.5, 3) end
   where room_id = r.id;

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
        (select coalesce(jsonb_agg(id order by joined_at), '[]'::jsonb) from private.players where room_id = r.id and alive and role = 'crew') end),
    'players', v_players, 'tasks', v_tasks);
end $$;
