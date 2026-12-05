// ============================================================
//  키링 컨트롤 웹페이지 (안드로이드 크롬 전용: Web Bluetooth)
//  흐름: 위치/택배 조회 → JSON 만들기 → BLE로 조각내서 전송
// ============================================================

// ---- BLE 식별자 (firmware/keyring.ino 와 반드시 같아야 함) ----
const DEVICE_NAME  = "Keyring";
const SERVICE_UUID = "8f3a0001-5b2c-4d1e-9a7f-2c6b1e4d9a01";
const RX_CHAR_UUID = "8f3a0002-5b2c-4d1e-9a7f-2c6b1e4d9a01"; // 폰 → 키링 (데이터 쓰기)
const TX_CHAR_UUID = "8f3a0003-5b2c-4d1e-9a7f-2c6b1e4d9a01"; // 키링 → 폰 (요청 번호 읽기)
const POLL_MS = 1500; // 키링 버튼 요청을 확인하는 간격
const CHUNK = 18; // 한 번에 보낼 데이터 바이트 (BLE 기본 MTU 23 - 헤더 3 - 타입 1, 안전하게)

// ---- 카카오 (집 주소 → 좌표) ----
// developers.kakao.com 에서 앱을 만들고 "JavaScript 키"를 여기에 넣는다.
// 플랫폼 → Web → 사이트 도메인에 GitHub Pages 주소(https://아이디.github.io)를 꼭 등록할 것.
// REST API 키는 넣지 말 것 (웹페이지에 그대로 보임)
const KAKAO_JS_KEY = "255114f25a69433e4b4ae8f35fd5fed3";
const POSTCODE_SDK = "https://t1.daumcdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js";

// ---- ODsay LAB (대중교통 길찾기) ----
// lab.odsay.com 애플리케이션 "키링", 플랫폼 URI = lamplit-tinker09.github.io (이 도메인에서만 동작)
// Basic 요금제: 하루 30건 무료. 넘으면 막히기만 하고 돈은 안 나감 (Flex 후불 요금제는 신청하지 말 것)
const ODSAY_KEY = "vi8dYgEM9l7bP2h4ubINkuxaN0JoCFbJXxiNtWYpofo";
const ODSAY_URL = "https://api.odsay.com/v1/api/searchPubTransPathT";
const TRIP_CACHE_MS = 5 * 60 * 1000;  // 5분 안에
const TRIP_CACHE_M = 200;             // 200m 안에서 다시 조회하면 저장한 결과 재사용
const ODSAY_DAILY = 30;
const ODSAY_WARN = 25;

const $ = (id) => document.getElementById(id);
let device = null;
let rxChar = null;
let txChar = null;
let lastSeq = null;   // 키링 요청 번호 (바뀌면 조회)
let pollTimer = null;
let busy = false;     // BLE는 한 번에 한 작업만 가능 → 전송 중엔 확인 건너뜀

// ---- 저장 (이 브라우저에만 저장됨) ----
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  },
};

// ============================================================
//  0) 집 주소 등록: 우편번호 검색으로 주소 고르기 → 카카오로 좌표 변환 → 저장
//     저장 형태: { address, zonecode, lat, lng }  (lat/lng 없으면 좌표 변환 전)
// ============================================================

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => {
      s.remove();  // 실패한 태그는 지워서 다음에 다시 시도할 수 있게
      reject(new Error("스크립트를 불러오지 못했어요: " + src.split("?")[0]));
    };
    document.head.appendChild(s);
  });
}

// 주소 검색 창 열기 (다음/카카오 우편번호 서비스, 키 필요 없음)
async function openPostcode() {
  try {
    await loadScript(POSTCODE_SDK);
  } catch (e) {
    alert(e.message + "\n인터넷 연결을 확인해주세요.");
    return;
  }
  const layer = $("postcodeLayer");
  const box = $("postcodeBox");
  box.innerHTML = "";
  layer.hidden = false;
  new daum.Postcode({
    oncomplete: (data) => {
      const address = data.roadAddress || data.address;  // 도로명 우선
      layer.hidden = true;
      saveHome({ address, zonecode: data.zonecode });
    },
    width: "100%",
    height: "100%",
  }).embed(box);
}

