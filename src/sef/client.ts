/**
 * Minimal SEF public API client.
 *
 * - Base URLs are hard-coded: the client cannot be pointed at another host.
 * - The API key is sent only in the `ApiKey` header and never appears in
 *   errors, logs or return values.
 * - Every write carries a caller-supplied requestId; SEF returns the original
 *   response for a repeated requestId, so retries are safe.
 *
 * Endpoint reference: "Спецификација апликативног интерфејса за непосредан
 * приступ", Ministry of Finance, edition 31.07.2026 (API dokumentacija_31_07_2026.pdf).
 * The demo base URL is not stated in that document; it is the publicly used
 * SEF demo host and must be confirmed against the official swagger.
 */
import { redact } from "../safety.js";
import type { SefEnvironment } from "../env.js";

export const SEF_BASE_URLS: Record<SefEnvironment, string> = {
  demo: "https://demoefaktura.mfin.gov.rs",
  prod: "https://efaktura.mfin.gov.rs",
};

export const ENDPOINTS = {
  uploadUbl: "/api/publicApi/sales-invoice/ubl",
  getSalesInvoice: "/api/publicApi/sales-invoice",
  cancel: "/api/publicApi/sales-invoice/cancel",
  storno: "/api/publicApi/sales-invoice/storno",
  salesInvoiceIds: "/api/publicApi/sales-invoice/ids",
  salesInvoiceXml: "/api/publicApi/sales-invoice/xml",
  getPurchaseInvoice: "/api/publicApi/purchase-invoice",
  purchaseInvoiceIds: "/api/publicApi/purchase-invoice/ids",
  purchaseInvoiceXml: "/api/publicApi/purchase-invoice/xml",
  vatExemptionReasons: "/api/publicApi/sales-invoice/getValueAddedTaxExemptionReasonList",
  unitMeasures: "/api/publicApi/get-unit-measures",
} as const;

/** Purchase invoice statuses (API spec, field definition "Status" of purchase documents). */
export const PURCHASE_INVOICE_STATUSES = ["New", "Seen", "ReNotified", "Approved", "Rejected", "Storno"] as const;
export type PurchaseInvoiceStatus = (typeof PURCHASE_INVOICE_STATUSES)[number];

/** Upper bound for a downloaded UBL document (attachments are embedded as base64). */
export const MAX_XML_BYTES = 30 * 1024 * 1024;

/** Documented values (API spec 31.07.2026): Yes / No. */
export type SendToCir = "Yes" | "No";

export class SefApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string
  ) {
    super(message);
    this.name = "SefApiError";
  }
}

export interface SefClientOptions {
  env: SefEnvironment;
  apiKey: string;
  timeoutMs?: number;
  /** Minimum gap between requests. SEF answers HTTP 429 above 3 requests per second (observed 12.11.2026). */
  minIntervalMs?: number;
  /** Wait before retrying a read that got HTTP 429. */
  retryDelayMs?: number;
  /** Injected in tests. */
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}

export class SefClient {
  private readonly base: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly minIntervalMs: number;
  private readonly retryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private nextSlot = 0;

