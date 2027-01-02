-- QR 미션의 단계들을 한 미션으로 묶어 보여준다.
create or replace function public.au_state(p_token uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb; r private.rooms; v_me uuid; v_tasks jsonb; v_progress jsonb;
begin
  s := private.au_state(p_token);
  select id into v_me from private.players where token = p_token;
  select * into r from private.rooms where id = (select room_id from private.players where id = v_me);
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'title', title, 'done', done, 'qr', qr_key is not null, 'key', qr_key) order by id), '[]'::jsonb)
    into v_tasks from private.tasks where player_id = v_me;
  -- 전체 진행도는 묶음 단위: 묶음의 모든 단계를 끝내야 1개.
  select jsonb_build_object('total', count(*), 'done', count(*) filter (where g.done)) into v_progress from (
    select bool_and(t.done) as done
      from private.tasks t
      join private.players p on p.id = t.player_id
      left join private.qr_catalog() c on c.key = t.qr_key
     where p.room_id = r.id and p.role = 'crew'
     group by t.player_id, coalesce(c.grp, t.id::text)) g;
  return s || jsonb_build_object(
    'progress', v_progress,
    'tasks', v_tasks,
    'sabotage_deadline', case when r.phase = 'playing' then r.sabotage_deadline end,
    'sabotage_ready_at', case when s->'me'->>'role' = 'impostor' then r.sabotage_ready_at end,
    'end_reason', r.end_reason);
end $$;
