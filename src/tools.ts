/**
 * Tool logic, independent of the MCP SDK so it can be unit-tested and reused
 * (CLI, future HTTP transport).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { z } from "zod";
import { assertWriteAllowed, type RuntimeConfig } from "./env.js";
import { findCustomer, TaxRuleSchema, type Profile } from "./profile.js";
import { monthWindows } from "./period.js";
import { resolveInside } from "./safety.js";
import { SefClient, type PurchaseInvoiceStatus, type SendToCir } from "./sef/client.js";
import { describeSefFailure } from "./sef/errors.js";
import { ProfileStore, type CompanyArgs, type CustomerArgs } from "./setup.js";
import { requestIdFromHash, sha256, Store } from "./store.js";
import { SERVER_VERSION } from "./version.js";
import { buildInvoiceXml, type UblAttachment, type UblLine } from "./ubl/build.js";
import { stripBinaryContent, summarizeUbl, type UblSummary } from "./ubl/read.js";

/**
 * requestId sent to SEF for a draft. Part of the on-disk contract (drafts and the audit log survive upgrades; SEF
 * replays the stored answer for a known requestId), so it must stay identical across versions:
 *   with SEF validation    → draft.requestId
 *   without SEF validation → requestIdFromHash(sha256(`${draft.sha256}:executeValidation=false`))
 */
export function sendRequestId(draft: { requestId: string; sha256: string }, executeValidation: boolean): string {
  return executeValidation ? draft.requestId : requestIdFromHash(sha256(`${draft.sha256}:executeValidation=false`));
}

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const decimalStr = z.string().regex(/^\d+(\.\d+)?$/, "decimal string with a dot, e.g. \"12.50\"");

export const DraftInvoiceInput = {
  customer: z.string().describe("Customer id or PIB from the profile"),
  number: z.string().min(1).describe("Invoice number exactly as it should appear on the invoice"),
  issueDate: dateStr.describe("Issue date, YYYY-MM-DD"),
  dueDate: dateStr.optional().describe("Due date; defaults to issueDate + paymentDueDays"),
  periodStart: dateStr.optional(),
  periodEnd: dateStr.optional(),
  deliveryDate: dateStr
    .optional()
    .describe("Datum prometa (mandatory on SEF since 3.14). Defaults to periodEnd, else issueDate — confirm with the user."),
  contractNumber: z.string().optional(),
  orderNumber: z.string().optional(),
  paymentReference: z.string().optional().describe("Poziv na broj"),
  notes: z.array(z.string().max(1000)).max(10).optional().describe("Extra notes, added after profile and customer default notes"),
  sendToCir: z.enum(["Yes", "No"]).optional(),
  lines: z
    .array(
      z.object({
        name: z.string().min(1).max(500),
        description: z.string().max(1000).optional(),
        quantity: decimalStr,
        unitPrice: decimalStr.describe("Unit price in RSD, without VAT"),
        unitCode: z
          .string()
          .regex(/^[A-Z0-9]{2,3}$/)
          .optional()
          .describe("UN/ECE Rec 20, e.g. H87 (piece), HUR (hour), MON (month). Defaults: customer → profile."),
        tax: TaxRuleSchema.optional().describe("Override; defaults to customer or seller default"),
      })
    )
    .min(1)
    .max(200),
  attachments: z
    .array(z.string())
    .max(10)
    .optional()
    .describe("PDF file paths relative to SEF_MCP_ATTACHMENTS_DIR (limit SEF_MCP_MAX_ATTACHMENTS, default 2)"),
};