  constructor(opts: SefClientOptions) {
    if (!opts.apiKey) throw new Error("SEF_API_KEY is not set");
    this.base = SEF_BASE_URLS[opts.env];
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 30000;
    this.minIntervalMs = opts.minIntervalMs ?? 400;
    this.retryDelayMs = opts.retryDelayMs ?? 1100;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get baseUrl(): string {
    return this.base;
  }

  /** Performs the call and returns the redacted response body; throws SefApiError on HTTP errors. */
  private async fetchText(
    method: "GET" | "POST",
    path: string,
    query: Record<string, string | undefined> = {},
    body?: { contentType: string; data: string },
    accept = "application/json",
    retryOn429 = false
  ): Promise<string> {
    const attempts = retryOn429 ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.fetchOnce(method, path, query, body, accept);
      } catch (err) {
        if (!(err instanceof SefApiError) || err.status !== 429 || attempt >= attempts) throw err;
        await this.sleep(this.retryDelayMs * attempt);
      }
    }
  }

  /** Spaces requests so a burst (month-by-month lists, status + XML) stays under SEF's rate limit. */
  private async throttle(): Promise<void> {
    const now = Date.now();
    const wait = this.nextSlot - now;
    this.nextSlot = Math.max(now, this.nextSlot) + this.minIntervalMs;
    if (wait > 0) await this.sleep(wait);
  }

  private async fetchOnce(
    method: "GET" | "POST",
    path: string,
    query: Record<string, string | undefined>,
    body: { contentType: string; data: string } | undefined,
    accept: string
  ): Promise<string> {
    await this.throttle();
    const url = new URL(path, this.base);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
    if (url.origin !== new URL(this.base).origin) throw new Error("Refusing request to non-SEF host");

    const headers: Record<string, string> = { ApiKey: this.apiKey, Accept: accept };
    if (body) headers["Content-Type"] = body.contentType;

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body: body?.data,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
    } catch (err) {
      throw new Error(redact(`SEF request failed (${method} ${path}): ${(err as Error).message}`, [this.apiKey]));
    }
    const text = await res.text();
    if (!res.ok) {
      throw new SefApiError(
        `SEF returned HTTP ${res.status} for ${method} ${path}`,
        res.status,
        redact(text, [this.apiKey]).slice(0, 4000)
      );
    }
    return redact(text, [this.apiKey]);
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    query: Record<string, string | undefined> = {},
    body?: { contentType: string; data: string }
  ): Promise<unknown> {
    // Only reads are retried after HTTP 429; writes (send, cancel, storno) never are.
    const isRead = method === "GET" || path.endsWith("/ids");
    const text = await this.fetchText(method, path, query, body, "application/json", isRead);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(0, 4000);
    }
  }

  /** Downloads a UBL document (FileStream per API spec). Returns the XML text, unwrapping a JSON string if SEF sends one. */
  private async requestXml(path: string, invoiceId: number): Promise<string> {
    const text = await this.fetchText("GET", path, { invoiceId: String(invoiceId) }, undefined, "application/xml, text/xml, */*", true);
    if (text.length > MAX_XML_BYTES) throw new Error(`SEF document too large (${text.length} bytes, limit ${MAX_XML_BYTES})`);
    let xml = text.replace(/^\uFEFF/, "").trim();
    if (xml.startsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(xml);
        if (typeof parsed === "string") xml = parsed.trim();
      } catch {
        /* not JSON — keep as is */
      }
    }
    if (!xml.startsWith("<")) throw new Error(`SEF did not return XML for ${path} (invoiceId ${invoiceId})`);
    return xml;
  }

  uploadUbl(xml: string, requestId: string, sendToCir: SendToCir = "No", executeValidation = false) {
    return this.request(
      "POST",
      ENDPOINTS.uploadUbl,
      { requestId, sendToCir, executeValidation: String(executeValidation) },
      { contentType: "application/xml", data: xml }
    );
  }

  getSalesInvoice(invoiceId: number) {
    return this.request("GET", ENDPOINTS.getSalesInvoice, { invoiceId: String(invoiceId) });
  }

  /** Allowed by SEF only for invoices in status Draft, New or Sending error. */
  cancel(invoiceId: number, cancelComments: string) {
    return this.request("POST", ENDPOINTS.cancel, {}, {
      contentType: "application/json",
      data: JSON.stringify({ invoiceId, cancelComments }),
    });
  }

  /** Allowed by SEF only for invoices in status Sent, Accepted or Rejected. */
  storno(invoiceId: number, stornoComment: string, stornoNumber?: string) {
    return this.request("POST", ENDPOINTS.storno, {}, {
      contentType: "application/json",
      data: JSON.stringify({ invoiceId, stornoComment, ...(stornoNumber ? { stornoNumber } : {}) }),
    });
  }

  salesInvoiceIds(status: string, dateFrom: string, dateTo: string) {
    // Parameter is spelled "Status" in the API spec 31.07.2026.
    return this.request("POST", ENDPOINTS.salesInvoiceIds, { Status: status, dateFrom, dateTo });
  }

  salesInvoiceXml(invoiceId: number) {
    return this.requestXml(ENDPOINTS.salesInvoiceXml, invoiceId);
  }

  getPurchaseInvoice(invoiceId: number) {
    return this.request("GET", ENDPOINTS.getPurchaseInvoice, { invoiceId: String(invoiceId) });
  }

  purchaseInvoiceIds(status: PurchaseInvoiceStatus, dateFrom: string, dateTo: string) {
    // Same spelling as sales-invoice/ids: the parameter table says "Status" (the curl example uses "status").
    return this.request("POST", ENDPOINTS.purchaseInvoiceIds, { Status: status, dateFrom, dateTo });
  }

  purchaseInvoiceXml(invoiceId: number) {
    return this.requestXml(ENDPOINTS.purchaseInvoiceXml, invoiceId);
  }

  vatExemptionReasons() {
    return this.request("GET", ENDPOINTS.vatExemptionReasons);
  }

  unitMeasures() {
    return this.request("GET", ENDPOINTS.unitMeasures);
  }
}
