/**
 * Read-only UBL summary for invoices downloaded from SEF (sales-invoice/xml, purchase-invoice/xml).
 *
 * Pure and dependency-free: a small XML reader that keeps local element names (namespace prefixes
 * dropped), enough for UBL 2.1 Invoice / CreditNote, optionally wrapped in the SEF DocumentEnvelope.
 * Amounts stay strings exactly as in the XML (no floats). DTDs are refused; only the five predefined
 * entities and numeric character references are decoded.
 */

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text: string;
}

const localName = (qname: string) => qname.slice(qname.indexOf(":") + 1);

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ent: string) => {
    if (ent === "amp") return "&";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    const code = ent.startsWith("#x") ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

const TAG = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function parseXml(xml: string): XmlElement {
  const root: XmlElement = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlElement[] = [root];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    const top = stack[stack.length - 1]!;
    if (lt < 0) {
      top.text += decode(xml.slice(i));
      break;
    }
    if (lt > i) top.text += decode(xml.slice(i, lt));
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end < 0) throw new Error("Malformed XML: unterminated comment");
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end < 0) throw new Error("Malformed XML: unterminated CDATA");
      top.text += xml.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end < 0) throw new Error("Malformed XML: unterminated processing instruction");
      i = end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) throw new Error("XML with a DOCTYPE/DTD is not accepted");
    TAG.lastIndex = lt;
    const m = TAG.exec(xml);
    if (!m) throw new Error(`Malformed XML near position ${lt}`);
    const [whole, close, qname, rawAttrs, selfClose] = m as unknown as [string, string, string, string, string];
    i = lt + whole.length;
    const name = localName(qname);
    if (close) {
      if (stack.length < 2 || top.name !== name) throw new Error(`Malformed XML: unexpected </${qname}>`);
      stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of rawAttrs.matchAll(ATTR)) attrs[localName(a[1]!)] = decode(a[2] ?? a[3] ?? "");
    const el: XmlElement = { name, attrs, children: [], text: "" };
    top.children.push(el);
    if (!selfClose) stack.push(el);
  }
  if (stack.length !== 1) throw new Error(`Malformed XML: <${stack[stack.length - 1]!.name}> not closed`);
  return root;
}

/** Child by local-name path. */
export function child(el: XmlElement | undefined, ...path: string[]): XmlElement | undefined {
  let cur = el;
  for (const p of path) cur = cur?.children.find((c) => c.name === p);
  return cur;
}

function children(el: XmlElement | undefined, name: string): XmlElement[] {
  return el ? el.children.filter((c) => c.name === name) : [];
}

function text(el: XmlElement | undefined, ...path: string[]): string | null {
  const t = child(el, ...path)?.text.trim();
  return t ? t : null;
}

function findFirst(el: XmlElement, names: string[]): XmlElement | undefined {
  for (const c of el.children) {
    if (names.includes(c.name)) return c;
    const deep = findFirst(c, names);
    if (deep) return deep;
  }
  return undefined;
}

/** BT-8 codes allowed on SEF (functional-spec BR-12). */
const VAT_POINT_DATE_CODES: Record<string, string> = {
  "3": "datum izdavanja",
  "35": "datum prometa",
  "432": "datum plaćanja",
};

export interface UblParty {
  name: string | null;
  registrationName: string | null;
  pib: string | null;
  mb: string | null;
  jbkjs: string | null;
  vatId: string | null;
  address: { street: string | null; city: string | null; postalZone: string | null; country: string | null };
  email: string | null;
}

function readParty(wrapper: XmlElement | undefined): UblParty | null {
  const p = child(wrapper, "Party");
  if (!p) return null;
  const endpoint = child(p, "EndpointID");
  const vatId = text(p, "PartyTaxScheme", "CompanyID");
  const ident = children(p, "PartyIdentification").map((x) => text(x, "ID") ?? "");
  const jbkjs = ident.find((v) => v.startsWith("JBKJS:"))?.slice(6) ?? null;
  const pib = (endpoint?.attrs.schemeID === "9948" ? endpoint.text.trim() : null) || (vatId ? vatId.replace(/^RS/, "") : null);
  const addr = child(p, "PostalAddress");
  return {
    name: text(p, "PartyName", "Name") ?? text(p, "PartyLegalEntity", "RegistrationName"),
    registrationName: text(p, "PartyLegalEntity", "RegistrationName"),
    pib: pib || null,
    mb: text(p, "PartyLegalEntity", "CompanyID"),
    jbkjs,
    vatId,
    address: {
      street: text(addr, "StreetName"),
      city: text(addr, "CityName"),
      postalZone: text(addr, "PostalZone"),
      country: text(addr, "Country", "IdentificationCode"),
    },
    email: text(p, "Contact", "ElectronicMail"),
  };
}

