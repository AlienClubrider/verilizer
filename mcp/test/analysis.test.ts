import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { analyzeRepo } from "../src/analysis/analyze.js";
import type { Analysis } from "../src/analysis/types.js";
import { FIXTURES } from "./helpers.js";

const eps = (a: Analysis, service: string) =>
  a.entrypoints.filter((e) => e.service === service).map((e) => `${e.kind} ${e.method ?? ""} ${e.path ?? e.queue ?? e.topic ?? e.schedule ?? "?"} ${e.handler ?? ""}`.replace(/\s+/g, " ").trim()).sort();
const res = (a: Analysis, service: string) =>
  a.resources.filter((r) => r.service === service).map((r) => `${r.kind}${r.name ? `:${r.name}` : ""} [${r.envVars.join(",")}]`).sort();

function everyFindingHasSource(a: Analysis) {
  for (const e of a.entrypoints) assert.ok(e.file && e.line > 0, `entrypoint without source: ${JSON.stringify(e)}`);
  for (const r of a.resources) for (const ev of r.evidence) assert.ok(ev.file && ev.line > 0);
  for (const o of a.outboundCalls) assert.ok(o.file && o.line > 0);
}

test("java fixture: Spring Boot, maven + gradle, one with and one without Dockerfile", () => {
  const a = analyzeRepo(join(FIXTURES, "java-shop"));
  assert.deepEqual(a.services.map((s) => `${s.name}@${s.path} ${s.language}/${s.framework} ${s.build.container} ${s.build.buildTool} :${s.build.port?.value}`).sort(), [
    "billing@billing java/spring-boot none gradle :8082",
    "orders@orders java/spring-boot dockerfile maven :8081",
  ]);
  const orders = a.services.find((s) => s.name === "orders")!;
  assert.equal(orders.build.dockerfile, "orders/Dockerfile");
  assert.equal(orders.build.compose?.service, "orders");
  assert.equal(orders.build.runtimeVersion?.value, "17");
  assert.equal(a.services.find((s) => s.name === "billing")!.build.runtimeVersion?.value, "21");
  assert.deepEqual(eps(a, "orders"), ["http GET /orders/{id} get", "http POST /orders create", "http PUT /orders/{id}/cancel cancel"]);
  assert.deepEqual(eps(a, "billing"), ["http GET /health health", "schedule 0 0 * * * * closeDailyInvoices", "sqs order-events onOrderEvent"]);
  assert.deepEqual(res(a, "orders"), ["postgres [DB_URL,DB_USER,DB_PASSWORD]", "sqs:order-events [ORDER_EVENTS_QUEUE_URL]"]);
  assert.deepEqual(res(a, "billing"), ["s3:invoices [INVOICE_BUCKET]", "sqs:order-events [ORDER_EVENTS_QUEUE]"]);
  const pg = a.resources.find((r) => r.kind === "postgres")!;
  assert.ok(pg.configKeys.includes("spring.datasource.url"));
  assert.ok(pg.evidence.some((e) => e.file === "docker-compose.yml"), "compose postgres image counts as evidence for orders");
  assert.equal(a.outboundCalls.length, 1);
  assert.deepEqual({ ...a.outboundCalls[0], text: undefined }, {
    file: "orders/src/main/java/com/example/orders/PaymentsClient.java", line: 15, text: undefined, service: "orders", client: "RestTemplate",
    method: "POST", target: "https://payments.example.com", envVar: "PAYMENTS_URL", configKey: "payments.url",
  });
  everyFindingHasSource(a);
});

test("node fixture: Express + Fastify workspace, router prefixes, sqs-consumer, Procfile", () => {
  const a = analyzeRepo(join(FIXTURES, "node-shop"));
  assert.deepEqual(a.services.map((s) => `${s.name}@${s.path} ${s.framework} ${s.build.container} start=${s.build.startCommand} :${s.build.port?.value}`).sort(), [
    "api@services/api express none start=npm start :3000",
    "worker@services/worker fastify none start=node src/index.js :4000",
  ], "workspace root is not a service");
  assert.equal(a.services.find((s) => s.name === "worker")!.build.procfile?.file, "services/worker/Procfile");
  assert.deepEqual(eps(a, "api"), ["http GET /health inline", "http GET /orders/:id getOrder", "http GET ? inline", "http POST /orders createOrder"].sort());
  assert.deepEqual(eps(a, "worker"), ["http GET /health inline", "http POST /admin/replay replay", "schedule */15 * * * * sweepReceipts", "sqs order-events handleOrderEvent"]);
  assert.deepEqual(res(a, "api"), ["postgres [DATABASE_URL]", "sns:order-placed [ORDER_PLACED_TOPIC_ARN]"]);
  assert.deepEqual(res(a, "worker"), ["redis [REDIS_URL]", "s3:receipts [RECEIPTS_BUCKET]", "sqs:order-events [ORDER_EVENTS_QUEUE_URL]"]);
  assert.equal(a.outboundCalls.length, 1);
  assert.equal(a.outboundCalls[0].envVar, "PAYMENTS_URL");
  assert.equal(a.outboundCalls[0].method, "POST");
  assert.equal(a.outboundCalls[0].toService, undefined);
  // Honest about what it could not work out
  assert.ok(a.unknowns.some((u) => u.what === "route path" && u.file === "services/api/src/server.js" && u.line === 11));
  everyFindingHasSource(a);
});

