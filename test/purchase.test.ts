/**
 * Purchase (incoming) invoices, read only, and the UBL summary used by sef_get_invoice.
 * All SEF traffic goes through an injected fetch; nothing reaches the real API.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRuntimeConfig } from "../src/env.js";
import { parseProfile } from "../src/profile.js";
import { SefClient } from "../src/sef/client.js";
import { SefTools } from "../src/tools.js";
import { parseXml, stripBinaryContent, summarizeUbl } from "../src/ubl/read.js";

const fixture = readFileSync(new URL("../../test/fixtures/accepted-non-vat-services.xml", import.meta.url), "utf8");
const profile = parseProfile(JSON.parse(readFileSync(new URL("../../examples/profile.example.json", import.meta.url), "utf8")));
const API_KEY = "test-key-purchase-123";

/** A VAT purchase invoice from a fictitious supplier, wrapped in a SEF-style envelope. */
const vatInvoice = `<?xml version="1.0" encoding="utf-8"?>
<env:DocumentEnvelope xmlns:env="urn:eFaktura:MinFinrs:envelop:schema">
  <env:DocumentHeader>
    <env:SalesInvoiceId>9001</env:SalesInvoiceId>
    <env:PurchaseInvoiceId>9002</env:PurchaseInvoiceId>
    <env:DocumentId>abc-123</env:DocumentId>
    <env:DocumentPdf>${"JVBERi0x".repeat(12000)}</env:DocumentPdf>
  </env:DocumentHeader>
  <env:DocumentBody>
    <Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
      <cbc:ID>DOB-77/2026</cbc:ID>
      <cbc:IssueDate>2026-11-03</cbc:IssueDate>
      <cbc:DueDate>2026-11-18</cbc:DueDate>
      <cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>
      <cbc:Note>Hosting &amp; podrška za oktobar</cbc:Note>
      <cbc:DocumentCurrencyCode>RSD</cbc:DocumentCurrencyCode>
      <cac:InvoicePeriod><cbc:DescriptionCode>35</cbc:DescriptionCode></cac:InvoicePeriod>
      <cac:AdditionalDocumentReference>
        <cbc:ID>Specifikacija</cbc:ID>
        <cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="application/pdf" filename="spec.pdf">${"QUJD".repeat(500)}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment>
      </cac:AdditionalDocumentReference>
      <cac:AccountingSupplierParty><cac:Party>
        <cbc:EndpointID schemeID="9948">100000009</cbc:EndpointID>
        <cac:PartyName><cbc:Name>DOBAVLJAČ PRIMER DOO</cbc:Name></cac:PartyName>
        <cac:PartyTaxScheme><cbc:CompanyID>RS100000009</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>
        <cac:PartyLegalEntity><cbc:RegistrationName>DOBAVLJAČ PRIMER DOO NOVI SAD</cbc:RegistrationName><cbc:CompanyID>20000009</cbc:CompanyID></cac:PartyLegalEntity>
      </cac:Party></cac:AccountingSupplierParty>
      <cac:AccountingCustomerParty><cac:Party>
        <cbc:EndpointID schemeID="9948">100000001</cbc:EndpointID>
        <cac:PartyName><cbc:Name>PRIMER USLUGE DOO</cbc:Name></cac:PartyName>
      </cac:Party></cac:AccountingCustomerParty>
      <cac:Delivery><cbc:ActualDeliveryDate>2026-10-31</cbc:ActualDeliveryDate></cac:Delivery>
      <cac:TaxTotal>
        <cbc:TaxAmount currencyID="RSD">2000.00</cbc:TaxAmount>
        <cac:TaxSubtotal>
          <cbc:TaxableAmount currencyID="RSD">10000.00</cbc:TaxableAmount>
          <cbc:TaxAmount currencyID="RSD">2000.00</cbc:TaxAmount>
          <cac:TaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>20</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory>
        </cac:TaxSubtotal>
      </cac:TaxTotal>
      <cac:LegalMonetaryTotal>
        <cbc:LineExtensionAmount currencyID="RSD">10000.00</cbc:LineExtensionAmount>
        <cbc:TaxExclusiveAmount currencyID="RSD">10000.00</cbc:TaxExclusiveAmount>
        <cbc:TaxInclusiveAmount currencyID="RSD">12000.00</cbc:TaxInclusiveAmount>
        <cbc:PayableAmount currencyID="RSD">12000.00</cbc:PayableAmount>
      </cac:LegalMonetaryTotal>
      <cac:InvoiceLine>
        <cbc:ID>1</cbc:ID>
        <cbc:InvoicedQuantity unitCode="MON">1</cbc:InvoicedQuantity>
        <cbc:LineExtensionAmount currencyID="RSD">10000.00</cbc:LineExtensionAmount>
        <cac:Item><cbc:Name>Hosting</cbc:Name><cac:ClassifiedTaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>20</cbc:Percent></cac:ClassifiedTaxCategory></cac:Item>
        <cac:Price><cbc:PriceAmount currencyID="RSD">10000.00</cbc:PriceAmount></cac:Price>
      </cac:InvoiceLine>
    </Invoice>
  </env:DocumentBody>
</env:DocumentEnvelope>`;