export interface UblSummary {
  documentType: "Invoice" | "CreditNote";
  number: string | null;
  typeCode: string | null;
  issueDate: string | null;
  dueDate: string | null;
  currency: string | null;
  /** Datum prometa (BT-72, cac:Delivery/cbc:ActualDeliveryDate). */
  deliveryDate: string | null;
  /** BT-8 (InvoicePeriod/DescriptionCode): 3, 35 or 432; present only when a line is VAT category S. */
  vatPointDateCode: string | null;
  vatPointDateMeaning: string | null;
  period: { start: string | null; end: string | null } | null;
  supplier: UblParty | null;
  buyer: UblParty | null;
  totals: {
    lineExtension: string | null;
    taxExclusive: string | null;
    taxInclusive: string | null;
    allowanceTotal: string | null;
    prepaid: string | null;
    payable: string | null;
  };
  vat: {
    total: string | null;
    subtotals: Array<{
      category: string | null;
      percent: string | null;
      taxable: string | null;
      tax: string | null;
      exemptionReasonCode: string | null;
      exemptionReason: string | null;
    }>;
  };
  references: {
    order: string | null;
    contract: string | null;
    billing: Array<{ id: string | null; issueDate: string | null }>;
  };
  payment: { meansCode: string | null; account: string | null; reference: string | null };
  notes: string[];
  lines: Array<{
    id: string | null;
    name: string | null;
    quantity: string | null;
    unitCode: string | null;
    unitPrice: string | null;
    amount: string | null;
    taxCategory: string | null;
    taxPercent: string | null;
  }>;
  linesTotalCount: number;
  attachments: Array<{ id: string | null; filename: string | null; mimeCode: string | null; approxBytes: number }>;
  /** Leaf values of the SEF DocumentEnvelope header, when the XML came wrapped in it. */
  envelopeHeader: Record<string, string> | null;
}

const MAX_LINES = 100;
const MAX_NOTES = 20;

