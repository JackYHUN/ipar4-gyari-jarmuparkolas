/* Kijelző: kizárólag a szerver MQTT-megfigyelőjének fogadott mintáit rajzolja. */
"use strict";
const $ = (id) => document.getElementById(id);
const labels = {waiting:"Indulásra vár",requesting:"Helyet kér",driving:"Halad",pedestrian_braking:"Fékez",pedestrian_stop:"Gyalogos miatt áll",communication_stop:"Kapcsolatra vár",sensor_stop:"Érzékelőhiba",aligning:"Igazodik",maneuvering:"Beparkol",parking_check:"Véghelyzetet ellenőriz",parking_pending:"Nyugtára vár",parking_reconciling:"Foglalást egyeztet",parking_error:"Parkolási hiba",parked:"Leparkolt"};
let state = null, selectedCar = "CAR01", messageFilter = "all", lastEvents = "", controlQueue = Promise.resolve();
let messageHistory = [], historyRun = null;
let displayedMessages = new Map();
const seenMessages = new Set();
const pendingControls = new Map();
let controlError = "", transportError = "";
let stateReceivedAt = 0;
let pendingParking = null, parkingSetupRun = null, spawnSequence = 0;
let parkingSetupMessage = "", parkingSetupTone = "";
const ACK_TIMEOUT_MS = 8000;
const PARKING_HALF_WIDTH = 19, PARKING_HALF_LENGTH = 23; // SVG units: 10 per metre.
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const num = (v, fallback = 0) => typeof v === "number" && Number.isFinite(v) ? v : fallback;
const fmt = (v, digits = 1) => typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "—";
const set = (id, value) => { $(id).textContent = value; };
const stateClass = (code) => code === "parked" ? "done" : code?.endsWith("stop") || code === "parking_error" ? "stop" : "";
const badge = (code) => `<span class="state-badge ${stateClass(code)}">${esc(labels[code] || code)}</span>`;

