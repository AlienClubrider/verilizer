import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { savePreset, saveScenario, validateRepoConfig, writeConfig } from "../src/config/write.js";
import { validateConfigText } from "../src/config/validate.js";
import { copyFixture, listFiles } from "./helpers.js";

const config = () => ({
  version: 1,
  services: {
    orders: {
      path: "orders", dockerfile: "orders/Dockerfile", port: 8081, health: "/actuator/health",
      env: { DB_URL: "${db.orders.url}", DB_PASSWORD: "${secret.DB_PASSWORD}", ORDER_EVENTS_QUEUE_URL: "${queue.order-events.url}", PAYMENTS_URL: "${stub.payments.url}" },
      needs: ["db.orders", "queue.order-events"], watch: ["orders/**"],
    },
    billing: {
      path: "billing", build: ".verilizer/billing.Dockerfile", port: 8082,
      env: { ORDER_EVENTS_QUEUE: "order-events", INVOICE_BUCKET: "invoices" },
      needs: ["queue.order-events", "bucket.invoices"], watch: ["billing/**"],
    },
  },
  resources: {
    "db.orders": { type: "postgres", seed: ".verilizer/seed/orders.sql" },
    "queue.order-events": { type: "sqs" },
    "bucket.invoices": { type: "s3" },
  },
  stubs: { payments: { env: "PAYMENTS_URL", routes: [{ match: "POST /charge", status: 200, body: { ok: true } }] } },
  entrypoints: [
    { id: "create-order", kind: "http", service: "orders", method: "POST", path: "/orders", presets: [{ name: "Simple order", headers: {}, body: { sku: "A1", qty: 2 } }] },
    { id: "order-event", kind: "sqs", queue: "queue.order-events", presets: [{ name: "Order placed", headers: {}, body: { orderId: 1 } }] },
  ],
  scenarios: ".verilizer/scenarios",
});
const files = () => [
  { path: ".verilizer/billing.Dockerfile", content: "FROM gradle:8-jdk21 AS build\nWORKDIR /src\nCOPY . .\nRUN gradle -q bootJar -x test\nFROM eclipse-temurin:21-jre\nCOPY --from=build /src/build/libs/*.jar /app.jar\nCMD [\"java\",\"-jar\",\"/app.jar\"]\n" },
  { path: ".verilizer/seed/orders.sql", content: "CREATE TABLE orders (id serial primary key, sku text, qty int, status text);\n" },
];

test("write_config -> validate_config round trip adds only verilizer.yaml and referenced .verilizer/ files", () => {
  const repo = copyFixture("java-shop");
  const before = listFiles(repo);
  const r = writeConfig(repo, config(), files());
  assert.equal(r.ok, true, r.errors.join("\n"));
  assert.deepEqual(r.written, ["verilizer.yaml", ".verilizer/billing.Dockerfile", ".verilizer/seed/orders.sql"]);
  const added = listFiles(repo).filter((f) => !before.includes(f));
  assert.deepEqual(added, [".verilizer/billing.Dockerfile", ".verilizer/seed/orders.sql", "verilizer.yaml"]);
  const v = validateRepoConfig(repo);
  assert.equal(v.ok, true, v.errors.join("\n"));
  assert.deepEqual(parse(readFileSync(join(repo, "verilizer.yaml"), "utf8")), config());
  // second write without overwrite is refused
  assert.match(writeConfig(repo, config(), files()).errors[0], /already exists/);
  assert.equal(writeConfig(repo, config(), files(), true).ok, true);
});

