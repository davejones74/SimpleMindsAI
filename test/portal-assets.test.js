import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const PUBLIC = path.join(REPO, "src", "admin", "public");

/**
 * The portal is a dependency-free browser module. A syntax error in it is
 * invisible to `node --test` and to the Node source trees: the module simply
 * never runs, `main.innerHTML` keeps its `Loading…` placeholder and the operator
 * gets a blank dashboard with no console explanation. Parse every public asset
 * so a typo in app.js fails the suite instead of the running portal.
 */
test("portal public assets are parseable modules", async () => {
  const app = await readFile(path.join(PUBLIC, "app.js"), "utf8");
  new vm.Script(app, { filename: "app.js" });
});

test("portal refreshes jobs when an application restart resets the SSE sequence", async () => {
  const app = await readFile(path.join(PUBLIC, "app.js"), "utf8");
  assert.match(app, /currentSeq\s*<\s*state\.seq/, "reconnect must detect a backwards sequence after restart");
  assert.match(app, /d\.gap\s*\|\|\s*restarted/, "restart detection must trigger a refresh");
  assert.match(app, /state\.seq\s*=\s*d\.currentSeq/, "client must re-align to the new process sequence");
});

test("the brain visualiser is a separate page with locally served Three.js modules", async () => {
  const html = await readFile(path.join(PUBLIC, "brain", "index.html"), "utf8");
  const css = await readFile(path.join(PUBLIC, "brain", "brain.css"), "utf8");
  const index = await readFile(path.join(PUBLIC, "index.html"), "utf8");
  const brain = await readFile(path.join(PUBLIC, "brain", "brain.js"), "utf8");
  const render = await readFile(path.join(PUBLIC, "brain", "render.js"), "utf8");
  const layout = await readFile(path.join(PUBLIC, "brain", "layout.js"), "utf8");
  const telemetry = await readFile(path.join(PUBLIC, "brain", "telemetry.js"), "utf8");

  assert.match(html, /\/admin\/brain\/brain\.js/);
  assert.match(html, /"three":\s*"\/admin\/vendor\/three\/three\.module\.js"/);
  assert.match(html, /"three\/addons\/":\s*"\/admin\/vendor\/three-addons\/"/);
  assert.match(html, /id="scene"/);
  assert.match(html, /id="inspector"/);
  assert.match(css, /\.brain-inspector/);
  assert.match(css, /main\.brain-stage\s*\{[^}]*width:\s*100%/s, "brain stage does not override the global main width");
  assert.match(css, /main\.brain-stage\s*\{[^}]*max-width:\s*none/s, "brain stage retains the global max-width");
  assert.match(css, /main\.brain-stage\s*\{[^}]*margin:\s*0/s, "brain stage retains auto margins");
  assert.match(index, /href="\/admin\/brain"/);

  // Two explicit modes and an honest visual-language key.
  assert.match(html, /data-mode="brain"/);
  assert.match(html, /data-mode="architecture"/);
  assert.match(brain, /initialMode:\s*state\.mode/);
  assert.match(brain, /function setMode\(/);
  assert.match(brain, /Illustrative filament/);
  assert.match(css, /\.brain-mode-switch/);
  assert.match(css, /\.legend-swatch\.filament/);

  // The default Brain scene must not fall back to rectangular block enclosures,
  // and illustrative geometry must remain a separate collection.
  assert.ok(!render.includes("BoxGeometry"), "renderer still creates rectangular block boxes");
  assert.ok(!render.includes("EdgesGeometry"), "renderer still creates rectangular wireframes");
  assert.match(layout, /synaptic,/);
  assert.match(layout, /kind:\s*"illustrative"/);

  // Live training panel: telemetry is distinguishable from structure, uses
  // the existing SSE feed, supports reconnect snapshots, and can be switched
  // off without disabling training.
  assert.match(html, /id="livePanel"/);
  assert.match(html, /id="lossChart"/);
  assert.match(html, /id="activityToggle"/);
  assert.match(html, /id="layerActivityToggle"/);
  assert.match(html, /id="layerActivityStatus"/);
  assert.equal((html.match(/data-panel-collapse=/g) ?? []).length, 2, "both overlay panels need a collapse control");
  assert.match(html, /aria-controls="inspectorBody"/);
  assert.match(html, /aria-controls="livePanelBody"/);
  assert.match(brain, /function setPanelCollapsed\(/);
  assert.match(brain, /syncLayerActivity/);
  assert.match(brain, /layerActivityEnabled/);
  assert.match(telemetry, /gradientRms/);
  assert.match(render, /setLayerActivity/);
  assert.match(render, /LAYER_ACTIVITY_LOW/);
  assert.match(brain, /telemetryFromSnapshot/);
  assert.match(brain, /EventSource\(`\$\{ADMIN_API\}\/events/);
  assert.match(brain, /loadTelemetrySnapshot/);
  assert.match(brain, /notifyActivity/);
  assert.match(telemetry, /sma\/training-telemetry@1/);
  assert.match(telemetry, /TELEMETRY_HISTORY_LIMIT/);
  assert.ok(!/EventSource\([^)]*token/.test(brain), "tokens must never be placed in an SSE URL");
  assert.match(render, /ACTIVITY_POOL_SIZE/);
  assert.match(render, /setActivityEnabled/);
});

test("the brain renderer module parses and resolves its Three.js imports", async () => {
  const module = await import("../src/admin/public/brain/render.js");
  assert.equal(typeof module.createBrainScene, "function");
});

test("the browser telemetry reducer is a parseable module", async () => {
  const module = await import("../src/admin/public/brain/telemetry.js");
  assert.equal(typeof module.applyTelemetryEvent, "function");
  assert.equal(typeof module.telemetryFromSnapshot, "function");
  assert.equal(typeof module.chartModel, "function");
});

test("portal serves the chat conversation controls", async () => {
  const html = await readFile(path.join(PUBLIC, "index.html"), "utf8");
  const app = await readFile(path.join(PUBLIC, "app.js"), "utf8");

  // The version selector that scopes every version-aware screen.
  assert.ok(html.includes('id="modelVersion"'), "model version selector missing");
  assert.ok(html.includes('data-tab="chat"'), "chat tab missing");
  assert.ok(html.includes('data-tab="control"'), "learning & training tab missing");

  // Conversation pinning: a new conversation, and the pinned version shown.
  assert.ok(app.includes("chatNewBtn"), "new-conversation control missing");
  assert.ok(app.includes("currentConversationId"), "conversation state missing");
  assert.ok(app.includes("currentConversationVersion") || app.includes("currentConvVersion"), "pinned conversation version missing");

  // Send the conversationId/reply version back to the backend.
  assert.ok(app.includes("conversationId"), "send does not pin the conversation");
  assert.ok(app.includes("/chat"), "chat endpoint missing");
});

/**
 * Training History and Trends each stack several wide tables. A ten-column table
 * inside a half-width grid cell starves the free-text column to a single
 * character, and `overflow-wrap: anywhere` then renders every character on its
 * own line — the "Reason" column appears vertical and unreadable. Both sections
 * are therefore tabbed, so a table always gets the full width it needs.
 */
test("training history and trends are tabbed so wide tables get full width", async () => {
  const app = await readFile(path.join(PUBLIC, "app.js"), "utf8");
  const css = await readFile(path.join(PUBLIC, "styles.css"), "utf8");

  // Sub-tab plumbing for both sections.
  for (const stateKey of ["historyTab", "trendsTab"]) {
    assert.ok(app.includes(stateKey), `${stateKey} state missing`);
  }
  assert.ok(app.includes("function subtabs("), "sub-tab renderer missing");
  assert.ok(app.includes("function bindSubtabs("), "sub-tab binding missing");
  assert.ok(app.includes('subtabs("historyTab"'), "training history has no sub-tabs");
  assert.ok(app.includes('subtabs("trendsTab"'), "trends has no sub-tabs");
  // The sub-tabs must not share the top-level nav's `data-tab` attribute, or the
  // binder would reach into the main nav's buttons.
  assert.ok(app.includes('data-subtab="'), "sub-tabs do not use their own attribute");
  assert.ok(!/button\[data-tab\]/.test(app), "sub-tab binder still selects the main nav attribute");

  // The training-runs table must no longer sit inside a half-width `.cols` grid.
  const renderHistory = app.slice(app.indexOf("function runsPanel("), app.indexOf("function modelsPanel("));
  assert.ok(!renderHistory.includes('class="cols"'), "runs table is still inside a half-width grid cell");
  assert.ok(renderHistory.includes('class="reason"'), "runs table has no reason column");

  // Each panel is rendered only for its own tab.
  assert.ok(app.includes('${tab === "runs" ? runsPanel(r) : ""}'), "runs panel is not gated by its tab");
  assert.ok(app.includes('${tab === "eval" ? evalSetPanel(h.evaluationSet) : ""}'), "eval panel is not gated by its tab");

  // A free-text column needs a width floor, or the auto layout still starves it.
  assert.ok(/td\.reason[^{]*\{[^}]*min-width/.test(css.replace(/\n/g, " ")), "reason column has no min-width floor");
  assert.ok(/nav\.subtabs/.test(css), "sub-tab styles missing");
  // ...and the page must be wide enough for a ten-column table at that floor.
  const mainWidth = css.match(/main\s*\{[^}]*max-width:\s*(\d+)px/);
  assert.ok(mainWidth, "main has no max-width");
  assert.ok(Number(mainWidth[1]) >= 1500, `main max-width is only ${mainWidth[1]}px; a 10-column table cannot fit`);
  // The reason column must also wrap, so a long note cannot push the table out.
  const reasonCss = css.match(/td\.reason[^{]*\{([^}]*)\}/);
  assert.ok(reasonCss[1].includes("overflow-wrap"), "reason column does not wrap");
  // And a table that still overflows scrolls inside the panel rather than
  // widening the page and pushing the free-text column off-screen.
  assert.ok(/\.panel\s*\{[^}]*overflow-x:\s*auto/.test(css.replace(/\n/g, " ")), "panel does not contain a wide table");
});

test("verdict and chart keep validation, training and frozen evaluation measurements separate", async () => {
  const app = await readFile(path.join(PUBLIC, "app.js"), "utf8");
  const model = await readFile(path.join(PUBLIC, "trends-model.js"), "utf8");
  const routes = await readFile(path.join(REPO, "src", "admin", "routes.js"), "utf8");
  const metrics = await readFile(path.join(REPO, "src", "admin", "metrics.js"), "utf8");

  // `bestCheckpointForHash` remains the one-lineage helper, but the verdict no
  // longer compares held-out validation with frozen evaluation-set losses.
  assert.ok(metrics.includes("export function bestCheckpointForHash("), "no single-lineage best helper");
  assert.ok(metrics.includes("export function bestValidationPoint("), "no validation-only best helper");
  assert.ok(metrics.includes("export function bestFrozenEvaluation("), "no frozen-only best helper");
  assert.ok(routes.includes("bestInLineage:"), "route does not expose bestInLineage");
  assert.ok(routes.includes("bestValidation,"), "route does not expose bestValidation");
  assert.ok(routes.includes("bestFrozenEvaluation:"), "route does not expose bestFrozenEvaluation");
  assert.ok(model.includes("metrics?.bestValidation"), "verdict does not read bestValidation");
  assert.ok(model.includes("metrics?.bestFrozenEvaluation"), "run chart does not read bestFrozenEvaluation");
  assert.ok(app.includes("buildVerdict"), "verdict view model is not used");

  // The new loss chart is two separate panels: no embedded SVG legend, and no
  // validation line drawn by default.
  assert.ok(app.includes("Training &amp; held-out validation"), "training chart panel missing");
  assert.ok(app.includes("Frozen evaluation-set runs"), "run-outcome chart panel missing");
  assert.ok(!/lossSvg/.test(app), "the old overloaded lossSvg is still present");
  assert.ok(!/rect x="\$\{W - 306\}"/.test(app), "in-plot legend still drawn");
});

/**
 * The Articles tab lists newest-first, filters domains through a fixed set of
 * choices, and shows when each article was curated. These are source-level
 * assertions for the same reason as the parse check above: the portal is a
 * dependency-free module with no DOM harness, so a mistake here would only
 * surface in a running browser.
 */
test("articles tab lists newest-first, filters domains by selection, and shows curation time", async () => {
  const app = await readFile(path.join(PUBLIC, "app.js"), "utf8");

  // Newest-first: the portal pins the descending order.
  assert.ok(app.includes('q.set("order", "desc")'), "articles load is not newest-first");

  // Domain is a fixed set drawn from the overview, not a free-text box.
  assert.ok(/<select data-filter="domain">/.test(app), "domain filter is not a select");
  assert.ok(!/<input type="text" data-filter="domain"/.test(app), "domain filter is still free text");
  assert.ok(app.includes("articles?.byDomain"), "domain options are not sourced from the overview");

  // "Curated at" sits between Trainable and Consumed in the article table.
  const table = app.slice(app.indexOf("function articleTable()"), app.indexOf("function wireArticles()"));
  assert.ok(
    /<th>Trainable<\/th><th>Curated at<\/th><th>Consumed<\/th>/.test(table),
    "curated-at column is missing or misplaced",
  );
  assert.ok(table.includes("when(x.createdAt)"), "curated-at cell does not render createdAt");

  // Opening an article jumps to the detail panel below the table.
  const open = app.slice(app.indexOf("async function openArticle"), app.indexOf("function articleDetail("));
  assert.ok(open.includes("scrollIntoView"), "opening an article does not scroll the detail panel into view");
});

test("a missing loss is never coerced to zero in the trends graph", async () => {
  const metrics = await readFile(path.join(REPO, "src", "admin", "metrics.js"), "utf8");
  // The coercion guard has to come BEFORE Number(): Number(null) === 0, so the
  // obvious implementation silently turns "no recorded loss" into "loss 0".
  const guard = metrics.indexOf("function finiteOrNull(");
  assert.ok(guard > -1, "finiteOrNull missing");
  const body = metrics.slice(guard, metrics.indexOf("function firstFinite("));
  assert.ok(body.includes("value === null"), "finiteOrNull does not reject null before coercion");
  assert.ok(body.includes("Number(value)"), "finiteOrNull does not coerce after the guard");
});


test("dashboard readiness is lazy and refresh/SSE work is coordinated", async () => {
  const app = await readFile(path.join(PUBLIC, "app.js"), "utf8");
  const refreshStart = app.indexOf("async function performRefresh(");
  const readinessStart = app.indexOf("/** Explicit readiness load.");
  assert.ok(refreshStart >= 0 && readinessStart > refreshStart, "performRefresh/loadReadiness missing");
  const refreshBody = app.slice(refreshStart, readinessStart);
  assert.ok(!refreshBody.includes("/knowledge-pipeline"), "ordinary refresh still blocks on readiness");
  assert.ok(app.includes("async function loadReadiness("), "explicit readiness loader missing");
  assert.ok(app.includes("/knowledge-pipeline${force"), "explicit readiness loader does not call the authoritative endpoint");
  assert.ok(app.includes("data-readiness-load"), "readiness panel has no explicit load control");
  assert.ok(app.includes('state.readiness = { status: "idle"'), "readiness lacks an explicit not-loaded state");

  assert.ok(app.includes("createRefreshCoordinator"), "refresh coordinator not wired");
  assert.ok(app.includes("function startSSEOnce("), "SSE startup is not gated after initial state");
  assert.ok(app.includes("loadVersions().then(() => refresh()).finally(() => startSSEOnce())"), "SSE starts before initial overview");
  assert.ok(!/\nconnectSSE\(\);/.test(app), "SSE still connects unconditionally at boot");
  assert.ok(app.includes("new EventSource(`${API}/events?since=${state.seq}`)"), "SSE does not use the established watermark");
  assert.ok(app.includes("refreshEventFilter"), "event filter not wired");
});


test("refresh coordinator is single-flight and coalesces queued work", async () => {
  const { createRefreshCoordinator, shouldRefreshForEvent } = await import("../src/admin/public/refresh-coordinator.js");
  let calls = 0;
  let release;
  const first = new Promise((resolve) => { release = resolve; });
  const coordinator = createRefreshCoordinator(async () => {
    calls += 1;
    if (calls === 1) await first;
  });

  const a = coordinator.request();
  const b = coordinator.request();
  assert.equal(a, b, "concurrent refreshes must share one promise");
  await Promise.resolve();
  assert.equal(calls, 1);
  release();
  await a;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls, 2, "one queued refresh should run after the in-flight refresh");
  assert.equal(coordinator.inFlight, null);
  assert.equal(coordinator.queued, false);

  assert.equal(shouldRefreshForEvent({ type: "job.log" }), false);
  assert.equal(shouldRefreshForEvent({ type: "job.progress" }), false);
  assert.equal(shouldRefreshForEvent({ type: "training.telemetry" }), false);
  assert.equal(shouldRefreshForEvent({ type: "job.status" }), true);
  assert.equal(shouldRefreshForEvent({ type: "article.ingested" }), true);
});


test("dashboard page loaders guard against stale workspace responses and stale pipeline data", async () => {
  const app = await readFile(path.join(PUBLIC, "app.js"), "utf8");
  for (const fn of ["loadVersions", "loadArticles", "loadChat", "loadMission", "loadCycles", "loadHistory", "loadTrends", "loadSources", "loadControl"]) {
    const start = app.indexOf(`async function ${fn}(`);
    assert.ok(start >= 0, `${fn} missing`);
    const next = app.indexOf("\nasync function ", start + 1);
    const body = app.slice(start, next > 0 ? next : app.length);
    assert.match(body, /const generation = refreshGeneration/, `${fn} does not capture request generation`);
    assert.match(body, /generation !== refreshGeneration/, `${fn} can apply a stale response`);
  }
  assert.match(app, /const currentPipeline = readinessState\.status === "ready" \? p : null/, "stale pipeline data is not isolated");
  assert.match(app, /state\.openJobId = null;\n  writeJobHash\(null\);/, "workspace switch does not clear an open job");
  assert.match(app, /generation !== refreshGeneration \|\| state\.openJobId !== jobId/, "job detail can paint across a workspace switch");
});
