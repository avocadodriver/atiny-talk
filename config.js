/* ============================================================================
   ATINY TALK · config.js
   ----------------------------------------------------------------------------
   여기 두 값만 바꾸면 바로 사용할 수 있어요.
   (Supabase 대시보드 → Project Settings → API 에서 확인)

   1) SUPABASE_URL      : https://<프로젝트-ref>.supabase.co   ← 이미 채워져 있어요
   2) SUPABASE_ANON_KEY : anon / public 키  ← 아래 "YOUR-PUBLIC-ANON-KEY" 자리에 붙여넣기

   * anon 키는 공개되어도 되는 키입니다. 실제 보호는 Supabase의 RLS 정책이 담당해요.
   * service_role 키는 절대 여기에 넣지 마세요.
   * 키가 아직 기본값이면 화면에 "연결 설정이 필요해요" 안내가 표시됩니다.
   ========================================================================== */

window.ATINY_TALK_CONFIG = {
  // ── 필수 ──────────────────────────────────────────────────────────────────
  SUPABASE_URL: "https://idcnxioatbhbexefblzn.supabase.co",
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlkY254aW9hdGJoYmV4ZWZibHpuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcyNTc2ODIsImV4cCI6MjExMjgzMzY4Mn0.tzvlXcf8tWIXbodirmG1Qj7wYjlU6iNJIUebiUjZEr0",

  // ── 선택 (기본값 그대로 두어도 됩니다) ────────────────────────────────────
  // supabase-js v2 (ESM CDN)
  SUPABASE_ESM_URL: "https://esm.sh/@supabase/supabase-js@2",

  // 매칭 대기 중 폴링 주기 (ms)
  MATCH_POLL_MS: 2000,
  // 대기 중 하트비트 주기 (ms) — 이 시간 동안 신호가 없으면 대기열에서 정리돼요
  HEARTBEAT_MS: 20000,
  // 채팅방 상태 확인 주기 (ms)
  ROOM_POLL_MS: 8000,
  // 상대 접속이 끊긴 것처럼 보일 때 "나갔어요"로 처리하기까지 기다리는 시간 (ms)
  PEER_LEFT_GRACE_MS: 25000,
  // 연속 전송 제한 (ms)
  SEND_COOLDOWN_MS: 800,
  // 메시지 최대 길이 (서버 검증과 동일하게 500)
  MESSAGE_MAX_LENGTH: 500,
};