async function saveHome(place) {
  store.set("homePlace", place);
  renderHome("좌표 변환 중…");
  try {
    const { lat, lng } = await geocode(place.address);
    store.set("homePlace", { ...place, lat, lng });
    renderHome();
  } catch (e) {
    renderHome(e.message);
  }
}

// 주소 → 좌표 (카카오맵 JavaScript SDK의 Geocoder)
async function geocode(address) {
  if (!KAKAO_JS_KEY) throw new Error("좌표 변환 대기: app.js의 KAKAO_JS_KEY에 카카오 JavaScript 키를 넣어주세요");
  await loadScript(`https://dapi.kakao.com/v2/maps/sdk.js?appkey=${KAKAO_JS_KEY}&libraries=services&autoload=false`);
  await new Promise((resolve) => kakao.maps.load(resolve));
  const geocoder = new kakao.maps.services.Geocoder();
  return new Promise((resolve, reject) => {
    geocoder.addressSearch(address, (result, status) => {
      if (status === kakao.maps.services.Status.OK && result.length) {
        resolve({ lat: Number(result[0].y), lng: Number(result[0].x) });  // y = 위도, x = 경도
      } else {
        reject(new Error("좌표를 찾지 못했어요 (" + status + "). 카카오 키와 등록 도메인을 확인해주세요"));
      }
    });
  });
}

function getHomePlace() {
  return store.get("homePlace", null);
}

// 실제 조회에 쓸 집 좌표. 없으면 이유를 알려주는 오류
function requireHomeCoords(home) {
  if (!home) throw new Error("집 주소가 등록 안 됨 (주소 검색으로 등록해주세요)");
  if (home.lat == null || home.lng == null) throw new Error("집 주소 좌표 변환 전 (카카오 키 필요)");
  return { lat: home.lat, lng: home.lng };
}

function renderHome(message) {
  const home = getHomePlace();
  const geo = $("homeGeo");
  geo.innerHTML = "";
  if (!home) {
    const old = store.get("home", "");  // 예전 버전에서 손으로 적은 주소
    geo.textContent = old ? `예전에 적은 주소: ${old} → 주소 검색으로 다시 골라주세요` : "아직 등록 안 됨";
    $("homeAddr").value = "";
    return;
  }
  $("homeAddr").value = home.address;
  if (message) {
    geo.textContent = message;
  } else if (home.lat != null) {
    geo.append(`좌표 ${home.lat.toFixed(5)}, ${home.lng.toFixed(5)} · `);
    const a = document.createElement("a");
    a.href = `https://map.kakao.com/link/map/${encodeURIComponent("집")},${home.lat},${home.lng}`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "지도에서 확인";
    geo.append(a);
  } else {
    geo.textContent = "좌표 변환 대기: 카카오 JavaScript 키를 넣으면 다시 주소 검색을 눌러주세요";
  }
}

// ============================================================
//  1) 데이터 조회 — 지금은 목업. 실제 API는 TODO 부분에 연결
// ============================================================

function getPosition() {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
      (e) => reject(new Error("위치 권한/GPS 오류: " + e.message)),
      { enableHighAccuracy: true, timeout: 15000 }
    );
  });
}

// 막차 조회는 2026-12-06에 뺐음 (예전 코드: archive/last-train/app.js)

async function getHomeTrip(home, useMock) {
  if (useMock) {
    const mins = 52;
    const arrive = Math.floor(Date.now() / 1000) + mins * 60;
    return { mins, arrive, sub: "2호선 → 신분당선 · 환승 1회" };
  }
  const dest = requireHomeCoords(home);
  const pos = await getPosition();
  const nowSec = Math.floor(Date.now() / 1000);

  // 5분 안에, 200m 안에서, 같은 집으로 다시 조회 → API 안 부르고 저장한 결과 재사용 (하루 30건 아끼기)
  const cache = store.get("tripCache", null);
  if (cache && Date.now() - cache.at < TRIP_CACHE_MS
      && distM(pos, cache.from) < TRIP_CACHE_M
      && cache.to.lat === dest.lat && cache.to.lng === dest.lng) {
    tripNote = "방금 조회한 결과 재사용";
    return { mins: cache.mins, arrive: nowSec + cache.mins * 60, sub: cache.sub };
  }

  const trip = await odsayTrip(pos, dest);
  store.set("tripCache", { at: Date.now(), from: pos, to: dest, mins: trip.mins, sub: trip.sub });
  return { mins: trip.mins, arrive: nowSec + trip.mins * 60, sub: trip.sub };
}