type Call = { url: URL; init: RequestInit };

function setup(routes: Record<string, () => Response>, env: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "sef-purchase-"));
  const cfg = loadRuntimeConfig({ SEF_MCP_DATA_DIR: dataDir, SEF_API_KEY: API_KEY, ...env });
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    calls.push({ url: u, init: init ?? {} });
    const route = routes[u.pathname];
    return route ? route() : new Response("not found", { status: 404 });
  }) as typeof fetch;
  const client = new SefClient({ env: cfg.env, apiKey: API_KEY, fetchImpl, minIntervalMs: 0, retryDelayMs: 0 });
  return { tools: new SefTools(cfg, profile, client), calls };
}

const json = (v: unknown) => () => new Response(JSON.stringify(v), { status: 200 });
const xml = (v: string) => () => new Response(v, { status: 200, headers: { "Content-Type": "application/octet-stream" } });

test("summary of the golden fixture: number, parties, datum prometa, totals, VAT", () => {
  const s = summarizeUbl(fixture);
  assert.equal(s.documentType, "Invoice");
  assert.equal(s.number, "PR-2026-001");
  assert.equal(s.issueDate, "2026-10-01");
  assert.equal(s.dueDate, "2026-10-10");
  assert.equal(s.deliveryDate, "2026-09-30");
  assert.equal(s.vatPointDateCode, null);
  assert.equal(s.supplier?.name, "PRIMER USLUGE DOO BEOGRAD");
  assert.equal(s.supplier?.pib, "100000001");
  assert.equal(s.supplier?.mb, "20000001");
  assert.equal(s.buyer?.pib, "100000002");
  assert.equal(s.totals.payable, "110000.00");
  assert.equal(s.vat.total, "0");
  assert.deepEqual(
    s.vat.subtotals.map((t) => [t.category, t.percent, t.taxable, t.exemptionReasonCode]),
    [["SS", "0", "110000.00", "PDV-RS-33"]]
  );
  assert.equal(s.linesTotalCount, 2);
  assert.equal(s.lines[1]?.unitCode, "HUR");
  assert.equal(s.attachments.length, 2);
  assert.equal(s.references.contract, "Ugovor potpisan 01.01.2026.");
  assert.equal(s.payment.account, "160000000000000111");
  assert.equal(s.envelopeHeader, null);
});

test("summary reads an invoice inside the SEF envelope, with VAT and the BT-8 code", () => {
  const s = summarizeUbl(vatInvoice);
  assert.equal(s.number, "DOB-77/2026");
  assert.equal(s.supplier?.name, "DOBAVLJAČ PRIMER DOO");
  assert.equal(s.supplier?.registrationName, "DOBAVLJAČ PRIMER DOO NOVI SAD");
  assert.equal(s.supplier?.pib, "100000009");
  assert.equal(s.deliveryDate, "2026-10-31");
  assert.equal(s.vatPointDateCode, "35");
  assert.equal(s.vatPointDateMeaning, "datum prometa");
  assert.equal(s.vat.total, "2000.00");
  assert.equal(s.totals.taxExclusive, "10000.00");
  assert.equal(s.totals.payable, "12000.00");
  assert.deepEqual(s.notes, ["Hosting & podrška za oktobar"]);
  assert.equal(s.envelopeHeader?.PurchaseInvoiceId, "9002");
  assert.equal(s.attachments[0]?.approxBytes, 1500);
});

test("credit notes are summarised with their billing reference", () => {
  const cn = `<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2" xmlns:cac="c" xmlns:cbc="b">
    <cbc:ID>KO-1</cbc:ID><cbc:IssueDate>2026-11-05</cbc:IssueDate><cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>
    <cbc:DocumentCurrencyCode>RSD</cbc:DocumentCurrencyCode>
    <cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>DOB-77/2026</cbc:ID><cbc:IssueDate>2026-11-03</cbc:IssueDate></cac:InvoiceDocumentReference></cac:BillingReference>
    <cac:LegalMonetaryTotal><cbc:PayableAmount currencyID="RSD">1200.00</cbc:PayableAmount></cac:LegalMonetaryTotal>
    <cac:CreditNoteLine><cbc:ID>1</cbc:ID><cbc:CreditedQuantity unitCode="H87">2</cbc:CreditedQuantity></cac:CreditNoteLine>
  </CreditNote>`;
  const s = summarizeUbl(cn);
  assert.equal(s.documentType, "CreditNote");
  assert.equal(s.typeCode, "381");
  assert.deepEqual(s.references.billing, [{ id: "DOB-77/2026", issueDate: "2026-11-03" }]);
  assert.equal(s.lines[0]?.quantity, "2");
});

