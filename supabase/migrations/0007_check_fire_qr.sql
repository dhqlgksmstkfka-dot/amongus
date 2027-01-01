-- 불 끄기 미니게임을 시작하기 전에 QR이 맞는지만 확인한다. (끄는 것은 au_fix)
create function public.au_check_qr(p_token uuid, p_code text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  perform private.auth(p_token);
  return exists (select 1 from private.secrets where key = 'fire_qr' and value = p_code);
end $$;