test("write_config refuses clutter, duplicate Dockerfiles and literal secrets with plain sentences", () => {
  const repo = copyFixture("java-shop");
  const cfg = config() as any;
  cfg.services.orders = { ...cfg.services.orders, dockerfile: undefined, build: ".verilizer/orders.Dockerfile" };
  delete cfg.services.orders.dockerfile;
  cfg.services.billing.env.API_TOKEN = "hunter2-real-token";
  const r = writeConfig(repo, cfg, [
    ...files(),
    { path: ".verilizer/orders.Dockerfile", content: "FROM eclipse-temurin:17-jre\n" },
    { path: ".verilizer/notes.md", content: "hello" },
    { path: "orders/extra.txt", content: "x" },
    { path: ".verilizer/seed/orders.sql", content: "-- " + "AKIA" + "ABCDEFGHIJKLMNOP\n" },
  ]);
  assert.equal(r.ok, false);
  const all = r.errors.join("\n");
  assert.match(all, /Service "orders" already has its own Dockerfile \(orders\/Dockerfile\)/);
  assert.match(all, /"\.verilizer\/notes\.md" is not referenced by verilizer\.yaml/);
  assert.match(all, /"orders\/extra\.txt" is outside \.verilizer\//);
  assert.match(all, /env API_TOKEN looks like a secret but holds a literal value\. Write it as "\$\{secret\.API_TOKEN\}"/);
  assert.match(all, /seems to contain a secret/);
  assert.ok(!existsSync(join(repo, "verilizer.yaml")) && !existsSync(join(repo, ".verilizer")), "nothing written on error");
});

test("validate_config explains format errors in plain sentences", () => {
  const v = validateConfigText(`version: 2
services:
  orders:
    path: orders
    image: x
    dockerfile: orders/Dockerfile
    port: 99999
    env: { DB_URL: "\${db.nope.url}" }
    needs: [queue.missing]
    colour: red
resources:
  topic.t: { type: sns, subscribers: [db.orders] }
  db.orders: { type: oracle }
entrypoints:
  - { id: a, kind: http, service: ghost, method: FETCH, path: orders }
  - { id: a, kind: sqs, queue: db.orders }
  - { id: b, kind: carrier-pigeon }
`);
  assert.equal(v.ok, false);
  const want = [
    /"version" must be 1/,
    /Service "orders" needs exactly one of build .* found dockerfile and image/,
    /Service "orders": "port" must be a whole number/,
    /refers to "\$\{db\.nope\.url\}" but "db\.nope" is not defined/,
    /needs "queue\.missing", which is not defined/,
    /Service "orders" has unknown key "colour"/,
    /Resource "topic\.t" subscribes "db\.orders", which is not an sqs queue/,
    /Resource "db\.orders" has type "oracle"/,
    /Entry point "a": "service" must name a service/,
    /"method" must be one of GET/,
    /"path" must start with \//,
    /Entry point "a": the id is used twice/,
    /queue "db\.orders" is a oracle, not sqs/,
    /"kind" must be one of http, sqs, sns, s3, schedule/,
  ];
  for (const re of want) assert.ok(v.errors.some((e) => re.test(e)), `missing error ${re}\n${v.errors.join("\n")}`);
  assert.match(validateConfigText("services: [").errors[0], /not valid YAML/);
});

test("validate_config accepts only the placeholder names in contract item 9", () => {
  const yaml = (env: string) => `version: 1
services:
  orders: { path: orders, image: x, port: 8080, env: { ${env} }, needs: [db.orders] }
resources:
  db.orders: { type: postgres }
stubs:
  payments: { env: PAYMENTS_URL, routes: [{ match: "POST /charge", status: 200 }] }
`;
  assert.deepEqual(validateConfigText(yaml('A: "\${db.orders.jdbcUrl}", B: "\${stub.payments.url}", C: "\${secret.TOKEN}"')).errors, []);
  for (const bad of ["service.orders.url", "db.orders.uri", "env.HOME", "stub.nope.url", "foo"]) {
    const v = validateConfigText(yaml(`A: "\${${bad}}"`));
    assert.equal(v.ok, false, bad);
  }
  assert.match(validateConfigText(yaml("A: x").replace("type: postgres", "type: redis")).errors.join("\n"), /must be one of postgres, sqs, sns, s3/);
});

test("save_preset keeps comments and replaces by name; save_scenario writes the contract format", () => {
  const repo = copyFixture("java-shop");
  assert.equal(writeConfig(repo, config(), files()).ok, true);
  const p = join(repo, "verilizer.yaml");
  writeFileSync(p, "# Verilizer setup for java-shop\n" + readFileSync(p, "utf8"));
  let r = savePreset(repo, "create-order", { name: "Big order", body: { sku: "B2", qty: 50 } });
  assert.equal(r.ok, true, r.errors.join("\n"));
  r = savePreset(repo, "create-order", { name: "Simple order", headers: { "x-trace": "1" }, body: { sku: "A1", qty: 1 } });
  assert.equal(r.ok, true);
  const text = readFileSync(p, "utf8");
  assert.ok(text.startsWith("# Verilizer setup for java-shop"), "comment kept");
  const presets = (parse(text).entrypoints[0].presets as any[]);
  assert.deepEqual(presets.map((x) => x.name), ["Simple order", "Big order"]);
  assert.deepEqual(presets[0], { name: "Simple order", headers: { "x-trace": "1" }, body: { sku: "A1", qty: 1 } });
  assert.match(savePreset(repo, "nope", { name: "x" }).errors[0], /Entry point "nope" is not in verilizer\.yaml/);
  assert.equal(savePreset(repo, "create-order", { name: "Leaky", headers: { Authorization: "Bearer abc" } }).ok, false);

  const sc = { name: "order-reaches-billing", steps: [{ entrypoint: "create-order", preset: "Simple order", expect: { status: 201, db: [{ resource: "db.orders", table: "orders", count: 1 }], queue: [{ resource: "queue.order-events", state: "deleted", count: 1 }] } }] };
  const s = saveScenario(repo, sc);
  assert.equal(s.ok, true, s.errors.join("\n"));
  assert.deepEqual(s.written, [".verilizer/scenarios/order-reaches-billing.yaml"]);
  assert.deepEqual(parse(readFileSync(join(repo, ".verilizer/scenarios/order-reaches-billing.yaml"), "utf8")), sc);
  assert.match(saveScenario(repo, { name: "bad", steps: [{ entrypoint: "create-order", preset: "Nope" }] }).errors[0], /has no preset "Nope"/);
  assert.equal(validateRepoConfig(repo).ok, true);
  writeFileSync(join(repo, ".verilizer/scenarios/broken.yaml"), "name: broken\nsteps:\n  - entrypoint: ghost\n");
  assert.match(validateRepoConfig(repo).errors.join("\n"), /broken\.yaml: .*entry point "ghost" is not in verilizer\.yaml/);
});

test("validate_config: java as the way a service is built", () => {
  const yaml = (java: string) => `version: 1\nservices:\n  rates:\n    path: .\n    java: ${java}\n    port: 8080\nresources: {}\n`;
  assert.deepEqual(validateConfigText(yaml("{}")).errors, []);
  assert.deepEqual(validateConfigText(yaml("{ main: com.example.App, jdk: 21 }")).errors, []);
  assert.ok(validateConfigText(yaml("{ jdk: 2 }")).errors.some((e) => /JDK feature version/.test(e)));
  assert.ok(validateConfigText(yaml("{ mainClass: x }")).errors.some((e) => /unknown key "mainClass"/.test(e)));
  assert.ok(validateConfigText(`version: 1\nservices:\n  rates:\n    path: .\n    java: {}\n    image: x\nresources: {}\n`).errors.some((e) => /exactly one of/.test(e)));
});

test("a repo set up before the rename (verify.yaml, .verify/) keeps using those names", () => {
  const repo = copyFixture("java-shop");
  const old = JSON.parse(JSON.stringify(config()).replaceAll(".verilizer/", ".verify/"));
  const oldFiles = files().map((f) => ({ ...f, path: f.path.replace(".verilizer/", ".verify/") }));
  assert.equal(writeConfig(repo, old, oldFiles).ok, true);
  renameSync(join(repo, "verilizer.yaml"), join(repo, "verify.yaml"));
  assert.equal(validateRepoConfig(repo).ok, true);
  const r = savePreset(repo, "create-order", { name: "Simple order", body: { sku: "A1", qty: 1 } });
  assert.deepEqual(r.written, ["verify.yaml"]);
  assert.equal(existsSync(join(repo, "verilizer.yaml")), false);
});
