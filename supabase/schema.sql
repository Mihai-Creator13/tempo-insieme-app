create table if not exists public.families (
  id uuid primary key default gen_random_uuid(),
  invite_code text not null unique default replace(gen_random_uuid()::text, '-', ''),
  time_limit_minutes integer not null default 120 check (time_limit_minutes between 5 and 360),
  created_at timestamptz not null default now()
);

create table if not exists public.family_members (
  family_id uuid not null references public.families(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('parent', 'child')),
  display_name text not null check (char_length(display_name) between 1 and 40),
  joined_at timestamptz not null default now(),
  primary key (family_id, user_id),
  unique (family_id, role),
  unique (user_id)
);

create table if not exists public.game_sessions (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null references public.families(id) on delete cascade,
  status text not null check (status in ('requested', 'running', 'paused', 'grace', 'overdue', 'ended', 'denied')),
  limit_minutes integer not null check (limit_minutes between 5 and 360),
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  elapsed_seconds integer not null default 0 check (elapsed_seconds >= 0),
  grace_started_at timestamptz,
  ended_at timestamptz
);

create unique index if not exists one_open_session_per_family
  on public.game_sessions (family_id)
  where status in ('requested', 'running', 'paused', 'grace', 'overdue');

create table if not exists public.family_messages (
  id bigint generated always as identity primary key,
  family_id uuid not null references public.families(id) on delete cascade,
  sender_id uuid references auth.users(id) on delete set null,
  body text not null check (char_length(body) between 1 and 240),
  created_at timestamptz not null default now()
);

create index if not exists family_messages_recent
  on public.family_messages (family_id, created_at desc);

create or replace function public.current_family_id()
returns uuid
language sql stable security definer
set search_path = ''
as $$
  select fm.family_id from public.family_members fm where fm.user_id = auth.uid() limit 1
$$;

create or replace function public.current_member_role()
returns text
language sql stable security definer
set search_path = ''
as $$
  select fm.role from public.family_members fm where fm.user_id = auth.uid() limit 1
$$;

alter table public.families enable row level security;
alter table public.family_members enable row level security;
alter table public.game_sessions enable row level security;
alter table public.family_messages enable row level security;

revoke all on public.families, public.family_members, public.game_sessions, public.family_messages from anon, authenticated;
revoke all on sequence public.family_messages_id_seq from anon, authenticated;
grant select (id, time_limit_minutes, created_at) on public.families to authenticated;
grant select on public.family_members, public.game_sessions to authenticated;
grant select, insert on public.family_messages to authenticated;
grant usage, select on sequence public.family_messages_id_seq to authenticated;

drop policy if exists family_members_read_self on public.family_members;
create policy family_members_read_self on public.family_members
  for select to authenticated using (user_id = auth.uid() or family_id = public.current_family_id());

drop policy if exists family_read_member on public.families;
create policy family_read_member on public.families
  for select to authenticated using (id = public.current_family_id());

drop policy if exists sessions_read_member on public.game_sessions;
create policy sessions_read_member on public.game_sessions
  for select to authenticated using (family_id = public.current_family_id());

drop policy if exists messages_read_member on public.family_messages;
create policy messages_read_member on public.family_messages
  for select to authenticated using (family_id = public.current_family_id());

drop policy if exists messages_send_as_self on public.family_messages;
create policy messages_send_as_self on public.family_messages
  for insert to authenticated
  with check (
    family_id = public.current_family_id()
    and sender_id = auth.uid()
    and char_length(btrim(body)) between 1 and 240
  );

