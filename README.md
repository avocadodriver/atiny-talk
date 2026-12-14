# ⚓ ATINY TALK 🏴‍☠️

> 항해 전, 나를 소개해요 — ATEEZ 팬 **에이티니**를 위한 1:1 랜덤 채팅

같은 최애(홍중 · 성화 · 윤호 · 여상 · 산 · 민기 · 우영 · 종호 · 올팬)를 고르고 나이를 정하면,
기다리고 있는 다른 에이티니와 **자동으로 1:1 매칭**되어 바로 대화할 수 있어요.

- 빌드 없는 **정적 사이트** (HTML + CSS + JS 한 장) → Vercel · GitHub Pages · Cloudflare Pages 어디서든 무료 배포
- **Supabase** 하나로 DB + 실시간 채팅 + 매칭 대기열 해결 (무료 플랜으로 충분)
- 모바일 퍼스트 UI, 밤바다 · 해적선 테마

---

## 📁 파일 구조

```
atiny-talk/
├── index.html            # 화면 3종(소개 / 매칭 대기 / 채팅)
├── styles.css            # 테마 · 레이아웃 · 애니메이션
├── app.js                # 매칭 · 채팅 · 재연결 로직
├── config.js             # ⚑ 여기 두 값만 채우면 끝 (Supabase URL / anon key)
├── supabase_schema.sql   # DB 표 · 함수 · Realtime 설정 (SQL Editor에 붙여넣기)
├── vercel.json           # Vercel 배포 설정 (루트 그대로 서빙)
├── README.md
└── public/
    └── images/           # 멤버 아바타 9종 (.webp)
        ├── hongjoong.webp  seonghwa.webp  yunho.webp
        ├── yeosang.webp    san.webp       mingi.webp
        ├── wooyoung.webp   jongho.webp    all.webp
```

> 이미지 경로는 HTML에서 `public/images/…` **상대 경로**로 참조합니다.
> 루트(`/`)를 그대로 서빙하는 Vercel · Cloudflare Pages · GitHub Pages 모두에서 그대로 동작해요.

---

## 🚀 5분 배포 가이드

### 1단계 · Supabase 프로젝트 만들기

1. <https://supabase.com> → **New project** (무료, 리전은 `Northeast Asia (Seoul)` 추천)
2. 프로젝트가 열리면 좌측 **SQL Editor** → **New query**
3. `supabase_schema.sql` **전체 내용을 붙여넣고 RUN** → `Success. No rows returned` 가 나오면 완료
   - 표 3개(`waiting_queue`, `chat_rooms`, `chat_messages`), 함수 5개, Realtime 설정이 한 번에 만들어집니다.
   - 다시 실행해도 안전하게 작성되어 있어요.

### 2단계 · `config.js` 채우기

Supabase 좌측 **Project Settings → API** 에서 두 값을 복사해 `config.js` 에 넣습니다.

```js
window.ATINY_TALK_CONFIG = {
  SUPABASE_URL: "https://abcdefghijk.supabase.co",   // Project URL
  SUPABASE_ANON_KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6...", // anon / public 키
  ...
};
```

> ⚠️ `service_role` 키가 아니라 **`anon` / `public`** 키입니다. anon 키는 공개되어도 되는 키예요.

### 3단계 · Vercel에 올리기

1. 이 폴더를 GitHub 저장소에 push (예: `avocadodriver/atiny-talk`)
2. <https://vercel.com/new> → 저장소 선택 → **Framework Preset: Other**
3. Root Directory: 저장소 루트(`/`), Build Command: 비움, Output Directory: **`.`**
   - `vercel.json` 에 이미 `"outputDirectory": "."` 로 지정해 두어서 **그냥 Deploy만 눌러도 됩니다.**
   - (Vercel은 `public/` 폴더가 있으면 그 폴더만 서빙하려고 하기 때문에, 루트의 `index.html` 이 사라지지 않도록 명시했어요.)
4. 배포 완료 → 나온 주소를 폰에서 열면 끝 🎉

### 다른 무료 호스팅

