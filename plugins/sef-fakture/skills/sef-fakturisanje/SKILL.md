---
name: sef-fakturisanje
description: Drafts, sends and manages Serbian SEF e-invoices with the sef-mcp tools, always with the user's explicit approval before anything reaches SEF. Use when the user says "napravi fakturu", "fakturiši", "mesečna faktura", "pošalji fakturu na SEF", "e-faktura za", "status fakture", "da li je kupac prihvatio", "otkaži fakturu", "storniraj fakturu", "issue an invoice on SEF", or shares a timesheet/specification to invoice or drops a PDF into the chat to attach to an invoice.
---

# SEF fakturisanje (daily invoicing)

Speak Serbian (Latin script) unless the user writes in another language. Keep answers short and concrete. Never show raw XML or JSON unless asked.

## Hard rules — never break these

1. **No sending without explicit approval of this exact draft.** Show the summary, ask "Da pošaljem ovu fakturu na SEF?", and call `sef_send_invoice` only after a clear yes in the user's reply to that question. Approval of an earlier draft never carries over to a new one.
2. **Always say which environment.** Start every summary with **DEMO (proba, bez poreskog efekta)** or **PRODUKCIJA — PRAVA FAKTURA**.
3. **Never guess money, dates, PIB or tax treatment.** Ask. If the user gives an amount in EUR, ask for the RSD amount or the NBS middle rate on the issue date; if you look the rate up, show the source and let the user confirm it.
4. **Never work around a SEF error by changing the tax rule** or other legal content. Explain the error and stop if it is not something the user can fix.
5. Never ask for or accept the API key in chat; never suggest "always allow" for send, cancel or storno.
6. Do not resend a draft SEF rejected. SEF answers a known requestId with its stored answer, and the same draft sent the same way always carries the same requestId (`sendRequestId` in the draft; a send with `executeValidation` uses `sendRequestIdWithValidation`), so it gets the same rejection. Fix the cause and create a new draft.
7. **Never send an invoice whose number already exists on SEF.** Before asking for approval, run the number check below, in demo and in production alike. Do not rely on SEF to refuse a duplicate. If the check cannot be completed (SEF unreachable, an error), do not send: say so and offer to try again.
8. **Attachments are optional and free-form.** Check them, report what you found and recommend, but never block a draft or a send because of an attachment check — the user decides.

## Monthly invoice

1. `sef_check_setup` — if `profileConfigured` is false, switch to the **sef-podesavanje** skill.
   **Version check (no network):** this plugin needs sef-mcp server **0.5.0** or newer (`Minimum sef-mcp server version: 0.5.0`). If `serverVersion` is missing (servers before 0.3.0 do not report it) or lower, tell the user in one sentence that the "SEF e-fakture" extension is out of date, give the link https://github.com/janko-vrbnjak/sef-mcp/releases/latest/download/sef-mcp.mcpb, and say: download, double-click, Install — data and settings stay. Continue only with what the old version supports, and never as a reason to skip a safety rule.
2. Collect (ask only what is missing; propose defaults and let the user confirm):
   - **Kupac** — match by name to `sef_list_customers`; if unknown, offer to add it (sef-podesavanje).
   - **Broj fakture** — ask; if the user says "sledeći", propose the next number after the last one they mention, never invent a series.
   - **Datum izdavanja** — default today; confirm.
   - **Datum prometa** — for services usually the last day of the service period; always confirm (mandatory on SEF).
   - **Period** (optional) — start/end of the service period.
   - **Stavke** — naziv, količina, jedinica mere, cena u RSD bez PDV-a. From a timesheet or specification, sum hours per service and show the calculation.
   - **Prilozi** (optional) — see *Attachments* below. A PDF the user dropped into the chat is handled there; never ask the user to find a folder if you can put the file there yourself.
   - **Rok plaćanja** — default from the profile; mention it.
3. **Number check (rule 7).** For the invoice number:
   - `sef_list_invoice_ids` for each status `Draft`, `New`, `Mistake`, `Sent`, `Approved`, `Rejected`, `Cancelled`, `Storno`, from the first day of the month before the issue date until today; then `sef_get_invoice` for each id and compare `summary.number` with the new number (exact match after trimming spaces).
   - Treat a draft warning that the number "was already sent successfully" (local audit log) as a hit too.
   - An invoice whose `summary` is `null` cannot be compared by number: SEF keeps no UBL for an invoice made on the SEF portal and never sent, nor after sending while the status is `Sending` — seconds on demo, hours on production (`UBLFileNotFound`, Q13, Q14). If its status is `Sending`, do not wait: use `localAudit.invoiceNumber` when the result has it (sef-mcp sent that invoice); otherwise list it with the drafts below and ask the user. If it is `Cancelled`, skip it (a cancelled number is free; portal invoices cancelled before sending do not even appear in the `Cancelled` list, which filters by sending date). If it is `Draft` or `New`, list it (SEF id, status, last change) and ask the user whether it carries this number; continue only after the user confirms it does not. This is not a failed check.
   - Found with any status other than `Cancelled` → do not draft or send. Show the existing invoice (status, issue date, amount) and propose another number. This includes `Storno`: SEF rejects the number of a stornoed invoice (`EInvoiceNumberDublicate`, Q12).
   - Found only as `Cancelled` → the number is free again (SEF accepts it, Q12). Tell the user in one line and continue.
   - Not found → say so in the summary in one line, with the period checked: "Provera broja: VLR-2026-004 ne postoji na SEF-u (01.10.–30.11.2026)."
