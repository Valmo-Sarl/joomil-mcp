import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { Miniflare, convertV4MiniflareOptions, Log, LogLevel, Response as WorkerResponse } from "miniflare";
import { build } from "esbuild";

const exec = promisify(execFile);

test("usage records only fixed tool labels and outcomes; failures do not affect MCP", async () => {
  const { outputFiles } = await build({ entryPoints: ["src/tool-usage.ts"], write: false, format: "esm" });
  const { measureToolCall } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
  const rows = [];
  const dataset = { writeDataPoint: (point) => rows.push(point) };
  const result = { structuredContent: { results: [{ title: "do not record this" }] } };
  assert.equal(await measureToolCall(dataset, "session", "search_classifieds", async () => result), result);
  await measureToolCall(dataset, "stateless", "search_classifieds", async () => ({ structuredContent: { results: [] } }));
  await measureToolCall(dataset, "session", "get_classified", async () => ({ isError: true, content: "private fixture" }));
  await assert.rejects(measureToolCall(dataset, "stateless", "get_classified", async () => {
    throw new Error("original failure");
  }), /original failure/);
  assert.deepEqual(rows, [
    { indexes: ["joomil-mcp"], blobs: ["search_classifieds", "session", "success"] },
    { indexes: ["joomil-mcp"], blobs: ["search_classifieds", "stateless", "empty"] },
    { indexes: ["joomil-mcp"], blobs: ["get_classified", "session", "error"] },
    { indexes: ["joomil-mcp"], blobs: ["get_classified", "stateless", "error"] },
  ]);
  assert.equal(await measureToolCall({ writeDataPoint() { throw new Error("unavailable"); } },
    "session", "search_classifieds", async () => result), result);
});