test("python fixture: FastAPI + Flask, nested router prefixes, call to a sibling service", () => {
  const a = analyzeRepo(join(FIXTURES, "python-shop"));
  assert.deepEqual(a.services.map((s) => `${s.name} ${s.framework} ${s.build.container} start=${s.build.startCommand}`).sort(), [
    "catalog fastapi none start=uvicorn app.main:app --host 0.0.0.0 --port 8000",
    'inventory flask dockerfile start=["gunicorn", "-b", "0.0.0.0:5000", "app:app"]',
  ]);
  assert.deepEqual(eps(a, "catalog"), ["http GET /api/products/{product_id} get_product", "http GET /health health", "http POST /api/products create_product"]);
  assert.deepEqual(eps(a, "inventory"), ["http GET /health health", "http GET /stock/<sku> stock_level", "http POST /stock/reserve reserve", "sqs restock poll_restock"]);
  assert.deepEqual(res(a, "catalog"), ["postgres [DATABASE_URL]", "redis [REDIS_URL]"]);
  assert.deepEqual(res(a, "inventory"), ["mysql [MYSQL_HOST,MYSQL_USER,MYSQL_PASSWORD]", "sqs:restock [RESTOCK_QUEUE_URL]"]);
  const toInv = a.outboundCalls.filter((o) => o.service === "catalog");
  assert.ok(toInv.length >= 1 && toInv.every((o) => o.toService === "inventory" && o.envVar === "INVENTORY_URL"));
  const ext = a.outboundCalls.find((o) => o.service === "inventory" && o.target?.startsWith("https://api.shipping.example.com"));
  assert.ok(ext && !ext.toService, "third-party call is outside the repo");
  assert.ok(a.unknowns.some((u) => u.what === "outbound target" && u.file === "inventory/shipping.py"), "untraceable url is reported, not guessed");
  assert.ok(a.unknowns.some((u) => u.what === "second process" && u.file === "inventory/poller.py"), "poller not started by gunicorn is reported");
  everyFindingHasSource(a);
});

test("analysis reports a missing folder plainly and an empty one honestly", () => {
  assert.throws(() => analyzeRepo("/nonexistent/repo"), /does not exist/);
  const a = analyzeRepo(join(FIXTURES, "java-shop", "orders", "src", "main", "resources"));
  assert.equal(a.services.length, 0);
  assert.ok(a.unknowns.some((u) => u.what === "services"));
});

const EXAMPLES = join(FIXTURES, "..", "..", "..", "examples", "java");

test("java: Maven multi-module with the wrapper, plain main class, library module, Dockerfile that needs a prebuilt jar", () => {
  const a = analyzeRepo(join(EXAMPLES, "ledger-maven"));
  assert.deepEqual(a.services.map((s) => `${s.name}@${s.path} ${s.build.buildTool} jdk ${s.build.runtimeVersion?.value} :${s.build.port?.value}`), ["payments@services/payments maven jdk 17 :8080"]);
  const j = a.services[0].build.java!;
  assert.equal(j.buildRoot, ".");
  assert.equal(j.wrapper, true);
  assert.equal(j.toolVersion?.value, "3.9.9");
  assert.equal(j.main?.value, "com.example.ledger.payments.PaymentsServer");
  assert.equal(j.dockerfileNeedsJar, true);
  assert.equal(a.services[0].build.buildCommand, "./mvnw -q -DskipTests -pl services/payments -am package");
  assert.ok(a.unknowns.some((u) => u.what === "library module" && u.service === "money"));
  assert.ok(a.unknowns.some((u) => u.what === "Dockerfile needs a prebuilt jar" && /java: \{\}/.test(u.why)));
});

test("java: Gradle Kotlin DSL without a wrapper, toolchain 21, application mainClass, Gradle pinned in .tool-versions", () => {
  const a = analyzeRepo(join(EXAMPLES, "rates-gradle"));
  const s = a.services[0];
  assert.equal(`${s.name}@${s.path} ${s.build.buildTool} jdk ${s.build.runtimeVersion?.value}`, "rates-gradle@. gradle jdk 21");
  assert.deepEqual({ ...s.build.java, toolVersion: s.build.java?.toolVersion?.value, main: s.build.java?.main?.value },
    { buildRoot: ".", wrapper: false, toolVersion: "8.14.3", main: "com.example.rates.RatesApp" });
  // Spring Boot in the java-shop fixture: the @SpringBootApplication class
  const shop = analyzeRepo(join(FIXTURES, "java-shop"));
  assert.equal(shop.services.find((x) => x.name === "billing")!.build.java?.main?.value, "com.example.billing.BillingApplication");
  assert.equal(shop.services.find((x) => x.name === "orders")!.build.java?.dockerfileNeedsJar, undefined);
});