// 두 좌표 사이 거리 (m, 대략)
function distM(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  return Math.sqrt(dLat * dLat + dLng * dLng) * R;
}

// 오늘 ODsay를 몇 번 불렀는지 (이 폰 브라우저 기준)
let tripNote = "";  // 상태 줄에 덧붙일 말
function odsayCount(add) {
  const today = new Date().toLocaleDateString("ko-KR");
  let c = store.get("odsayCount", null);
  if (!c || c.day !== today) c = { day: today, n: 0 };
  c.n += add;
  store.set("odsayCount", c);
  return c.n;
}

// ODsay 대중교통 길찾기 → 가장 빠른 경로 { mins, sub }
async function odsayTrip(from, to) {
  const used = odsayCount(1);
  tripNote = `ODsay 오늘 ${used}/${ODSAY_DAILY}` + (used >= ODSAY_WARN ? " · 한도 거의 다 씀" : "");
  const q = new URLSearchParams({
    SX: from.lng, SY: from.lat,  // X = 경도, Y = 위도
    EX: to.lng,   EY: to.lat,
    apiKey: ODSAY_KEY,
  });
  let data;
  try {
    const res = await fetch(`${ODSAY_URL}?${q}`);
    data = await res.json();
  } catch (e) {
    throw new Error("길찾기 서버에 연결 못 함 (" + e.message + ")");
  }
  if (data.error) {
    const err = Array.isArray(data.error) ? data.error[0] : data.error;
    const code = String(err?.code ?? "");
    if (code === "-98") throw new Error("집 근처예요 (700m 이내라 대중교통 경로 없음)");
    throw new Error(`길찾기 오류 ${code}: ${err?.msg || err?.message || "알 수 없음"}`);
  }
  const paths = data.result?.path;
  if (!paths?.length) throw new Error("대중교통 경로를 찾지 못했어요");
  const best = paths.reduce((a, b) => (b.info.totalTime < a.info.totalTime ? b : a));
  return { mins: best.info.totalTime, sub: routeSummary(best) };
}

// 경로 → "2호선 → 신분당선 · 환승 1회" 같은 요약
function routeSummary(path) {
  const legs = [];
  for (const s of path.subPath || []) {
    if (s.trafficType === 3) continue;  // 3 = 걷기
    const lane = s.lane?.[0] || {};
    let name;
    if (s.trafficType === 1) name = String(lane.name || "지하철").replace(/^(수도권|서울|부산|대구|광주|대전)\s*/, "");
    else if (s.trafficType === 2) name = "버스 " + (lane.busNo || "");
    else name = lane.name || lane.busNo || "기타";
    legs.push(name.trim());
  }
  if (!legs.length) return "걸어서 가기";
  const transfers = legs.length - 1;
  return legs.join(" → ") + (transfers ? ` · 환승 ${transfers}회` : " · 환승 없음");
}

async function getParcelStatus(p, useMock) {
  if (useMock) {
    const samples = [
      { status: "배송출발", detail: "14:20 서초 집배점" },
      { status: "간선상차", detail: "09:05 곤지암 허브" },
      { status: "배송완료", detail: "11:48 문 앞" },
    ];
    const i = [...p.invoice].reduce((s, c) => s + c.charCodeAt(0), 0) % samples.length;
    return samples[i];
  }
  // TODO: 택배 조회 API 연결
  //   입력: p.carrier, p.invoice
  //   출력: { status: "배송출발", detail: "14:20 ○○센터" }
  throw new Error("실제 택배 API 미연결");
}

// 택배 상태 문구 → 키링 진행선 단계 (0 집하, 1 이동, 2 배송출발, 3 도착)
function stageOf(status) {
  const s = String(status ?? "");
  if (/완료|도착|배달됨/.test(s)) return 3;
  if (/배송출발|배달출발|배달 ?중|배송 ?중/.test(s)) return 2;
  if (/간선|이동|상차|하차|터미널|허브|입고|출고/.test(s)) return 1;
  if (/집하|접수|인수/.test(s)) return 0;
  return -1; // 모르는 문구면 진행선 숨김
}

