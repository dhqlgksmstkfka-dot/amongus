-- 화재 중에는 미션을 완료할 수 없다.
create or replace function public.au_complete_task(p_token uuid, p_task bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players; r private.rooms;
begin
  me := private.auth(p_token);
  select * into r from private.rooms where id = me.room_id;
  if r.phase <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  if r.sabotage_deadline is not null then raise exception 'SABOTAGE'; end if;
  update private.tasks set done = true where id = p_task and player_id = me.id;
  perform private.check_win(r.id);
end $$;