const DraftInvoiceSchema = z.object(DraftInvoiceInput);
export type DraftInvoiceArgs = z.infer<typeof DraftInvoiceSchema>;

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export class SefTools {
  readonly store: Store;
  readonly profiles: ProfileStore;
  private client: SefClient | undefined;
  private current: Profile | undefined;

  /** `profile` may be undefined: the server then runs in setup mode until sef_setup_company saves one. */
  constructor(
    readonly cfg: RuntimeConfig,
    profile: Profile | undefined,
    clientOverride?: SefClient,
    private readonly now: () => Date = () => new Date()
  ) {
    this.store = new Store(cfg.dataDir);
    // The extension points this at a default folder that may not exist yet; create it so attaching works.
    if (cfg.attachmentsDir) mkdirSync(cfg.attachmentsDir, { recursive: true, mode: 0o700 });
    this.profiles = new ProfileStore(cfg.profilePath);
    this.current = profile;
    this.client = clientOverride;
  }

  get hasProfile(): boolean {
    return this.current !== undefined;
  }

  get profile(): Profile {
    if (!this.current) {
      throw new Error(
        "Firma još nije podešena. Pokrenite podešavanje (sef_setup_company), pa dodajte kupce (sef_add_customer)."
      );
    }
    return this.current;
  }

  setupCompany(args: CompanyArgs) {
    const r = this.profiles.setupCompany(args);
    if (r.saved) this.current = r.profile;
    return r;
  }

  addCustomer(args: CustomerArgs) {
    const r = this.profiles.addCustomer(args);
    if (r.saved) this.current = r.profile;
    return r;
  }

  /** Today's date in Serbia (SEF works in Europe/Belgrade), YYYY-MM-DD. */
  private today(): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Belgrade" }).format(this.now());
  }

  private sef(): SefClient {
    if (!this.client) {
      if (!this.cfg.apiKey) throw new Error("SEF_API_KEY is not set. See docs/setup.md.");
      this.client = new SefClient({ env: this.cfg.env, apiKey: this.cfg.apiKey, timeoutMs: this.cfg.requestTimeoutMs });
    }
    return this.client;
  }

  /** Since 0.5.0 the default attachments folder is ~/SEF-fakture/prilozi; point out PDFs left in the old default. */
  private legacyAttachmentsNotice(): { notices?: string[] } {
    const old = this.cfg.legacyAttachmentsDir;
    if (!old || !this.cfg.attachmentsDir || resolve(old) === resolve(this.cfg.attachmentsDir) || !existsSync(old)) return {};
    const pdfs = readdirSync(old).filter((f) => f.toLowerCase().endsWith(".pdf"));
    if (pdfs.length === 0) return {};
    return {
      notices: [
        `Folder za priloge je sada ${this.cfg.attachmentsDir}. U starom folderu ${old} ima ${pdfs.length} PDF priloga; ` +
          "premestite ih ako vam trebaju, ili u podešavanjima ekstenzije izaberite stari folder.",
      ],
    };
  }

  checkSetup() {
    const base = {
      serverVersion: SERVER_VERSION,
      environment: this.cfg.env,
      apiKeyConfigured: Boolean(this.cfg.apiKey),
      readOnly: this.cfg.readOnly,
      prodWritesEnabled: this.cfg.env === "prod" && this.cfg.allowProdWrite,
      dataDir: this.cfg.dataDir,
      attachmentsDir: this.cfg.attachmentsDir ?? null,
      profilePath: this.cfg.profilePath,
      problems: this.cfg.problems,
      ...this.legacyAttachmentsNotice(),
    };
    if (!this.current) {
      return {
        ...base,
        profileConfigured: false,
        next: "Firma nije podešena: vodite korisnika kroz sef_setup_company, pa sef_add_customer za svakog kupca.",
      };
    }
    const p = this.current;
    return {
      ...base,
      profileConfigured: true,
      seller: { name: p.seller.name, pib: p.seller.pib, vatRegistered: p.seller.vatRegistered, defaultTax: p.seller.defaultTax },
      customers: p.customers.length,
    };
  }

  async ping() {
    const reasons = await this.sef().vatExemptionReasons();
    return { reachable: true, environment: this.cfg.env, exemptionReasonCount: Array.isArray(reasons) ? reasons.length : null };
  }

  listCustomers() {
    // Public business data only, so the user can check exactly what goes on the invoice.
    return this.profile.customers.map((c) => ({
      id: c.id,
      name: c.name,
      pib: c.pib,
      mb: c.mb ?? null,
      jbkjs: c.jbkjs ?? null,
      address: c.address,
      email: c.email ?? null,
      vatRegistered: c.vatRegistered,
      defaults: c.defaults,
    }));
  }

  vatExemptionReasons() {
    return this.sef().vatExemptionReasons();
  }

  unitMeasures() {
    return this.sef().unitMeasures();
  }

  private loadAttachments(paths: string[] | undefined): UblAttachment[] {
    if (!paths?.length) return [];
    if (!this.cfg.attachmentsDir) throw new Error("Attachments require SEF_MCP_ATTACHMENTS_DIR to be set.");
    if (paths.length > this.cfg.maxAttachments) {
      throw new Error(`Too many attachments: ${paths.length} (max ${this.cfg.maxAttachments}, SEF_MCP_MAX_ATTACHMENTS).`);
    }
    const usedIds = new Set<string>();
    return paths.map((p, i) => {
      const real = resolveInside(this.cfg.attachmentsDir!, p);
      if (!real.toLowerCase().endsWith(".pdf")) throw new Error(`Only PDF attachments are allowed: ${p}`);
      const size = statSync(real).size;
      if (size > this.cfg.maxAttachmentBytes) throw new Error(`Attachment too large (${size} bytes): ${p}`);
      const buf = readFileSync(real);
      if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`Not a PDF file: ${p}`);
      // Document reference ID = file name without extension (as SEF shows it), made unique if repeated.
      let id = basename(real).replace(/\.pdf$/i, "") || `Prilog ${i + 1}`;
      if (usedIds.has(id)) id = `${id} (${i + 1})`;
      usedIds.add(id);
      return { id, filename: basename(real), mimeCode: "application/pdf" as const, base64: buf.toString("base64") };
    });
  }

  draftInvoice(rawArgs: DraftInvoiceArgs) {
    const args = DraftInvoiceSchema.parse(rawArgs);
    const p = this.profile;
    const customer = findCustomer(p, args.customer);
    if (!customer) throw new Error(`Unknown customer "${args.customer}". Add it to the profile first.`);

    if (p.invoiceDefaults.numberPattern && !new RegExp(p.invoiceDefaults.numberPattern).test(args.number)) {
      throw new Error(`Invoice number "${args.number}" does not match profile pattern ${p.invoiceDefaults.numberPattern}`);
    }
    const sent = this.store.sentNumbers(this.cfg.env);
    const warnings: string[] = [];
    if (sent.has(args.number)) {
      warnings.push(`Invoice number ${args.number} was already sent successfully in ${this.cfg.env} (per local audit log).`);
    }

    const defaultTax = customer.defaults.tax ?? p.seller.defaultTax;
    const lines: UblLine[] = args.lines.map((l) => ({
      name: l.name,
      ...(l.description ? { description: l.description } : {}),
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      unitCode: l.unitCode ?? customer.defaults.unitCode ?? p.invoiceDefaults.unitCode,
      tax: l.tax ?? defaultTax,
    }));
    if (!p.seller.vatRegistered && lines.some((l) => l.tax.category === "S")) {
      throw new Error("Seller is not VAT registered but a line uses category S.");
    }

    const deliveryDate = args.deliveryDate ?? args.periodEnd ?? args.issueDate;
    if (!args.deliveryDate) {
      warnings.push(
        `deliveryDate (datum prometa) not given — using ${deliveryDate} (${args.periodEnd ? "periodEnd" : "issueDate"}). Confirm with the user.`
      );
    }
    const today = this.today();
    if (deliveryDate > today) {
      warnings.push(`deliveryDate ${deliveryDate} is in the future; SEF 3.14 rejects future VAT obligation dates.`);
    }

    const dueDays = customer.defaults.paymentDueDays ?? p.invoiceDefaults.paymentDueDays;
    const { xml, totals } = buildInvoiceXml({
      number: args.number,
      issueDate: args.issueDate,
      dueDate: args.dueDate ?? addDays(args.issueDate, dueDays),
      currency: p.invoiceDefaults.currency,
      vatPointDateCode: p.invoiceDefaults.vatPointDateCode,
      periodStart: args.periodStart,
      periodEnd: args.periodEnd,
      deliveryDate,
      orderNumber: args.orderNumber ?? customer.defaults.orderNumber,
      contractNumber: args.contractNumber ?? customer.defaults.contractNumber,
      notes: [...p.invoiceDefaults.notes, ...(customer.defaults.notes ?? []), ...(args.notes ?? [])],
      seller: { ...p.seller, vatRegistered: p.seller.vatRegistered },
      buyer: {
        name: customer.name,
        pib: customer.pib,
        mb: customer.mb,
        jbkjs: customer.jbkjs,
        address: customer.address,
        email: customer.email,
        vatRegistered: customer.vatRegistered,
      },
      payeeAccount: p.seller.bankAccount,
      paymentMeansCode: p.invoiceDefaults.paymentMeansCode,
      paymentReference: args.paymentReference,
      lines,
      attachments: this.loadAttachments(args.attachments),
    });

    const sendToCir: SendToCir = args.sendToCir ?? customer.defaults.sendToCir ?? (customer.jbkjs ? "Yes" : "No");
    const draft = this.store.saveDraft(
      { invoiceNumber: args.number, customerId: customer.id, buyerName: customer.name, buyerPib: customer.pib, sendToCir, totals, env: this.cfg.env },
      xml
    );
    this.store.audit({ action: "draft", env: this.cfg.env, draftId: draft.draftId, invoiceNumber: args.number, sha256: draft.sha256 });
    return {
      draftId: draft.draftId,
      approvalCode: draft.approvalCode,
      environment: this.cfg.env,
      invoiceNumber: args.number,
      buyer: `${customer.name} (PIB ${customer.pib})`,
      sendToCir,
      totals,
      sendRequestId: sendRequestId(draft, false),
      xmlFile: draft.xmlFile,
      warnings,
      next:
        "Show this summary to the user. Only if they explicitly approve THIS draft, call sef_send_invoice with draftId and approvalCode.",
    };
  }

  /**
   * The stored draft, but with the requestIds sef_send_invoice will actually use. The on-disk `requestId` is the
   * with-validation id (see sendInvoice); showing it bare made the default send look like it used a different id.
   */
  getDraft(draftId: string, includeXml = false) {
    const { draft, xml } = this.store.loadDraft(draftId);
    const { requestId: _onDisk, ...rest } = draft;
    const view = {
      ...rest,
      sendRequestId: sendRequestId(draft, false),
      sendRequestIdWithValidation: sendRequestId(draft, true),
    };
    return includeXml ? { ...view, xml: stripBinaryContent(xml) } : view;
  }

  /**
   * Uploads an approved draft. By default without SEF validation (executeValidation=false), the same as the SEF
   * portal: SEF support confirmed on 05.11.2026 that the "Izvrši validaciju" option is not in operation yet, and with
   * it SEF rejects valid non-VAT invoices (RS-R-005, Q9). sef-mcp's own pre-upload checks (src/ubl/rules.ts) still run.
   * executeValidation=true only on explicit request.
   *
   * requestId mapping is part of the on-disk contract and must stay identical across versions (drafts and the
   * audit log survive upgrades; SEF replays the stored answer for a known requestId):
   *   with SEF validation    → draft.requestId
   *   without SEF validation → requestIdFromHash(sha256(`${draft.sha256}:executeValidation=false`))
   * Changing it would let a retry after an upgrade create a second invoice, or replay an old rejection.
   *
   * A draft the audit log already records as sent successfully is never uploaded again.
   */
  async sendInvoice(draftId: string, approvalCode: string, opts: { executeValidation?: boolean } = {}) {
    assertWriteAllowed(this.cfg, "send_invoice");
    const { draft, xml } = this.store.loadDraft(draftId);
    if (approvalCode.trim().toLowerCase() !== draft.approvalCode) {
      throw new Error("approvalCode does not match this draft. Re-read the draft and ask the user to approve it.");
    }
    // A draft is approved under one environment banner (DEMO / PRODUKCIJA); it is never sent to the other one.
    const draftEnv = this.store.draftEnv(draft);
    if (draftEnv !== this.cfg.env) {
      throw new Error(
        draftEnv
          ? `Draft ${draftId} was made in ${draftEnv} and cannot be sent to ${this.cfg.env}. Create a new draft in ${this.cfg.env} and ask the user to approve it.`
          : `The environment of draft ${draftId} is unknown, so it cannot be sent. Create a new draft and ask the user to approve it.`
      );
    }
    const previous = this.store.successfulSend(this.cfg.env, draftId);
    if (previous) {
      return {
        sent: true,
        alreadySent: true,
        environment: this.cfg.env,
        invoiceNumber: draft.invoiceNumber,
        requestId: previous.requestId,
        sentAt: previous.ts,
        warnings: ["This draft was already sent successfully; it was not uploaded again. Check its status instead."],
        sef: previous.result,
      };
    }
    const executeValidation = opts.executeValidation ?? false;
    const requestId = sendRequestId(draft, executeValidation);
    const warnings = executeValidation
      ? ["SEF validation was requested, but SEF support says the option is not in operation yet (05.11.2026); valid non-VAT invoices may be rejected with RS-R-005."]
      : [];
    const base = { action: "send", env: this.cfg.env, draftId, invoiceNumber: draft.invoiceNumber, requestId, executeValidation };
    try {
      const result = await this.sef().uploadUbl(xml, requestId, draft.sendToCir, executeValidation);
      this.store.audit({ ...base, ok: true, result });
      return { sent: true, environment: this.cfg.env, invoiceNumber: draft.invoiceNumber, requestId, executeValidation, warnings, sef: result };
    } catch (err) {
      this.store.audit({ ...base, ok: false, error: (err as Error).message, body: (err as { body?: string }).body });
      throw err;
    }
  }

  /**
   * SEF status record plus a summary (number, parties, amounts, VAT, datum prometa) read from the invoice's UBL,
   * because the status endpoint itself carries no number or amount. If the XML cannot be read, the status is
   * still returned with a warning.
   */
  private async withSummary(statusCall: Promise<unknown>, xmlCall: () => Promise<string>, includeSummary: boolean) {
    const sef = await statusCall;
    const base = sef && typeof sef === "object" && !Array.isArray(sef) ? (sef as Record<string, unknown>) : { sef };
    if (!includeSummary) return base;
    try {
      return { ...base, summary: summarizeUbl(await xmlCall()) };
    } catch (err) {
      return { ...base, summary: null, warnings: [`UBL nije pročitan, prikazan je samo status: ${describeSefFailure(err)}`] };
    }
  }

  private async xmlResult(direction: "sales" | "purchase", invoiceId: number, xmlCall: () => Promise<string>, includeXml: boolean) {
    const xml = await xmlCall();
    const summary: UblSummary = summarizeUbl(xml);
    return {
      direction,
      invoiceId,
      environment: this.cfg.env,
      summary,
      xmlBytes: Buffer.byteLength(xml, "utf8"),
      ...(includeXml ? { xml: stripBinaryContent(xml) } : {}),
    };
  }

  async getInvoice(invoiceId: number, includeSummary = true) {
    const c = this.sef();
    const out = await this.withSummary(c.getSalesInvoice(invoiceId), () => c.salesInvoiceXml(invoiceId), includeSummary);
    // Without a UBL (e.g. status Sending, which on production can last hours) the number is still known locally
    // when sef-mcp sent the invoice itself.
    if (includeSummary && (out as { summary?: unknown }).summary === null) {
      const local = this.store.sentBySalesInvoiceId(this.cfg.env, invoiceId);
      if (local) return { ...out, localAudit: local };
    }
    return out;
  }

  /**
   * Queries one calendar month at a time and merges the ids (SEF silently cuts longer ranges, see src/period.ts).
   * Requests run one after another; the client spaces them under SEF's rate limit.
   */
  private async listByMonth(
    key: "SalesInvoiceIds" | "PurchaseInvoiceIds",
    dateFrom: string,
    dateTo: string,
    call: (from: string, to: string) => Promise<unknown>
  ) {
    const windows = monthWindows(dateFrom, dateTo);
    const ids: number[] = [];
    const seen = new Set<number>();
    const perWindow: Array<{ dateFrom: string; dateTo: string; count: number }> = [];
    for (const w of windows) {
      const res = await call(w.dateFrom, w.dateTo);
      const list = res && typeof res === "object" ? (res as Record<string, unknown>)[key] : undefined;
      if (!Array.isArray(list)) {
        throw new Error(`Unexpected SEF response for ${w.dateFrom} – ${w.dateTo}: no ${key} list`);
      }
      perWindow.push({ ...w, count: list.length });
      for (const id of list) {
        if (typeof id === "number" && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
    }
    return { [key]: ids, count: ids.length, windows: perWindow };
  }

  listInvoiceIds(status: string, dateFrom: string, dateTo: string) {
    return this.listByMonth("SalesInvoiceIds", dateFrom, dateTo, (f, t) => this.sef().salesInvoiceIds(status, f, t));
  }

  /** Purchase (incoming) invoices — read only. Accepting or rejecting is not implemented. */
  listPurchaseInvoiceIds(status: PurchaseInvoiceStatus, dateFrom: string, dateTo: string) {
    return this.listByMonth("PurchaseInvoiceIds", dateFrom, dateTo, (f, t) =>
      this.sef().purchaseInvoiceIds(status, f, t)
    );
  }

  getPurchaseInvoice(invoiceId: number, includeSummary = true) {
    const c = this.sef();
    return this.withSummary(c.getPurchaseInvoice(invoiceId), () => c.purchaseInvoiceXml(invoiceId), includeSummary);
  }

  getPurchaseInvoiceXml(invoiceId: number, includeXml = false) {
    const c = this.sef();
    return this.xmlResult("purchase", invoiceId, () => c.purchaseInvoiceXml(invoiceId), includeXml);
  }

  async cancelInvoice(invoiceId: number, comment: string) {
    assertWriteAllowed(this.cfg, "cancel_invoice");
    try {
      const result = await this.sef().cancel(invoiceId, comment);
      this.store.audit({ action: "cancel", ok: true, env: this.cfg.env, invoiceId, result });
      return { cancelled: true, environment: this.cfg.env, invoiceId, sef: result };
    } catch (err) {
      this.store.audit({ action: "cancel", ok: false, env: this.cfg.env, invoiceId, error: (err as Error).message });
      throw err;
    }
  }

  async stornoInvoice(invoiceId: number, comment: string, stornoNumber?: string) {
    assertWriteAllowed(this.cfg, "storno_invoice");
    try {
      const result = await this.sef().storno(invoiceId, comment, stornoNumber);
      this.store.audit({ action: "storno", ok: true, env: this.cfg.env, invoiceId, stornoNumber, result });
      return { stornoed: true, environment: this.cfg.env, invoiceId, sef: result };
    } catch (err) {
      this.store.audit({ action: "storno", ok: false, env: this.cfg.env, invoiceId, error: (err as Error).message });
      throw err;
    }
  }
}
