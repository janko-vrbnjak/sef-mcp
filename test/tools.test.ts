import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRuntimeConfig } from "../src/env.js";
import { parseProfile } from "../src/profile.js";
import { SefClient } from "../src/sef/client.js";
import { SefTools } from "../src/tools.js";
import { requestIdFromHash, sha256 } from "../src/store.js";

const noValidationRequestId = (draftSha: string) => requestIdFromHash(sha256(`${draftSha}:executeValidation=false`));

const profile = parseProfile(
  JSON.parse(readFileSync(new URL("../../examples/profile.example.json", import.meta.url), "utf8"))
);

function fakeFetch(calls: Array<{ url: string; init: RequestInit }>): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ InvoiceId: 1, SalesInvoiceId: 42, PurchaseInvoiceId: 7 }), { status: 200 });
  }) as typeof fetch;
}

function setup(env: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "sef-tools-"));
  const cfg = loadRuntimeConfig({ SEF_MCP_DATA_DIR: dataDir, SEF_API_KEY: "test-key-123456", ...env });
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new SefClient({ env: cfg.env, apiKey: cfg.apiKey!, fetchImpl: fakeFetch(calls), minIntervalMs: 0 });
  const fixedNow = () => new Date("2026-11-02T10:00:00Z");
  return { tools: new SefTools(cfg, profile, client, fixedNow), calls, dataDir };
}

const args = {
  customer: "kupac-a",
  number: "PR-2026-001",
  issueDate: "2026-11-02",
  lines: [{ name: "Konsultacije", quantity: "4", unitPrice: "6000.00", unitCode: "HUR" }],
};

test("draft uses profile defaults and sends nothing", () => {
  const { tools, calls } = setup();
  const d = tools.draftInvoice(args);
  assert.equal(calls.length, 0);
  assert.equal(d.totals.payable, "24000.00");
  assert.equal(d.environment, "demo");
  assert.equal(d.sendToCir, "No");
  const xml = readFileSync(d.xmlFile, "utf8");
  assert.match(xml, /<cbc:DueDate>2026-11-10<\/cbc:DueDate>/); // customer default 8 days
  assert.match(xml, /<cbc:ID>UG-01\/2026<\/cbc:ID>/);
  assert.match(xml, /<cbc:ActualDeliveryDate>2026-11-02<\/cbc:ActualDeliveryDate>/);
  assert.ok(d.warnings.some((w) => w.includes("datum prometa")));
});

test("deliveryDate defaults to periodEnd and future dates are flagged", () => {
  const { tools } = setup();
  const d1 = tools.draftInvoice({ ...args, periodStart: "2026-10-01", periodEnd: "2026-10-31" });
  assert.match(readFileSync(d1.xmlFile, "utf8"), /<cbc:ActualDeliveryDate>2026-10-31</);
  const d2 = tools.draftInvoice({ ...args, number: "PR-2026-002", deliveryDate: "2026-12-01" });
  assert.ok(d2.warnings.some((w) => w.includes("future")));
});

test("storno goes to the storno endpoint and respects the prod gate", async () => {
  const { tools, calls } = setup();
  await tools.stornoInvoice(42, "Pogrešan iznos", "ST-1");
  assert.ok(calls[0]!.url.endsWith("/api/publicApi/sales-invoice/storno"));
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { invoiceId: 42, stornoComment: "Pogrešan iznos", stornoNumber: "ST-1" });
  const prod = setup({ SEF_ENV: "prod" });
  await assert.rejects(prod.tools.stornoInvoice(42, "x x x"), /SEF_MCP_ALLOW_PROD_WRITE/);
  assert.equal(prod.calls.length, 0);
});