async function buildPayload() {
  const useMock = $("useMock").checked;
  const home = getHomePlace();
  const payload = { now: Math.floor(Date.now() / 1000), home: null, parcels: [] };

  tripNote = "";
  try {
    payload.home = await getHomeTrip(home, useMock);
  } catch (e) {
    tripNote = "집까지 조회 실패: " + e.message + (tripNote ? ` (${tripNote})` : "");
  }

  let list = store.get("parcels", []);
  if (useMock && list.length === 0) {
    list = [
      { carrier: "CJ대한통운", invoice: "000011112222", memo: "겨울 패딩" },
      { carrier: "우체국택배", invoice: "6000123456789", memo: "책" },
    ];
  }
  const lastStatus = store.get("lastStatus", {});
  for (const p of list) {
    try {
      const s = await getParcelStatus(p, useMock);
      const isNew = lastStatus[p.invoice] !== undefined && lastStatus[p.invoice] !== s.status;
      lastStatus[p.invoice] = s.status;
      payload.parcels.push({ carrier: p.carrier, memo: p.memo || p.invoice.slice(-4), ...s, new: isNew, stage: stageOf(s.status) });
    } catch (e) {
      payload.parcels.push({ carrier: p.carrier, memo: p.memo, status: "조회 실패", detail: e.message.slice(0, 30), new: false });
    }
  }
  store.set("lastStatus", lastStatus);
  return fitPayload(payload);
}

// ============================================================
//  1-1) 키링 화면에 맞게 글자 다듬기
//   - 키링 한글 폰트에는 이모지가 없어서 지운다
//   - 화면 폭(240px)을 넘으면 잘라서 ".." 붙인다
//     한글·한자 등 전각 글자 = 2칸, 영문·숫자 = 1칸으로 계산
// ============================================================

// 필드별 최대 칸 수 (펌웨어의 글꼴 크기·위치 기준, 대략값)
const LIMITS = {
  homeSub:    32,  // efontKR_14 (도착 시각과 번갈아 표시)
  carrier:    22,  // efontKR_12, 앞에 "1/3  " + 오른쪽 NEW 표시
  memo:       28,  // efontKR_16
  status:     18,  // efontKR_24
  detail:     37,  // efontKR_12
};

function stripEmoji(s) {
  return String(s ?? "")
    .replace(/\p{Extended_Pictographic}/gu, "")  // 😀 🚇 📦 같은 그림 문자
    .replace(/[‍︎️⃣]/g, "")   // 이모지를 이어 붙이는 보이지 않는 문자
    .replace(/[\u{10000}-\u{10FFFF}]/gu, "")     // 그 밖의 특수 영역 문자
    .replace(/[\u0000-\u001F\u007F]/g, " ")      // 줄바꿈·제어문자 → 공백
    .replace(/\s+/g, " ")
    .trim();
}

function cellWidth(ch) {
  return ch.charCodeAt(0) > 0x7f ? 2 : 1;
}

function fit(s, maxCells) {
  const clean = stripEmoji(s);
  let width = 0;
  for (const ch of clean) width += cellWidth(ch);
  if (width <= maxCells) return clean;

  let out = "";
  width = 0;
  for (const ch of clean) {
    if (width + cellWidth(ch) > maxCells - 2) break;  // ".." 자리 남기기
    out += ch;
    width += cellWidth(ch);
  }
  return out.trimEnd() + "..";
}

function fitPayload(payload) {
  if (payload.home) {
    payload.home.sub = fit(payload.home.sub, LIMITS.homeSub);
  }
  payload.parcels = payload.parcels.map((p) => ({
    ...p,
    carrier: fit(p.carrier, LIMITS.carrier),
    memo:    fit(p.memo,    LIMITS.memo),
    status:  fit(p.status,  LIMITS.status),
    detail:  fit(p.detail,  LIMITS.detail),
  }));
  return payload;
}

// ============================================================
//  2) BLE
// ============================================================

async function connect() {
  if (!navigator.bluetooth) {
    alert("이 브라우저는 Web Bluetooth를 지원하지 않아요. 안드로이드 크롬 + HTTPS 주소로 열어주세요.");
    return;
  }
  try {
    setStatus("키링 찾는 중…");
    device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: DEVICE_NAME }],
      optionalServices: [SERVICE_UUID],
    });
    device.addEventListener("gattserverdisconnected", onDisconnected);
    const server = await device.gatt.connect();
    const svc = await server.getPrimaryService(SERVICE_UUID);
    rxChar = await svc.getCharacteristic(RX_CHAR_UUID);
    txChar = await svc.getCharacteristic(TX_CHAR_UUID);
    lastSeq = await readSeq();   // 연결 직전 값은 기준으로만 쓰고 조회하지 않음
    setConnected(true);
    startPolling();
  } catch (e) {
    setStatus("연결 실패: " + e.message);
  }
}

