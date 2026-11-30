# sef-mcp

> **EN:** Local-first [MCP](https://modelcontextprotocol.io) server that lets an AI assistant (Claude Desktop, Claude Code, Cursor…) draft and send e-invoices to the Serbian **SEF** (Sistem elektronskih faktura). Safe by default: demo environment, two-step send with human approval, secrets only via a secret manager. Company-specific rules live in a local profile, not in code.

MCP server koji AI asistentu omogućava da **pripremi i pošalje izlaznu e-fakturu na SEF** — na tvom računaru, sa tvojim API ključem, bez posrednika.

## Niste programer?

**→ [Uputstvo za korisnike](docs/za-korisnike.md)**: instalacija dvoklikom u Claude aplikaciji, bez terminala, bez Node.js-a i bez menadžera lozinki. Podaci o firmi i kupcima se unose kroz razgovor.

Preuzimanje: [sef-mcp.mcpb](https://github.com/janko-vrbnjak/sef-mcp/releases/latest/download/sef-mcp.mcpb) (ekstenzija „SEF e-fakture“) i [sef-fakture.plugin](https://github.com/janko-vrbnjak/sef-mcp/releases/latest/download/sef-fakture.plugin) (skillovi).

Ostatak ove stranice je za tehničke korisnike i developere.

## Zašto još jedan SEF MCP

|                                               | Hostovani MCP servisi | sef-mcp                          |
| --------------------------------------------- | --------------------- | -------------------------------- |
| Gde ide tvoj API ključ                        | Kroz tuđi server      | Ostaje na tvom računaru          |
| Ko vidi fakture                               | Treća strana          | Samo ti i SEF                    |
| Slanje                                        | Jedan poziv           | Nacrt → tvoje odobrenje → slanje |
| Pravila firme (PDV status, kupci, numeracija) | U promptu             | U lokalnom profilu, validirano   |
| Podrazumevano okruženje                       | Različito             | **demo** (bez poreskog efekta)   |

## Šta ume

| Alat                                       | Šta radi                                                                                                 | Menja stanje? |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------- |
| `sef_check_setup`                          | Okruženje, sigurnosni prekidači, profil                                                                  | ne            |
| `sef_setup_company`                        | Podešava firmu kroz razgovor (pregled → potvrda)                                                         | samo lokalno  |
| `sef_add_customer`                         | Dodaje ili menja kupca (pregled → potvrda)                                                               | samo lokalno  |
| `sef_ping`                                 | Proverava ključ i vezu sa SEF-om                                                                         | ne            |
| `sef_list_customers`                       | Kupci iz profila                                                                                         | ne            |
| `sef_list_vat_exemption_reasons`           | Zvanične šifre izuzeća (npr. `PDV-RS-33`)                                                                | ne            |
| `sef_list_unit_measures`                   | Zvanične jedinice mere (npr. `MON`, `HUR`, `H87`)                                                        | ne            |
| `sef_draft_invoice`                        | Pravi UBL fakturu lokalno, vraća iznose i `approvalCode`                                                 | samo lokalno  |
| `sef_get_draft`                            | Čita nacrt: okruženje, iznose, `sendRequestId` (opciono XML, bez base64 priloga)                         | ne            |
| `sef_send_invoice`                         | Šalje **odobren** nacrt na SEF, samo u okruženju u kom je napravljen (bez SEF validacije, kao portal)    | **da**        |
| `sef_get_invoice` / `sef_list_invoice_ids` | Status i pregled izlaznih faktura po periodu (mesec po mesec); `sef_get_invoice` dodaje broj, kupca i iznos iz UBL-a | ne            |
| `sef_list_purchase_invoice_ids`            | Ulazne fakture po statusu i periodu                                                                      | ne            |
| `sef_get_purchase_invoice`                 | Status ulazne fakture + dobavljač, broj, datum prometa, iznos i PDV                                      | ne\*          |
| `sef_get_purchase_invoice_xml`             | UBL ulazne fakture: stavke, PDV po kategorijama, prilozi (XML na zahtev, bez base64)                     | ne\*          |
| `sef_cancel_invoice`                       | Otkazuje fakturu u statusu Nacrt / Nova / Greška pri slanju                                              | **da**        |
| `sef_storno_invoice`                       | Stornira fakturu u statusu Poslata / Prihvaćena / Odbijena                                               | **da**        |

\* Ulazne fakture se samo čitaju; prihvatanje i odbijanje ostaje na SEF portalu. Čitanje sadržaja nove ulazne fakture menja njen status u „Pregledana” na SEF-u; spisak i sam status ga ne menjaju (Q10).

Pored alata, server nudi **gotove upite** (`mesecna-faktura`, `podesavanje-firme`, `status-fakture`, `storno-ili-otkazivanje`) i **referentne dokumente** (`sef-mcp://docs/greske`, `…/statusi`, `…/pravila`), koji se prave iz istih podataka koje server koristi.

Plugin **sef-fakture** dodaje dva skilla: `sef-podesavanje` (prvo podešavanje, kupci, folder za priloge) i `sef-fakturisanje` (mesečna faktura, prilog prevučen u razgovor, provera broja fakture na SEF-u pre slanja, status, otkazivanje, storno, ulazne fakture).

## Brzi početak

```bash
git clone https://github.com/janko-vrbnjak/sef-mcp.git && cd sef-mcp
npm install && npm test
node dist/src/index.js init ~/.config/sef-mcp/profile.json   # pa popuni podatke firme
```

Zatim prati **[docs/setup.md](docs/setup.md)**: API ključ u 1Password-u (ili drugom secret manageru), povezivanje sa Claude Desktop / Claude Code / Cursor, prvi test na demo okruženju.

## Bezbednost ukratko

- Podrazumevano `SEF_ENV=demo`. Produkcija traži **dva** prekidača: `SEF_ENV=prod` i `SEF_MCP_ALLOW_PROD_WRITE=true`.
- Slanje zahteva `draftId` + `approvalCode` (prvih 8 znakova SHA-256 XML-a) — šalje se tačno verzija koju si video, i samo u okruženju (demo / prod) u kom je nacrt napravljen.
- Ponovljeno slanje istog nacrta koristi isti `requestId`, pa SEF ne pravi drugu fakturu; nacrt koji je već uspešno poslat ne šalje se ponovo. Skill pre slanja proverava i da broj fakture već ne postoji na SEF-u.
- Ključ se nikad ne loguje, ne vraća iz alata i ne čuva na disku. Prihvata se samo iz okruženja.
- Klijent komunicira isključivo sa `efaktura.mfin.gov.rs` / `demoefaktura.mfin.gov.rs`.
- Prilozi samo iz jednog dozvoljenog foldera (podrazumevano `~/SEF-fakture/prilozi`), samo PDF, najviše 2 po 1 MB.
- Lokalni audit log (`audit.jsonl`) svakog nacrta, slanja i otkazivanja.

Detalji: [SECURITY.md](SECURITY.md) i [docs/technical-spec.md](docs/technical-spec.md).

## Status

**v0.5 — provera u stvarnoj upotrebi.** Prva prava faktura poslata preko konektora na produkciji 30.11.2026; pitanja o ponašanju SEF-a zatvorena su testovima i odgovorima podrške SEF-a, osim Q11 (tačna granica opsega datuma, koju sef-mcp zaobilazi upitom mesec po mesec) — vidi [funkcionalnu specifikaciju](docs/functional-spec.md) §6. Usklađeno sa **SEF 4.2.0** (pravila iz izdanja 3.14–4.2.0, vidi tehničku specifikaciju §11), API specifikacijom od 31.07.2026 i ITU od 01.10.2026. UBL generator reprodukuje strukturu koju SEF sam pravi za fakturu unetu u portal (golden test). Fakture se šalju bez SEF validacije, kao sa portala, jer ta opcija na SEF-u još nije u funkciji (podrška SEF-a, 05.11.2026). Šta sledi: [docs/roadmap.md](docs/roadmap.md); promene po verzijama: [CHANGELOG.md](CHANGELOG.md).

## Dokumentacija

- [Uputstvo za korisnike (bez programiranja)](docs/za-korisnike.md)
- [Privatnost](docs/privatnost.md)
- [Funkcionalna specifikacija](docs/functional-spec.md)
- [Tehnička specifikacija](docs/technical-spec.md)
- [Podešavanje za tehničke korisnike](docs/setup.md)
- [Pakovanje: Claude ekstenzija i skillovi](docs/technical-spec.md#12-packaging-and-release)
- [Odluke o arhitekturi (ADR)](docs/adr/)
- [Doprinos projektu](CONTRIBUTING.md)

## Odricanje odgovornosti

Ovo nije zvaničan alat Ministarstva finansija. Odgovornost za sadržaj i poresku ispravnost faktura ostaje na izdavaocu. Poreske kategorije i šifre izuzeća potvrdi sa svojim knjigovođom.

## Licenca

[MIT](LICENSE)