function controlKey(action) {
  return action === "pause" || action === "resume" ? "paused" : action;
}
function syncPendingControls() {
  document.querySelectorAll("[data-action], [data-speed], #play, #reset").forEach(button => {
    const key = button.id === "play" ? "paused" : button.id === "reset" ? "reset"
      : button.dataset.speed ? "speed" : button.dataset.action;
    const pending = pendingControls.has(key) || pendingControls.has("reset");
    button.disabled = !state || Boolean(transportError) || pending;
    button.setAttribute("aria-busy", String(pending));
  });
  $("next-car-count").disabled = !state?.config || Boolean(transportError) || pendingControls.has("reset");
  syncParkingSetup();
}
function freeParkingSlots(next = state) {
  const worldSlots = next?.world?.map?.slots, centralSlots = next?.coordinator?.slots;
  if (!Array.isArray(worldSlots) || !Array.isArray(centralSlots)) return [];
  const central = new Map(centralSlots.map(slot => [slot.id, slot]));
  return worldSlots.filter(slot => slot.state === "free" && central.get(slot.id)?.state === "free");
}
function removableParkedCars(next = state) {
  const cars = next?.world?.parked_cars, slots = next?.coordinator?.slots;
  if (!Array.isArray(cars) || !Array.isArray(slots)) return [];
  return cars.filter(car => car.origin === "preparked" && typeof car.placement_id === "string" && car.placement_id
    && (car.id || car.car_id) === `PARK-${car.slot_id}`
    && slots.some(slot => slot.id === car.slot_id && slot.state === "occupied"
      && slot.car_id === (car.id || car.car_id) && slot.placement_id === car.placement_id));
}
function syncParkingSetup() {
  const unavailable = !state || Boolean(transportError) || pendingControls.has("reset") || Boolean(pendingParking);
  $("parked-slot").disabled = unavailable || !freeParkingSlots().length;
  $("spawn-parked").disabled = unavailable || !freeParkingSlots().some(slot => slot.id === $("parked-slot").value);
  $("remove-parked-slot").disabled = unavailable || !removableParkedCars().length;
  $("remove-parked").disabled = unavailable || !removableParkedCars().some(car => car.slot_id === $("remove-parked-slot").value);
  $("spawn-parked").setAttribute("aria-busy", String(pendingParking?.operation === "spawn" && !pendingParking.retry));
  $("remove-parked").setAttribute("aria-busy", String(pendingParking?.operation === "remove" && !pendingParking.retry));
}
function settleParkingSetup(next) {
  if (parkingSetupRun !== next.run_id) {
    parkingSetupRun = next.run_id;
    pendingParking = null; parkingSetupMessage = ""; parkingSetupTone = "";
  }
  if (!pendingParking || transportError) return;
  const pending = pendingParking;
  const operation = next.parking_operations?.[pending.requestId];
  const ack = operation || next.parking_setup;
  const matches = ack?.run_id === pending.runId && ack.request_id === pending.requestId
      && ack.slot_id === pending.slotId && ack.operation === pending.operation
      && ack.placement_id === pending.placementId && ack.car_id === `PARK-${pending.slotId}`;
  if (matches) {
    if (ack.kind === "parking_setup_rejected") {
      parkingSetupMessage = ack.message || "A foglaltság időközben megváltozott. Ellenőrizd a parkolóhelyet.";
      parkingSetupTone = "error"; pendingParking = null;
      return;
    }
    const spawn = pending.operation === "spawn";
    if (ack.kind === (spawn ? "parked_spawned" : "parked_removed")) {
      pending.acked = true;
      const cars = next.world?.parked_cars;
      const modelSlot = next.world?.map?.slots?.find(slot => slot.id === ack.slot_id);
      const centralSlot = next.coordinator?.slots?.find(slot => slot.id === ack.slot_id);
      const present = cars?.some(car => car.slot_id === ack.slot_id
        && (car.id || car.car_id) === ack.car_id && car.placement_id === ack.placement_id);
      const occupied = centralSlot?.state === "occupied" && centralSlot.placement_id === ack.placement_id;
      const versioned = Number.isInteger(ack.world_seq);
      const current = !versioned || next.world?.seq >= ack.world_seq && next.coordinator?.seq >= ack.seq;
      const observed = Array.isArray(cars) && centralSlot && (spawn ? present && occupied : !present && !occupied);
      const changedAgain = versioned && current && modelSlot && centralSlot
        && modelSlot.state === centralSlot.state && modelSlot.placement_id === centralSlot.placement_id;
      if (current && (observed || changedAgain)) {
        if (!observed) {
          parkingSetupMessage = `${ack.slot_id}: a művelet visszaigazolva. A térkép az azóta frissült foglaltságot mutatja.`;
        } else if (spawn) {
          parkingSetupMessage = `${ack.car_id} elhelyezve: ${ack.slot_id}. A hely foglalt.`;
        } else {
          parkingSetupMessage = `${ack.car_id} eltávolítva: ${ack.slot_id}. A foglaltság frissült.`;
        }
        parkingSetupTone = "success";
        pendingParking = null;
        return;
      }
    }
  }
  if (operation?.kind === "setup_uncertain" || (pending.sentAt != null && performance.now() - pending.sentAt > ACK_TIMEOUT_MS)) {
    pending.retry = true;
  }
}
function renderParkingSetup() {
  const choices = freeParkingSlots(), select = $("parked-slot");
  const previous = select.value;
  const markup = choices.length ? choices.map(slot => `<option value="${esc(slot.id)}">${esc(slot.id)}</option>`).join("")
    : `<option value="">${state?.world?.map?.slots && state?.coordinator?.slots ? "Nincs közösen visszaigazolt szabad hely" : "Várakozás a fogadott állapotra…"}</option>`;
  if (select.innerHTML !== markup) {
    select.innerHTML = markup;
    select.value = choices.some(slot => slot.id === previous) ? previous : choices[0]?.id || "";
  }
  const removable = removableParkedCars(), removeSelect = $("remove-parked-slot");
  const previousRemoval = removeSelect.value;
  const removalMarkup = removable.length ? removable.map(car => `<option value="${esc(car.slot_id)}">${esc(car.slot_id)} · ${esc(car.id || car.car_id)}</option>`).join("")
    : '<option value="">Nincs eltávolítható álló autó</option>';
  if (removeSelect.innerHTML !== removalMarkup) {
    removeSelect.innerHTML = removalMarkup;
    removeSelect.value = removable.some(car => car.slot_id === previousRemoval) ? previousRemoval : removable[0]?.slot_id || "";
  }
  const parked = state?.world?.parked_cars;
  set("parked-count", Array.isArray(parked) ? `${parked.length} helyben álló` : "Még nincs minta");
  const resultMessage = parkingSetupMessage && parkingSetupTone === "success" && !choices.length && removable.length
    ? `${parkingSetupMessage} Egy kézzel elhelyezett autó eltávolításával helyet szabadíthatsz fel.` : parkingSetupMessage;
  const message = transportError ? "Nincs friss kapcsolat. A parkolóbeállításhoz friss foglaltsági adat szükséges."
    : pendingControls.has("reset") ? "Új futás indul; a parkolóelrendezés törlődik."
    : pendingParking?.retry ? `${pendingParking.slotId}: ${pendingParking.acked ? "a nyugta megérkezett, a térkép még nem egyezik" : "nincs végleges nyugta"}. Ugyanazt a kérést megismételheted.`
    : pendingParking?.acked ? `${pendingParking.slotId}: nyugta megérkezett, várakozás a friss foglaltságra…`
    : pendingParking?.sentAt != null ? `${pendingParking.slotId}: ${pendingParking.operation === "remove" ? "eltávolítás" : "elhelyezés"} kérése elküldve, MQTT-visszaigazolásra vár…`
    : pendingParking ? `${pendingParking.slotId}: a kérés elküldésre vár…`
    : resultMessage || (choices.length ? "Elhelyezéssel vagy eltávolítással változtathatod a már itt álló autókat. Az új futás az egész elrendezést törli."
      : state?.world?.map?.slots && state?.coordinator?.slots ? removable.length ? "Nincs szabad hely. Egy kézzel elhelyezett autó eltávolításával helyet szabadíthatsz fel."
        : "Nincs szabad hely és nincs eltávolítható kézi autó. Új futást indíthatsz." : "A parkolókezelő és a világmodell első mintájára vár.");
  if ($("parked-status").textContent !== message) set("parked-status", message);
  $("parked-status").dataset.tone = transportError || pendingParking?.retry ? "error" : pendingParking ? "pending" : parkingSetupTone;
  if ($("retry-parking")) $("retry-parking").hidden = !pendingParking?.retry || Boolean(transportError) || pendingControls.has("reset");
  syncParkingSetup();
}
function spawnParked() {
  const slotId = $("parked-slot").value;
  if (!freeParkingSlots().some(slot => slot.id === slotId)) return controlQueue;
  return parkingRequest("spawn", slotId);
}
function removeParked() {
  const car = removableParkedCars().find(car => car.slot_id === $("remove-parked-slot").value);
  if (!car) return controlQueue;
  return parkingRequest("remove", car.slot_id, car.placement_id);
}
function parkingRequest(operation, slotId, placementId, retryId = null) {
  if (!state || transportError || pendingParking && !retryId || pendingControls.has("reset")) return controlQueue;
  const requestId = retryId || globalThis.crypto?.randomUUID?.() || `parked-${Date.now()}-${++spawnSequence}-${Math.random().toString(16).slice(2)}`;
  const pending = {operation, runId:state.run_id, requestId, slotId, placementId:operation === "spawn" ? requestId : placementId};
  pendingParking = pending; parkingSetupMessage = ""; parkingSetupTone = "";
  renderParkingSetup();
  controlQueue = controlQueue.then(async () => {
    if (pendingParking !== pending || state?.run_id !== pending.runId) return;
    try {
      pending.sentAt = performance.now();
      renderParkingSetup();
      const body = {action:operation === "remove" ? "remove_parked" : "spawn_parked",slot_id:slotId,request_id:requestId,run_id:pending.runId};
      if (operation === "remove") body.placement_id = placementId;
      const response = await fetch("/api/control", {method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify(body), signal:AbortSignal.timeout(5000)});
      const result = await response.json();
      if (!response.ok) {
        pending.rejected = true;
        throw new Error(result.error || "A parkolóbeállítás kérése nem sikerült.");
      }
      if (result.request_id !== requestId) throw new Error("A parkolóbeállítás kérésazonosítója nem egyezik a válasszal.");
    } catch (error) {
      if (pendingParking !== pending) return;
      if (pending.rejected) pendingParking = null;
      else pending.retry = true;
      parkingSetupMessage = error.message; parkingSetupTone = "error";
      renderParkingSetup();
    }
  });
  return controlQueue;
}
function settleControls(next) {
  for (const [key, pending] of pendingControls) {
    if (key !== "reset" && next.run_id !== pending.runId) {
      pendingControls.delete(key);
      continue;
    }
    if (pending.sentAt == null) continue;
    if (key === "reset" && next.run_id === pending.runId && next.reset_error
        && next.reset_error_id !== pending.resetErrorId) {
      pendingControls.delete(key);
      controlError = `Az új futás indítása sikertelen: ${next.reset_error}`;
      continue;
    }
    const actual = key === "reset" ? next.run_id !== pending.runId
      : key === "paused" ? next.paused : key === "speed" ? next.speed : next.controls?.[key];
    if ((key === "reset" && actual) || (key !== "reset" && actual === pending.expected)) {
      pendingControls.delete(key);
    } else if (performance.now() - pending.sentAt > ACK_TIMEOUT_MS) {
      pendingControls.delete(key);
      controlError = "A vezérlés visszaigazolása nem érkezett meg. Ellenőrizd a futás állapotát.";
    }
  }
}
function control(action, data = {}) {
  const key = controlKey(action);
  if (!state || transportError || pendingControls.has(key) || pendingControls.has("reset")) return controlQueue;
  const expected = key === "paused" ? action === "pause" : key === "speed" ? data.value : data.active;
  const pending = {expected, runId:state.run_id, resetErrorId:state.reset_error_id};
  pendingControls.set(key, pending);
  syncPendingControls();
  // Different controls stay ordered; the same control waits for the received acknowledgement.
  controlQueue = controlQueue.then(async () => {
    if (pendingControls.get(key) !== pending || state?.run_id !== pending.runId) return;
    try {
      pending.sentAt = performance.now();
      const response = await fetch("/api/control", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action,...data,run_id:pending.runId}),signal:AbortSignal.timeout(5000)});
      const result = await response.json();
      if (pendingControls.get(key) !== pending || state?.run_id !== pending.runId) return;
      if (!response.ok) throw new Error(result.error || "A művelet nem sikerült.");
      controlError = "";
    } catch (error) {
      if (pendingControls.get(key) !== pending || state?.run_id !== pending.runId) return;
      pendingControls.delete(key);
      controlError = error.message;
      showError(controlError);
      syncPendingControls();
    }
  });
  return controlQueue;
}
function showError(message) { $("error").hidden = false; $("error").textContent = message; }
$("diagnostic-check").addEventListener("click", checkDiagnostics);
$("diagnostic-download").addEventListener("click", downloadDiagnostics);
$("comparison-pin-a").addEventListener("click", () => pinComparison("a"));
$("comparison-pin-b").addEventListener("click", () => pinComparison("b"));
$("comparison-clear").addEventListener("click", () => {
  comparison.a = comparison.b = null;
  renderComparison("A rögzített futások törölve.");
  const pin = $("comparison-pin-a");
  const target = !$("diagnostic-result").hidden && !pin.disabled ? pin : $("diagnostic-check");
  target.focus({preventScroll:true});
  const rect = target.getBoundingClientRect();
  const headerBottom = document.querySelector(".topbar").getBoundingClientRect().bottom;
  if (rect.top < headerBottom || rect.bottom > window.innerHeight)
    target.scrollIntoView({block:"center", behavior:"auto"});
});
$("play").addEventListener("click", () => control(state?.paused ? "resume" : "pause"));
$("reset").addEventListener("click", () => control("reset", {car_count:Number($("next-car-count").value)}));
$("spawn-parked").addEventListener("click", spawnParked);
$("parked-slot").addEventListener("change", syncParkingSetup);
$("remove-parked").addEventListener("click", removeParked);
$("retry-parking")?.addEventListener("click", () => {
  if (pendingParking?.retry) parkingRequest(pendingParking.operation, pendingParking.slotId, pendingParking.placementId, pendingParking.requestId);
});
$("remove-parked-slot").addEventListener("change", syncParkingSetup);
document.querySelectorAll("[data-speed]").forEach(button => button.addEventListener("click", () => control("speed", {value:Number(button.dataset.speed)})));
document.querySelectorAll("[data-action]").forEach(button => button.addEventListener("click", () => control(button.dataset.action, {active:!state?.controls?.[button.dataset.action]})));
$("car-select").addEventListener("change", event => selectCar(event.target.value));
$("message-filter").addEventListener("change", event => { messageFilter = event.target.value; renderMessages(); });
$("fleet").addEventListener("click", event => { const row = event.target.closest("[data-car]"); if (row) selectCar(row.dataset.car, true, event.detail === 0); });
$("yard").addEventListener("click", event => { const group = event.target.closest("[data-car]"); if (group) selectCar(group.dataset.car, true); });
$("yard").addEventListener("keydown", event => { if (["Enter"," "].includes(event.key)) { const group = event.target.closest("[data-car]"); if (group) {event.preventDefault();selectCar(group.dataset.car, true, true);} } });
$("messages").addEventListener("click", event => {
  const row = event.target.closest("[data-message]");
  if (!row) return;
  const record = displayedMessages.get(row.dataset.message);
  if (!record) return;
  $("payload").textContent = JSON.stringify(record, null, 2);
  $("payload-details").open = true;
});
function selectCar(id, showDetails = false, focusDetails = false) {
  selectedCar = id;
  if (state) render();
  if (showDetails && window.matchMedia("(max-width: 950px)").matches) {
    if (focusDetails) $("car-select").focus({preventScroll:true});
    const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    updateHeaderOffset();
    document.querySelector(".inspector").scrollIntoView({block:"start", behavior});
  }
}

