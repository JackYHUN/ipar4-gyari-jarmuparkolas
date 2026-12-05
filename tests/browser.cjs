/* Real Chromium, HTTP, and MQTT smoke test. Requires Playwright separately. */
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { chromium } = require(process.env.MINI_YARD_PLAYWRIGHT || "playwright");

const python = process.env.MINI_YARD_PYTHON || "python";
const service = spawn(python, ["-B", "-X", "utf8", "-c", `
import json, shutil, tempfile, threading
from pathlib import Path
from mini_yard.runtime import Application
from mini_yard.server import make_server
from tests.integration import free_port

with tempfile.TemporaryDirectory(prefix="mini-yard-browser-") as tmp:
    root = Path(tmp)
    shutil.copytree("web", root / "web")
    app = Application({"car_count": 2, "slot_count": 4, "dt": 0.05, "heartbeat_timeout_s": 0.75},
                      root, mqtt_port=free_port(), initially_paused=True)
    try:
        app.start()
        with make_server(app, 0) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            print(server.server_port, flush=True)
            input()
            server.shutdown()
            thread.join()
    finally:
        app.close()
`], {stdio:["pipe", "pipe", "inherit"], windowsHide:true});

async function main() {
  let browser;
  try {
    const address = await Promise.race([
      once(service.stdout, "data").then(([data]) => {
        const port = Number(data.toString().trim());
        assert.ok(port > 0, data.toString());
        return `http://127.0.0.1:${port}/`;
      }),
      once(service, "exit").then(([code]) => { throw Error(`The test server exited: ${code}`); }),
    ]);
    browser = await chromium.launch(process.env.MINI_YARD_CHROME ? {executablePath:process.env.MINI_YARD_CHROME} : {});
    const context = await browser.newContext({viewport:{width:320,height:720}});
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    await page.addInitScript(() => {
      Object.defineProperty(AbortSignal, "any", {value:undefined});
    });
    await page.goto(address);
    await page.waitForFunction(() => document.querySelector("#project-subtitle").textContent.includes("2 autó · 4"));
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({width, height:720});
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
                `Page overflows at ${width}px`);
      assert.ok(await page.evaluate(() => {
        const gradients = document.querySelectorAll("linearGradient, radialGradient").length;
        return gradients === 0 && [...document.querySelectorAll("main *, .topbar")]
          .every(el => !getComputedStyle(el).backgroundImage.includes("gradient("));
      }), "The dispatch view must use flat fills");
      const reset = await page.locator("#reset").boundingBox();
      assert.ok(reset && reset.x >= 0 && reset.x + reset.width <= width, `Reset clipped at ${width}px`);
      assert.ok(await page.evaluate(() => {
        const card = document.querySelector(".inspector").getBoundingClientRect();
        return [...document.querySelectorAll("#car-steps li")].every(step => {
          const text = document.createRange();
          text.selectNodeContents(step);
          const bounds = text.getBoundingClientRect();
          return bounds.left >= card.left && bounds.right <= card.right;
        });
      }), `Parking phase clipped at ${width}px`);
    }
    await page.setViewportSize({width:390,height:720});
    assert.ok(await page.evaluate(() => {
      const inspector = document.querySelector(".inspector").getBoundingClientRect();
      const scenarios = document.querySelector("#scenarios").getBoundingClientRect();
      return (inspector.bottom <= scenarios.top || scenarios.bottom <= inspector.top)
        && scenarios.left >= 0 && scenarios.right <= innerWidth;
    }), "The mobile vehicle panel and scenario controls must not overlap");
    await page.emulateMedia({reducedMotion:"reduce"});
    const scenarios = page.getByRole("link", {name:"Próbák", exact:true});
    await scenarios.focus();
    await scenarios.press("Enter");
    await page.waitForFunction(() => location.hash === "#scenarios" &&
      document.querySelector("#scenarios").getBoundingClientRect().top >= document.querySelector(".topbar").getBoundingClientRect().bottom);
    const mobileCar = page.locator("#yard [data-car='CAR02']");
    await mobileCar.focus();
    await mobileCar.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "car-select");
    assert.equal(await page.locator("#car-select").inputValue(), "CAR02");
    await page.waitForFunction(() => {
      const header = document.querySelector(".topbar").getBoundingClientRect();
      const inspector = document.querySelector(".inspector").getBoundingClientRect();
      return inspector.top >= header.bottom;
    });
    await page.setViewportSize({width:1280,height:720});
    assert.ok(await page.evaluate(() => {
      const tools = document.querySelector(".planner-tools").getBoundingClientRect();
      const map = document.querySelector(".planner .map-card").getBoundingClientRect();
      return tools.left >= map.right && tools.left - map.right < 24 && map.width > tools.width * 2 && Math.abs(map.top - tools.top) < 2;
    }), "05 desktop map must sit left of the vehicle panel and scenario controls");
    const layer = page.getByRole("checkbox", {name:"Érzékelőtáv"});
    assert.equal(await layer.isChecked(), false);
    await layer.check();
    assert.equal(await layer.isChecked(), true);
    await layer.uncheck();
    const diagnostic = page.locator("#diagnostic-check");
    const diagnosticDownload = page.getByRole("button", {name:/Pillanatkép mentése/});
    assert.equal(await diagnosticDownload.isVisible(), false);
    const endpoint = "**/api/export?kind=diagnostics";
    await page.route(endpoint, route => route.fulfill({status:500, json:{error:"A futásnapló nem olvasható."}}), {times:1});
    await diagnostic.click();
    await page.waitForFunction(() => document.querySelector("#diagnostic-status").textContent.includes("nem olvasható"));
    assert.equal(await diagnosticDownload.isVisible(), false);
    await diagnostic.focus();
    await diagnostic.press("Enter");
    await page.waitForFunction(() => !document.querySelector("#diagnostic-result").hidden);
    assert.match(await page.locator("#diagnostic-cars").textContent(), /Még nincs/);
    const pinA = page.locator("#comparison-pin-a"), pinB = page.locator("#comparison-pin-b");
    assert.ok(await pinA.isDisabled());
    assert.match(await page.locator("#diagnostic-status").textContent(), /nincs értékelhető/);
    assert.equal(await page.locator("#diagnostic-confirmed").textContent(), "0");
    assert.equal(await page.locator("#diagnostic-unobserved").textContent(), "2");
    assert.equal(await page.evaluate(() => document.activeElement.id), "diagnostic-check");
    const ax = await page.context().newCDPSession(page);
    const { nodes } = await ax.send("Accessibility.getFullAXTree");
    assert.ok(nodes.some(n => !n.ignored && n.role?.value === "button" && n.name?.value?.startsWith("CAR01 –")));
    const mapCar = page.locator("#yard [data-car='CAR02']");
    await mapCar.focus();
    await mapCar.press("Enter");
    assert.equal(await page.locator("#car-select").inputValue(), "CAR02");
    await page.locator("#spawn-parked").click();
    await page.waitForFunction(() => document.querySelector("#parked-status").textContent.includes("elhelyezve"));
    await page.locator("#remove-parked").click();
    await page.waitForFunction(() => document.querySelector("#parked-status").textContent.includes("eltávolítva"));
    await page.locator("#car-select").selectOption("CAR01");
    assert.equal(await page.locator(".route-path").count(), 0, "No route before assignment");
    assert.ok(await page.evaluate(() => {
      const row = document.querySelector("[data-yard-queue]");
      const gate = document.querySelector("[data-yard-gate]");
      const north = document.querySelector('[data-yard-footway="north"]');
      const south = document.querySelector('[data-yard-footway="south"]');
      const top = north?.getPointAtLength(north.getTotalLength());
      const bottom = south?.getPointAtLength(0);
      const hall = document.querySelector("[data-yard-hall]");
      const hallTitle = document.querySelector(".live05-hall .map-landmark")?.getBBox();
      const queueTitle = document.querySelector(".map-queue-title")?.getBBox();
      const start = row?.getPointAtLength(0), tail = row?.getPointAtLength(row.getTotalLength());
      const headCar = document.querySelector('.live05-queued[data-car="CAR01"]');
      const second = document.querySelector('.live05-queued[data-car="CAR02"]');
      return hall && hallTitle && queueTitle && hallTitle.y + hallTitle.height < queueTitle.y
        && queueTitle.y + queueTitle.height < 212
        && document.querySelectorAll("[data-yard-queue]").length === 1
        && start?.x === 80 && start?.y === 269 && tail?.x === 47 && tail?.y === 220
        && Number(row?.getTotalLength()) > 270
        && headCar?.dataset.queueTarget === "5" && second?.dataset.queueTarget === "34"
        && headCar?.querySelector("[data-queue-body]")?.getAttribute("transform")?.startsWith("rotate(90)")
        && gate && +gate.getAttribute("cx") === 80 && +gate.getAttribute("cy") === 306
        && top?.x === bottom?.x && top?.x === 300 && top?.y === 275 && bottom?.y === 337
        && south.getPointAtLength(south.getTotalLength()).y === 366;
    }), "The single factory lane, gate and zebra approaches must use the live model alignment");
    await page.locator('[data-speed="4"]').click();
    await page.locator("#play").click();
    await page.waitForFunction(() => document.querySelector("#run-status").textContent.includes("Fut a"));
    await page.waitForFunction(() => {
      const queued = document.querySelector('#yard .live05-queued[data-car="CAR02"]');
      return queued?.dataset.queueTarget === "5" && queued?.dataset.queueDistance === "5"
        && queued?.dataset.yM === "35" && !document.querySelector('#yard .live05-queued[data-car="CAR01"]');
    }, null, {timeout: 5000});
    assert.match(await page.locator("#map-status").textContent(), /80 névleges/);
    assert.match(await page.locator("#heartbeat-limit").textContent(), /0,75 s/);
    const assigned = page.locator('#yard [data-route-car="CAR01"]');
    await assigned.waitFor({state:"attached"});
    const selectedSlot = await assigned.getAttribute("data-route-slot");
    assert.match(selectedSlot, /^P0[1-4]$/);
    assert.match(await page.locator("#map-route-label").textContent(), new RegExp("CAR01 → " + selectedSlot));
    assert.ok(await assigned.evaluate(group => {
      const line = group.querySelector(".route-path"), goal = group.querySelector(".route-goal");
      const last = line.points.getItem(line.points.numberOfItems - 1);
      const first = line.points.getItem(0), gate = document.querySelector("[data-yard-gate]");
      const bay = document.querySelector(`#yard [data-slot="${group.dataset.routeSlot}"] [data-parking-footprint]`);
      return getComputedStyle(line).strokeDasharray !== "none"
        && first.x === +gate.getAttribute("cx") && first.y === +gate.getAttribute("cy")
        && last.x === Number(goal.getAttribute("cx")) && last.y === Number(goal.getAttribute("cy"))
        && last.x === Number(bay.getAttribute("x")) + Number(bay.getAttribute("width"))/2
        && last.y === Number(bay.getAttribute("y")) + Number(bay.getAttribute("height"))/2;
    }), "The dashed plan and destination marker must end at the assigned bay center");
    await page.locator("#car-select").selectOption("CAR02");
    assert.equal(await assigned.count(), 0, "Selection must not leak the previous car’s plan");
    await page.locator("#car-select").selectOption("CAR01");

    await page.waitForFunction(() => document.querySelector("#run-status").textContent.includes("befejezve"), null, {timeout:45000});
    assert.equal(await assigned.count(), 0, "Do not draw a finished route as active");
    assert.equal(await page.locator(".route-key").isVisible(), false);
    const capture = page.waitForResponse(response => response.url().endsWith("kind=diagnostics") && response.ok());
    await diagnostic.click();
    await page.waitForFunction(() => document.querySelector("#diagnostic-confirmed").textContent === "2"
      && !document.querySelector("#diagnostic-result").hidden);
    assert.equal(await page.locator("#diagnostic-violations").textContent(), "0");
    const oldRun = await page.locator("#run-id").textContent();
    assert.match(await page.locator("#diagnostic-status").textContent(), new RegExp(oldRun));
    const receipt = await (await capture).json();
    await page.setViewportSize({width:320,height:720});
    const bounds = await diagnosticDownload.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320 && bounds.height >= 44);
    const downloadEvent = page.waitForEvent("download");
    await diagnosticDownload.focus();
    await diagnosticDownload.press("Enter");
    const saved = await downloadEvent;
    assert.equal(saved.suggestedFilename(), oldRun.slice(1) + "-diagnosztika.json");
    assert.deepEqual(JSON.parse(await readFile(await saved.path(), "utf8")), receipt);
    const raw = await (await page.request.get(address + "api/export?kind=messages")).body();
    assert.ok(receipt.source_bytes > 0 && raw.length >= receipt.source_bytes);
    assert.equal(createHash("sha256").update(raw.subarray(0, receipt.source_bytes)).digest("hex"), receipt.source_sha256);
    await page.setViewportSize({width:1280,height:720});
    assert.equal(receipt.run_id, oldRun.slice(1));
    assert.deepEqual(receipt.confirmed.map(row => row.car_id).sort(), ["CAR01","CAR02"]);
    await pinA.click();
    assert.equal(await page.locator("#comparison-a").textContent(), oldRun + " · Teljes");
    await pinB.click();
    assert.match(await page.locator("#comparison-status").textContent(), /külön futás/);
    assert.equal(await page.locator("#comparison-b").textContent(), "");
    assert.equal(receipt.comparison.stop_entries.sensor_stop, 0);
    const messageButton = page.locator("#messages button").first();
    await messageButton.focus();
    await messageButton.press("Enter");
    assert.equal(await page.locator("#payload-details").getAttribute("open"), "");
    const secondPage = await context.newPage();
    await secondPage.goto(address);
    await secondPage.locator("#reset").click();
    await page.waitForFunction(run => document.querySelector("#run-id").textContent !== run, oldRun);
    assert.equal(await page.evaluate(() => document.activeElement.id), "message-filter");
    assert.equal(await page.locator("#payload-details").getAttribute("open"), null);
    assert.equal(await page.locator("#diagnostic-result").isVisible(), false);
    assert.equal(await diagnosticDownload.isVisible(), false);
    assert.match(await page.locator("#diagnostic-status").textContent(), /Új futás indult/);
    await secondPage.close();
    await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Szüneteltetve");
    assert.equal(await page.locator("#comparison-a").textContent(), oldRun + " · Teljes");
    await page.locator(".sensor-block summary").click();
    assert.ok(await page.evaluate(() => {
      const contrast = (a,b) => {
        const luminosity = css => (css.match(/\d+/g) || []).slice(0,3).map(Number)
          .map(c=>c/255).map(c=>c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4)
          .reduce((l,c,i)=>l+c*[0.2126,0.7152,0.0722][i],0);
        const lum=[luminosity(a),luminosity(b)].sort((x,y)=>x-y);
        return (lum[1]+0.05)/(lum[0]+0.05);
      };
      const note = document.querySelector(".sensor-note");
      const diagram = document.querySelector("#sensor");
      const background = getComputedStyle(note).backgroundColor;
      return contrast(getComputedStyle(note.querySelector("strong")).color, background) >= 4.5
        && contrast(getComputedStyle(note.querySelector("span")).color, background) >= 4.5
        && [...diagram.querySelectorAll("text")].every(label => contrast(getComputedStyle(label).fill, getComputedStyle(diagram).backgroundColor) >= 4.5);
    }), "The expanded radar's instructional text remains legible on the dark surface");
    await page.locator(".sensor-block summary").click();
    const sensor = page.locator('[data-action="sensor_failure"]');
    await sensor.click();
    await page.waitForFunction(() => document.querySelector('[data-action="sensor_failure"]').ariaPressed === "true");
    await page.locator('[data-speed="4"]').click();
    await page.locator("#play").click();
    async function waitForObservedState(predicate, label) {
      const deadline = Date.now() + 15000;
      do {
        const observed = await (await page.request.get(address + "api/state")).json();
        if (predicate(observed)) return observed;
        await new Promise(resolve => setTimeout(resolve, 120));
      } while (Date.now() < deadline);
      assert.fail("Timed out observing " + label);
    }
    const stopped = sample => sample.world.cars.some(car => car.id === "CAR01" && car.state === "sensor_stop");
    const {sim_time: stoppedAt} = await waitForObservedState(stopped, "sensor stop");
    const row = name => page.getByRole("row").filter({has:page.getByRole("rowheader",{name,exact:true})});
    const capturePartial = page.waitForResponse(response => response.url().endsWith("kind=diagnostics") && response.ok());
    await diagnostic.click();
    const partial = await (await capturePartial).json();
    assert.deepEqual(partial.coverage, {planned:2, confirmed:0, started_unconfirmed:1, unobserved:1, complete:false});
    await pinB.click();
    assert.equal(await page.locator("#comparison-b").textContent(), "#" + partial.run_id + " · Részfutás");
    assert.deepEqual(await row("Kiküldési nyom nélkül").getByRole("cell").allTextContents(), ["0","1","+1"]);
    assert.equal(await row("CAR01 ideje").getByRole("cell").last().textContent(), "Részfutás");
    // Match the observed state and elapsed model time, not a pending Promise or a wall-clock sleep.
    await waitForObservedState(sample => stopped(sample) && sample.sim_time >= stoppedAt + 3, "held sensor stop");
    await sensor.click();
    await page.waitForFunction(() => document.querySelector("#run-status").textContent.includes("befejezve"), null, {timeout:45000});
    const captureB = page.waitForResponse(response => response.url().endsWith("kind=diagnostics") && response.ok());
    await diagnostic.click();
    const fault = await (await captureB).json();
    await page.waitForFunction(() => document.querySelector("#diagnostic-confirmed").textContent === "2"
      && !document.querySelector("#diagnostic-result").hidden);
    await pinB.focus();
    await pinB.press("Enter");
    assert.equal(await page.locator("#comparison-b").textContent(), "#" + fault.run_id + " · Teljes");
    assert.equal(fault.run_id, partial.run_id);
    assert.deepEqual(fault.coverage, {planned:2, confirmed:2, started_unconfirmed:0, unobserved:0, complete:true});
    assert.notEqual(fault.run_id, receipt.run_id);
    assert.equal(fault.comparison.stop_entries.sensor_stop, 1);
    assert.equal(fault.violations.length, 0);
    const recorded = await (await page.request.get(address + "api/export?kind=events")).json();
    const events = recorded.map(row => row.payload);
    for (const measured of fault.comparison.timings) {
      const first = events.find(x => x.car_id === measured.car_id && x.type === "dispatched");
      const finish = events.find(x => x.car_id === measured.car_id && x.type === "parked");
      assert.ok(first && finish);
      assert.equal(measured.slot_id, finish.slot_id);
      assert.ok(Math.abs(measured.duration_model_s - (finish.sim_time - first.sim_time)) < 0.000001);
    }
    assert.deepEqual(await row("Érzékelőhiba miatti megállások").getByRole("cell").allTextContents(), ["0","1","+1"]);
    assert.equal((await row("Nyugtázott parkolások").getByRole("cell").allTextContents()).slice(0,2).join(","),"2,2");
    const aFirst = receipt.comparison.timings.find(x => x.car_id === "CAR01");
    const bFirst = fault.comparison.timings.find(x => x.car_id === "CAR01");
    const delta = Math.round((bFirst.duration_model_s - aFirst.duration_model_s) * 100) / 100;
    assert.equal(aFirst.slot_id, bFirst.slot_id);
    const stopEvent = events.find(x => x.car_id === "CAR01" && x.type === "state_changed" && x.state === "sensor_stop");
    assert.ok(stopEvent && Number.isFinite(stopEvent.sim_time));
    const releaseEvent = events.find(x => x.car_id === "CAR01" && x.type === "state_changed" && x.previous === "sensor_stop");
    assert.ok(releaseEvent && releaseEvent.sim_time - stopEvent.sim_time >= 2.99);
    const displayedDelta = await row("CAR01 ideje").getByRole("cell").last().textContent();
    assert.equal(displayedDelta, (delta > 0 ? "+" : "") + new Intl.NumberFormat("hu-HU",{maximumFractionDigits:2}).format(delta || 0) + " s");
    for (const width of [320,390,1280]) {
      await page.setViewportSize({width,height:720});
      assert.ok(await page.evaluate(() => document.querySelector(".comparison-table").getBoundingClientRect().right <= innerWidth
        && document.documentElement.scrollWidth <= document.documentElement.clientWidth), "comparison overflows at " + width);
    }
    for (const [label, mutate] of [
      ["Eltérő célhely", sample => {sample.comparison.timings.find(x => x.car_id === "CAR01").slot_id = "P99";}],
      ["Naplóeltérés", sample => {sample.violations.push({code:"transition_not_enabled", car_id:"CAR01"});}],
      ["Eltérő autószám", sample => {sample.coverage.planned = 1; sample.coverage.confirmed = 1;}],
    ]) {
      const fixture = structuredClone(fault);
      mutate(fixture);
      await page.route(endpoint, route => route.fulfill({json:fixture}), {times:1});
      await diagnostic.click();
      await pinB.click();
      assert.equal(await row("CAR01 ideje").getByRole("cell").last().textContent(), label);
    }
    async function clearByKeyboardAndVerify(target) {
      await page.setViewportSize({width:320,height:500});
      const clear = page.locator("#comparison-clear");
      await clear.evaluate(el => window.scrollTo(0, window.scrollY + el.getBoundingClientRect().top - 135));
      await clear.focus();
      await clear.press("Enter");
      assert.equal(await page.locator("#comparison-output").isVisible(), false);
      await page.waitForFunction(target => {
        const active = document.activeElement;
        const bounds = active.getBoundingClientRect();
        return active.id === target && bounds.top >= document.querySelector(".topbar").getBoundingClientRect().bottom
          && bounds.bottom <= innerHeight;
      }, target, {timeout:3000});
    }
    await clearByKeyboardAndVerify("comparison-pin-a");
    await pinA.click();
    await page.locator("#reset").click();
    await page.waitForFunction(run => document.querySelector("#run-id").textContent !== "#" + run, fault.run_id);
    assert.equal(await page.locator("#diagnostic-result").isVisible(), false);
    await clearByKeyboardAndVerify("diagnostic-check");
    const countSelect = page.getByLabel("Autók az új futásban");
    await countSelect.selectOption("10");
    const previous = await waitForObservedState(sample => sample.ready, "fresh sample before fleet selection");
    assert.equal(previous.config.car_count, 2);
    assert.equal(await countSelect.inputValue(), "10");
    await page.locator("#reset").click();
    const larger = await waitForObservedState(sample => sample.run_id !== previous.run_id && sample.ready
      && sample.world.cars.length === 10, "ten-car reset");
    assert.equal(larger.config.car_count, 10);
    assert.equal(larger.paused, true);
    await page.waitForFunction(() => document.querySelector("#project-subtitle").textContent.startsWith("10 autó"));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    await diagnostic.click();
    await page.waitForFunction(() => !document.querySelector("#diagnostic-result").hidden
      && document.querySelector("#diagnostic-unobserved").textContent === "10");
    await page.locator('[data-speed="4"]').click();
    await page.locator("#play").click();
    await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Parkoló megtelt", null, {timeout:75000});
    assert.equal(await page.locator("#kpi-progress").textContent(), "6 autó helyre vár");
    const saturated = await (await page.request.get(address + "api/state")).json();
    assert.equal(saturated.world.metrics.completed, 4);
    assert.equal(saturated.coordinator.slots.filter(slot => slot.state === "occupied").length, 4);
    assert.ok(saturated.world.cars.filter(car => car.state !== "parked").every(car => car.slot_id === null && car.speed === 0));
    // Make the stale-data test start with a real, received map for the new run.
    // A reset can briefly expose the new run ID before its first MQTT sample.
    const fresh = await waitForObservedState(sample => sample.run_id !== fault.run_id
      && sample.ready && sample.world.map, "first MQTT map after reset");
    await page.route("**/api/state", route => route.fulfill({
      json:{...fresh, ready:false, mqtt:{...fresh.mqtt, world_age_s:99}},
    }));
    await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Nincs friss adat"
      && document.querySelector("#map-status").textContent.includes("99.0 s régi"));
    assert.equal(await page.locator("#play").isDisabled(), true);
    assert.deepEqual(pageErrors, []);
    process.stdout.write("Chromium OK: 320/390/1280 px, fázissor, AX, billentyűzet, futásváltás, MQTT-parkolás, két külön futás összehasonlítása, frissesség.\n");
  } finally {
    if (browser) await browser.close();
    if (service.exitCode === null) {
      service.stdin.end("\n");
      await once(service, "exit");
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