test("notes, unit code and buyer VAT status come from the profile", () => {
  const { tools } = setup();
  const d = tools.draftInvoice({ ...args, lines: [{ name: "X", quantity: "1", unitPrice: "1.00" }], notes: ["Hvala."] });
  const xml = readFileSync(d.xmlFile, "utf8");
  const notes = [...xml.matchAll(/<cbc:Note>([^<]*)<\/cbc:Note>/g)].map((m) => m[1]);
  assert.deepEqual(notes, [
    "Izdavalac računa nije obveznik PDV-a u skladu sa članom 33. Zakona o PDV-u.",
    "Po Ugovoru UG-01/2026.",
    "Hvala.",
  ]);
  assert.match(xml, /unitCode="HUR"/);
  assert.match(xml, /<cbc:CompanyID>RS100000002<\/cbc:CompanyID>/);
});

test("attachment count and size limits are configurable", () => {
  const att = mkdtempSync(join(tmpdir(), "sef-att-"));
  for (const n of ["a.pdf", "b.pdf", "c.pdf"]) writeFileSync(join(att, n), "%PDF-1.4\n");
  writeFileSync(join(att, "big.pdf"), "%PDF-1.4\n" + "x".repeat(2048));
  const { tools } = setup({ SEF_MCP_ATTACHMENTS_DIR: att });
  assert.throws(() => tools.draftInvoice({ ...args, attachments: ["a.pdf", "b.pdf", "c.pdf"] }), /max 2/);
  const ok = tools.draftInvoice({ ...args, attachments: ["a.pdf", "b.pdf"] });
  assert.match(readFileSync(ok.xmlFile, "utf8"), /<cbc:ID>a<\/cbc:ID>/);
  const small = setup({ SEF_MCP_ATTACHMENTS_DIR: att, SEF_MCP_MAX_ATTACHMENT_BYTES: "1024", SEF_MCP_MAX_ATTACHMENTS: "3" });
  assert.throws(() => small.tools.draftInvoice({ ...args, attachments: ["big.pdf"] }), /too large/);
  assert.doesNotThrow(() => small.tools.draftInvoice({ ...args, attachments: ["a.pdf", "b.pdf", "c.pdf"] }));
});

test("send requires the matching approvalCode", async () => {
  const { tools, calls } = setup();
  const d = tools.draftInvoice(args);
  await assert.rejects(tools.sendInvoice(d.draftId, "00000000"), /approvalCode/);
  assert.equal(calls.length, 0);
  const r = await tools.sendInvoice(d.draftId, d.approvalCode);
  assert.equal(r.sent, true);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.ok(call.url.startsWith("https://demoefaktura.mfin.gov.rs/api/publicApi/sales-invoice/ubl?"));
  assert.ok(call.url.includes(`requestId=${noValidationRequestId(tools.getDraft(d.draftId).sha256)}`));
  assert.ok(call.url.includes("executeValidation=false"));
  assert.equal((call.init.headers as Record<string, string>).ApiKey, "test-key-123456");
});

test("prod send is blocked without the second switch", async () => {
  const { tools, calls } = setup({ SEF_ENV: "prod" });
  const d = tools.draftInvoice(args);
  await assert.rejects(tools.sendInvoice(d.draftId, d.approvalCode), /SEF_MCP_ALLOW_PROD_WRITE/);
  assert.equal(calls.length, 0);
});

test("duplicate invoice number produces a warning after a successful send", async () => {
  const { tools } = setup();
  const d = tools.draftInvoice(args);
  await tools.sendInvoice(d.draftId, d.approvalCode);
  const again = tools.draftInvoice(args);
  assert.ok(again.warnings.some((w) => w.includes("already sent")));
});

test("number pattern from profile is enforced", () => {
  const { tools } = setup();
  assert.throws(() => tools.draftInvoice({ ...args, number: "2026/1" }), /does not match/);
});

test("audit log never contains the API key", async () => {
  const { tools, dataDir } = setup();
  const d = tools.draftInvoice(args);
  await tools.sendInvoice(d.draftId, d.approvalCode);
  const log = readFileSync(join(dataDir, "audit.jsonl"), "utf8");
  assert.ok(!log.includes("test-key-123456"));
  writeFileSync(join(dataDir, "noop"), "");
});