function updateMarkup(id, markup) {
  const element = $(id);
  if (element.innerHTML === markup) return;
  const active = document.activeElement;
  const carKey = element.contains(active) ? active.closest("[data-car]")?.dataset.car : null;
  element.innerHTML = markup;
  if (carKey) {
    const target = [...element.querySelectorAll("[data-car]")].find(e => e.dataset.car === carKey);
    (target?.querySelector("button") || target)?.focus({preventScroll:true});
  }
}
function lifecycleStep(car) {
  if (!car || car.state === "waiting") return -1;
  if (car.state === "parked") return 3;
  if (car.timing?.maneuver_start_s != null) return 2;
  return car.slot_id && !["waiting", "requesting"].includes(car.state) ? 1 : 0;
}
function renderProgress(metrics, cars) {
  const total = Math.max(0, num(metrics.total, cars.length));
  const completed = Math.max(0, Math.min(total, num(metrics.completed)));
  const progress = $("parking-progress");
  if (!progress) return;
  progress.setAttribute("aria-valuemax", String(total || 1));
  progress.setAttribute("aria-valuenow", String(completed));
  progress.setAttribute("aria-valuetext", `${completed} / ${total} autó leparkolt`);
  const fill = progress.querySelector(".progress-fill");
  if (fill) fill.style.width = `${total ? completed / total * 100 : 0}%`;
  if ($("parking-progress-label")) set("parking-progress-label", `${completed} / ${total} autó megérkezett`);
}
/** Visual summary of received events. This panel has no simulation clock or control state of its own. */
function renderLive05Timeline(car, events) {
  if (!$("live05-timeline")) return;
  const now = Math.max(0, num(state.sim_time));
  const tick = Math.max(4, Math.ceil(now / 20) * 5), span = tick * 4;
  const pct = value => Math.max(0, Math.min(100, 100 * value / span)).toFixed(2) + "%";
  const eventTime = e => Number.isFinite(e?.sim_time) ? Math.min(now, Math.max(0, e.sim_time)) : null;
  const evs = (events || []).filter(e => eventTime(e) !== null);
  const own = evs.filter(e => car && e.car_id === car.id);
  const signals = evs.filter(e => ["pedestrian_on", "pedestrian_off"].includes(e.type));
  const carEvents = own.filter(e => e.type === "dispatched" || e.type === "parked"
      || (e.type === "state_changed" && ["pedestrian_stop", "communication_stop", "sensor_stop"].includes(e.state)));
  const mqttNames = {parking_granted:"Hely kiosztva", parking_report:"Véghelyzet jelentve", parked:"Parkolás nyugtázva"};
  const mqtt = own.filter(e => Object.hasOwn(mqttNames,e.type));
  const point = (e, title, highlight) => '<i class="live05-point' + (highlight ? ' major' : '') + '" style="--at:' + pct(eventTime(e)) + '" title="' + esc(title) + ' · ' + fmt(eventTime(e)) + ' s"></i>';
  const segment = (start, end) => start != null && end > start
    ? '<i class="live05-segment" style="--from:' + pct(start) + ';--width:' + pct(end - start) + '"></i>' : "";
  let held = "", start = null;
  for (const e of signals) {
    if (e.type === "pedestrian_on") start = eventTime(e);
    else { held += segment(start, eventTime(e)); start = null; }
  }
  held += segment(start,now);
  const grid = '<i class="live05-gridline" style="--at:25%"></i><i class="live05-gridline" style="--at:50%"></i><i class="live05-gridline" style="--at:75%"></i><i class="live05-now" style="--at:' + pct(now) + '"></i>';
  const lane = (track, name, plot, desc) => '<div class="live05-lane" data-track="' + track + '"><span>' + esc(name) + '</span><div class="live05-plot" aria-hidden="true">' + grid + plot + '</div><span>' + esc(desc) + '</span></div>';
  const axis = '<div class="live05-axis"><span>Jel / forrás</span><div class="live05-plot time-scale" aria-hidden="true">' +
    [0,1,2,3,4].map(i => '<time style="--at:' + i * 25 + '%">' + i * tick + ' s</time>').join("") + '</div><span>Utolsó állapot</span></div>';
  const first = carEvents.find(e => e.type === "dispatched"), parked = carEvents.find(e => e.type === "parked");
  const track = segment(eventTime(first), eventTime(parked) ?? now) + carEvents.slice(-12).map(e => point(e, labels[e.state] || (e.type === "parked" ? "Parkolás nyugtázva" : "Kiküldve"), e.type === "parked" || e.state === "pedestrian_stop")).join("");
  updateMarkup("live05-timeline", axis
    + lane("vehicle", car?.id || "Jármű", track, car ? labels[car.state] || car.state : "Még nincs minta")
    + lane("zebra", "Zebra", held + signals.slice(-12).map(e => point(e, e.type === "pedestrian_on" ? "Jelzés bekapcsolva" : "Jelzés feloldva", true)).join(""), state.controls?.pedestrian ? "Jelzés aktív" : "Jelzés kikapcsolva")
    + lane("mqtt", "MQTT", mqtt.slice(-16).map(e => point(e, mqttNames[e.type], e.type === "parked")).join(""), mqttNames[mqtt.at(-1)?.type] || (num(state.mqtt?.received) > 0 ? "Adat érkezik" : "Még nincs minta")));
}

function render() {
  const world = state.world || {}, cars = world.cars || [], slots = state.coordinator?.slots || [];
  const metrics = world.metrics || {}, active = cars.find(c => !["parked","waiting"].includes(c.state));
  const complete = num(metrics.completed) === cars.length && cars.length > 0;
  const capacityWait = !complete && active?.state === "requesting" && slots.length > 0
    && slots.every(slot => slot.state === "occupied");
  set("run-status", state.paused ? "Szüneteltetve" : complete ? "Futás befejezve" : !state.connected ? "Szívverés hiányzik" : capacityWait ? "Parkoló megtelt" : "Fut a szimuláció");
  $("status-dot").className = `dot ${state.paused ? "muted" : (!state.connected || capacityWait) ? "warning" : ""}`;
  const countSelect = $("next-car-count");
  if (state.config?.car_count && countSelect.dataset.run !== state.run_id) {
    countSelect.value = String(state.config.car_count);
    countSelect.dataset.run = state.run_id;
  }
  set("sim-clock", `${fmt(state.sim_time)} s`); set("run-id", `#${state.run_id}`);
  set($("play-label") ? "play-label" : "play", pendingControls.has("paused") ? "Kérés…" : state.paused ? "Indítás" : "Szünet");
  const playIcon = $("play").querySelector(".icon");
  if (playIcon) playIcon.className = `icon icon-player-${state.paused ? "play" : "pause"}`;
  document.querySelectorAll("[data-speed]").forEach(b => b.setAttribute("aria-pressed", String(Number(b.dataset.speed) === state.speed)));
  document.querySelectorAll("[data-action]").forEach(b => b.setAttribute("aria-pressed", String(Boolean(state.controls?.[b.dataset.action]))));
  $("kpi-completed").innerHTML = `${num(metrics.completed)} <small>/ ${num(metrics.total, cars.length)}</small>`;
  set("kpi-progress", complete ? "Minden autó megérkezett" : capacityWait
    ? `${cars.length - num(metrics.completed)} autó helyre vár`
    : active ? `${active.id} az aktív autó` : "Indulásra vár");
  $("kpi-free").innerHTML = `${slots.filter(s => s.state === "free").length} <small>/ ${slots.length}</small>`;
  set("kpi-reserved", `${slots.filter(s => s.state === "reserved").length} lefoglalt · ${slots.filter(s => s.state === "occupied").length} parkolt`);
  set("kpi-stops", num(metrics.pedestrian_stops)); set("kpi-messages", num(state.mqtt?.received).toLocaleString("hu-HU"));
  set("kpi-heartbeat", `Szívverés: ${fmt(state.mqtt?.heartbeat_age_s, 2)} s ${state.connected ? "· rendben" : "· hiányzik"}`);
  set("broker-address", `TCP · 127.0.0.1:${state.mqtt?.port || 19085}`);
  set("log-file", state.log_file || "—");
  if ($("project-subtitle")) set("project-subtitle", `${cars.length} autó · ${slots.length} parkolóhely · 1 zebra`);
  if ($("heartbeat-limit")) set("heartbeat-limit", `${num(state.config?.heartbeat_timeout_s, 1).toLocaleString("hu-HU")} s valós idő után kommunikációs megállás.`);
  const dt = num(state.config?.dt, 0.1);
  set("map-status", state.paused || complete ? "Utolsó fogadott minta" : `${fmt(state.speed / dt, 0)} névleges minta/s · ${state.speed}×`);
  renderProgress(metrics, cars);
  const choices = cars.map(c => c.id).join(",");
  if ($("car-select").dataset.choices !== choices) {
    $("car-select").dataset.choices = choices;
    $("car-select").innerHTML = cars.map(c => `<option value="${esc(c.id)}">${esc(c.id)}</option>`).join("");
  }
  if (!cars.some(c => c.id === selectedCar)) selectedCar = cars[0]?.id || "CAR01";
  $("car-select").value = selectedCar;
  renderMap(world, slots);
  renderParkingSetup();
  const inspectedCar = cars.find(c => c.id === selectedCar);
  renderInspector(inspectedCar);
  renderLive05Timeline(inspectedCar, state.events);
  const fleetMarkup = cars.map(c => `<tr data-car="${esc(c.id)}" class="${c.id === selectedCar ? "selected" : ""}"><td><button aria-label="${esc(c.id)} részletei">${esc(c.id)}</button></td><td>${badge(c.state)}</td><td class="mono">${esc(c.slot_id || "—")}</td><td class="mono">${fmt(c.speed)} m/s</td><td class="mono">${fmt(c.distance_m)} m</td></tr>`).join("");
  updateMarkup("fleet", fleetMarkup);
  const eventKey = `${state.run_id}:${(state.events || []).at(-1)?.seq}:${state.events?.length}`;
  if (eventKey !== lastEvents) {
    lastEvents = eventKey;
    $("events").innerHTML = state.events?.length ? [...state.events].reverse().map(e => `<li><time>${fmt(e.sim_time)} s</time><div><strong>${esc(e.car_id || "RENDSZER")} · ${esc(e.type)}</strong>${esc(e.message || "Állapotváltás")}</div></li>`).join("") : '<li class="empty">Indítsd el a futást az eseményekhez.</li>';
  }
  const runChanged = historyRun !== state.run_id;
  if (runChanged) {
    historyRun = state.run_id;
    clearDiagnostics(historyRun);
    messageHistory = [];
    seenMessages.clear();
    displayedMessages.clear();
    $("payload").textContent = "Válassz egy üzenetet az új futás táblázatából.";
    $("payload-details").open = false;
  }
  for (const record of state.messages || []) {
    const key = record.payload?.message_id;
    if (key && !seenMessages.has(key)) { seenMessages.add(key); messageHistory.push(record); }
  }
  // Local inspection window; authoritative full history remains in the JSONL file.
  if (messageHistory.length > 600) {
    for (const record of messageHistory.splice(0, messageHistory.length - 600)) seenMessages.delete(record.payload.message_id);
  }
  renderMessages(runChanged);
  syncPendingControls();
  if (transportError) markStale();
}