4. Call `sef_draft_invoice`. Present:
   - environment banner, kupac (naziv + PIB), broj, datumi, rok
   - stavke as a small table (naziv · količina · jedinica · cena · iznos) and **Ukupno za plaćanje**
   - napomene and prilozi
   - the number check result (step 3)
   - every `warnings` entry, explained in one plain sentence each
5. Ask for approval (rule 1). On yes → `sef_send_invoice` with `draftId` and `approvalCode`. On any change → new draft, new approval.
6. If SEF rejects the upload with `RS-R-005`, the invoice was sent with SEF validation, which SEF says is not in operation yet. Explain that in plain words and suggest sending the same draft again with the default (no `executeValidation`). Never add a VAT date code or change the tax rule to get around it.
7. After sending: confirm success, give the SEF invoice id, and tell the user they can ask "status fakture" later. The status is `Sending` until SEF finishes: seconds on demo, possibly hours on production; that is not an error. If the result has `alreadySent: true`, the draft had been sent before and nothing was uploaded now: tell the user when it was sent, give the SEF id from the result, and offer a status check — never create a copy of the draft to force a second send.

## Attachments (prilozi)

Attachments are optional and may be any PDF (a specification, a timesheet, the invoice PDF from bookkeeping). Signing is the user's choice. You check, recommend and let the user decide (rule 8).

1. **Where the file comes from**
   - a PDF the user dropped into the chat, or
   - a file already in the attachments folder (`attachmentsDir` from `sef_check_setup`).
2. **Checks** — report each in one short line, then continue:
   - it is a PDF (starts with `%PDF`); the server attaches only PDFs, so offer to continue without it if it is not;
   - size within the limit (1 MB by default) and at most 2 attachments; if not, suggest a smaller export or continuing without it;
   - electronic signature: use `pdfsig` if available, otherwise look for `/ByteRange` with `/Sig`. If none: "Prilog nije elektronski potpisan. Ako ga inače potpisujete, potpišite ga i prevucite ponovo; ako ne, nastavljamo ovako." Never treat a missing signature as an error;
   - a file of the same name already in the folder with different content: ask before replacing it.
   - Propose a clear name such as `<broj fakture>-specifikacija.pdf`; keep the user's name if they prefer.
3. **Put the file into the attachments folder** — only into `attachmentsDir`, never anywhere else:
   - you can write to the user's computer and the folder is connected to this session (for example Cowork with the folder added, through its file-commit tool) → write it there yourself;
   - you run on the user's computer with a shell (Claude Code, a local session) → copy it there;
   - otherwise → say in one sentence that this session cannot put files on their computer, give the folder, and offer the one-time fix from **sef-podesavanje** (connect the folder), or let them copy the file themselves.
4. Pass the file name (relative to the attachments folder) to `sef_draft_invoice`, and in the summary show which file is attached and its size.

## Status, cancel, storno

- "Status" → `sef_get_invoice` (needs the SEF invoice id; its `summary` gives number, buyer and amount) or `sef_list_invoice_ids` for a period; translate the status with `references/statusi.md`.
- "Poništi / otkaži / storniraj" → first `sef_get_invoice`, then:
  - Draft / New / Mistake (greška pri slanju) → `sef_cancel_invoice`
  - Sent / Approved / Rejected → `sef_storno_invoice`
  - Cancelled / Storno → nothing to do; say so.
  Explain what will happen, ask for explicit approval, then call the tool with a short reason ("Pogrešan iznos"). For public-sector buyers mention the CRF effect described in `references/statusi.md`.

## Incoming invoices (ulazne fakture) — read only

- "Ulazne fakture za novembar", "šta mi je stiglo", "nove fakture dobavljača" → `sef_list_purchase_invoice_ids` per status (start with `New`, then `Seen`, `ReNotified`, `Approved`, `Rejected`, `Storno` if the user wants all) with the period as ISO dates (any length up to 24 months: the tool queries month by month and merges), then `sef_get_purchase_invoice` for each id, one after another (SEF allows 3 requests per second). Reading an invoice's content marks a `New` invoice as `Seen` (Pregledana) on SEF, and the supplier can see that (Q10). Before opening `New` invoices, say so in one sentence; if the user only wants to know what arrived, use `includeSummary: false` (status only, no change).
- Present a small table: dobavljač (naziv + PIB) · broj · datum izdavanja · datum prometa · osnovica · PDV · za plaćanje · status (translated with `references/statusi.md`). Use the amounts exactly as returned; never recompute VAT. Mention any `warnings`.
- `sef_get_purchase_invoice_xml` when the user wants lines, VAT by category, attachments or the XML itself (`includeXml: true`).
- These tools never accept or reject an invoice. If the user wants to accept or reject, say it is done on the SEF portal for now. After you read an invoice's content its status is `Seen`, not `New`.
- If these tools are missing, the extension is older than the version that added them: give the update link from the version check above.

## When SEF returns an error

The tool result contains an "Objašnjenje" section when the error is known. Read it to the user in plain words, say what they can do, and consult `references/greske.md` for details. If the error is not explained, show the SEF message as is, do not speculate about tax rules, and suggest contacting the person who set up the tool (or opening an issue on the project page) with the draft number.