| 호스팅 | 방법 | 비고 |
| --- | --- | --- |
| **GitHub Pages** | Settings → Pages → Branch `main` / root → Save | 사이트 주소가 `https://<아이디>.github.io/atiny-talk/` 가 되어도 상대 경로라 그대로 동작 |
| **Cloudflare Pages** | 저장소 연결 → Build command 없음, Output directory `/` | 무료·무제한 대역폭 |
| **로컬 확인** | 폴더에서 `python3 -m http.server 8000` → <http://localhost:8000> | ES 모듈 CDN을 쓰므로 `file://` 대신 서버로 열어 주세요 |

---

## 🧠 동작 방식

### 표 3개

| 표 | 역할 |
| --- | --- |
| `waiting_queue` | 매칭을 기다리는 사람 1줄. `last_seen` 90초가 지나면 자동 삭제 |
| `chat_rooms` | 매칭된 1:1 방. `status` = `active` / `closed`. 15분간 움직임이 없으면 `closed` 로 종료되고, **종료 1분 뒤에는 메시지까지 DB에서 완전히 삭제**됩니다 |
| `chat_messages` | 메시지 (1~500자). 방이 삭제되면 `on delete cascade` 로 함께 삭제 |

### RPC 함수

| 함수 | 설명 |
| --- | --- |
| `match_atiny(session_id, bias, age)` | ① 오래된 대기자·방 정리 → ② 이미 매칭됐는지 확인 → ③ `FOR UPDATE SKIP LOCKED` 로 대기자 1명 잠금 → 방 생성 + 상대에게 방 번호 전달 → ④ 없으면 내가 대기열에 등록. **매칭되면 방 uuid, 아니면 null** |
| `leave_chat(session_id, room_id)` | 대기열에서 삭제 + 내 활성 방을 `closed` 로 |
| `send_chat_message(room_id, session_id, content)` | 길이(1~500) · 방 소속 · 활성 여부 검증 후 저장, 방 `updated_at` 갱신 |
| `heartbeat_atiny(session_id)` | 20초마다 호출 — 대기 중이면 `last_seen`, 대화 중이면 방 `updated_at` 갱신 |
| `atiny_housekeeping()` | 위 정리 작업을 모아 둔 내부 함수 (외부 호출 권한 없음). 90초 지난 대기자, 15분 지난 방, **종료 1분 지난 방과 메시지**를 삭제 |

### 실시간 + 폴백

- **대기 중**: `waiting_queue` 의 내 줄에 대한 Realtime `UPDATE` 를 구독 → 상대가 나를 매칭하는 순간 방 번호를 받아 즉시 입장.
  동시에 **2초마다 `match_atiny` 폴링** → Realtime이 끊겨도 매칭을 놓치지 않습니다.
- **대화 중**: `chat_messages` `INSERT` · `chat_rooms` `UPDATE` 구독 + **8초마다 방 상태 확인** + Realtime Presence 로 상대 접속 여부 확인.
- **연결이 흔들리면**: 최대 3회 지수 백오프 재시도 + 상단 배너 `연결이 불안정해 다시 연결 중입니다...`
- **탭을 닫으면**: `pagehide` / `beforeunload` 에서 `fetch(keepalive)` → 실패 시 `navigator.sendBeacon` 으로 `leave_chat` 호출 (대기열·방 정리).

### 대화 기록은 남기지 않습니다

- 방을 나가면 `status = 'closed'` 가 되고, **1분 뒤** `atiny_housekeeping()` 이 방과 메시지를 **DB에서 완전히 삭제**합니다.
  (누군가 새로 매칭을 시도할 때마다 정리 함수가 돌기 때문에, 트래픽이 있는 동안에는 거의 바로 지워집니다.)
- 15분 넘게 아무도 움직이지 않은 방도 자동으로 닫힌 뒤 같은 방식으로 삭제됩니다.
- 즉, 서버 어딘가에 대화가 쌓여 있지 않습니다.

### 안전 장치

- 메시지는 `textContent` 로만 그립니다 → HTML/스크립트 주입(XSS) 불가
- 전송 쿨다운 **800ms**, 입력 **500자** 제한 (서버에서도 동일하게 검증)
- 자기 자신과는 매칭되지 않음 (`session_id` 비교)
- 표에 대한 직접 쓰기 권한은 회수 → **모든 쓰기는 RPC 함수로만**