const diagnosticPlaces = new Map([
  ["dispatched", "Kiküldve"], ["reserved", "Hely lefoglalva"],
  ["reported", "Véghelyzet jelentve"], ["confirmed", "Parkolás nyugtázva"],
]);
const diagnosticLabels = new Map([
  ["late_pedestrian", "Késői gyalogosjel"],
  ["sensor_fault_state", "Érzékelőhiba miatti megállás"],
  ["communication_stop_state", "Kapcsolatkimaradás miatti megállás"],
  ["confirmation_reconciliation", "Foglalás újraegyeztetése"],
  ["parking_error_state", "Parkolási hiba"],
  ["missing_event_identity", "Hiányos eseményazonosító"],
  ["conflicting_message_id", "Ütköző üzenetazonosító"],
  ["missing_reservation_identity", "Hiányos foglalásazonosító"],
  ["reservation_identity_changed", "Megváltozott foglalásazonosító"],
  ["transition_not_enabled", "Nem várt eseménysorrend"],
  ["duplicate_autonomous_slot", "Két jármű azonos foglalása"],
]);
let diagnosticRun = null, diagnosticRequest = null, diagnosticSnapshot = null;

const comparison = {a:null, b:null};
const comparisonNumber = new Intl.NumberFormat("hu-HU", {maximumFractionDigits:2});
const comparisonTime = value => Number.isFinite(value) ? comparisonNumber.format(value) + " s" : "—";

function pinComparison(side) {
  const snapshot = diagnosticSnapshot;
  if (!snapshot?.comparison || snapshot.run_id !== diagnosticRun || !snapshot.final_places.length) return;
  const other = side === "a" ? comparison.b : comparison.a;
  if (other?.run_id === snapshot.run_id) {
    set("comparison-status", "Az A és a B külön futás legyen. Indíts új futást.");
    return;
  }
  comparison[side] = snapshot;
  renderComparison((side === "a" ? "A" : "B") + " rögzítve: #" + snapshot.run_id + ".");
}

function renderComparison(message) {
  const {a, b} = comparison;
  $("comparison-clear").disabled = !(a || b);
  $("comparison-output").hidden = !(a || b);
  set("comparison-status", message);
  const runLabel = run => run ? "#" + run.run_id + " · " + (run.coverage.complete ? "Teljes" : "Részfutás") : "";
  set("comparison-a", runLabel(a));
  set("comparison-b", runLabel(b));
  const rows = [];
  function row(label, av, bv, delta = "—", metaA = "", metaB = "") {
    const cell = (value, meta) => "<td>" + esc(value) + (meta ? "<small>" + esc(meta) + "</small>" : "") + "</td>";
    rows.push("<tr><th scope='row'>" + esc(label) + "</th>" + cell(av, metaA) + cell(bv, metaB) + cell(delta) + "</tr>");
  }
  const metrics = [
    ["Tervezett autók", run => run.coverage.planned],
    ["Nyugtázott parkolások", run => run.coverage.confirmed],
    ["Megkezdett, nem lezárt", run => run.coverage.started_unconfirmed],
    ["Kiküldési nyom nélkül", run => run.coverage.unobserved],
    ["Gyalogos miatti megállások", run => run.comparison.stop_entries.pedestrian_stop],
    ["Érzékelőhiba miatti megállások", run => run.comparison.stop_entries.sensor_stop],
    ["Kapcsolatkimaradás miatti megállások", run => run.comparison.stop_entries.communication_stop],
    ["Naplóeltérések", run => run.violations.length],
  ];
  for (const [label, value] of metrics) {
    const av = a ? value(a) : "—", bv = b ? value(b) : "—";
    const delta = a && b ? bv - av : null;
    row(label, av, bv, delta === null ? "—" : (delta > 0 ? "+" : "") + delta);
  }
  const cars = new Set([a,b].flatMap(run => run?.final_places.map(item => item.car_id) || []));
  for (const car of [...cars].sort()) {
    const ta = a?.comparison.timings.find(item => item.car_id === car);
    const tb = b?.comparison.timings.find(item => item.car_id === car);
    const at = ta?.duration_model_s, bt = tb?.duration_model_s;
    let deltaText = "—";
    if (ta && tb && ta.slot_id !== tb.slot_id) deltaText = "Eltérő célhely";
    else if (a && b && (a.violations.length || b.violations.length)) deltaText = "Naplóeltérés";
    else if (a && b && (!a.coverage.complete || !b.coverage.complete)) deltaText = "Részfutás";
    else if (a && b && a.coverage.planned !== b.coverage.planned) deltaText = "Eltérő autószám";
    else if (Number.isFinite(at) && Number.isFinite(bt)) {
      const delta = Math.round((bt - at) * 100) / 100;
      deltaText = (delta > 0 ? "+" : "") + comparisonTime(delta || 0);
    }
    row(car + " ideje", comparisonTime(at), comparisonTime(bt), deltaText, ta?.slot_id, tb?.slot_id);
  }
  $("comparison-metrics").innerHTML = rows.join("");
}

function downloadDiagnostics() {
  const snapshot = diagnosticSnapshot;
  if (!snapshot || snapshot.run_id !== diagnosticRun) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2) + "\n"],
    {type:"application/json"}));
  const link = document.createElement("a");
  link.href = url;
  link.download = snapshot.run_id + "-diagnosztika.json";
  document.body.append(link);
  link.click();
  link.remove();
  // Give Safari time to begin consuming the object URL.
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function clearDiagnostics(runId) {
  if (diagnosticRun === runId) return;
  const previous = diagnosticRun;
  diagnosticRun = runId;
  diagnosticSnapshot = null;
  diagnosticRequest?.abort();
  diagnosticRequest = null;
  $("diagnostic-check").removeAttribute("aria-disabled");
  $("diagnostic-result").hidden = true;
  if (previous !== null) set("diagnostic-status", "Új futás indult. A korábbi ellenőrzés már nem érvényes.");
}

