-- 시체 신고는 쓰러진 사람의 휴대폰에서만: 발견한 사람이 그 폰을 눌러 자기 이름을 고른다.
drop function public.au_report(uuid, uuid);

create function public.au_report_body(p_token uuid, p_reporter uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players;
begin
  me := private.auth(p_token);
  if (select phase from private.rooms where id = me.room_id) <> 'playing' then raise exception 'WRONG_PHASE'; end if;
  -- 아직 회의에서 공개되지 않은 시체만 신고할 수 있다.
  if me.alive or me.known_dead then raise exception 'NOT_ALLOWED'; end if;
  if not exists (select 1 from private.players where id = p_reporter and room_id = me.room_id and alive) then
    raise exception 'BAD_TARGET';
  end if;
  perform private.start_meeting(me.room_id, p_reporter, 'report', me.id);
end $$;