test("legacy sessions renew on real activity, run SDK teardown when idle, and reconnect", { timeout: 45000 }, async () => {
  const root = await mkdtemp("/tmp/opencode/joomil-mcp-idle-");
  let mf;
  try {
    await exec(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "deploy", "--dry-run",
      "--outdir", `${root}/bundle`], {
      env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: `${root}/config`,
        WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: `${root}/wrangler.log` },
      timeout: 25000,
    });
    // The real bundled Worker, with a short deadline and a local alarm observer.
    const scriptPath = `${root}/bundle/index.js`;
    await appendFile(scriptPath, `
      export class SessionExpiryFixture extends JoomilMCP {
        legacySessionIdleMs = 4200;
        async expiryForTest() {
          return {
            deadline: this.ctx.storage.kv.get("joomil:legacy-session-deadline"),
            jobs: (await this.listSchedules()).filter(job => job.callback === "expireIdleSession").length,
          };
        }
        async destroy() {
          await this.env.FIXTURE_EVENTS.fetch("http://fixture.invalid/destroy", { method: "POST" });
          await super.destroy();
        }
        async _seedHistoricalSession(transport = "streamable-http") {
          this.ctx.storage.kv.put("transportType", transport);
        }
        async _historicalSnapshot() {
          return JSON.stringify({
            transport: this.ctx.storage.kv.get("transportType"),
            schemaVersion: this.ctx.storage.kv.get("cf_agents:schema_version"),
            deadline: this.ctx.storage.kv.get("joomil:legacy-session-deadline"),
            alarm: await this.ctx.storage.getAlarm(),
          });
        }
      }
    `);
    let observeDestruction;
    const destruction = new Promise((resolve) => { observeDestruction = resolve; });
    const config = {
      rootPath: root, modulesRoot: `${root}/bundle`, modules: true,
      compatibilityDate: "2025-03-27", compatibilityFlags: ["nodejs_compat"],
      log: new Log(LogLevel.ERROR),
      durableObjectsPersist: `${root}/storage`,
      durableObjects: { MCP_OBJECT: { className: "SessionExpiryFixture", useSQLite: true } },
      bindings: { JOOMIL_API_BASE: "https://www.joomil.ch", JOOMIL_API_TOKEN: "M".repeat(43) },
      ratelimits: {
        MCP_SESSION_LIMITER: { namespace_id: "1", simple: { limit: 60, period: 60 } },
        MCP_IP_LIMITER: { namespace_id: "2", simple: { limit: 600, period: 60 } },
      },
      serviceBindings: {
        FIXTURE_EVENTS: () => {
          observeDestruction();
          return new WorkerResponse(null, { status: 204 });
        },
      },
      outboundService: async () => assert.fail("A session fixture must not contact the network"),
    };
    // Seed old storage before installing JoomilMCP, whose constructor would
    // otherwise migrate the fixture before the inventory RPC can be tested.
    mf = new Miniflare(convertV4MiniflareOptions({ ...config, script: `
      import { DurableObject } from "cloudflare:workers";
      export class SessionExpiryFixture extends DurableObject {
        seed(logicalName) {
          this.ctx.storage.sql.exec("CREATE TABLE cf_agents_schedules (id TEXT PRIMARY KEY)");
          this.ctx.storage.kv.put("transportType", "streamable-http");
          if (logicalName) this.ctx.storage.kv.put("__ps_name", logicalName);
          return this.ctx.storage.sql.databaseSize;
        }
      }
      export default {};
    ` }));
    const oldNamespace = await mf.getDurableObjectNamespace("MCP_OBJECT");
    const oldId = oldNamespace.newUniqueId().toString();
    const oldDatabaseBytes = await oldNamespace.get(oldNamespace.idFromString(oldId)).seed();
    const reactivatedName = "streamable-http:historical-resume-fixture";
    const reactivatedId = oldNamespace.idFromName(reactivatedName).toString();
    await oldNamespace.get(oldNamespace.idFromName(reactivatedName)).seed(reactivatedName);
    await mf.setOptions(convertV4MiniflareOptions({ ...config, scriptPath }));
    let id = 0;
    async function rpc(method, session, params) {
      const callId = ++id;
      const response = await mf.dispatchFetch("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          "CF-Connecting-IP": "192.0.2.1", "MCP-Protocol-Version": "2025-03-26",
          ...(session ? { "Mcp-Session-Id": session } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: callId, method, params }),
      });
      if (!response.ok) {
        await response.text();
        return { status: response.status };
      }
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let raw = "";
      try {
        for (;;) {
          const piece = await reader.read();
          assert.ok(!piece.done, "Expected an MCP reply");
          raw += decoder.decode(piece.value, { stream: true });
          const match = raw.split("\n\n").slice(0, -1).flatMap((event) => event.split("\n"))
            .filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)))
            .find((message) => message.id === callId);
          if (match) return { status: response.status, session: response.headers.get("Mcp-Session-Id"), message: match };
        }
      } finally {
        void reader.cancel().catch(() => {});
      }
    }
    const params = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "idle-fixture", version: "1" } };
    const { session } = await rpc("initialize", null, params);
    assert.ok(session);
    const namespace = await mf.getDurableObjectNamespace("MCP_OBJECT");
    const object = namespace.get(namespace.idFromName(`streamable-http:${session}`));
    const first = await object.expiryForTest();
    assert.equal(first.jobs, 1);
    await wait(2200);
    const ping = await rpc("ping", session);
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.message.result, {});
    const renewed = await object.expiryForTest();
    assert.ok(renewed.deadline > first.deadline + 1000);
    assert.equal(renewed.jobs, 1, "Activity renews storage state without adding another alarm");
    await wait(Math.max(0, first.deadline + 1100 - Date.now()));
    assert.ok(await object.getInitializeRequest(), "The earlier alarm preserves the renewed session");
    const timeout = new AbortController();
    try {
      await Promise.race([
        destruction,
        wait(7000, undefined, { signal: timeout.signal }).then(() => assert.fail("The SDK cleanup alarm did not run")),
      ]);
    } finally {
      timeout.abort();
    }
    assert.equal((await rpc("ping", session)).status, 404, "Expired IDs cannot resume");
    const fresh = await rpc("initialize", null, params);
    assert.equal(fresh.status, 200);
    assert.ok(fresh.session && fresh.session !== session, "The client can initialize a new session");

    const freshObject = namespace.get(namespace.idFromName(`streamable-http:${fresh.session}`));
    await freshObject._seedHistoricalSession();
    const protectedSession = await freshObject._armHistoricalSessionCleanup();
    assert.equal(await protectedSession.status, "skipped", "The pilot skips initialized sessions");

    const empty = namespace.get(namespace.newUniqueId());
    const noSession = await empty._armHistoricalSessionCleanup();
    assert.equal(await noSession.status, "skipped", "An empty object is ineligible");

    const reactivated = namespace.get(namespace.idFromString(reactivatedId));
    assert.equal(await (await reactivated._armHistoricalSessionCleanup()).status, "armed");
    assert.equal(JSON.parse(await reactivated._historicalSnapshot()).schemaVersion, undefined);
    await reactivated.__unsafe_ensureInitialized();
    const reactivatedSnapshot = JSON.parse(await reactivated._historicalSnapshot());
    assert.ok(reactivatedSnapshot.schemaVersion > 0, "Normal startup restores the deferred SDK migration");
    assert.ok(reactivatedSnapshot.deadline > Date.now(), "Normal startup restores the normal session timer");
    assert.equal(await (await reactivated._armHistoricalSessionCleanup()).status, "skipped");

    const historical = namespace.get(namespace.idFromString(oldId));
    const armed = await historical._armHistoricalSessionCleanup();
    assert.equal(await armed.status, "armed");
    const oldDeadline = await armed.deadline;
    assert.ok(await armed.databaseBytes <= oldDatabaseBytes + 4096,
      "Arming adds at most one SQLite page for alarm metadata");
    assert.deepEqual(JSON.parse(await historical._historicalSnapshot()), { transport: "streamable-http", alarm: oldDeadline },
      "Arming by ID sets the alarm without running the SDK migration");
    const repeated = await historical._armHistoricalSessionCleanup();
    assert.equal(await repeated.deadline, oldDeadline, "Re-running the pilot does not move the deadline");
    await mf.setOptions(convertV4MiniflareOptions({ ...config, scriptPath }));
    const coldNamespace = await mf.getDurableObjectNamespace("MCP_OBJECT");
    const coldHistorical = coldNamespace.get(coldNamespace.idFromString(oldId));
    assert.equal(JSON.parse(await coldHistorical._historicalSnapshot()).schemaVersion, undefined,
      "Restarting the inventory object does not migrate its storage");
    await wait(Math.max(0, oldDeadline + 1200 - Date.now()));
    const cleaned = JSON.parse(await coldHistorical._historicalSnapshot());
    assert.equal(cleaned.transport, undefined, "The historical alarm removes storage from a legacy object with no stored name");
    assert.equal(cleaned.alarm, null);
  } finally {
    if (mf) await mf.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
