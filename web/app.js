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
  set("map-status", state.paused ? "Szünet · utolsó fogadott minta" : complete ? "Befejezve · MQTT-állapot" : `${fmt(state.speed / dt, 0)} névleges minta/s · ${state.speed}×`);
  if ($("map-receipt-label")) set("map-receipt-label", state.paused ? "MQTT-n fogadott minta · a futás szünetel" : "MQTT-n fogadott világállapot");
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
  renderInspector(cars.find(c => c.id === selectedCar));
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
function vehicleGlyph(color = "teal", prefix = "map") {
  return `<rect x="-16" y="-11" width="8" height="3" rx="1" fill="#273d4a"/>
    <rect x="9" y="-11" width="8" height="3" rx="1" fill="#273d4a"/>
    <rect x="-16" y="8" width="8" height="3" rx="1" fill="#273d4a"/>
    <rect x="9" y="8" width="8" height="3" rx="1" fill="#273d4a"/>
    <rect class="car-body" x="-21" y="-9" width="42" height="18" rx="5.5" fill="url(#${prefix}-car-${color})" stroke="#fff" stroke-width="1.2"/>
    <path d="M -17 -6 Q -19 0 -17 6 M 16 -6 Q 19 0 16 6" fill="none" stroke="#fff" opacity=".3" stroke-width=".8"/>
    <path d="M -8 -6 H 8 L 12 0 L 8 6 H -8 L -11 0 Z" fill="url(#${prefix}-car-glass)" stroke="#ffffff70" stroke-width=".5"/>
    <path d="M 7 -5 L 9 0 L 7 5 M -6 -5 L -8 0 L -6 5" fill="none" stroke="#294b5b" stroke-width="1.2"/>
    <path d="M -3 -5 V 5" stroke="#e9f6f6" opacity=".55" stroke-width=".7"/>
    <path d="M 18 -6 V -3 M 18 3 V 6" stroke="#fff2ce" stroke-width="2" stroke-linecap="round"/>
    <path d="M -19 -6 V -4 M -19 4 V 6" stroke="#e98577" stroke-width="1.5" stroke-linecap="round"/>`;
}
function carGradients(prefix = "map") {
  return `<linearGradient id="${prefix}-car-teal" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#468c99"/><stop offset=".5" stop-color="#126373"/><stop offset="1" stop-color="#24576c"/></linearGradient>
    <linearGradient id="${prefix}-car-amber" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#d9ad64"/><stop offset=".5" stop-color="#b67d30"/><stop offset="1" stop-color="#946432"/></linearGradient>
    <linearGradient id="${prefix}-car-navy" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#718799"/><stop offset=".5" stop-color="#405a70"/><stop offset="1" stop-color="#304958"/></linearGradient>
    <linearGradient id="${prefix}-car-glass" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#e2f3f6"/><stop offset="1" stop-color="#8eb3c5"/></linearGradient>`;
}
function renderMap(world, centralSlots) {
  const cars = world.cars || [], slots = world.map?.slots || [], crossing = Boolean(world.crossing?.active);
  const crossingX = num(world.crossing?.x, 30) * 10, crossingY = num(world.crossing?.y, 28) * 10;
  const halfLength = num(world.crossing?.half_length_m, 2.1) * 10;
  const halfWidth = num(world.crossing?.half_width_m, 3.1) * 10;
  const stopX = num(world.crossing?.stop_x, 25) * 10;
  const central = new Map(centralSlots.map(slot => [slot.id, slot]));
  const selected = cars.find(car => car.id === selectedCar);
  const slotMarkup = slots.map(slot => {
    const status = central.get(slot.id)?.state || slot.state;
    const paint = {free:["#f7fcf9","#8fae9f","#397763"],reserved:["#e8efff","#5d86c8","#3d6caf"],occupied:["#e0e8ee","#8098a9","#526d80"]}[status]
      || ["#eef2f4","#b2c0c9","#8496a0"];
    const x = num(slot.x) * 10, y = num(slot.y) * 10;
    const top = y - PARKING_HALF_LENGTH, bottom = y + PARKING_HALF_LENGTH;
    return `<g data-slot="${esc(slot.id)}" data-slot-state="${esc(status)}">
      <path d="M ${x-17} ${bottom} V 139 H ${x+17} V ${bottom}" fill="#dfe6e9"/>
      <rect data-parking-footprint x="${x-PARKING_HALF_WIDTH}" y="${top}" width="${2*PARKING_HALF_WIDTH}" height="${2*PARKING_HALF_LENGTH}" fill="${paint[0]}" stroke="${paint[1]}" stroke-width="1.5"/>
      <path d="M ${x-16} ${bottom-4} H ${x+16}" stroke="${paint[2]}" stroke-width="2.5"/>
      <text class="map-slot-label" x="${x}" y="${top-9}" text-anchor="middle" font-size="10" fill="#496174" font-weight="650">${esc(slot.id)}</text>
    </g>`;
  }).join("");
  const routePoints = selected?.route?.map(point => `${num(point[0])*10},${num(point[1])*10}`).join(" ");
  const route = routePoints ? `<polyline points="${routePoints}" fill="none" stroke="#fff" stroke-width="4.5" stroke-linejoin="round" opacity=".85"/>
    <polyline points="${routePoints}" fill="none" stroke="#36899d" stroke-width="2" stroke-dasharray="5 4" stroke-linejoin="round"/>` : "";
  const vehicles = cars.map(car => {
    const x = num(car.x)*10, y = num(car.y)*10, chosen = car.id === selectedCar;
    const stopped = car.state?.endsWith("stop");
    const color = stopped ? "amber" : car.state === "parked" || car.state === "waiting" ? "navy" : "teal";
    const range = Math.max(0, num(car.sensor?.range_m));
    const radius = range * 10, side = radius * Math.sin(Math.PI/10), forward = radius * Math.cos(Math.PI/10);
    // This is a range illustration, not a camera or a geometric detection algorithm.
    const cone = chosen && sensorApproach(car) && car.sensor?.valid && range > 0
      ? `<g data-sensor-overlay="true" data-range-m="${range}" transform="translate(${x} ${y}) rotate(${num(car.heading)})">
          <path d="M 0 0 L ${forward} ${-side} A ${radius} ${radius} 0 0 1 ${forward} ${side} Z" fill="${car.sensor.pedestrian ? "#d8a264" : "#399795"}" opacity=".13"/>
          <path d="M ${forward} ${-side} A ${radius} ${radius} 0 0 1 ${forward} ${side}" fill="none" stroke="${car.sensor.pedestrian ? "#bc894a" : "#5eaaa5"}" stroke-width="1" stroke-dasharray="3 3"/>
        </g>` : "";
    const labelY = y + (car.state === "waiting" ? -20 : 30);
    return `${cone}<g class="car-hit" data-car="${esc(car.id)}" data-x-m="${num(car.x)}" data-y-m="${num(car.y)}" tabindex="0" role="button" aria-label="${esc(car.id)} – ${esc(labels[car.state] || car.state)}">
      <title>${esc(car.id)} · ${esc(labels[car.state] || car.state)}</title>
      ${chosen ? `<circle cx="${x}" cy="${y}" r="27" fill="#ffffff60" stroke="#4c9e9d" stroke-width="1.2" stroke-dasharray="3 3"/>` : ""}
      <g transform="translate(${x} ${y}) rotate(${num(car.heading)})" filter="url(#vehicle-shadow)">${vehicleGlyph(color)}</g>
      <rect x="${x-25}" y="${labelY-13}" width="50" height="17" rx="4" fill="${chosen ? "#164b5e" : "#f8fbfd"}" stroke="${chosen ? "#164b5e" : "#d5e1e7"}" stroke-width=".6"/>
      <text class="map-car-label" x="${x}" y="${labelY}" text-anchor="middle" fill="${chosen ? "#ffffff" : "#334f62"}" font-size="10" font-weight="650">${esc(car.id)}</text>
    </g>`;
  }).join("");
  const parkedVehicles = (world.parked_cars || []).filter(car => Number.isFinite(car.x) && Number.isFinite(car.y)).map(car => {
    const x = car.x * 10, y = car.y * 10;
    return `<g class="preparked-car" data-preparked="${esc(car.id || car.car_id)}" data-x-m="${car.x}" data-y-m="${car.y}" role="img" aria-label="${esc(car.id || car.car_id)} · már itt parkoló autó · ${esc(car.slot_id)}">
      <title>${esc(car.id || car.car_id)} · ${esc(car.slot_id)} · már itt parkoló autó</title>
      <g transform="translate(${x} ${y}) rotate(${num(car.heading, -90)})" filter="url(#vehicle-shadow)">${vehicleGlyph("navy")}</g>
      <rect x="${x-19}" y="${y+36}" width="38" height="13" rx="4" fill="#e7eef2" stroke="#b5c8d2" stroke-width=".6"/>
      <text x="${x}" y="${y+45}" text-anchor="middle" font-size="7.3" font-weight="650" fill="#526b7a">Helyben</text>
    </g>`;
  }).join("");
  updateMarkup("yard", `<title id="yard-title">Gyári udvar · ${num(world.metrics?.completed)} leparkolt autó</title>
    <desc id="yard-desc">A parkolók felül, a gyártósori kijárat bal alul. A zebra ${crossing ? "foglalt" : "szabad"}. A kiválasztott autó ${esc(selectedCar)}.</desc>
    <defs>${carGradients()}
      <pattern id="grid" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r=".6" fill="#cbd7dc"/></pattern>
      <linearGradient id="yard-ground" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#f2f6f6"/><stop offset="1" stop-color="#e9f0f1"/></linearGradient>
      <filter id="vehicle-shadow" x="-50%" y="-50%" width="200%" height="200%"><feDropShadow dx="0" dy="1.5" stdDeviation="1.1" flood-color="#253f50" flood-opacity=".24"/></filter>
    </defs>
    <rect width="640" height="380" fill="url(#yard-ground)"/><rect width="640" height="380" fill="url(#grid)"/>
    <rect x="109" y="15" width="414" height="93" rx="9" fill="#ffffff80" stroke="#d8e2e6" stroke-width=".8"/>
    <text x="120" y="10" font-size="8" letter-spacing="1.5" fill="#6d8391">PARKOLÓZÓNA</text>
    <path d="M 80 280 H 560 V 140 H 140" fill="none" stroke="#c5d0d7" stroke-width="64" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M 80 280 H 560 V 140 H 140" fill="none" stroke="#f8fafb" stroke-width="61" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M 80 280 H 560 V 140 H 140" fill="none" stroke="#dce4e9" stroke-width="55" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M 90 280 H 560 V 140 H 140" fill="none" stroke="#aebfc9" stroke-width="1.1" stroke-dasharray="7 6"/>
    <path d="M 193 280 h 14 l -5 -4 m 5 4 l -5 4 M 472 280 h 14 l -5 -4 m 5 4 l -5 4 M 560 212 v -14 l -4 5 m 4 -5 l 4 5 M 335 140 h -14 l 5 -4 m -5 4 l 5 4" fill="none" stroke="#8aa4b4" stroke-width="1.4"/>
    ${slotMarkup}
    <rect x="25" y="181" width="113" height="66" rx="7" fill="#dfe9ed" stroke="#bfced6"/>
    <rect x="30" y="186" width="103" height="56" rx="4" fill="none" stroke="#ffffff85"/>
    <path d="M 39 200 H 61 V 210 H 82 V 200 H 107 V 210 H 123" fill="none" stroke="#9db6c4" stroke-width="2"/>
    <text x="81" y="230" text-anchor="middle" font-size="10" fill="#4e6b7c" font-weight="650">GYÁRTÓSOR</text>
    <text x="38" y="369" font-size="8" fill="#738b9a" letter-spacing="1.2">INDULÁSI SOR</text>
    <text x="340" y="193" text-anchor="middle" font-size="10" fill="#7e96a3" letter-spacing="2">GYÁRI UDVAR</text>
    <text x="340" y="208" text-anchor="middle" font-size="8" fill="#879da9">rögzített útvonal · helyi érzékelés</text>
    <rect x="${crossingX-halfLength}" y="${crossingY-halfWidth}" width="${2*halfLength}" height="${2*halfWidth}" rx="2" fill="${crossing ? "#f4dcb5" : "#becdd6"}" stroke="${crossing ? "#be8b4e" : "#a6bac6"}"/>
    ${Array.from({length:7},(_,i)=>`<rect x="${crossingX-halfLength+3}" y="${crossingY-halfWidth+(i+0.5)*2*halfWidth/7}" width="${2*halfLength-6}" height="4" fill="#fff"/>`).join("")}
    <path d="M ${stopX} ${crossingY-halfWidth+5} V ${crossingY+halfWidth-5}" stroke="${crossing ? "#bb7a36" : "#8ca5b5"}" stroke-width="3"/>
    <text x="${stopX-4}" y="${crossingY-halfWidth-3}" text-anchor="end" fill="#6c8290" font-size="7" font-weight="650">STOP</text>
    <text x="${crossingX}" y="${crossingY-halfWidth-12}" text-anchor="middle" font-size="8" fill="${crossing ? "#985c22" : "#607d8c"}" font-weight="650">ZEBRA · ${crossing ? "FOGLALT" : "SZABAD"}</text>
    ${route}${parkedVehicles}${vehicles}
    ${crossing ? `<g transform="translate(${crossingX} ${crossingY-1})"><circle r="12" fill="#fff7e9" stroke="#bc853f" stroke-width="1.4"/><circle cy="-4" r="2.4" fill="#a16a2a"/><path d="M 0 -1 v 6 m 0 -4 l -4 3 m 4 -3 l 4 3 M 0 5 l -3 4 m 3 -4 l 3 4" fill="none" stroke="#a16a2a" stroke-width="1.6" stroke-linecap="round"/></g>` : ""}
    <path d="M 500 363 H 600 M 500 360 V 366 M 600 360 V 366" stroke="#8ca4b1" stroke-width="1"/>
    <text x="550" y="357" text-anchor="middle" fill="#6d8796" font-size="7">10 m</text>`);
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
  const color = failed ? "#bd6e67" : !approach ? "#8fa3b3" : seen ? "#bf8b43" : "#3a9893";
  const field = !failed && approach ? `<path d="M 150 132 L 80 28 A 125 125 0 0 1 220 28 Z" fill="${color}" opacity=".1"/>
    <path d="M 80 28 A 125 125 0 0 1 220 28 M 100 58 A 90 90 0 0 1 200 58 M 122 88 A 50 50 0 0 1 178 88" fill="none" stroke="${color}" opacity=".6" stroke-width="1" stroke-dasharray="3 4"/>
    <path d="M 150 132 L 80 28 M 150 132 L 220 28" stroke="${color}" opacity=".35" stroke-width="1"/>` : "";
  $("sensor").innerHTML = `<defs>${carGradients("sensor")}</defs>${field}
    <g transform="translate(150 121) rotate(-90)">${vehicleGlyph("teal", "sensor")}</g>
    ${seen && !failed && approach ? `<g transform="translate(150 47)"><circle r="15" fill="#fff4df" stroke="#c9944f"/><circle cy="-5" r="3" fill="#a47133"/><path d="M 0 -1 v 8 m 0 -5 l -5 4 m 5 -4 l 5 4 M 0 7 l -4 5 m 4 -5 l 4 5" stroke="#a47133" stroke-width="2" fill="none" stroke-linecap="round"/></g>` : ""}
    ${failed ? `<path d="M 141 42 l 18 18 m 0 -18 l -18 18" stroke="#bd6e67" stroke-width="2"/>` : ""}
    <text x="282" y="23" text-anchor="end" font-family="Consolas,monospace" font-size="10" fill="#6c8598">${fmt(sensor.range_m,0)} m</text>
    <text x="16" y="145" font-size="8" fill="#7f95a3">HATÓTÁV SZEMLÉLTETÉSE</text>`;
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
  if ($("map-receipt-label")) set("map-receipt-label", hasWorld
    ? "A rajz az utolsó fogadott mintát mutatja" : "Még nincs fogadott világállapot");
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
