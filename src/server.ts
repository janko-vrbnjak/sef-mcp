/**
 * MCP wiring (stdio). Thin layer over SefTools.
 *
 * Tool annotations tell the client which tools change state, so clients like
 * Claude Desktop ask the user before running send/cancel.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { errorsMarkdown, rulesMarkdown, statusesMarkdown } from "./content.js";
import { cancelOrStornoPrompt, invoiceStatusPrompt, monthlyInvoicePrompt, setupPrompt } from "./prompts.js";
import { redact } from "./safety.js";
import { PURCHASE_INVOICE_STATUSES, type PurchaseInvoiceStatus } from "./sef/client.js";
import { explainSefError } from "./sef/errors.js";
import { CompanyInput, CustomerInput, type CompanyArgs, type CustomerArgs } from "./setup.js";
import { DraftInvoiceInput, type DraftInvoiceArgs, SefTools } from "./tools.js";

import { SERVER_VERSION as VERSION } from "./version.js";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

export async function startServer(tools: SefTools): Promise<void> {
  const server = new McpServer({ name: "sef-mcp", version: VERSION });
  const secrets = [tools.cfg.apiKey];

  const wrap =
    <A>(fn: (args: A) => unknown | Promise<unknown>) =>
    async (args: A): Promise<ToolResult> => {
      try {
        const out = await fn(args);
        return { content: [{ type: "text", text: redact(JSON.stringify(out, null, 2), secrets) }] };
      } catch (err) {
        const e = err as Error & { body?: string; status?: number };
        const raw = [e.message, e.status ? `HTTP ${e.status}` : "", e.body ?? ""].filter(Boolean).join("\n");
        const explained = explainSefError(raw, e.status);
        const detail = explained.length ? `${raw}\n\nObjašnjenje:\n- ${explained.join("\n- ")}` : raw;
        return { content: [{ type: "text", text: redact(detail, secrets) }], isError: true };
      }
    };

  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const readOnlyRemote = { ...readOnly, openWorldHint: true };

  server.registerTool(
    "sef_check_setup",
    {
      title: "Check sef-mcp setup",
      description: "Shows environment (demo/prod), safety switches and profile summary. Makes no network calls.",
      inputSchema: {},
      annotations: readOnly,
    },
    wrap(() => tools.checkSetup())
  );

  const localWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  server.registerTool(
    "sef_setup_company",
    {
      title: "Set up the company profile",
      description:
        "Creates or updates the seller (your company) in the local profile, so no JSON has to be edited by hand. " +
        "Call without confirmCode to get a preview and a confirmCode; show the preview to the user; only after they " +
        "confirm, call again with the same values plus confirmCode. Nothing is sent to SEF.",
      inputSchema: CompanyInput,
      annotations: localWrite,
    },
    wrap((a: CompanyArgs) => tools.setupCompany(a))
  );

  server.registerTool(
    "sef_add_customer",
    {
      title: "Add or update a customer",
      description:
        "Adds a customer to the local profile (or replaces the one with the same id). Same preview → confirm flow as " +
        "sef_setup_company. Nothing is sent to SEF.",
      inputSchema: CustomerInput,
      annotations: localWrite,
    },
    wrap((a: CustomerArgs) => tools.addCustomer(a))
  );

  server.registerTool(
    "sef_ping",
    {
      title: "Test SEF connection",
      description: "Calls a harmless read-only SEF endpoint to confirm the API key and environment work.",
      inputSchema: {},
      annotations: readOnlyRemote,
    },
    wrap(() => tools.ping())
  );

  server.registerTool(
    "sef_list_customers",
    {
      title: "List customers",
      description: "Lists customers defined in the local profile (id, name, PIB, defaults).",
      inputSchema: {},
      annotations: readOnly,
    },
    wrap(() => tools.listCustomers())
  );

  server.registerTool(
    "sef_list_vat_exemption_reasons",
    {
      title: "List VAT exemption reasons",
      description: "Returns SEF's official list of VAT exemption reason codes (e.g. PDV-RS-33).",
      inputSchema: {},
      annotations: readOnlyRemote,
    },
    wrap(() => tools.vatExemptionReasons())
  );

  server.registerTool(
    "sef_list_unit_measures",
    {
      title: "List unit measures",
      description: "Returns SEF's list of accepted unit codes (e.g. H87 piece, HUR hour, MON month).",
      inputSchema: {},
      annotations: readOnlyRemote,
    },
    wrap(() => tools.unitMeasures())
  );

  server.registerTool(
    "sef_draft_invoice",
    {
      title: "Draft an invoice (no sending)",
      description:
        "Builds a UBL 2.1 invoice locally from the profile and the given lines, stores it as a draft and returns " +
        "totals plus an approvalCode. Nothing is sent to SEF. Always show the result to the user before sending.",
      inputSchema: DraftInvoiceInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrap((args: DraftInvoiceArgs) => tools.draftInvoice(args))
  );

  server.registerTool(
    "sef_get_draft",
    {
      title: "Read a draft",
      description:
        "Returns a stored draft's summary, optionally with the full XML. sendRequestId is the requestId " +
        "sef_send_invoice uses by default (without SEF validation); sendRequestIdWithValidation the one used with " +
        "executeValidation=true.",
      inputSchema: { draftId: z.string(), includeXml: z.boolean().optional() },
      annotations: readOnly,
    },
    wrap((a: { draftId: string; includeXml?: boolean }) => tools.getDraft(a.draftId, a.includeXml))
  );

  server.registerTool(
    "sef_send_invoice",
    {
      title: "Send an approved draft to SEF",
      description:
        "Uploads a previously drafted invoice to SEF. Requires the draftId and the approvalCode the user approved. " +
        "Only call after the user explicitly approved this exact draft. In prod it also requires SEF_MCP_ALLOW_PROD_WRITE=true. " +
        "Sends without SEF's own validation by default, like the SEF portal (SEF support: the option is not in operation yet). " +
        "Pass executeValidation=true only if the user explicitly asks for it. A draft that was already sent successfully " +
        "is not uploaded again: the result has alreadySent=true and the earlier SEF response.",
      inputSchema: {
        draftId: z.string(),
        approvalCode: z.string().length(8),
        executeValidation: z
          .boolean()
          .optional()
          .describe("Default false (as the SEF portal). true only on the user's explicit request; SEF says the option is not in operation yet."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    wrap((a: { draftId: string; approvalCode: string; executeValidation?: boolean }) =>
      tools.sendInvoice(a.draftId, a.approvalCode, { executeValidation: a.executeValidation })
    )
  );

  server.registerTool(
    "sef_get_invoice",
    {
      title: "Get sales invoice from SEF",
      description:
        "Returns a sales invoice's SEF status record by SEF invoiceId, plus `summary` read from its UBL " +
        "(sales-invoice/xml): number, buyer, datum prometa, totals and VAT. Pass includeSummary=false for the status only. " +
        "If SEF has no UBL yet (status Sending, which on production can last hours) and sef-mcp sent the invoice itself, " +
        "`localAudit` gives its number from the local audit log.",
      inputSchema: {
        invoiceId: z.number().int().positive(),
        includeSummary: z.boolean().optional().describe("Default true: also download the UBL and summarise it."),
      },
      annotations: readOnlyRemote,
    },
    wrap((a: { invoiceId: number; includeSummary?: boolean }) => tools.getInvoice(a.invoiceId, a.includeSummary ?? true))
  );

  server.registerTool(
    "sef_list_invoice_ids",
    {
      title: "List sales invoice ids",
      description:
        "Lists SEF sales invoice ids by status within a date range. For New, Draft and Mistake the range filters " +
        "by creation date; for all other statuses by sending date (SEF 3.15.0). " +
        "The period is queried one calendar month at a time and merged (SEF silently cuts longer ranges to about the last month); the result lists `windows` with a count per month. At most 24 months.",
      inputSchema: {
        status: z.string().describe("SEF status, e.g. New, Draft, Mistake, Sent, Approved, Rejected, Cancelled, Storno"),
        dateFrom: z.string().describe("ISO date or date-time, e.g. 2026-09-01 or 2026-09-01T00:00:00"),
        dateTo: z.string().describe("ISO date or date-time; a date alone means the end of that day"),
      },
      annotations: readOnlyRemote,
    },
    wrap((a: { status: string; dateFrom: string; dateTo: string }) => tools.listInvoiceIds(a.status, a.dateFrom, a.dateTo))
  );

  // Purchase (incoming) invoices: read only. Accept/reject is not implemented (roadmap).
  const purchaseReadNote =
    "Read only: never accepts or rejects. Downloading the UBL (sef_get_purchase_invoice with the default summary, or " +
    "sef_get_purchase_invoice_xml) changes a New invoice to Seen on SEF; the id list and includeSummary=false do not " +
    "(functional-spec Q10).";

  server.registerTool(
    "sef_list_purchase_invoice_ids",
    {
      title: "List purchase invoice ids",
      description:
        "Lists SEF ids of purchase (incoming) invoices with the given status within a date range " +
        "(POST purchase-invoice/ids). The period is queried one calendar month at a time and merged (SEF silently cuts longer ranges to about the last month); the result lists `windows` with a count per month. At most 24 months. Use sef_get_purchase_invoice for details. " + purchaseReadNote,
      inputSchema: {
        status: z.enum(PURCHASE_INVOICE_STATUSES).describe("New, Seen, ReNotified, Approved, Rejected or Storno"),
        dateFrom: z.string().describe("ISO date or date-time, e.g. 2026-09-01 or 2026-09-01T00:00:00"),
        dateTo: z.string().describe("ISO date or date-time; a date alone means the end of that day"),
      },
      annotations: readOnlyRemote,
    },
    wrap((a: { status: PurchaseInvoiceStatus; dateFrom: string; dateTo: string }) =>
      tools.listPurchaseInvoiceIds(a.status, a.dateFrom, a.dateTo)
    )
  );

  server.registerTool(
    "sef_get_purchase_invoice",
    {
      title: "Get purchase invoice from SEF",
      description:
        "Returns a purchase (incoming) invoice's SEF status record by SEF invoiceId, plus `summary` read from its UBL: " +
        "supplier (name, PIB, MB), number, dates incl. datum prometa, totals and VAT by category. " +
        "Pass includeSummary=false for the status only. " + purchaseReadNote,
      inputSchema: {
        invoiceId: z.number().int().positive(),
        includeSummary: z.boolean().optional().describe("Default true: also download the UBL and summarise it."),
      },
      annotations: readOnlyRemote,
    },
    wrap((a: { invoiceId: number; includeSummary?: boolean }) => tools.getPurchaseInvoice(a.invoiceId, a.includeSummary ?? true))
  );

  server.registerTool(
    "sef_get_purchase_invoice_xml",
    {
      title: "Read purchase invoice UBL",
      description:
        "Downloads a purchase invoice's UBL (purchase-invoice/xml) and returns a structured summary: supplier, buyer, " +
        "number, issue/due date, datum prometa and VAT date code, totals, VAT subtotals, lines, references and attachment " +
        "list. includeXml=true also returns the XML with attachment base64 removed. " + purchaseReadNote,
      inputSchema: {
        invoiceId: z.number().int().positive(),
        includeXml: z.boolean().optional().describe("Default false. true adds the XML (attachments replaced by a size note)."),
      },
      annotations: readOnlyRemote,
    },
    wrap((a: { invoiceId: number; includeXml?: boolean }) => tools.getPurchaseInvoiceXml(a.invoiceId, a.includeXml ?? false))
  );

  server.registerTool(
    "sef_cancel_invoice",
    {
      title: "Cancel an invoice not yet delivered",
      description:
        "Cancels a sales invoice on SEF. SEF allows this only for status Draft, New or Sending error; " +
        "for Sent/Accepted/Rejected use sef_storno_invoice. Only call after explicit user approval.",
      inputSchema: { invoiceId: z.number().int().positive(), comment: z.string().min(3).max(1000) },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    wrap((a: { invoiceId: number; comment: string }) => tools.cancelInvoice(a.invoiceId, a.comment))
  );

  server.registerTool(
    "sef_storno_invoice",
    {
      title: "Storno a sent invoice",
      description:
        "Reverses (storno) a sales invoice on SEF. SEF allows this only for status Sent, Accepted or Rejected. " +
        "Only call after explicit user approval.",
      inputSchema: {
        invoiceId: z.number().int().positive(),
        comment: z.string().min(3).max(1000),
        stornoNumber: z.string().max(100).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    wrap((a: { invoiceId: number; comment: string; stornoNumber?: string }) =>
      tools.stornoInvoice(a.invoiceId, a.comment, a.stornoNumber)
    )
  );

  // Resources: reference documents generated from the same data the server uses.
  const docs: Array<[string, string, string, () => string]> = [
    ["greske", "SEF greške", "Šifre grešaka koje SEF vraća, šta znače i šta uraditi.", errorsMarkdown],
    ["statusi", "Statusi faktura", "Statusi izlaznih faktura i da li je moguće otkazivanje ili storno.", statusesMarkdown],
    ["pravila", "Pravila pre slanja", "Pravila koja sef-mcp proverava i trenutna bezbednosna podešavanja.", () => rulesMarkdown(tools.cfg)],
  ];
  for (const [slug, title, description, render] of docs) {
    server.registerResource(
      slug,
      `sef-mcp://docs/${slug}`,
      { title, description, mimeType: "text/markdown" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: render() }] })
    );
  }

  // Prompts: starting points the user can pick in the client; each restates the safety rules.
  const userText = (text: string) => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });
  server.registerPrompt(
    "mesecna-faktura",
    {
      title: "Mesečna faktura",
      description: "Napravi nacrt mesečne e-fakture i pošalji je tek posle odobrenja.",
      argsSchema: { kupac: z.string().optional(), period: z.string().optional() },
    },
    (a) => userText(monthlyInvoicePrompt(a))
  );
  server.registerPrompt(
    "podesavanje-firme",
    { title: "Podešavanje firme", description: "Prvo podešavanje: ključ, podaci firme, kupci i probna faktura na demo okruženju." },
    () => userText(setupPrompt())
  );
  server.registerPrompt(
    "status-fakture",
    {
      title: "Status fakture",
      description: "Proveri status poslate fakture i šta je sledeće moguće.",
      argsSchema: { faktura: z.string().optional() },
    },
    (a) => userText(invoiceStatusPrompt(a))
  );
  server.registerPrompt(
    "storno-ili-otkazivanje",
    {
      title: "Storno ili otkazivanje",
      description: "Proveri status fakture i predloži otkazivanje ili storno, uz izričito odobrenje.",
      argsSchema: { faktura: z.string().optional(), razlog: z.string().optional() },
    },
    (a) => userText(cancelOrStornoPrompt(a))
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is the protocol channel; diagnostics go to stderr only.
  process.stderr.write(`sef-mcp ${VERSION} running on stdio (env=${tools.cfg.env}, readOnly=${tools.cfg.readOnly})\n`);
  for (const p of tools.cfg.problems) process.stderr.write(`sef-mcp: configuration problem: ${p}\n`);
}