/** Summarise a UBL Invoice or CreditNote (bare or inside the SEF DocumentEnvelope). */
export function summarizeUbl(xml: string): UblSummary {
  const doc = parseXml(xml);
  const top = doc.children[0];
  if (!top) throw new Error("Empty XML document");
  const inv = ["Invoice", "CreditNote"].includes(top.name) ? top : findFirst(top, ["Invoice", "CreditNote"]);
  if (!inv) throw new Error(`No UBL Invoice or CreditNote found (root element <${top.name}>)`);
  const isCredit = inv.name === "CreditNote";

  let envelopeHeader: Record<string, string> | null = null;
  if (inv !== top) {
    const header = findFirst(top, ["DocumentHeader"]);
    if (header) {
      envelopeHeader = {};
      for (const c of header.children) {
        const v = c.text.trim();
        if (!c.children.length && v) envelopeHeader[c.name] = isBinary(v) ? binaryNote(v) : v;
      }
    }
  }

  const currency = text(inv, "DocumentCurrencyCode");
  const taxTotals = children(inv, "TaxTotal");
  const taxTotal =
    taxTotals.find((t) => child(t, "TaxAmount")?.attrs.currencyID === currency && children(t, "TaxSubtotal").length) ??
    taxTotals.find((t) => child(t, "TaxAmount")?.attrs.currencyID === currency) ??
    taxTotals[0];
  const mt = child(inv, "LegalMonetaryTotal");
  const periodEl = child(inv, "InvoicePeriod");
  const vatPointDateCode = text(periodEl, "DescriptionCode");
  const lineEls = children(inv, isCredit ? "CreditNoteLine" : "InvoiceLine");
  const paymentMeans = child(inv, "PaymentMeans");

  return {
    documentType: isCredit ? "CreditNote" : "Invoice",
    number: text(inv, "ID"),
    typeCode: text(inv, isCredit ? "CreditNoteTypeCode" : "InvoiceTypeCode"),
    issueDate: text(inv, "IssueDate"),
    dueDate: text(inv, "DueDate") ?? text(paymentMeans, "PaymentDueDate"),
    currency,
    deliveryDate: text(inv, "Delivery", "ActualDeliveryDate"),
    vatPointDateCode,
    vatPointDateMeaning: vatPointDateCode ? (VAT_POINT_DATE_CODES[vatPointDateCode] ?? null) : null,
    period:
      periodEl && (text(periodEl, "StartDate") || text(periodEl, "EndDate"))
        ? { start: text(periodEl, "StartDate"), end: text(periodEl, "EndDate") }
        : null,
    supplier: readParty(child(inv, "AccountingSupplierParty")),
    buyer: readParty(child(inv, "AccountingCustomerParty")),
    totals: {
      lineExtension: text(mt, "LineExtensionAmount"),
      taxExclusive: text(mt, "TaxExclusiveAmount"),
      taxInclusive: text(mt, "TaxInclusiveAmount"),
      allowanceTotal: text(mt, "AllowanceTotalAmount"),
      prepaid: text(mt, "PrepaidAmount"),
      payable: text(mt, "PayableAmount"),
    },
    vat: {
      total: text(taxTotal, "TaxAmount"),
      subtotals: children(taxTotal, "TaxSubtotal").map((s) => ({
        category: text(s, "TaxCategory", "ID"),
        percent: text(s, "TaxCategory", "Percent"),
        taxable: text(s, "TaxableAmount"),
        tax: text(s, "TaxAmount"),
        exemptionReasonCode: text(s, "TaxCategory", "TaxExemptionReasonCode"),
        exemptionReason: text(s, "TaxCategory", "TaxExemptionReason"),
      })),
    },
    references: {
      order: text(inv, "OrderReference", "ID"),
      contract: text(inv, "ContractDocumentReference", "ID"),
      billing: children(inv, "BillingReference").map((b) => ({
        id: text(b, "InvoiceDocumentReference", "ID"),
        issueDate: text(b, "InvoiceDocumentReference", "IssueDate"),
      })),
    },
    payment: {
      meansCode: text(paymentMeans, "PaymentMeansCode"),
      account: text(paymentMeans, "PayeeFinancialAccount", "ID"),
      reference: text(paymentMeans, "PaymentID"),
    },
    notes: children(inv, "Note")
      .map((n) => n.text.trim())
      .filter(Boolean)
      .slice(0, MAX_NOTES),
    lines: lineEls.slice(0, MAX_LINES).map((l) => {
      const qty = child(l, isCredit ? "CreditedQuantity" : "InvoicedQuantity");
      return {
        id: text(l, "ID"),
        name: text(l, "Item", "Name"),
        quantity: qty?.text.trim() || null,
        unitCode: qty?.attrs.unitCode ?? null,
        unitPrice: text(l, "Price", "PriceAmount"),
        amount: text(l, "LineExtensionAmount"),
        taxCategory: text(l, "Item", "ClassifiedTaxCategory", "ID"),
        taxPercent: text(l, "Item", "ClassifiedTaxCategory", "Percent"),
      };
    }),
    linesTotalCount: lineEls.length,
    attachments: children(inv, "AdditionalDocumentReference")
      .map((r) => ({ r, bin: child(r, "Attachment", "EmbeddedDocumentBinaryObject") }))
      .filter(({ bin }) => bin)
      .map(({ r, bin }) => ({
        id: text(r, "ID"),
        filename: bin!.attrs.filename ?? null,
        mimeCode: bin!.attrs.mimeCode ?? null,
        approxBytes: Math.floor((bin!.text.replace(/\s/g, "").length * 3) / 4),
      })),
    envelopeHeader,
  };
}

/** Long base64 run (e.g. DocumentPdf in the SEF envelope header, ~90 KB). */
function isBinary(v: string): boolean {
  return v.length >= 200 && /^[A-Za-z0-9+/=\s]+$/.test(v);
}

function binaryNote(b64: string): string {
  return `[base64 izostavljen, ~${Math.floor((b64.replace(/\s/g, "").length * 3) / 4)} B]`;
}

/** Replace long base64 runs (attachments, embedded PDFs) so the XML can be shown without megabytes of noise. */
export function stripBinaryContent(xml: string, minLength = 1000): string {
  const re = new RegExp(`>([A-Za-z0-9+/=\\s]{${minLength},})<`, "g");
  return xml.replace(re, (_, b64: string) => `>${binaryNote(b64)}<`);
}
