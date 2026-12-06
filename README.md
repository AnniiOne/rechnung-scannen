# Rechnung scannen

Kleine Web-App (PWA) zum Scannen von Rechnungen mit der Handykamera.

- Fotos, Texterkennung (Tesseract.js, Deutsch) und PDF-Erzeugung (jsPDF) laufen **nur im Browser**.
- Ergebnis: ein Original-PDF zum Teilen/Herunterladen und ein Datenblatt-PDF mit Randdaten
  (Rechnungssteller, Nummer, Datum, Betrag, Zahlungsziel, E-Mail, Kategorie).
- Nur das Datenblatt kann an einen selbst betriebenen Google-Apps-Script-Empfänger gesendet werden.
  URL und Schlüssel werden in der App eingetragen und nur lokal gespeichert – nichts davon steht im Code.

Bibliotheken in `vendor/` (Apache-2.0 bzw. MIT, Lizenzen liegen bei).