async function checkDiagnostics() {
  if (!diagnosticRun || diagnosticRequest) return;
  const expectedRun = diagnosticRun;
  const controller = new AbortController();
  diagnosticRequest = controller;
  diagnosticSnapshot = null;
  $("diagnostic-check").setAttribute("aria-disabled", "true");
  $("diagnostic-result").hidden = true;
  set("diagnostic-status", "A futásnapló ellenőrzése…");
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 15000);
  try {
    const response = await fetch("/api/export?kind=diagnostics", {
      cache:"no-store", signal:controller.signal,
    });
    const data = await response.json();
    if (diagnosticRequest !== controller || diagnosticRun !== expectedRun) return;
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    if (data.run_id !== expectedRun) {
      set("diagnostic-status", "Közben új futás indult. Kérj új ellenőrzést.");
      return;
    }
    const {confirmed, coverage, final_places, observations, violations} = data;
    set("diagnostic-confirmed", confirmed.length);
    set("diagnostic-incomplete", coverage.started_unconfirmed);
    set("diagnostic-unobserved", coverage.unobserved);
    set("diagnostic-observations", observations.length);
    set("diagnostic-violations", violations.length);
    const slots = new Map(confirmed.map(row => [row.car_id, row.slot_id]));
    $("diagnostic-cars").innerHTML = final_places.map(row => {
      const slot = slots.get(row.car_id);
      return `<li><strong>${esc(row.car_id)}</strong> · ${esc(diagnosticPlaces.get(row.place) || row.place)}${slot ? ` (${esc(slot)})` : ""}</li>`;
    }).join("") || "<li>Még nincs parkolási esemény a naplóban.</li>";
    const ordered = [...observations.map(row => [row, false]), ...violations.map(row => [row, true])]
      .sort(([a],[b]) => num(b.sim_time, -1) - num(a.sim_time, -1));
    $("diagnostic-findings").innerHTML = ordered.slice(0, 6).map(([row, violation]) =>
      `<li><strong>${violation ? "Eltérés" : "Jelzés"}</strong> · ${esc(row.car_id || "Rendszer")} · ${esc(diagnosticLabels.get(row.code) || row.code)}${Number.isFinite(row.sim_time) ? ` (${fmt(row.sim_time)} modell-s)` : ""}</li>`
    ).join("") || "<li>Nincs ilyen bejegyzés a pillanatképben.</li>";
    const time = new Date(data.generated_utc).toLocaleTimeString("hu-HU");
    const summary = final_places.length === 0 && violations.length === 0
      ? "Még nincs értékelhető parkolási folyamat a naplóban."
      : coverage.confirmed + "/" + coverage.planned + " nyugtázva, " + violations.length + " naplóeltérés.";
    set("diagnostic-status", "Futás: #" + data.run_id + " · Ellenőrizve: " + time + ". " + summary);
    diagnosticSnapshot = data;
    const canPin = Boolean(data.comparison && data.coverage && final_places.length);
    $("comparison-pin-a").disabled = !canPin;
    $("comparison-pin-b").disabled = !canPin;
    $("diagnostic-result").hidden = false;
  } catch (error) {
    if (diagnosticRequest === controller && timedOut)
      set("diagnostic-status", "A naplóellenőrzés időtúllépés miatt megszakadt. Próbáld újra.");
    else if (diagnosticRequest === controller)
      set("diagnostic-status", `Nem sikerült ellenőrizni a naplót: ${error.message}`);
  } finally {
    clearTimeout(timer);
    if (diagnosticRequest === controller) {
      diagnosticRequest = null;
      $("diagnostic-check").removeAttribute("aria-disabled");
    }
  }
}

function sensorApproach(car) {
  return Boolean(car && !["waiting", "parked"].includes(car.state)
    && car.sensor?.distance_to_stop_m != null);
}