test("Q9: send goes without SEF validation by default, like the portal", async () => {
  const { tools, calls, dataDir } = setup();
  const d = tools.draftInvoice(args);
  const r = await tools.sendInvoice(d.draftId, d.approvalCode);
  assert.equal(r.executeValidation, false);
  assert.deepEqual(r.warnings, []);
  assert.ok(calls[0]!.url.includes("executeValidation=false"));
  assert.equal(new URL(calls[0]!.url).searchParams.get("requestId"), noValidationRequestId(tools.getDraft(d.draftId).sha256));
  const sends = readFileSync(join(dataDir, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.action === "send");
  assert.deepEqual(sends.map((e) => [e.ok, e.executeValidation]), [[true, false]]);
});

test("Q9: SEF validation on explicit request — own requestId and a warning", async () => {
  const { tools, calls } = setup();
  const d = tools.draftInvoice(args);
  const r = await tools.sendInvoice(d.draftId, d.approvalCode, { executeValidation: true });
  assert.equal(r.executeValidation, true);
  assert.ok(calls[0]!.url.includes("executeValidation=true"));
  assert.equal(r.requestId, tools.getDraft(d.draftId).sendRequestIdWithValidation);
  assert.ok(r.warnings.some((w) => w.includes("not in operation")));
});

test("requestId mapping is stable across versions (same ids as 0.2.0)", async () => {
  // 0.2.0 sent with validation under draft.requestId and without it under the ':executeValidation=false' hash.
  // Drafts and the audit log survive upgrades, so these ids must never change.
  const a = setup();
  const d = a.tools.draftInvoice(args);
  const plain = await a.tools.sendInvoice(d.draftId, d.approvalCode);
  assert.equal(plain.requestId, requestIdFromHash(sha256(`${a.tools.getDraft(d.draftId).sha256}:executeValidation=false`)));
  const b = setup();
  const d2 = b.tools.draftInvoice(args);
  const validated = await b.tools.sendInvoice(d2.draftId, d2.approvalCode, { executeValidation: true });
  assert.equal(validated.requestId, b.tools.getDraft(d2.draftId).sendRequestIdWithValidation);
  assert.notEqual(plain.requestId, validated.requestId);
});

test("a draft already sent successfully is not uploaded again", async () => {
  const { tools, calls } = setup();
  const d = tools.draftInvoice(args);
  const first = await tools.sendInvoice(d.draftId, d.approvalCode);
  const again = await tools.sendInvoice(d.draftId, d.approvalCode);
  const validatedRetry = await tools.sendInvoice(d.draftId, d.approvalCode, { executeValidation: true });
  assert.equal(calls.length, 1);
  assert.equal(again.alreadySent, true);
  assert.equal(validatedRetry.alreadySent, true);
  assert.equal(again.requestId, first.requestId);
  assert.deepEqual(again.sef, first.sef);
});

test("a rejected draft can be sent again (rejections do not count as sent)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "sef-tools-"));
  const cfg = loadRuntimeConfig({ SEF_MCP_DATA_DIR: dataDir, SEF_API_KEY: "test-key-123456" });
  let n = 0;
  const fetchImpl = (async () => {
    n++;
    return n === 1
      ? new Response('{"ErrorCode":"RS-R-005"}', { status: 400 })
      : new Response(JSON.stringify({ InvoiceId: 1, SalesInvoiceId: 42 }), { status: 200 });
  }) as typeof fetch;
  const tools = new SefTools(cfg, profile, new SefClient({ env: "demo", apiKey: "test-key-123456", fetchImpl, minIntervalMs: 0 }), () => new Date("2026-11-02T10:00:00Z"));
  const d = tools.draftInvoice(args);
  await assert.rejects(tools.sendInvoice(d.draftId, d.approvalCode, { executeValidation: true }), /HTTP 400/);
  const r = await tools.sendInvoice(d.draftId, d.approvalCode);
  assert.equal(r.alreadySent, undefined);
  assert.equal(n, 2);
});

