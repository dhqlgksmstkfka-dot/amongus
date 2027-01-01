-- QR 미션 모드: 지정된 QR을 찍고 화면의 미니게임을 끝내야 완료된다.
-- QR 값은 private.secrets 에 'task:<key>' = 'hidden-task:<무작위>' 로 직접 넣는다. (저장소에 두지 않는다)
alter table private.tasks add column qr_key text;

create function private.qr_catalog() returns table (grp text, step int, key text, title text)
language sql immutable set search_path = '' as $$
  values ('meal',1,'eat','식사하기'), ('meal',2,'tidy','그릇 정리하기'), ('meal',3,'wash','설거지하기'),
         ('cook',1,'ingredients','재료 꺼내기'), ('cook',2,'stove','가스레인지에 불 붙이기'), ('cook',3,'serve','음식 서빙하기'),
         ('wire',1,'wire1','배선 연결'), ('wire',2,'wire2','배선 연결'), ('wire',3,'wire3','배선 연결'),
         ('bed',1,'pillow','베개 펴기'), ('bed',2,'blanket','이불 펴기'),
         ('mouse',1,'mouse','쥐 잡기'),
         ('bug',1,'bug','컴퓨터 버그 잡기'),
         ('baby',1,'pacifier','쪽쪽이 물리기'), ('baby',2,'sleep','재우기')
$$;

alter function public.au_start(uuid) set schema private;
create function public.au_start(p_token uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare r private.rooms; p record;
begin
  perform private.au_start(p_token);  -- 방장·인원 검사와 역할 배정
  select * into r from private.rooms where id = (select room_id from private.players where token = p_token);
  if coalesce(r.settings->>'task_mode', 'manual') <> 'qr' then return; end if;
  for p in select id from private.players where room_id = r.id loop
    delete from private.tasks where player_id = p.id;
    insert into private.tasks (player_id, qr_key, title)
    with counts as (select c.grp, count(*) as total from private.qr_catalog() c group by c.grp),
         picked as (select grp, total, random() as ord from counts
                     order by 3 limit (r.settings->>'tasks_per_player')::int)
    select p.id, c.key,
           case when c.grp = 'wire' and coalesce(r.settings->'wire_places'->>(c.step - 1), '') <> ''
                then (r.settings->'wire_places'->>(c.step - 1)) || ': ' else '' end
           || c.title || case when k.total > 1 then ' (' || c.step || '/' || k.total || ')' else '' end
      from picked k join private.qr_catalog() c on c.grp = k.grp
     order by k.ord, c.step;
  end loop;
end $$;

-- QR 미션은 버튼으로 완료할 수 없다.
create or replace function public.au_complete_task(p_token uuid, p_task bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  if r.sabotage_deadline is not null then raise exception 'SABOTAGE'; end if;
  if exists (select 1 from private.tasks where id = p_task and qr_key is not null) then raise exception 'NEED_QR'; end if;
  update private.tasks set done = true where id = p_task and player_id = me.id;
  perform private.check_win(r.id);
end $$;

-- 찍은 QR 확인(p_done = false)과 미니게임 완료 처리(p_done = true).
create function public.au_qr_task(p_token uuid, p_code text, p_done boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms; t private.tasks; v_key text; v_grp text; v_step int;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  if r.sabotage_deadline is not null then raise exception 'SABOTAGE'; end if;
  if not me.alive and not me.known_dead then raise exception 'NOT_ALLOWED'; end if;
  select substr(key, 6) into v_key from private.secrets where value = p_code and key like 'task:%';
  if v_key is null then raise exception 'BAD_QR'; end if;
  select * into t from private.tasks where player_id = me.id and qr_key = v_key;
  if not found then raise exception 'NOT_MY_TASK'; end if;
  if t.done then raise exception 'TASK_DONE'; end if;
  select c.grp, c.step into v_grp, v_step from private.qr_catalog() c where c.key = v_key;
  if exists (select 1 from private.tasks k join private.qr_catalog() c on c.key = k.qr_key
              where k.player_id = me.id and c.grp = v_grp and c.step < v_step and not k.done) then
    raise exception 'TASK_ORDER';
  end if;
  if p_done then
    update private.tasks set done = true where id = t.id;
    perform private.check_win(r.id);
  end if;
  return jsonb_build_object('key', v_key, 'title', t.title);
end $$;

create or replace function public.au_update_settings(p_token uuid, p_settings jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_room uuid;
begin
  perform private.au_update_settings(p_token, p_settings);  -- 방장·대기실 검사 포함
  select room_id into v_room from private.players where token = p_token;
  if p_settings ? 'sabotage_cooldown' then
    update private.rooms set settings = jsonb_set(settings, '{sabotage_cooldown}',
        to_jsonb(greatest(0, least(600, (p_settings->>'sabotage_cooldown')::int)))) where id = v_room;
  end if;
  if p_settings->>'task_mode' in ('manual', 'qr') then
    update private.rooms set settings = jsonb_set(settings, '{task_mode}', p_settings->'task_mode') where id = v_room;
  end if;
  if jsonb_typeof(p_settings->'wire_places') = 'array' then
    update private.rooms set settings = jsonb_set(settings, '{wire_places}', jsonb_build_array(
        left(btrim(coalesce(p_settings->'wire_places'->>0, '')), 20),
        left(btrim(coalesce(p_settings->'wire_places'->>1, '')), 20),
        left(btrim(coalesce(p_settings->'wire_places'->>2, '')), 20))) where id = v_room;
  end if;
end $$;

create or replace function public.au_state(p_token uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb; r private.rooms; v_me uuid; v_tasks jsonb;
begin
  s := private.au_state(p_token);
  select id into v_me from private.players where token = p_token;
  select * into r from private.rooms where id = (select room_id from private.players where id = v_me);
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'done', done, 'qr', qr_key is not null) order by id), '[]'::jsonb)
    into v_tasks from private.tasks where player_id = v_me;
  return s || jsonb_build_object(
    'tasks', v_tasks,
    'sabotage_deadline', case when r.phase = 'playing' then r.sabotage_deadline end,
    'sabotage_ready_at', case when s->'me'->>'role' = 'impostor' then r.sabotage_ready_at end,
    'end_reason', r.end_reason);
end $$;

revoke all on all functions in schema private from public, anon, authenticated;