// Data-bound SVG: each unit is 0.1 m. The drawing does not add obstacles to the model.
const VEHICLE_PALETTE = {active:"#8fd3ff", idle:"#8297ad", stop:"#a1ddce"};
function vehicleGlyph(color = "active") {
  return `<path d="M-14-10h8m12 0h8M-14 10h8m12 0h8" fill="none" stroke="#111a25" stroke-width="3.7"/>
    <path class="car-body" d="M-19-6Q-18-9-13-9H11Q17-9 20-6L21-3V3L20 6Q17 9 11 9H-13Q-18 9-19 6Z" fill="${VEHICLE_PALETTE[color]}" stroke="#162d42" stroke-width="1.25"/>
    <path d="M-10-6H7L12-4v8L7 6H-10l-4-3v-6Z" fill="#263e59"/>
    <path d="M-7-5H4l2 2v6L4 5H-7l-2-2v-6Z" fill="${color === "idle" ? "#b9ccdf" : "#dfedf5"}"/>
    <path d="M7-5l-2 2v6l2 2m-14-10-2 2v6l2 2M6-9l2-2m-2 20 2 2" fill="none" stroke="#273d58" stroke-width="1.1"/>
    <path d="M16-5l2 2m-2 8 2-2m-34-8v2m0 8V3" fill="none" stroke="#eff7fc" stroke-width="1.35" stroke-linecap="round"/>`;
}
function walkingGlyph(x, y, scale = 1.16) {
  return `<g class="live05-crossing-person" transform="translate(${x} ${y}) scale(${scale})"
      fill="#e2f8f0" stroke="#172b37" stroke-width="2.65" stroke-linejoin="round" paint-order="stroke fill" aria-hidden="true">
    <circle cx="2.15" cy="-7.85" r="2.35"/>
    <path d="M.8-4.9c1.25-.35 2.15.18 2.85 1.3L5-.9l2.25.65a1 1 0 0 1-.55 1.92l-2.95-.85A1.2 1.2 0 0 1 3.04.2l-.9-1.6-.82 3.4 2.45 2.08c.26.21.44.48.56.79l1.37 3.62a1.18 1.18 0 0 1-2.2.84L2.24 6.1-.3 4.17l-1.11 2.73c-.09.22-.25.41-.44.55l-3.52 2.49a1.17 1.17 0 0 1-1.35-1.91l3.17-2.27L-2.15 2l.78-3.21-1.78 1.23-.67 2.34a.98.98 0 0 1-1.88-.54l.78-2.75c.08-.27.24-.49.47-.65L-.75-4.2c.45-.34.98-.56 1.55-.7Z"/>
  </g>`;
}
// Keep only observed positions from this run. Missing samples are not reconstructed
// from the planned route; segment lines just connect consecutive observations.
let mapTrailRun = null;
const mapTrails = new Map();
function observeMapTrails(world) {
  const run = world.run_id;
  if (run !== mapTrailRun) { mapTrailRun = run; mapTrails.clear(); }
  if (!run) return;
  for (const car of world.cars || []) {
    if (car.state === "waiting" || ![car.x, car.y].every(Number.isFinite)) continue;
    const points = mapTrails.get(car.id) || [];
    const last = points.at(-1);
    if (last && last[0] === car.x && last[1] === car.y) continue;
    points.push([car.x, car.y]);
    if (points.length > 600) points.shift();
    mapTrails.set(car.id, points);
  }
}
// Display-only projection: keep the parking row fixed while opening the space
// between the two road lanes. Model coordinates and measurements stay in metres.
function yardY(meters) {
  const y = meters * 10;
  return Number((y + 26 * Math.max(0, Math.min(1, (y - 140) / 140))).toFixed(4));
}
function traveledMapPoints(car) {
  const points = mapTrails.get(car.id);
  return points?.length > 1 ? points.map(([x, y]) => `${x*10},${yardY(y)}`).join(" ") : "";
}
// A single presentation lane runs from the open gate to the back of the queue.
const FACTORY_LANE = Object.freeze({x:80, y:269, elbow:13, bend:15, turnX:175, tailX:47, gap:29, first:5, duration:590});
const factoryElbowLength = FACTORY_LANE.elbow * Math.PI / 2;
const factoryStraightLength = FACTORY_LANE.turnX - (FACTORY_LANE.x + FACTORY_LANE.elbow);
const factoryBendLength = FACTORY_LANE.bend * Math.PI;
const factoryLanePath = `M ${FACTORY_LANE.x} ${FACTORY_LANE.y} V 263 A 13 13 0 0 1 93 250 H ${FACTORY_LANE.turnX} A 15 15 0 0 0 ${FACTORY_LANE.turnX} 220 H ${FACTORY_LANE.tailX}`;
function factoryPose(distance) {
  const {x, y, elbow, bend, turnX} = FACTORY_LANE;
  if (distance <= 6) return {x, y:y-distance, angle:90, labelX:-16, labelY:3};
  let d = distance - 6;
  if (d < factoryElbowLength) {
    const t = d / elbow;
    return {x:x+elbow*(1-Math.cos(t)), y:263-elbow*Math.sin(t), angle:90+180*t/Math.PI, labelX:-16*Math.cos(t), labelY:3+8*Math.sin(t)};
  }
  d -= factoryElbowLength;
  if (d <= factoryStraightLength) return {x:x+elbow+d, y:250, angle:180, labelX:0, labelY:11};
  d -= factoryStraightLength;
  if (d <= factoryBendLength) {
    const t = d / bend;
    return {x:turnX+bend*Math.sin(t), y:235+bend*Math.cos(t), angle:180-180*t/Math.PI, labelX:-4*Math.sin(t), labelY:11};
  }
  return {x:turnX-(d-factoryBendLength), y:220, angle:0, labelX:0, labelY:11};
}
let factoryRun = null, factoryCars = new Map(), factoryFrame = null;
const reduceFactoryMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
function factoryDistance(shift, now) {
  const t = Math.max(0, Math.min(1, (now-shift.start)/FACTORY_LANE.duration));
  return shift.from + (shift.to-shift.from)*t*t*(3-2*t);
}
function syncFactoryQueue(world, now = performance.now(), reduce = reduceFactoryMotion?.matches ?? true) {
  const run = world.run_id ?? null;
  const previous = run === factoryRun ? factoryCars : new Map();
  factoryRun = run;
  const waiting = (world.cars || []).filter(car => car.state === "waiting");
  factoryCars = new Map(waiting.map((car, index) => {
    const to = FACTORY_LANE.first + FACTORY_LANE.gap * index;
    const old = previous.get(car.id);
    // Only a received state change moves the queue. Raw telemetry is never edited.
    const shift = !old || reduce ? {from:to, to, start:now}
      : to === old.to ? old
      : {from:factoryDistance(old, now), to, start:now};
    return [car.id, shift];
  }));
  return factoryCars;
}
const factoryRound = value => Number(value.toFixed(3));
const factoryTransform = pose => `translate(${factoryRound(pose.x)} ${factoryRound(pose.y)})`;
const factoryBodyTransform = pose => `rotate(${factoryRound(pose.angle)}) scale(.41)`;
function scheduleFactoryMotion(now = performance.now()) {
  if (factoryFrame !== null || !reduceFactoryMotion || reduceFactoryMotion.matches ||
      ![...factoryCars.values()].some(shift => shift.from !== shift.to && now < shift.start + FACTORY_LANE.duration)) return;
  factoryFrame = requestAnimationFrame(frameTime => {
    factoryFrame = null;
    const still = reduceFactoryMotion.matches;
    $("yard").querySelectorAll(".live05-queued").forEach(group => {
      const shift = factoryCars.get(group.dataset.car);
      if (!shift) return;
      const distance = still ? shift.to : factoryDistance(shift, frameTime);
      const pose = factoryPose(distance);
      group.setAttribute("transform", factoryTransform(pose));
      group.setAttribute("data-queue-distance", factoryRound(distance));
      group.querySelector("[data-queue-body]").setAttribute("transform", factoryBodyTransform(pose));
      const label = group.querySelector(".map-car-label");
      label.setAttribute("x", factoryRound(pose.labelX));
      label.setAttribute("y", factoryRound(pose.labelY));
    });
    scheduleFactoryMotion(frameTime);
  });
}
function renderMap(world, centralSlots) {
  const cars = world.cars || [], slots = world.map?.slots || [], crossing = Boolean(world.crossing?.active);
  const crossingX = num(world.crossing?.x, 30) * 10, crossingY = yardY(num(world.crossing?.y, 28));
  const halfLength = num(world.crossing?.half_length_m, 2.1) * 10;
  const halfWidth = num(world.crossing?.half_width_m, 3.1) * 10;
  const stopX = num(world.crossing?.stop_x, 25) * 10;
  const central = new Map(centralSlots.map(slot => [slot.id, slot]));
  const selected = cars.find(car => car.id === selectedCar);
  const slotMarkup = slots.map(slot => {
    const status = central.get(slot.id)?.state || slot.state;
    const paint = {free:["#2c4054","#7690a8","#d2e0ec"],reserved:["#1a3e59","#92cdf5","#c6eaff"],occupied:["#203442","#71918e","#c2dad8"]}[status]
      || ["#2b3a4b","#687e92","#c8d7e4"];
    const x = num(slot.x) * 10, y = yardY(num(slot.y));
    const top = y - PARKING_HALF_LENGTH, bottom = y + PARKING_HALF_LENGTH;
    const statusText = {free:"Szabad", reserved:"Lefoglalt", occupied:"Foglalt"}[status] || "Ismeretlen állapot";
    return `<g data-slot="${esc(slot.id)}" data-slot-state="${esc(status)}">
      <title>${esc(slot.id)} · ${statusText}</title>
      <rect data-parking-footprint x="${x-PARKING_HALF_WIDTH}" y="${top}" width="${2*PARKING_HALF_WIDTH}" height="${2*PARKING_HALF_LENGTH}" rx="2" fill="${paint[0]}" stroke="${paint[1]}" stroke-width="1.15"${status === "reserved" ? ' stroke-dasharray="4 2"' : ""}/>
      <path d="M${x-PARKING_HALF_WIDTH+5} ${bottom-4}H${x+PARKING_HALF_WIDTH-5}" fill="none" stroke="${paint[1]}" opacity=".63"/>
      <text class="map-slot-label" x="${x}" y="${top-7}" text-anchor="middle" font-size="10" fill="${paint[2]}" font-weight="650">${esc(slot.id)}</text>
    </g>`;
  }).join("");
  // The overlay represents the entire assigned plan, not traveled distance.
  const plan = selected && selected.state !== "parked" && selected.slot_id &&
    Array.isArray(selected.route) && selected.route.length > 1 &&
    selected.route.every(point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))
    ? selected.route : null;
  let route = "";
  observeMapTrails(world);
  const traveled = plan ? traveledMapPoints(selected) : "";
  if ($("map-travel-key")) $("map-travel-key").hidden = !traveled;
  if (plan) {
    const points = plan.map(([x, y]) => `${x*10},${yardY(y)}`).join(" ");
    const [goalX, goalY] = plan.at(-1), [startX, startY] = plan[0];
    const x = goalX * 10, y = yardY(goalY), sx = startX * 10, sy = yardY(startY);
    route = `<g data-route-car="${esc(selected.id)}" data-route-slot="${esc(selected.slot_id)}" aria-hidden="true">
      <polyline class="route-casing" points="${points}"/>
      <polyline class="route-path" points="${points}"/>
      ${traveled ? `<polyline class="live05-travelled" points="${traveled}" fill="none" stroke="#91ddcb" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>` : ""}
      <circle class="route-start" cx="${sx}" cy="${sy}" r="8"/><text class="route-start-letter" x="${sx}" y="${sy}">A</text>
      <circle class="route-goal" cx="${x}" cy="${y}" r="9"/><text class="route-goal-letter" x="${x}" y="${y}">B</text>
    </g>`;
  }
  if ($("map-route-key")) {
    $("map-route-key").hidden = !plan;
    $("map-route-label").hidden = !plan;
    if (plan) set("map-route-label", `${selected.id} → ${selected.slot_id}`);
  }
  const queueNow = performance.now(), queue = syncFactoryQueue(world, queueNow);
  const vehicles = cars.map(car => {
    if (car.state === "waiting") {
      const shift = queue.get(car.id), distance = factoryDistance(shift, queueNow), pose = factoryPose(distance);
      const chosen = car.id === selectedCar;
      return `<g class="car-hit live05-queued" data-car="${esc(car.id)}" data-x-m="${num(car.x)}" data-y-m="${num(car.y)}" data-queue-target="${shift.to}" data-queue-distance="${factoryRound(distance)}" transform="${factoryTransform(pose)}" tabindex="0" role="button" aria-label="${esc(car.id)} – ${esc(labels[car.state] || car.state)}">
        <title>${esc(car.id)} · Várakozik a csarnokban</title>
        <rect x="-10" y="-10" width="20" height="20" fill="transparent"/>
        <g data-queue-body transform="${factoryBodyTransform(pose)}">
          ${chosen ? '<rect x="-23" y="-13" width="46" height="26" rx="6" fill="none" stroke="#a9e3f7" stroke-width="1.8"/>' : ""}
          ${vehicleGlyph(chosen ? "active" : "idle")}
        </g>
        <text class="map-car-label" x="${factoryRound(pose.labelX)}" y="${factoryRound(pose.labelY)}" text-anchor="middle" fill="${chosen ? "#eff8ff" : "#c5d5e0"}" font-size="7.5" font-weight="650">${esc(car.id)}</text>
      </g>`;
    }
    const x = num(car.x)*10, y = yardY(num(car.y)), chosen = car.id === selectedCar;
    const stopped = car.state?.endsWith("stop");
    const color = stopped ? "stop" : chosen || !["parked","waiting"].includes(car.state) ? "active" : "idle";
    const range = Math.max(0, num(car.sensor?.range_m));
    const radius = range * 10, side = radius * Math.sin(Math.PI/10), forward = radius * Math.cos(Math.PI/10);
    // This is a range illustration, not a camera or a geometric detection algorithm.
    const cone = chosen && sensorApproach(car) && car.sensor?.valid && range > 0
      ? `<g data-sensor-overlay="true" data-range-m="${range}" transform="translate(${x} ${y}) rotate(${num(car.heading)})">
          <path d="M 0 0 L ${forward} ${-side} A ${radius} ${radius} 0 0 1 ${forward} ${side} Z" fill="${car.sensor.pedestrian ? "#a3e6d6" : "#98bcda"}" opacity=".13"/>
          <path d="M ${forward} ${-side} A ${radius} ${radius} 0 0 1 ${forward} ${side}" fill="none" stroke="${car.sensor.pedestrian ? "#b5eddd" : "#91b3cd"}" stroke-width="1" stroke-dasharray="3 3"/>
        </g>` : "";
    const labelY = y + 30;
    const hitY = y - 13;
    return `${cone}<g class="car-hit" data-car="${esc(car.id)}" data-x-m="${num(car.x)}" data-y-m="${num(car.y)}" tabindex="0" role="button" aria-label="${esc(car.id)} – ${esc(labels[car.state] || car.state)}">
      <title>${esc(car.id)} · ${esc(labels[car.state] || car.state)}</title>
      <rect x="${x-23}" y="${hitY}" width="46" height="48" fill="transparent"/>
      <g transform="translate(${x} ${y}) rotate(${num(car.heading)})">
        ${chosen ? '<path d="M-26-10v-6h8m36 0h8v6m0 20v6h-8m-36 0h-8v-6" fill="none" stroke="#a9e3f7" stroke-width="1.4" stroke-linecap="round"/>' : ""}
        ${vehicleGlyph(color)}
      </g>
      <rect class="car-tag" x="${x-25}" y="${labelY-13}" width="50" height="17" rx="2" fill="${chosen ? "#18364b" : "#243446"}" stroke="${chosen ? "#82b5d7" : "#647c92"}" stroke-width=".7"/>
      <text class="map-car-label" x="${x}" y="${labelY}" text-anchor="middle" fill="${chosen ? "#eff8ff" : "#d3dfe9"}" font-size="10" font-weight="650">${esc(car.id)}</text>
    </g>`;
  }).join("");
  const parkedVehicles = (world.parked_cars || []).filter(car => Number.isFinite(car.x) && Number.isFinite(car.y)).map(car => {
    const x = car.x * 10, y = yardY(car.y);
    return `<g class="preparked-car" data-preparked="${esc(car.id || car.car_id)}" data-x-m="${car.x}" data-y-m="${car.y}" role="img" aria-label="${esc(car.id || car.car_id)} · már itt parkoló autó · ${esc(car.slot_id)}">
      <title>${esc(car.id || car.car_id)} · ${esc(car.slot_id)} · már itt parkoló autó</title>
      <g transform="translate(${x} ${y}) rotate(${num(car.heading, -90)})">${vehicleGlyph("idle")}</g>
      <rect x="${x-19}" y="${y+36}" width="38" height="13" rx="2" fill="#213540" stroke="#708995" stroke-width=".65"/>
      <text x="${x}" y="${y+45}" text-anchor="middle" font-size="7.3" font-weight="650" fill="#d0dce5">Kézi</text>
    </g>`;
  }).join("");
  const gateY = yardY(28), walkwayY = 366;
  const road = `M 77 ${gateY} H 560 V 140 H 112`;
  const facility = `<g class="live05-hall" aria-hidden="true">
      <path d="M66 266V290Q66 301 75 ${gateY}H85Q94 301 94 290V266Z" fill="#415565" stroke="#829bad" stroke-width="1"/>
      <path d="M69 272v19m22-19v19" stroke="#94aabb" stroke-width=".8" opacity=".8"/>
      <path d="M80 278v16l-4-4m4 4 4-4" fill="none" stroke="#b5dacf" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>
      <rect data-yard-hall x="28" y="177" width="180" height="92" rx="11" fill="#334b5e"/>
      <path d="M66 269H39a11 11 0 0 1-11-11V188a11 11 0 0 1 11-11H197a11 11 0 0 1 11 11V258a11 11 0 0 1-11 11H94" fill="none" stroke="#849bad" stroke-width="1"/>
      <path d="M42 198H194" stroke="#5d7588" stroke-width=".85"/>
      <text class="map-landmark" x="118" y="193" text-anchor="middle" fill="#e2edf6">Gyártócsarnok</text>
      <text class="map-queue-title" x="118" y="208" text-anchor="middle" fill="#bfd0dc">Indulási sor</text>
      <path d="${factoryLanePath}" fill="none" stroke="#61798c" stroke-width="20" stroke-linecap="butt"/>
      <path data-yard-queue d="${factoryLanePath}" fill="none" stroke="#263848" stroke-width="18" stroke-linecap="butt"/>
      <path d="M66 268v8m28-8v8" stroke="#b0c5d3" stroke-width="1.25" fill="none"/>
      <circle data-yard-gate cx="80" cy="${gateY}" r="3" fill="#b5eddd"/>
      <text class="map-landmark-secondary" x="103" y="286" fill="#c6eee2">Kijárat</text>
    </g>`;
  const walk = `M 207 231 H ${crossingX-17} Q ${crossingX} 231 ${crossingX} 249 V ${crossingY-halfWidth}`;
  // The footpath on the south side leads through the crossing to the factory staff doors.
  const walkLower = `M 42 ${walkwayY} H 602`;
  const walkSouth = `M ${crossingX} ${crossingY+halfWidth} V ${walkwayY}`;
  updateMarkup("yard", `<title id="yard-title">Gyári udvar · ${num(world.metrics?.completed)} leparkolt autó</title>
    <desc id="yard-desc">A parkolók felül, a gyártócsarnok és az indulási sor balra. A csarnok egy belső útvonalán a várakozó autók a kapu felé előregurulnak az indulási sorrend szerint. Ez szemléltetés; a mért mozgás a gyári kijáratnál kezdődik. A zebra ${crossing ? "foglalt" : "szabad"}; az alsó járdát a csarnok külön gyalogosbejáratával köti össze. A kiválasztott autó ${esc(selectedCar)}.${plan ? ` A tervezett út a(z) ${esc(selected.slot_id)} parkolóhelyig vezet.` : ""}${traveled ? " A mentaszínű vonal a műszerfal által fogadott járműpozíciókat köti össze." : ""}</desc>
    <rect class="live05-field" width="640" height="414" fill="#1a222d"/>
    <rect x="14" y="14" width="616" height="390" rx="6" fill="#233142" stroke="#556b81" stroke-width="1"/>
    <g class="live05-model-layer" transform="translate(0 14)">
    <rect x="106" y="29" width="422" height="77" rx="3" fill="#253647" stroke="#354b61"/>
    <text class="map-landmark-secondary" x="108" y="25" fill="#cbdae7">Parkolósor</text>
    <path d="${road}" fill="none" stroke="#5a7083" stroke-width="59" stroke-linejoin="round" stroke-linecap="round"/>
    <path d="${road}" fill="none" stroke="#354657" stroke-width="56" stroke-linejoin="round" stroke-linecap="round"/>
    ${facility}
    <path data-yard-footway="north" d="${walk}" stroke="#829496" stroke-width="9" stroke-linejoin="round" fill="none"/>
    <path data-yard-footway="south" d="${walkSouth}" stroke="#829496" stroke-width="9" fill="none"/>
    <path d="${walkLower}" stroke="#829496" stroke-width="11" stroke-linecap="round" fill="none"/>
    <path d="${walk} ${walkSouth} ${walkLower}" stroke="#445a61" stroke-width="7" stroke-linejoin="round" stroke-linecap="round" fill="none"/>
    <path d="M205 226h4v10h-4" fill="none" stroke="#b4d0d1" stroke-width="1.1"/>
    <text x="221" y="220" class="map-landmark-secondary" fill="#c4d2d7">Gyalogosbejárat</text>
    <text x="447" y="386" class="map-landmark-secondary" fill="#c4d2d7">Járda</text>
    ${slotMarkup}
    <rect x="${crossingX-halfLength}" y="${crossingY-halfWidth}" width="${2*halfLength}" height="${2*halfWidth}" rx="2" fill="${crossing ? "#334d59" : "#2b3e50"}" stroke="#728b9c" stroke-width=".7"/>
    ${Array.from({length:7},(_,i)=>`<path d="M ${crossingX-halfLength+6} ${crossingY-halfWidth+(i+.5)*2*halfWidth/7} H ${crossingX+halfLength-6}" fill="none" stroke="#dbe4e9" stroke-width="2.4" stroke-linecap="round" opacity=".73"/>`).join("")}
    <path d="M ${stopX} ${crossingY-halfWidth+5} V ${crossingY+halfWidth-5}" stroke="#edf4fa" stroke-width="2"/>
    <path d="M ${stopX-3} ${crossingY-halfWidth+5} V ${crossingY+halfWidth-5}" stroke="#a3b8c5" opacity=".65" stroke-width=".8"/>
    <text x="${crossingX+halfLength+7}" y="${crossingY-halfWidth-7}" class="map-landmark-secondary" fill="${crossing ? "#b5eddd" : "#c7dae7"}">Zebra${crossing ? " · foglalt" : ""}</text>
    ${route}${parkedVehicles}${vehicles}
    ${crossing ? walkingGlyph(crossingX, crossingY - 5) : ""}</g>`);
  scheduleFactoryMotion(queueNow);

}

