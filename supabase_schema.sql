-- ============================================================================
--  ATINY TALK · Supabase 스키마
--  에이티즈 팬덤 랜덤채팅 (대기열 매칭 + 실시간 채팅)
-- ----------------------------------------------------------------------------
--  사용법
--    1. Supabase 프로젝트 → SQL Editor → New query
--    2. 이 파일 전체를 붙여넣고 RUN (한 번만 실행하면 됩니다. 다시 실행해도 안전해요)
--    3. Database → Replication(Realtime) 에서 waiting_queue / chat_rooms /
--       chat_messages 가 켜져 있는지 확인 (아래 스크립트가 자동으로 켭니다)
-- ----------------------------------------------------------------------------
--  보안 참고
--    · 로그인 없는 익명(session_id) 기반 서비스라 anon 키로 표를 읽을 수 있습니다.
--      (Realtime 구독에 필요) 모든 쓰기는 아래 SECURITY DEFINER 함수를 통해서만 가능하고,
--      표에 대한 직접 INSERT/UPDATE/DELETE 권한은 회수합니다.
--    · service_role 키는 절대 웹 코드에 넣지 마세요.
-- ============================================================================

create extension if not exists pgcrypto;

-- ── 1. 표 ───────────────────────────────────────────────────────────────────

-- 채팅방 (매칭이 성사되면 한 줄 생성)
create table if not exists public.chat_rooms (
  id          uuid primary key default gen_random_uuid(),
  user1_id    text        not null,
  user1_bias  text        not null,
  user1_age   text        not null,
  user2_id    text        not null,
  user2_bias  text        not null,
  user2_age   text        not null,
  status      text        not null default 'active'
              check (status in ('active', 'closed')),
  updated_at  timestamptz not null default now(),
  created_at  timestamptz not null default now()
);

-- 대기열 (매칭을 기다리는 사람)
create table if not exists public.waiting_queue (
  session_id      text primary key,
  bias            text        not null,
  age_group       text        not null,
  matched_room_id uuid        references public.chat_rooms (id) on delete set null,
  last_seen       timestamptz not null default now(),
  created_at      timestamptz not null default now()
);

-- 채팅 메시지
create table if not exists public.chat_messages (
  id         uuid primary key default gen_random_uuid(),
  room_id    uuid        not null references public.chat_rooms (id) on delete cascade,
  sender_id  text        not null,
  content    text        not null check (char_length(content) between 1 and 500),
  created_at timestamptz not null default now()
);

-- ── 2. 인덱스 ───────────────────────────────────────────────────────────────
create index if not exists waiting_queue_waiting_idx
  on public.waiting_queue (created_at)
  where matched_room_id is null;

create index if not exists waiting_queue_last_seen_idx
  on public.waiting_queue (last_seen);

create index if not exists chat_rooms_status_idx
  on public.chat_rooms (status, updated_at);

create index if not exists chat_rooms_user1_idx on public.chat_rooms (user1_id);
create index if not exists chat_rooms_user2_idx on public.chat_rooms (user2_id);

create index if not exists chat_messages_room_created_idx
  on public.chat_messages (room_id, created_at);

-- ── 3. RLS : 읽기만 공개, 쓰기는 함수로만 ───────────────────────────────────
alter table public.waiting_queue  enable row level security;
alter table public.chat_rooms     enable row level security;
alter table public.chat_messages  enable row level security;

drop policy if exists atiny_read_waiting_queue on public.waiting_queue;
create policy atiny_read_waiting_queue
  on public.waiting_queue for select to anon, authenticated using (true);

drop policy if exists atiny_read_chat_rooms on public.chat_rooms;
create policy atiny_read_chat_rooms
  on public.chat_rooms for select to anon, authenticated using (true);

drop policy if exists atiny_read_chat_messages on public.chat_messages;
create policy atiny_read_chat_messages
  on public.chat_messages for select to anon, authenticated using (true);

-- 표에 직접 쓰기 권한은 회수 (SECURITY DEFINER 함수는 소유자 권한으로 동작)
revoke insert, update, delete on public.waiting_queue from anon, authenticated;
revoke insert, update, delete on public.chat_rooms   from anon, authenticated;
revoke insert, update, delete on public.chat_messages from anon, authenticated;

grant select on public.waiting_queue to anon, authenticated;
grant select on public.chat_rooms    to anon, authenticated;
grant select on public.chat_messages to anon, authenticated;