function onDisconnected() {
  stopPolling();
  rxChar = null;
  txChar = null;
  setConnected(false);
}

// ---- 키링 버튼 요청 확인 (키링 B 버튼 → 요청 번호 +1 → 여기서 감지) ----
async function readSeq() {
  const v = await txChar.readValue();
  return new TextDecoder().decode(v);
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(async () => {
    if (busy || !txChar) return;
    busy = true;
    let seq;
    try {
      seq = await readSeq();
    } catch {
      return; // 일시적 오류는 다음 주기에 다시
    } finally {
      busy = false;
    }
    if (seq !== lastSeq) {
      lastSeq = seq;
      setStatus("키링에서 조회 요청 받음");
      refreshAndSend();
    }
  }, POLL_MS);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

async function writeFrame(type, bytes = new Uint8Array()) {
  const frame = new Uint8Array(1 + bytes.length);
  frame[0] = type.charCodeAt(0);
  frame.set(bytes, 1);
  await rxChar.writeValueWithResponse(frame); // 응답을 기다려서 순서/누락 방지
}

async function sendJson(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj)); // 한글은 UTF-8 바이트로
  await writeFrame("B");
  for (let i = 0; i < bytes.length; i += CHUNK) {
    await writeFrame("D", bytes.slice(i, i + CHUNK));
  }
  await writeFrame("E");
  return bytes.length;
}

async function refreshAndSend() {
  if (!rxChar) return;
  if (busy) { setStatus("다른 작업 중이에요. 잠시 후 다시 눌러주세요"); return; }
  busy = true;
  $("btnSend").disabled = true;
  try {
    setStatus("조회 중…");
    const payload = await buildPayload();
    setStatus("전송 중…");
    const n = await sendJson(payload);
    $("log").textContent = JSON.stringify(payload, null, 2);
    setStatus(`전송 완료 (${n} bytes) · ${new Date().toLocaleTimeString("ko-KR")}` + (tripNote ? ` · ${tripNote}` : ""));
  } catch (e) {
    setStatus("전송 실패: " + e.message);
  } finally {
    busy = false;
    $("btnSend").disabled = !rxChar;
  }
}

// ============================================================
//  3) 화면
// ============================================================

function setStatus(text) { $("status").textContent = text; }

function setConnected(on) {
  $("dot").classList.toggle("on", on);
  $("btnSend").disabled = !on;
  $("btnConnect").textContent = on ? "다시 연결" : "키링 연결";
  setStatus(on ? `연결됨: ${device?.name ?? DEVICE_NAME}` : "연결 끊김");
}

function renderParcels() {
  const list = store.get("parcels", []);
  const ul = $("parcelList");
  ul.innerHTML = "";
  list.forEach((p, i) => {
    const li = document.createElement("li");
    const info = document.createElement("div");
    info.textContent = p.memo || "(메모 없음)";
    const small = document.createElement("small");
    small.textContent = `${p.carrier} · ${p.invoice}`;
    info.appendChild(small);
    const del = document.createElement("button");
    del.className = "ghost";
    del.textContent = "삭제";
    del.onclick = () => {
      const next = store.get("parcels", []);
      next.splice(i, 1);
      store.set("parcels", next);
      renderParcels();
    };
    li.append(info, del);
    ul.appendChild(li);
  });
}

function addParcel() {
  const invoice = $("invoice").value.replace(/\D/g, "");
  if (!invoice) { alert("운송장 번호를 입력해주세요"); return; }
  const list = store.get("parcels", []);
  list.push({ carrier: $("carrier").value, invoice, memo: $("memo").value.trim() });
  store.set("parcels", list);
  $("invoice").value = "";
  $("memo").value = "";
  renderParcels();
}

$("btnConnect").onclick = connect;
$("btnSend").onclick = refreshAndSend;
$("btnAdd").onclick = addParcel;
$("btnAddr").onclick = openPostcode;
$("homeAddr").onclick = openPostcode;
$("btnAddrClose").onclick = () => { $("postcodeLayer").hidden = true; };
renderHome();
renderParcels();