function renderInspector(car) {
  if (!car) {
    for (const id of ["car-state","car-speed","car-slot","car-distance","car-stop-distance","car-reservation","inspector-car-name"]) {
      if ($(id)) set(id, "—");
    }
    set("car-reason", "A feliratkozó az első járműmintára vár.");
    set("sensor-result", "Még nincs járműminta");
    set("sensor-detail", "A fogadott érzékelési adat itt jelenik meg.");
    $("sensor").innerHTML = "";
    $("sensor").dataset.tone = "inactive";
    $("car-state").className = "state-badge";
    if ($("sensor-state-tag")) set("sensor-state-tag", "Még nincs minta");
    document.querySelectorAll("#car-steps [data-step]").forEach(step => { step.dataset.state = "upcoming"; step.removeAttribute("aria-current"); });
    return;
  }
  if ($("inspector-car-name")) set("inspector-car-name", car.id);
  set("car-state", labels[car.state] || car.state); $("car-state").className = `state-badge ${stateClass(car.state)}`;
  set("car-speed", `${fmt(car.speed)} m/s`); set("car-reason", car.reason);
  set("car-slot", car.slot_id || "Még nincs kiosztva"); set("car-distance", `${fmt(car.distance_m)} m`);
  set("car-stop-distance", car.sensor?.distance_to_stop_m == null ? "Másik útszakasz" : `${fmt(car.sensor.distance_to_stop_m)} m`);
  set("car-reservation", car.reservation_id || "—");
  const phase = lifecycleStep(car);
  document.querySelectorAll("#car-steps [data-step]").forEach((step,index) => {
    step.dataset.state = index < phase ? "complete" : index === phase ? "current" : "upcoming";
    if (index === phase) step.setAttribute("aria-current", "step"); else step.removeAttribute("aria-current");
  });
  const sensor = car.sensor || {}, failed = sensor.valid !== true, approach = sensorApproach(car), seen = Boolean(sensor.pedestrian);
  const tone = failed ? "danger" : !approach ? "inactive" : seen ? "warning" : "clear";
  $("sensor").dataset.tone = tone;
  if ($("sensor-state-tag")) { set("sensor-state-tag", failed ? "Hibás minta" : approach ? "Aktív megközelítés" : "Nem aktív útszakasz"); $("sensor-state-tag").dataset.tone = tone; }
  const color = failed ? "#bd6e67" : !approach ? "#777970" : seen ? "#bf8b43" : "#006553";
  const field = !failed && approach ? `<path d="M 150 132 L 80 28 A 125 125 0 0 1 220 28 Z" fill="${color}" opacity=".1"/>
    <path d="M 80 28 A 125 125 0 0 1 220 28 M 100 58 A 90 90 0 0 1 200 58 M 122 88 A 50 50 0 0 1 178 88" fill="none" stroke="${color}" opacity=".6" stroke-width="1" stroke-dasharray="3 4"/>
    <path d="M 150 132 L 80 28 M 150 132 L 220 28" stroke="${color}" opacity=".35" stroke-width="1"/>` : "";
  $("sensor").innerHTML = `${field}
    <g transform="translate(150 121) rotate(-90)">${vehicleGlyph(failed ? "stop" : "active")}</g>
    ${seen && !failed && approach ? `<g transform="translate(150 47)"><circle r="15" fill="#fff4df" stroke="#c9944f"/><circle cy="-5" r="3" fill="#a47133"/><path d="M 0 -1 v 8 m 0 -5 l -5 4 m 5 -4 l 5 4 M 0 7 l -4 5 m 4 -5 l 4 5" stroke="#a47133" stroke-width="2" fill="none" stroke-linecap="round"/></g>` : ""}
    ${failed ? `<path d="M 141 42 l 18 18 m 0 -18 l -18 18" stroke="#bd6e67" stroke-width="2"/>` : ""}
    <text x="282" y="23" text-anchor="end" font-family="Consolas,monospace" font-size="10" fill="#4c5349">${fmt(sensor.range_m,0)} m</text>
    <text x="16" y="145" font-size="8" fill="#555a4f">HATÓTÁV SZEMLÉLTETÉSE</text>`;
  set("sensor-result", failed ? "Érvénytelen érzékelőminta" : !approach ? "Zebraérzékelés ezen a szakaszon nincs" : seen ? (sensor.braking ? "Gyalogos észlelve · fékezés vagy megállás" : "Gyalogos észlelve") : "Nincs észlelt gyalogos");
  set("sensor-detail", `Virtuális zebraérzékelő · ${fmt(sensor.range_m,0)} m · ${fmt(1 / num(state.config?.dt, 0.1),0)} Hz modellidőben`);
}

