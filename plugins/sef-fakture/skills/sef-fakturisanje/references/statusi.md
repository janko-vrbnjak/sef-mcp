# Statusi izlaznih faktura na SEF-u

| Status (API) | Na srpskom        | Šta je moguće                      |
| ------------ | ----------------- | ---------------------------------- |
| `Draft`      | Nacrt             | Otkazivanje (`sef_cancel_invoice`) |
| `New`        | Nova              | Otkazivanje (`sef_cancel_invoice`) |
| `Mistake`    | Greška pri slanju | Otkazivanje (`sef_cancel_invoice`) |
| `Sent`       | Poslata           | Storno (`sef_storno_invoice`)      |
| `Approved`   | Prihvaćena        | Storno (`sef_storno_invoice`)      |
| `Rejected`   | Odbijena          | Storno (`sef_storno_invoice`)      |
| `Cancelled`  | Otkazana          | Ništa — konačno                    |
| `Storno`     | Stornirana        | Ništa — konačno                    |

Napomena: prihvaćena faktura se u dokumentaciji SEF-a navodi i kao `Accepted`; ako alat vrati taj naziv, tretirati ga isto kao `Approved`.

Izvor: SEF API specifikacija 31.07.2026 (otkazivanje samo za Nacrt / Nova / Greška pri slanju; storno samo za Poslata / Prihvaćena / Odbijena).

Pretraga po periodu (`sef_list_invoice_ids`): za New, Draft i Mistake period se računa po datumu kreiranja, za ostale po datumu slanja (SEF 3.15.0). Zato se faktura sa portala koja je otkazana pre slanja ne pojavljuje u spisku otkazanih.

Posle slanja faktura ima status „Sending” (Slanje u toku), a zatim „Sent”: na demo okruženju nekoliko sekundi, na produkciji i više sati (VLR-2026-004: 15:56 → 23:00, 30.11.2026). Dok traje „Sending”, SEF još nema UBL (`UBLFileNotFound`).

## Ulazne fakture (samo čitanje)

| Status (API) | Na srpskom        |
| ------------ | ----------------- |
| `New`        | Nova              |
| `Seen`       | Pregledana        |
| `ReNotified` | Ponovo obaveštena |
| `Approved`   | Prihvaćena        |
| `Rejected`   | Odbijena          |
| `Storno`     | Stornirana        |

sef-mcp ulazne fakture samo čita (`sef_list_purchase_invoice_ids`, `sef_get_purchase_invoice`, `sef_get_purchase_invoice_xml`); prihvatanje i odbijanje se radi na SEF portalu. Izvor: SEF API specifikacija (polje `Status` ulaznog dokumenta).

## Javni sektor (CRF)

Kod kupaca iz javnog sektora faktura se šalje i u Centralni registar faktura (CRF). Od SEF 4.2.0:

- kada kupac **odbije** fakturu na SEF-u, obaveza u CRF-u automatski prelazi u „Odbijena“ — ali samo ako je bila „Aktivna“; ako je „Započeta“ ili „Izmirena“, ostaje nepromenjena;
- ako kupac kasnije **prihvati** prethodno odbijenu fakturu, SEF traži od CRF-a ponovnu aktivaciju obaveze (CRF to obrađuje po svojim pravilima).