-- ── 4. 공용 정리 함수 ───────────────────────────────────────────────────────
--  · 90초 이상 신호가 없는 대기자는 대기열에서 제거
--  · 15분 이상 움직임이 없는 채팅방은 closed 처리
--  · closed 된 지 1분이 지난 채팅방과 그 메시지는 DB에서 완전히 삭제
--    (chat_messages.room_id 는 on delete cascade 라서 메시지도 함께 지워집니다)
--  · 닫힌 채팅방을 가리키는 대기열 표시 초기화
create or replace function public.atiny_housekeeping()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  delete from public.waiting_queue
   where last_seen < now() - interval '90 seconds';

  update public.chat_rooms
     set status = 'closed',
         updated_at = now()
   where status = 'active'
     and updated_at < now() - interval '15 minutes';

  -- 종료된 방은 잠시 뒤 흔적 없이 삭제 (메시지도 cascade 삭제)
  delete from public.chat_rooms
   where status = 'closed'
     and updated_at < now() - interval '1 minute';

  update public.waiting_queue w
     set matched_room_id = null
   where w.matched_room_id is not null
     and not exists (
       select 1 from public.chat_rooms r
        where r.id = w.matched_room_id
          and r.status = 'active'
     );
end;
$fn$;

revoke all on function public.atiny_housekeeping() from public;
revoke all on function public.atiny_housekeeping() from anon, authenticated;