test("the reader refuses DTDs and malformed XML", () => {
  assert.throws(() => parseXml('<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>'), /DOCTYPE/);
  assert.throws(() => parseXml("<a><b></a>"), /Malformed/);
  assert.throws(() => summarizeUbl("<Foo/>"), /No UBL Invoice/);
});

test("stripBinaryContent removes attachment base64 and keeps the rest", () => {
  const out = stripBinaryContent(vatInvoice);
  assert.doesNotMatch(out, /QUJDQUJD/);
  assert.match(out, /base64 izostavljen, ~1500 B/);
  assert.match(out, /<cbc:ID>DOB-77\/2026<\/cbc:ID>/);
});

test("sef_list_purchase_invoice_ids calls purchase-invoice/ids with status and period", async () => {
  const { tools, calls } = setup({ "/api/publicApi/purchase-invoice/ids": json({ PurchaseInvoiceIds: [9002, 9003] }) });
  const r = await tools.listPurchaseInvoiceIds("New", "2026-11-01T00:00:00", "2026-11-30T23:59:59");
  assert.deepEqual(r, {
    PurchaseInvoiceIds: [9002, 9003],
    count: 2,
    windows: [{ dateFrom: "2026-11-01T00:00:00", dateTo: "2026-11-30T23:59:59", count: 2 }],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.init.method, "POST");
  assert.equal(calls[0]!.url.searchParams.get("Status"), "New");
  assert.equal(calls[0]!.url.searchParams.get("dateFrom"), "2026-11-01T00:00:00");
  assert.equal((calls[0]!.init.headers as Record<string, string>).ApiKey, API_KEY);
});

test("sef_get_purchase_invoice returns the SEF status plus the UBL summary", async () => {
  const { tools, calls } = setup({
    "/api/publicApi/purchase-invoice": json({ InvoiceId: 9002, Status: "Seen" }),
    "/api/publicApi/purchase-invoice/xml": xml(vatInvoice),
  });
  const r = (await tools.getPurchaseInvoice(9002)) as Record<string, unknown> & { summary: { number: string; totals: { payable: string } } };
  assert.equal(r.Status, "Seen");
  assert.equal(r.InvoiceId, 9002);
  assert.equal(r.summary.number, "DOB-77/2026");
  assert.equal(r.summary.totals.payable, "12000.00");
  assert.deepEqual(calls.map((c) => `${c.init.method} ${c.url.pathname}?${c.url.searchParams}`), [
    "GET /api/publicApi/purchase-invoice?invoiceId=9002",
    "GET /api/publicApi/purchase-invoice/xml?invoiceId=9002",
  ]);
  const statusOnly = await tools.getPurchaseInvoice(9002, false);
  assert.deepEqual(statusOnly, { InvoiceId: 9002, Status: "Seen" });
});

test("sef_get_purchase_invoice_xml summarises, and returns XML only on request and without base64", async () => {
  const { tools } = setup({ "/api/publicApi/purchase-invoice/xml": xml(vatInvoice) });
  const r = await tools.getPurchaseInvoiceXml(9002);
  assert.equal(r.direction, "purchase");
  assert.equal(r.summary.supplier?.pib, "100000009");
  assert.equal("xml" in r, false);
  const withXml = (await tools.getPurchaseInvoiceXml(9002, true)) as { xml: string };
  assert.match(withXml.xml, /DocumentEnvelope/);
  assert.doesNotMatch(withXml.xml, /QUJDQUJD/);
});

test("an XML wrapped in a JSON string is unwrapped", async () => {
  const { tools } = setup({ "/api/publicApi/purchase-invoice/xml": json(fixture) });
  const r = await tools.getPurchaseInvoiceXml(1);
  assert.equal(r.summary.number, "PR-2026-001");
});

test("sef_get_invoice adds number and amount from sales-invoice/xml, and survives an XML failure", async () => {
  const ok = setup({
    "/api/publicApi/sales-invoice": json({ InvoiceId: 42, Status: "Approved" }),
    "/api/publicApi/sales-invoice/xml": xml(fixture),
  });
  const r = (await ok.tools.getInvoice(42)) as Record<string, unknown> & { summary: { number: string; totals: { payable: string } } };
  assert.equal(r.Status, "Approved");
  assert.equal(r.summary.number, "PR-2026-001");
  assert.equal(r.summary.totals.payable, "110000.00");

  const broken = setup({
    "/api/publicApi/sales-invoice": json({ InvoiceId: 42, Status: "Sent" }),
    "/api/publicApi/sales-invoice/xml": () => new Response("boom", { status: 500 }),
  });
  const b = (await broken.tools.getInvoice(42)) as Record<string, unknown> & { warnings: string[] };
  assert.equal(b.Status, "Sent");
  assert.equal(b.summary, null);
  assert.match(b.warnings[0]!, /HTTP 500/);
  assert.doesNotMatch(JSON.stringify(b), new RegExp(API_KEY));

  // SEF's own reason must reach the user, not just "HTTP 400" (e.g. a portal draft that has no UBL yet).
  const reason = setup({
    "/api/publicApi/sales-invoice": json({ InvoiceId: 43, Status: "Draft" }),
    "/api/publicApi/sales-invoice/xml": () =>
      new Response(JSON.stringify({ Message: "Primer poruke SEF-a", ErrorCode: "ExampleCode", FieldName: "invoiceId" }), { status: 400 }),
  });
  const w = (await reason.tools.getInvoice(43)) as Record<string, unknown> & { warnings: string[] };
  assert.match(w.warnings[0]!, /HTTP 400/);
  assert.match(w.warnings[0]!, /Primer poruke SEF-a; ErrorCode ExampleCode; FieldName invoiceId/);

  // Q13: a portal invoice that was never sent has no UBL; empty FieldName is left out, the code is explained.
  const noUbl = setup({
    "/api/publicApi/sales-invoice": json({ InvoiceId: 44, Status: "Cancelled" }),
    "/api/publicApi/sales-invoice/xml": () =>
      new Response(JSON.stringify({ Message: "Not found UBL file for invoice Id 44", ErrorCode: "UBLFileNotFound", FieldName: "" }), { status: 400 }),
  });
  const n = (await noUbl.tools.getInvoice(44)) as Record<string, unknown> & { warnings: string[] };
  assert.doesNotMatch(n.warnings[0]!, /FieldName/);
  assert.match(n.warnings[0]!, /ErrorCode UBLFileNotFound — Objašnjenje: UBLFileNotFound: SEF nema UBL/);
});

test("purchase tools work in read-only mode and in prod without the write switch", async () => {
  const envs: Array<Record<string, string>> = [{ SEF_MCP_READ_ONLY: "true" }, { SEF_ENV: "prod" }];
  for (const env of envs) {
    const { tools, calls } = setup(
      {
        "/api/publicApi/purchase-invoice/ids": json({ PurchaseInvoiceIds: [] }),
        "/api/publicApi/purchase-invoice": json({ InvoiceId: 1, Status: "New" }),
        "/api/publicApi/purchase-invoice/xml": xml(fixture),
      },
      env
    );
    await tools.listPurchaseInvoiceIds("New", "2026-11-01T00:00:00", "2026-11-30T23:59:59");
    await tools.getPurchaseInvoice(1);
    await tools.getPurchaseInvoiceXml(1);
    assert.equal(calls.length, 4);
    assert.ok(calls.every((c) => c.init.method === "GET" || c.url.pathname.endsWith("/ids")));
  }
});

test("the envelope's DocumentPdf is replaced by a size note, so a status call stays small", async () => {
  const s = summarizeUbl(vatInvoice);
  assert.equal(s.envelopeHeader?.DocumentPdf, "[base64 izostavljen, ~72000 B]");
  assert.equal(s.envelopeHeader?.DocumentId, "abc-123");

  const { tools } = setup({
    "/api/publicApi/purchase-invoice": json({ InvoiceId: 9002, Status: "Seen" }),
    "/api/publicApi/purchase-invoice/xml": xml(vatInvoice),
  });
  const out = JSON.stringify(await tools.getPurchaseInvoice(9002));
  assert.doesNotMatch(out, /JVBERi0xJVBERi0x/);
  assert.doesNotMatch(out, /QUJDQUJD/);
  assert.ok(out.length < 8000, `response is ${out.length} characters`);
});

test("lists are queried month by month and merged without duplicates", async () => {
  const byMonth: Record<string, number[]> = { "09": [1, 2], "10": [2, 3], "11": [4] };
  const { tools, calls } = setup({
    "/api/publicApi/purchase-invoice/ids": () => {
      const from = calls[calls.length - 1]!.url.searchParams.get("dateFrom")!;
      return new Response(JSON.stringify({ PurchaseInvoiceIds: byMonth[from.slice(5, 7)] ?? [] }), { status: 200 });
    },
  });
  const r = await tools.listPurchaseInvoiceIds("Approved", "2026-09-15", "2026-11-12T23:59:59");
  assert.deepEqual(r.PurchaseInvoiceIds, [1, 2, 3, 4]);
  assert.equal(r.count, 4);
  assert.deepEqual(
    calls.map((c) => [c.url.searchParams.get("dateFrom"), c.url.searchParams.get("dateTo")]),
    [
      ["2026-09-15T00:00:00", "2026-09-30T23:59:59"],
      ["2026-10-01T00:00:00", "2026-10-31T23:59:59"],
      ["2026-11-01T00:00:00", "2026-11-12T23:59:59"],
    ]
  );
  assert.ok(calls.every((c) => c.url.searchParams.get("Status") === "Approved"));
});

test("sales lists are split the same way", async () => {
  const { tools, calls } = setup({ "/api/publicApi/sales-invoice/ids": json({ SalesInvoiceIds: [7] }) });
  const r = await tools.listInvoiceIds("Approved", "2026-08-01T00:00:00", "2026-11-12T23:59:59");
  assert.equal(calls.length, 4);
  assert.deepEqual(r.SalesInvoiceIds, [7]);
  assert.deepEqual(r.windows.map((w) => w.count), [1, 1, 1, 1]);
});

test("HTTP 429 is retried for reads, never for writes", async () => {
  let n = 0;
  const limited = () => (++n < 3 ? new Response("Rate of max 3 requests per second exceeded.", { status: 429 }) : json({ PurchaseInvoiceIds: [5] })());
  const { tools, calls } = setup({ "/api/publicApi/purchase-invoice/ids": limited });
  const r = await tools.listPurchaseInvoiceIds("New", "2026-11-01", "2026-11-12");
  assert.deepEqual(r.PurchaseInvoiceIds, [5]);
  assert.equal(calls.length, 3);

  const w = setup({ "/api/publicApi/sales-invoice/cancel": () => new Response("slow down", { status: 429 }) });
  await assert.rejects(w.tools.cancelInvoice(42, "Pogrešan iznos"), /HTTP 429/);
  assert.equal(w.calls.length, 1);
});

test("requests are spaced under SEF's limit of 3 per second", async () => {
  const waits: number[] = [];
  const fetchImpl = (async () => new Response(JSON.stringify({ PurchaseInvoiceIds: [] }), { status: 200 })) as typeof fetch;
  const client = new SefClient({ env: "demo", apiKey: API_KEY, fetchImpl, sleep: async (ms) => void waits.push(ms) });
  for (let i = 0; i < 4; i++) await client.purchaseInvoiceIds("New", "2026-11-01T00:00:00", "2026-11-30T23:59:59");
  assert.equal(waits.length, 3);
  // Each later call is pushed to its own 400 ms slot (default minIntervalMs).
  waits.forEach((ms, i) => assert.ok(ms > 400 * (i + 1) - 100 && ms <= 400 * (i + 1), `wait ${i}: ${ms}`));
});

test("sef_get_invoice names an invoice sef-mcp sent itself while SEF has no UBL yet (Sending)", async () => {
  const s = setup({
    "/api/publicApi/sales-invoice/ubl": json({ InvoiceId: 7, SalesInvoiceId: 45, PurchaseInvoiceId: 7 }),
    "/api/publicApi/sales-invoice": json({ InvoiceId: 45, Status: "Sending" }),
    "/api/publicApi/sales-invoice/xml": () =>
      new Response(JSON.stringify({ Message: "Not found UBL file for invoice Id 45", ErrorCode: "UBLFileNotFound" }), { status: 400 }),
  });
  const d = s.tools.draftInvoice({
    customer: "kupac-a", number: "PR-2026-045", issueDate: "2026-11-02",
    lines: [{ name: "Konsultacije", quantity: "1", unitPrice: "100.00", unitCode: "HUR" }],
  });
  await s.tools.sendInvoice(d.draftId, d.approvalCode);
  const r = (await s.tools.getInvoice(45)) as Record<string, unknown> & { localAudit?: { invoiceNumber?: string } };
  assert.equal(r.Status, "Sending");
  assert.equal(r.summary, null);
  assert.equal(r.localAudit?.invoiceNumber, "PR-2026-045");
  const other = (await s.tools.getInvoice(46)) as Record<string, unknown>;
  assert.ok(!("localAudit" in other));
});