test("draft and get_draft show the requestId the default send uses", async () => {
  const { tools, calls, dataDir } = setup();
  const d = tools.draftInvoice(args);
  const view = tools.getDraft(d.draftId);
  assert.equal(d.sendRequestId, view.sendRequestId);
  assert.equal(view.sendRequestId, noValidationRequestId(view.sha256));
  assert.ok(!("requestId" in view), "the bare on-disk requestId is not shown");
  const onDisk = JSON.parse(readFileSync(join(dataDir, "drafts", `${d.draftId}.json`), "utf8"));
  assert.equal(onDisk.requestId, view.sendRequestIdWithValidation, "on-disk contract unchanged");
  const r = await tools.sendInvoice(d.draftId, d.approvalCode);
  assert.equal(r.requestId, view.sendRequestId);
  assert.equal(new URL(calls[0]!.url).searchParams.get("requestId"), view.sendRequestId);
});

test("a draft is never sent to another environment than the one it was made in", async () => {
  const demo = setup();
  const d = demo.tools.draftInvoice(args);
  const cfg = loadRuntimeConfig({
    SEF_MCP_DATA_DIR: demo.dataDir, SEF_ENV: "prod", SEF_API_KEY: "test-key-123456", SEF_MCP_ALLOW_PROD_WRITE: "true",
  });
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new SefClient({ env: cfg.env, apiKey: cfg.apiKey!, fetchImpl: fakeFetch(calls), minIntervalMs: 0 });
  const prod = new SefTools(cfg, profile, client, () => new Date("2026-11-02T10:00:00Z"));
  await assert.rejects(prod.sendInvoice(d.draftId, d.approvalCode), /made in demo/);
  assert.equal(calls.length, 0);
});

test("drafts from before 0.5.0 (no env field) take the environment from the audit log", async () => {
  const { tools, calls, dataDir } = setup();
  const d = tools.draftInvoice(args);
  const file = join(dataDir, "drafts", `${d.draftId}.json`);
  const onDisk = JSON.parse(readFileSync(file, "utf8"));
  delete onDisk.env;
  writeFileSync(file, JSON.stringify(onDisk));
  const r = await tools.sendInvoice(d.draftId, d.approvalCode);
  assert.equal(r.sent, true);
  assert.equal(calls.length, 1);
});

test("get_draft XML leaves out attachment base64", () => {
  const att = mkdtempSync(join(tmpdir(), "sef-att-"));
  writeFileSync(join(att, "spec.pdf"), "%PDF-1.4\n" + "A".repeat(5000));
  const { tools } = setup({ SEF_MCP_ATTACHMENTS_DIR: att });
  const d = tools.draftInvoice({ ...args, attachments: ["spec.pdf"] });
  const xml = (tools.getDraft(d.draftId, true) as { xml: string }).xml;
  assert.match(xml, /base64 izostavljen/);
  assert.ok(xml.length < 5000);
});

test("default attachments folder is ~/SEF-fakture/prilozi and old PDFs are pointed out", () => {
  const home = mkdtempSync(join(tmpdir(), "sef-home-"));
  const dataDir = join(home, ".sef-mcp");
  mkdirSync(join(dataDir, "prilozi"), { recursive: true });
  writeFileSync(join(dataDir, "prilozi", "old.pdf"), "%PDF-1.4");
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const cfg = loadRuntimeConfig({ SEF_MCP_DATA_DIR: dataDir, SEF_API_KEY: "test-key-123456" });
    assert.equal(cfg.attachmentsDir, join(home, "SEF-fakture", "prilozi"));
    const client = new SefClient({ env: cfg.env, apiKey: cfg.apiKey!, fetchImpl: fakeFetch([]), minIntervalMs: 0 });
    const s = new SefTools(cfg, profile, client).checkSetup() as { notices?: string[] };
    assert.ok(s.notices?.[0]?.includes("1 PDF"));
  } finally {
    process.env.HOME = prevHome;
  }
});
