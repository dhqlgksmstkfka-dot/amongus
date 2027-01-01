-- 방장이 다른 참가자에게 권한을 넘긴다.
create function public.au_transfer_host(p_token uuid, p_target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me private.players;
begin
  me := private.auth(p_token);
  if (select host_id from private.rooms where id = me.room_id) is distinct from me.id then raise exception 'HOST_ONLY'; end if;
  if not exists (select 1 from private.players where id = p_target and room_id = me.room_id) then
    raise exception 'BAD_TARGET';
  end if;
  update private.rooms set host_id = p_target where id = me.room_id;
end $$;