function renderMessages(runChanged = false) {
  if ($("messages").contains(document.activeElement)) {
    if (!runChanged) return;
    $("message-filter").focus({preventScroll:true});
  }
  const items = messageHistory.filter(r => messageFilter === "all" || r.relative_topic.startsWith(messageFilter)).slice(-20).reverse();
  displayedMessages = new Map(items.map(r => [r.payload.message_id, r]));
  $("messages").innerHTML = items.map(r => `<tr data-message="${esc(r.payload.message_id)}"><td>${fmt(r.payload.sim_time)}</td><td><button aria-label="${esc(r.relative_topic)} csomag megnyitása">${esc(r.relative_topic)}</button></td><td>${num(r.qos)}</td><td>${fmt(r.latency_ms,2)}</td></tr>`).join("") || '<tr><td colspan="4">Még nincs ilyen fogadott üzenet az ablakban.</td></tr>';
}

async function poll() {
  try {
    const response = await fetch("/api/state", {cache:"no-store",signal:AbortSignal.timeout(5000)});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const next = await response.json();
    if (!next.run_id) throw new Error("Az alkalmazás még indul.");
    state = next;
    stateReceivedAt = performance.now();
    transportError = next.error ? `A futás leállt: ${next.error}`
      : next.ready === false || next.mqtt?.fresh === false || num(next.mqtt?.world_age_s, num(next.mqtt?.last_message_age_s)) > 2
        ? "A HTTP elérhető, de az MQTT-adatút nem ad friss állapotot." : "";
    settleControls(next);
    settleParkingSetup(next);
    render();
  } catch (error) {
    transportError = `A műszerfal nem kap friss állapotot: ${error.message}`;
  } finally {
    document.body.classList.toggle("data-stale", Boolean(transportError));
    const error = transportError || controlError || (state?.reset_error && `Az új futás indítása sikertelen: ${state.reset_error}`);
    if (error) showError(error); else $("error").hidden = true;
    if (transportError) markStale();
    if (state) settleParkingSetup(state);
    renderParkingSetup();
    syncPendingControls();
    setTimeout(poll, 300);
  }
}
function markStale() {
  $("status-dot").className = "dot warning";
  set("run-status", state?.resetting ? "Új futás indul" : "Nincs friss adat");
  const hasWorld = Boolean(state?.world?.map);
  const age = state?.mqtt?.world_age_s;
  const displayedAge = Number.isFinite(age) ? age + Math.max(0, performance.now() - stateReceivedAt) / 1000 : null;
  set("map-status", hasWorld ? `Utolsó ismert állapot${displayedAge == null ? "" : ` · ${fmt(displayedAge)} s régi`}` : "Első mintára vár");
  if ($("sensor-state-tag")) set("sensor-state-tag", hasWorld ? "Korábbi észlelés" : "Még nincs minta");
}
const topbar = document.querySelector(".topbar");
function updateHeaderOffset() {
  if (topbar) document.documentElement.style.setProperty("--header-scroll-offset", `${topbar.getBoundingClientRect().height + 12}px`);
}
function updateNavigation() {
  const links = [...document.querySelectorAll('.topbar nav a[href^="#"]')];
  const guide = (topbar?.getBoundingClientRect().height || 0) + 80;
  let current = links[0];
  for (const link of links) {
    const target = document.querySelector(link.getAttribute("href"));
    if (target && target.getBoundingClientRect().top <= guide) current = link;
  }
  // The final section cannot always align under the header at the end of the page.
  if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) current = links.at(-1);
  links.forEach(link => {
    link.classList.toggle("is-active", link === current);
    if (link === current) link.setAttribute("aria-current", "location"); else link.removeAttribute("aria-current");
  });
}
window.addEventListener("scroll", updateNavigation, {passive:true});
window.addEventListener("resize", updateNavigation);
window.addEventListener("hashchange", updateNavigation);
updateNavigation();
if (new URLSearchParams(location.search).has("embed")) document.body.classList.add("embed");
updateHeaderOffset();
if (topbar) new ResizeObserver(updateHeaderOffset).observe(topbar);
poll();