-- ── 5. 매칭 ─────────────────────────────────────────────────────────────────
--  match_atiny(session_id, bias, age)
--   → 매칭 성사 시 채팅방 uuid, 대기 중이면 null
create or replace function public.match_atiny(
  p_session_id text,
  p_bias       text,
  p_age        text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_bias      text;
  v_age       text;
  v_now       timestamptz := now();
  v_stale     constant interval := interval '90 seconds';
  v_room_id   uuid;
  v_partner   public.waiting_queue%rowtype;
begin
  if p_session_id is null or btrim(p_session_id) = '' then
    raise exception 'session_id is required' using errcode = '22023';
  end if;

  -- 들어온 값을 허용된 값으로 정규화
  v_bias := case
    when p_bias in ('hongjoong', 'seonghwa', 'yunho', 'yeosang',
                    'san', 'mingi', 'wooyoung', 'jongho', 'all')
    then p_bias else 'all' end;
  v_age := case
    when p_age in ('10대', '20대', '30대 이상')
    then p_age else '10대' end;

  -- (a) 오래된 대기자/채팅방 정리
  perform public.atiny_housekeeping();

  -- (b) 이미 매칭된 상태인가? (상대방의 요청으로 방이 만들어졌을 수 있음)
  select w.matched_room_id
    into v_room_id
    from public.waiting_queue w
    join public.chat_rooms r on r.id = w.matched_room_id
   where w.session_id = p_session_id
     and r.status = 'active'
   limit 1;

  if v_room_id is not null then
    update public.waiting_queue
       set last_seen = v_now
     where session_id = p_session_id;
    return v_room_id;
  end if;

  -- (c) 기다리고 있는 상대를 찾는다 (자기 자신 제외, 행 잠금 + SKIP LOCKED)
  select *
    into v_partner
    from public.waiting_queue
   where session_id <> p_session_id
     and matched_room_id is null
     and last_seen > v_now - v_stale
   order by created_at
   limit 1
   for update skip locked;

  if v_partner.session_id is not null then
    -- 채팅방 생성
    insert into public.chat_rooms (
      user1_id, user1_bias, user1_age,
      user2_id, user2_bias, user2_age,
      status, updated_at, created_at
    ) values (
      v_partner.session_id, v_partner.bias, v_partner.age_group,
      p_session_id, v_bias, v_age,
      'active', v_now, v_now
    )
    returning id into v_room_id;

    -- 상대방에게 방 번호를 알려 준다 → Realtime UPDATE로 즉시 입장
    update public.waiting_queue
       set matched_room_id = v_room_id,
           last_seen = v_now
     where session_id = v_partner.session_id;

    -- 호출자도 매칭 완료 상태로 대기열에 남긴다
    insert into public.waiting_queue as wq (
      session_id, bias, age_group, matched_room_id, last_seen, created_at
    ) values (
      p_session_id, v_bias, v_age, v_room_id, v_now, v_now
    )
    on conflict (session_id) do update
       set bias            = excluded.bias,
           age_group       = excluded.age_group,
           matched_room_id = excluded.matched_room_id,
           last_seen       = v_now;

    return v_room_id;
  end if;

  -- (d) 아직 아무도 없다 → 대기열에 등록/갱신
  --     (동시 요청으로 방금 매칭되었다면 그 방을 잃지 않도록 보존)
  insert into public.waiting_queue as wq (
    session_id, bias, age_group, matched_room_id, last_seen, created_at
  ) values (
    p_session_id, v_bias, v_age, null, v_now, v_now
  )
  on conflict (session_id) do update
     set bias      = excluded.bias,
         age_group = excluded.age_group,
         last_seen = v_now,
         matched_room_id = case
           when wq.matched_room_id is not null
            and exists (
              select 1 from public.chat_rooms r
               where r.id = wq.matched_room_id
                 and r.status = 'active'
            )
           then wq.matched_room_id
           else null
         end
  returning matched_room_id into v_room_id;

  return v_room_id;
end;
$fn$;

revoke all on function public.match_atiny(text, text, text) from public;
grant execute on function public.match_atiny(text, text, text) to anon, authenticated;

-- ── 6. 떠나기 ───────────────────────────────────────────────────────────────
--  대기열에서 제거하고, 해당 채팅방을 closed 처리
create or replace function public.leave_chat(
  p_session_id text,
  p_room_id    uuid
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  if p_session_id is null or btrim(p_session_id) = '' then
    raise exception 'session_id is required' using errcode = '22023';
  end if;

  delete from public.waiting_queue
   where session_id = p_session_id;

  update public.chat_rooms
     set status = 'closed',
         updated_at = now()
   where status = 'active'
     and (user1_id = p_session_id or user2_id = p_session_id)
     and (p_room_id is null or id = p_room_id);

  perform public.atiny_housekeeping();
end;
$fn$;

revoke all on function public.leave_chat(text, uuid) from public;
grant execute on function public.leave_chat(text, uuid) to anon, authenticated;

-- ── 7. 메시지 전송 ──────────────────────────────────────────────────────────
--  1~500자 검증 + 방 소속/활성 확인 + 방 updated_at 갱신
create or replace function public.send_chat_message(
  p_room_id    uuid,
  p_session_id text,
  p_content    text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_content text := btrim(coalesce(p_content, ''));
  v_length  integer;
  v_id      uuid;
begin
  if p_room_id is null then
    raise exception 'room_id is required' using errcode = '22023';
  end if;

  if p_session_id is null or btrim(p_session_id) = '' then
    raise exception 'session_id is required' using errcode = '22023';
  end if;

  v_length := char_length(v_content);
  if v_length < 1 or v_length > 500 then
    raise exception 'message must be 1..500 characters' using errcode = '22023';
  end if;

  perform 1
     from public.chat_rooms
    where id = p_room_id
      and status = 'active'
      and (user1_id = p_session_id or user2_id = p_session_id)
    for update;

  if not found then
    raise exception 'chat room is not active for this member' using errcode = '42501';
  end if;

  insert into public.chat_messages (room_id, sender_id, content)
  values (p_room_id, p_session_id, v_content)
  returning id into v_id;

  update public.chat_rooms
     set updated_at = now()
   where id = p_room_id;

  return v_id;
end;
$fn$;

revoke all on function public.send_chat_message(uuid, text, text) from public;
grant execute on function public.send_chat_message(uuid, text, text) to anon, authenticated;

-- ── 8. 하트비트 (20초마다) ──────────────────────────────────────────────────
--  대기 중이면 대기열의 last_seen 갱신, 채팅 중이면 방의 updated_at 갱신
create or replace function public.heartbeat_atiny(p_session_id text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  if p_session_id is null or btrim(p_session_id) = '' then
    return;
  end if;

  update public.waiting_queue
     set last_seen = now()
   where session_id = p_session_id;

  update public.chat_rooms
     set updated_at = now()
   where status = 'active'
     and (user1_id = p_session_id or user2_id = p_session_id);
end;
$fn$;

revoke all on function public.heartbeat_atiny(text) from public;
grant execute on function public.heartbeat_atiny(text) to anon, authenticated;

-- ── 9. Realtime 활성화 ──────────────────────────────────────────────────────
-- 이미 켜져 있어도 오류 없이 넘어가도록 반복 실행에 안전하게 처리합니다.
do $$
declare
  t text;
begin
  foreach t in array array['waiting_queue', 'chat_rooms', 'chat_messages']::text[]
  loop
    begin
      execute format('alter publication supabase_realtime add table public.%I', t);
      raise notice 'ATINY TALK: realtime 활성화 → %', t;
    exception
      when duplicate_object then
        raise notice 'ATINY TALK: realtime 이미 활성화됨 → %', t;
      when undefined_object then
        raise notice 'ATINY TALK: supabase_realtime publication이 없습니다 → %', t;
    end;
  end loop;
end $$;

-- UPDATE 이벤트에서 이전 값까지 필요할 때를 대비
alter table public.waiting_queue replica identity full;
alter table public.chat_rooms    replica identity full;

-- ── 10. 확인용 (참고) ───────────────────────────────────────────────────────
-- select * from pg_publication_tables where pubname = 'supabase_realtime';
-- select proname, prosecdef from pg_proc
--  where proname in ('match_atiny','leave_chat','send_chat_message','heartbeat_atiny');