create or replace function public.create_family(p_display_name text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_family_id uuid;
  v_code text;
begin
  if auth.uid() is null then raise exception 'Devi accedere prima di creare una famiglia'; end if;
  if char_length(btrim(p_display_name)) not between 1 and 40 then raise exception 'Nome non valido'; end if;
  if exists (select 1 from public.family_members where user_id = auth.uid()) then
    raise exception 'Questo account è già collegato a una famiglia';
  end if;

  insert into public.families default values returning id, invite_code into v_family_id, v_code;
  insert into public.family_members (family_id, user_id, role, display_name)
    values (v_family_id, auth.uid(), 'parent', btrim(p_display_name));
  return jsonb_build_object('family_id', v_family_id, 'invite_code', v_code);
end;
$$;

create or replace function public.join_family(p_invite_code text, p_display_name text)
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_family_id uuid;
begin
  if auth.uid() is null then raise exception 'Devi accedere prima di unirti a una famiglia'; end if;
  if char_length(btrim(p_display_name)) not between 1 and 40 then raise exception 'Nome non valido'; end if;
  if exists (select 1 from public.family_members where user_id = auth.uid()) then
    raise exception 'Questo account è già collegato a una famiglia';
  end if;

  select id into v_family_id from public.families
    where invite_code = lower(btrim(p_invite_code)) for update;
  if v_family_id is null then raise exception 'Codice invito non valido'; end if;
  if exists (select 1 from public.family_members where family_id = v_family_id and role = 'child') then
    raise exception 'Questo invito è già stato usato';
  end if;

  insert into public.family_members (family_id, user_id, role, display_name)
    values (v_family_id, auth.uid(), 'child', btrim(p_display_name));
  return v_family_id;
end;
$$;

create or replace function public.get_family_summary()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_family_id uuid := public.current_family_id();
  v_role text := public.current_member_role();
  v_family public.families%rowtype;
  v_members jsonb;
begin
  if v_family_id is null then raise exception 'Account non collegato a una famiglia'; end if;
  select * into v_family from public.families where id = v_family_id;
  select coalesce(jsonb_agg(jsonb_build_object('role', role, 'display_name', display_name)), '[]'::jsonb)
    into v_members from public.family_members where family_id = v_family_id;
  return jsonb_build_object(
    'family_id', v_family_id,
    'role', v_role,
    'time_limit_minutes', v_family.time_limit_minutes,
    'invite_code', case when v_role = 'parent' then v_family.invite_code else null end,
    'members', v_members
  );
end;
$$;

create or replace function public.set_family_time_limit(p_minutes integer)
returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  if coalesce(public.current_member_role(), '') <> 'parent' then raise exception 'Solo il genitore può modificare il limite'; end if;
  if p_minutes not between 5 and 360 then raise exception 'Il limite deve essere tra 5 e 360 minuti'; end if;
  update public.families set time_limit_minutes = p_minutes where id = public.current_family_id();
end;
$$;

create or replace function public.request_game_session()
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_family_id uuid := public.current_family_id();
  v_child_name text;
  v_limit integer;
  v_session_id uuid;
begin
  if public.current_member_role() <> 'child' then raise exception 'Solo il profilo figlio può chiedere una sessione'; end if;
  select display_name into v_child_name from public.family_members where user_id = auth.uid();
  select time_limit_minutes into v_limit from public.families where id = v_family_id;
  insert into public.game_sessions (family_id, status, limit_minutes)
    values (v_family_id, 'requested', v_limit) returning id into v_session_id;
  insert into public.family_messages (family_id, sender_id, body)
    values (v_family_id, auth.uid(), v_child_name || ' ha chiesto di giocare.');
  return v_session_id;
end;
$$;

create or replace function public.decide_game_session(p_session_id uuid, p_approved boolean)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_family_id uuid := public.current_family_id();
  v_parent_name text;
  v_child_name text;
  v_updated_id uuid;
begin
  if public.current_member_role() <> 'parent' then raise exception 'Solo il genitore può rispondere alla richiesta'; end if;
  select display_name into v_parent_name from public.family_members where user_id = auth.uid();
  select display_name into v_child_name from public.family_members where family_id = v_family_id and role = 'child';
  update public.game_sessions
    set status = case when p_approved then 'running' else 'denied' end,
        started_at = case when p_approved then now() else null end,
        ended_at = case when p_approved then null else now() end
    where id = p_session_id and family_id = v_family_id and status = 'requested'
    returning id into v_updated_id;
  if v_updated_id is null then raise exception 'La richiesta non è più disponibile'; end if;
  insert into public.family_messages (family_id, sender_id, body)
    values (v_family_id, auth.uid(), case when p_approved
      then v_parent_name || ' ha approvato la sessione di ' || coalesce(v_child_name, 'tuo figlio') || '.'
      else v_parent_name || ' ha rifiutato la richiesta di gioco.' end);
end;
$$;

create or replace function public.set_game_session_paused(p_session_id uuid, p_paused boolean)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_session public.game_sessions%rowtype;
begin
  if public.current_member_role() <> 'child' then raise exception 'Solo il profilo figlio può mettere in pausa la sessione'; end if;
  perform public.refresh_game_session(p_session_id);
  select * into v_session from public.game_sessions
    where id = p_session_id and family_id = public.current_family_id() for update;
  if not found then raise exception 'Sessione non trovata'; end if;
  if p_paused and v_session.status in ('grace', 'overdue') then return; end if;
  if p_paused and v_session.status = 'running' then
    update public.game_sessions set
      elapsed_seconds = least(limit_minutes * 60, elapsed_seconds + floor(extract(epoch from (now() - started_at)))::integer),
      started_at = null, status = 'paused'
      where id = p_session_id;
  elsif not p_paused and v_session.status = 'paused' then
    update public.game_sessions set started_at = now(), status = 'running' where id = p_session_id;
  else
    raise exception 'La sessione non può essere modificata in questo stato';
  end if;
end;
$$;

create or replace function public.refresh_game_session(p_session_id uuid)
returns text
language plpgsql security definer
set search_path = ''
as $$
declare
  v_session public.game_sessions%rowtype;
  v_family_id uuid := public.current_family_id();
  v_child_name text;
begin
  if v_family_id is null then raise exception 'Account non collegato a una famiglia'; end if;
  select * into v_session from public.game_sessions
    where id = p_session_id and family_id = v_family_id for update;
  if not found then raise exception 'Sessione non trovata'; end if;

  if v_session.status = 'running'
     and now() >= v_session.started_at + make_interval(secs => (v_session.limit_minutes * 60 - v_session.elapsed_seconds)) then
    update public.game_sessions set status = 'grace', elapsed_seconds = limit_minutes * 60,
      grace_started_at = started_at + make_interval(secs => (limit_minutes * 60 - elapsed_seconds))
      where id = p_session_id returning * into v_session;
    insert into public.family_messages (family_id, sender_id, body)
      values (v_family_id, null, 'Il tempo concordato è finito: ci sono 5 minuti per concludere.');
  end if;

  if v_session.status = 'grace' and now() >= v_session.grace_started_at + interval '5 minutes' then
    update public.game_sessions set status = 'overdue' where id = p_session_id returning * into v_session;
    select display_name into v_child_name from public.family_members where family_id = v_family_id and role = 'child';
    insert into public.family_messages (family_id, sender_id, body)
      values (v_family_id, null, 'Avviso per il genitore: la sessione di ' || coalesce(v_child_name, 'tuo figlio') || ' ha superato il limite e i 5 minuti per concludere.');
  end if;
  return v_session.status;
end;
$$;

create or replace function public.end_game_session(p_session_id uuid)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_session public.game_sessions%rowtype;
begin
  perform public.refresh_game_session(p_session_id);
  select * into v_session from public.game_sessions
    where id = p_session_id and family_id = public.current_family_id() for update;
  if not found or v_session.status not in ('running', 'paused', 'grace', 'overdue') then
    raise exception 'La sessione non è attiva';
  end if;
  if public.current_member_role() <> 'child'
     and not (public.current_member_role() = 'parent' and v_session.status = 'overdue') then
    raise exception 'Solo il profilo figlio può terminare la sessione prima del tempo';
  end if;
  update public.game_sessions set
    elapsed_seconds = case when status = 'running'
      then least(limit_minutes * 60, elapsed_seconds + floor(extract(epoch from (now() - started_at)))::integer)
      when status in ('grace', 'overdue')
      then elapsed_seconds + floor(extract(epoch from (now() - grace_started_at)))::integer
      else elapsed_seconds end,
    status = 'ended', ended_at = now()
    where id = p_session_id;
end;
$$;

create or replace function public.process_expired_sessions()
returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  with transitioned as (
    update public.game_sessions
      set status = 'grace',
          elapsed_seconds = limit_minutes * 60,
          grace_started_at = started_at + make_interval(secs => (limit_minutes * 60 - elapsed_seconds))
      where status = 'running'
        and now() >= started_at + make_interval(secs => (limit_minutes * 60 - elapsed_seconds))
      returning family_id
  )
  insert into public.family_messages (family_id, sender_id, body)
    select family_id, null, 'Il tempo concordato è finito: ci sono 5 minuti per concludere.'
    from transitioned;

  with transitioned as (
    update public.game_sessions
      set status = 'overdue'
      where status = 'grace' and now() >= grace_started_at + interval '5 minutes'
      returning family_id
  )
  insert into public.family_messages (family_id, sender_id, body)
    select t.family_id, null, 'Avviso per il genitore: la sessione di ' ||
      coalesce(m.display_name, 'tuo figlio') || ' ha superato il limite e i 5 minuti per concludere.'
    from transitioned t
    left join public.family_members m on m.family_id = t.family_id and m.role = 'child';
end;
$$;

revoke all on function public.create_family(text) from public;
revoke all on function public.join_family(text, text) from public;
revoke all on function public.get_family_summary() from public;
revoke all on function public.set_family_time_limit(integer) from public;
revoke all on function public.request_game_session() from public;
revoke all on function public.decide_game_session(uuid, boolean) from public;
revoke all on function public.set_game_session_paused(uuid, boolean) from public;
revoke all on function public.refresh_game_session(uuid) from public;
revoke all on function public.end_game_session(uuid) from public;
revoke all on function public.process_expired_sessions() from public, anon, authenticated;
grant execute on function public.create_family(text) to authenticated;
grant execute on function public.join_family(text, text) to authenticated;
grant execute on function public.get_family_summary() to authenticated;
grant execute on function public.set_family_time_limit(integer) to authenticated;
grant execute on function public.request_game_session() to authenticated;
grant execute on function public.decide_game_session(uuid, boolean) to authenticated;
grant execute on function public.set_game_session_paused(uuid, boolean) to authenticated;
grant execute on function public.refresh_game_session(uuid) to authenticated;
grant execute on function public.end_game_session(uuid) to authenticated;

create extension if not exists pg_cron with schema pg_catalog;
do $$
begin
  if exists (select 1 from cron.job where jobname = 'tempo-insieme-session-deadlines') then
    perform cron.unschedule('tempo-insieme-session-deadlines');
  end if;
  perform cron.schedule(
    'tempo-insieme-session-deadlines',
    '* * * * *',
    'select public.process_expired_sessions()'
  );
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'game_sessions'
  ) then alter publication supabase_realtime add table public.game_sessions; end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'families'
  ) then alter publication supabase_realtime add table public.families; end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'family_messages'
  ) then alter publication supabase_realtime add table public.family_messages; end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'family_members'
  ) then alter publication supabase_realtime add table public.family_members; end if;
end
$$;