---

## ⚙️ 설정값 (`config.js`)

| 키 | 기본값 | 설명 |
| --- | --- | --- |
| `SUPABASE_URL` | – | Supabase Project URL |
| `SUPABASE_ANON_KEY` | – | anon/public 키 |
| `SUPABASE_ESM_URL` | `https://esm.sh/@supabase/supabase-js@2` | supabase-js v2 CDN |
| `MATCH_POLL_MS` | `2000` | 대기 중 매칭 폴링 주기 |
| `HEARTBEAT_MS` | `20000` | 하트비트 주기 (90초 안에 한 번은 와야 대기 유지) |
| `ROOM_POLL_MS` | `8000` | 채팅방 상태 확인 주기 |
| `SEND_COOLDOWN_MS` | `800` | 연속 전송 제한 |
| `MESSAGE_MAX_LENGTH` | `500` | 메시지 최대 길이 |

---

## 🔒 알아 두실 점 (익명 서비스의 한계)

이 앱은 **로그인 없이** 쓰는 서비스라 `session_id`(브라우저 탭마다 생성되는 임의 문자열)로 사용자를 구분합니다.

- anon 키로 `chat_messages` 를 **읽을 수 있는 권한**이 있습니다 (Realtime 구독에 필요). 즉, 키를 아는 사람이 REST API로 전체 메시지를 조회하는 것은 기술적으로 가능합니다. **민감한 개인정보는 대화에 쓰지 않도록** 안내 문구를 넣어 두었어요.
- 같은 브라우저의 두 탭은 서로 다른 `session_id` 를 갖기 때문에 **혼자서 매칭 테스트**를 할 수 있습니다. (시크릿 창 + 일반 창 조합 추천)
- 진짜 회원제·비공개 대화가 필요해지면 Supabase **Anonymous Sign-in + RLS 를 `auth.uid()` 기준으로** 바꾸는 업그레이드가 필요합니다. (구조는 그대로 두고 함수 내부만 고치면 됩니다.)

---

## 🧪 테스트

1. 폰에서 사이트를 열고 최애·나이를 고른 뒤 **🖤 에이티니 찾으러 가기**
2. 두 번째 기기(또는 같은 PC의 다른 브라우저)에서 같은 방식으로 참여
3. 두 화면이 동시에 채팅방으로 바뀌면 성공 — 메시지가 실시간으로 오갑니다
4. 한쪽에서 **나가기** → 다른 쪽에 `상대방이 나갔어요 🏴‍☠️` 패널 표시
5. 콘솔 오류가 없다면 배포 완료

---

## 🛠 문제 해결

| 증상 | 원인 / 해결 |
| --- | --- |
| `config.js` 경고 카드가 뜸 | `SUPABASE_URL` / `SUPABASE_ANON_KEY` 가 아직 기본값입니다 |
| 매칭이 안 됨 | 두 사용자가 **동시에** 대기 중이어야 매칭됩니다. Supabase SQL Editor에서 `select * from waiting_queue;` 로 확인 |
| `match_atiny` 오류 | SQL 스키마를 실행하지 않았거나, 함수 권한 문제. `select proname from pg_proc where proname like '%atiny%';` 로 확인 |
| 실시간이 안 되고 폴링만 됨 | Database → Replication 에서 세 표가 켜져 있는지 확인 (스키마 재실행으로 자동 설정) |
| 메시지가 안 보임 | Realtime 권한(RLS SELECT 정책) 확인. 스키마의 정책 부분을 다시 실행 |
| Vercel에서 404 | Output Directory가 `.` 인지 확인 (`vercel.json` 포함되어 있음) |
| 이미지가 안 보임 | `public/images/*.webp` 가 저장소에 함께 push 되었는지 확인 |

---

## 📜 안내

- 이 프로젝트는 팬이 만든 **비공식 팬메이드**이며, ATEEZ 및 소속사와 아무 관련이 없습니다.
- 아바타 이미지는 팬 창작물입니다. 공개 배포 시 원작자에게 사용 허락을 확인해 주세요.
- `서로 존중하는 대화를 나눠 주세요 🏴‍☠️`
