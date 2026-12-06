/*
 * Randdaten aus dem erkannten Rechnungstext ziehen – feste Suchmuster, keine KI, alles auf dem Gerät.
 * Gibt NUR die erlaubten Felder zurück; der Volltext wird nirgends gespeichert.
 */
(function (global) {
  'use strict';

  const DATUM_RE = /\b(\d{1,2})\s?[.\/-]\s?(\d{1,2})\s?[.\/-]\s?(\d{2,4})\b/g;
  const BETRAG_RE = /(?<![\d,.])(\d{1,3}(?:[.\s]\d{3})*|\d+)\s?,\s?(\d{2})(?!\d)/g;
  const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;

  function iso(t, m, j) {
    let jahr = Number(j);
    if (jahr < 100) jahr += 2000;
    const tag = Number(t), monat = Number(m);
    if (monat < 1 || monat > 12 || tag < 1 || tag > 31 || jahr < 2000 || jahr > 2100) return null;
    const d = new Date(Date.UTC(jahr, monat - 1, tag));
    if (d.getUTCMonth() !== monat - 1) return null;
    return d.toISOString().slice(0, 10);
  }

  function datenIn(text) {
    const out = [];
    let m;
    DATUM_RE.lastIndex = 0;
    while ((m = DATUM_RE.exec(text))) { const d = iso(m[1], m[2], m[3]); if (d) out.push(d); }
    return out;
  }

  function betraegeIn(text) {
    const out = [];
    let m;
    BETRAG_RE.lastIndex = 0;
    while ((m = BETRAG_RE.exec(text))) {
      const v = Number(m[1].replace(/[.\s]/g, '') + '.' + m[2]);
      if (!isNaN(v)) out.push(v);
    }
    return out;
  }

  function plusTage(isoDatum, n) {
    const d = new Date(isoDatum + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  // Zeilen mit diesen Wörtern enthalten Patientendaten → für Datum/Rechnungssteller überspringen
  const PATIENT = /geb(?:oren|\.|urtsdatum)|patient|versichert|behandlungszeitraum|leistungszeitraum/i;

  function rechnungsdatum(zeilen, text) {
    const schluessel = /(rechnungsdatum|rechnungs-?datum|datum der rechnung|rechnung vom|re\.?-?datum|ausstellungsdatum)/i;
    for (let i = 0; i < zeilen.length; i++) {
      if (schluessel.test(zeilen[i])) {
        const d = datenIn(zeilen[i])[0] || (zeilen[i + 1] && datenIn(zeilen[i + 1])[0]);
        if (d) return { wert: d, sicher: true };
      }
    }
    // "Musterstadt, den 03.11.2026" / "Datum: 03.11.2026"
    for (const z of zeilen) {
      if (PATIENT.test(z)) continue;
      if (/(,\s*den\s|^\s*datum\b)/i.test(z)) { const d = datenIn(z)[0]; if (d) return { wert: d, sicher: false }; }
    }
    // Fallback: spätestes Datum ≤ heute außerhalb von Patientenzeilen
    const heute = new Date().toISOString().slice(0, 10);
    const kandidaten = zeilen.filter(z => !PATIENT.test(z)).flatMap(datenIn).filter(d => d <= heute).sort();
    return kandidaten.length ? { wert: kandidaten[kandidaten.length - 1], sicher: false } : { wert: '', sicher: false };
  }

  function rechnungsnummer(zeilen) {
    const re = /(?:rechnungs?\s*-?\s*(?:nr|nummer|no)\.?|re\.?\s*-?\s*nr\.?|rg\.?\s*-?\s*nr\.?|belegnummer|beleg-nr\.?|rechnung\s+nr\.?|invoice\s*(?:no|number)\.?)\s*[:#.]?\s*([A-Z0-9][A-Z0-9\-\/.]{2,30})/i;
    for (let i = 0; i < zeilen.length; i++) {
      const m = zeilen[i].match(re);
      if (m && /\d/.test(m[1])) return { wert: m[1].replace(/[.\-\/]+$/, ''), sicher: true };
      // Nummer in der nächsten Zeile
      if (/^(rechnungs?\s*-?\s*(nr|nummer)\.?|re\.?\s*-?\s*nr\.?)\s*:?\s*$/i.test(zeilen[i].trim()) && zeilen[i + 1]) {
        const n = zeilen[i + 1].trim().split(/\s+/)[0];
        if (/\d/.test(n)) return { wert: n, sicher: false };
      }
    }
    return { wert: '', sicher: false };
  }

  function betrag(zeilen, text) {
    const stufen = [
      /(zu\s+zahlen(?:der)?\s*(?:betrag)?|rechnungsbetrag|gesamtbetrag|endbetrag|zahlbetrag|offener\s+betrag|forderungsbetrag)/i,
      /(gesamtsumme|summe\s+gesamt|gesamt\s*(?:eur|€)?\s*[:]?|rechnungssumme)/i,
      /(\bsumme\b|\bbetrag\b|\btotal\b)/i,
    ];
    for (const re of stufen) {
      for (let i = zeilen.length - 1; i >= 0; i--) { // von unten: Summen stehen meist am Ende
        if (!re.test(zeilen[i])) continue;
        let b = betraegeIn(zeilen[i]);
        if (!b.length && zeilen[i + 1]) b = betraegeIn(zeilen[i + 1]);
        if (b.length) return { wert: b[b.length - 1], sicher: re === stufen[0] };
      }
    }
    const alle = betraegeIn(text);
    return alle.length ? { wert: Math.max(...alle), sicher: false } : { wert: null, sicher: false };
  }

  function zahlungsziel(zeilen, text, reDatum) {
    const bis = /(zahlbar\s+bis|bitte\s+(?:bis|spätestens)|spätestens\s+(?:bis\s+)?(?:zum|am)?|fällig\s+(?:am|bis|zum)|zahlungsziel|bis\s+zum)/i;
    for (let i = 0; i < zeilen.length; i++) {
      if (bis.test(zeilen[i])) {
        const d = datenIn(zeilen[i]).find(x => !reDatum || x >= reDatum) ||
          (zeilen[i + 1] && datenIn(zeilen[i + 1]).find(x => !reDatum || x >= reDatum));
        if (d) return { wert: d, geschaetzt: false, sicher: true };
      }
    }
    const m = text.match(/innerhalb\s+(?:von\s+)?(\d{1,3})\s*(?:kalender)?tag/i) ||
      text.match(/(\d{1,3})\s*tage\s+(?:nach|ab)\s+(?:rechnungs|erhalt|zugang)/i);
    if (m && reDatum) return { wert: plusTage(reDatum, Number(m[1])), geschaetzt: false, sicher: false };
    return reDatum ? { wert: plusTage(reDatum, 30), geschaetzt: true, sicher: false } : { wert: '', geschaetzt: true, sicher: false };
  }

  function email(text) {
    const alle = (text.match(EMAIL_RE) || []).map(e => e.toLowerCase());
    // Adressen von Kostenträgern/Banken nicht nehmen
    const gut = alle.filter(e => !/(versicherung|beihilfe|bva\.bund|sparkasse|bank)/.test(e));
    return { wert: gut[0] || '', sicher: false };
  }

  const STELLER = /(dr\.?\s*(med\.?|dent\.?)?|praxis|zahnarzt|zahnärzt|klinik|kliniken|krankenhaus|klinikum|hospital|apotheke|mvz|medizinisches versorgungszentrum|gemeinschaftspraxis|physio|optik|sanitätshaus|labor|radiologie|verrechnungsstelle|pvs|abrechnungsstelle)/i;

  // Abrechnungs-Dienstleister (schreiben die Rechnung im Auftrag des Arztes)
  const DIENSTLEISTER = /(\bpvs\b|ihre-pvs|verrechnungsstelle|abrechnungsstelle|abrechnungszentrum|abrechnungsgesellschaft|abrechnungsservice|ärztliche\s+abrechnung|zahnärztliche\s+abrechnung|\bmedas\b|\bunimed\b|health\s*ag|\bbfs\b|dr\.?\s*meindl|\bzab\b|\bdzr\b|\babz\b|factoring|medipay|\bnovitas\b)/i;

  // "im Auftrag von Dr. X", "Rechnung im Namen und für Rechnung von …", "Leistungserbringer: …"
  const AUFTRAG = /(?:im\s+(?:namen\s+und\s+)?auftrag(?:\s+und\s+im\s+namen)?\s*(?:von|des|der|für)?|im\s+namen\s+(?:und\s+für\s+rechnung\s+)?(?:von|des|der)|für\s+rechnung\s+(?:von|des|der)|leistungserbringer(?:in)?|behandelnde[rs]?\s+(?:arzt|ärztin|zahnarzt|zahnärztin|praxis|therapeut(?:in)?)|liquidation\s+(?:für|von|des|der)|liquidationsberechtigte[rs]?|abrechnung\s+für|ihre\s+behandlung\s+(?:bei|durch)|behandlung\s+durch|behandler(?:in)?)\s*[:,]?\s*(.*)$/i;
  const ARZTNAME = /\b(?:[Dd][Rr]\.?\s*(?:med\.?\s*)?(?:dent\.?\s*)?(?:univ\.?\s*)?|[Pp]rof\.?\s*|[Pp]raxis\s+|[Zz]ahnarztpraxis\s+|[Gg]emeinschaftspraxis\s+|MVZ\s+)[A-ZÄÖÜ][\wäöüß.\-]+(?:\s+[A-ZÄÖÜ][\wäöüß.\-]+){0,3}/;

  function nameAus(s) {
    let t = String(s || '').replace(/^(herrn?|frau)\s+/i, '');
    t = t.split(/,|\s[-–]\s|\s(?:wurden|erbracht|erstellt|für Ihre|vom|am)\s/i)[0];
    t = saeubern(t).replace(/[.\s]+$/, '');
    // Lesefehler-Reste vorne weg ("FE Eugen Muster" → "Eugen Muster"), Titel wie Dr./Prof. bleiben
    t = t.replace(/^(?:(?![Dd]r\b|[Pp]rof\b)[A-ZÄÖÜ]{1,2}\.?\s+)+(?=[A-ZÄÖÜ][a-zäöüß])/, '');
    return /[a-zäöüß]{3}/i.test(t) && !DIENSTLEISTER.test(t) && !PATIENT.test(t) ? t : '';
  }

  function rechnungssteller(zeilen) {
    const oben = zeilen.slice(0, 18);
    let kopf = '';
    for (const z of oben) {
      const t = z.trim();
      if (t.length < 4 || t.length > 80 || PATIENT.test(t)) continue;
      if (/^(frau|herrn?|an)\b/i.test(t)) continue; // Empfängerzeile
      if (STELLER.test(t) || DIENSTLEISTER.test(t)) { kopf = saeubern(t); break; }
    }
    if (!kopf) {
      const erste = oben.map(z => z.trim()).find(z => z.length >= 4 && /[a-zäöü]{3}/i.test(z) && !PATIENT.test(z));
      kopf = erste ? saeubern(erste) : '';
    }
    const dienstleister = zeilen.find(z => DIENSTLEISTER.test(z) && !PATIENT.test(z));
    const istDienstleister = DIENSTLEISTER.test(kopf) || !!dienstleister;

    // 1. Ausdrücklich genannter Auftraggeber/Leistungserbringer
    for (let i = 0; i < zeilen.length; i++) {
      const m = zeilen[i].match(AUFTRAG);
      if (!m) continue;
      let name = nameAus(m[1]);
      if (!name && zeilen[i + 1]) name = nameAus(zeilen[i + 1]);
      if (name) {
        return { wert: name, abrechnungsstelle: istDienstleister ? dienstleisterName(kopf, dienstleister) : '', sicher: true };
      }
    }
    // 2. Rechnung kommt von einem Dienstleister → Arztnamen irgendwo sonst suchen
    if (istDienstleister) {
      for (const z of zeilen) {
        if (PATIENT.test(z) || DIENSTLEISTER.test(z) || /^(frau|herrn?|an)\b/i.test(z)) continue;
        const m = z.match(ARZTNAME);
        if (m) return { wert: nameAus(m[0]) || saeubern(m[0]), abrechnungsstelle: dienstleisterName(kopf, dienstleister), sicher: false };
      }
      return { wert: '', abrechnungsstelle: dienstleisterName(kopf, dienstleister), sicher: false };
    }
    return { wert: kopf, abrechnungsstelle: '', sicher: false };
  }

  function dienstleisterName(kopf, zeile) {
    const quelle = DIENSTLEISTER.test(kopf) ? kopf : (zeile || '');
    const m = quelle.match(/(?:privatärztliche\s+)?(?:pvs|verrechnungsstelle|abrechnungs\w+|medas|unimed|bfs|zab|dzr|abz|novitas)[\wäöüß .\-\/]*/i);
    // einzelne Buchstaben am Ende sind meist Lesefehler ("PVS rhein A" → "PVS rhein")
    return saeubern(m ? m[0] : quelle).replace(/(\s+[A-Za-zÄÖÜäöü]\.?)+$/, '').slice(0, 60);
  }

  function saeubern(s) {
    return s.replace(/\s*[|•·]\s*.*$/, '')        // Adresse hinter Trennzeichen
      .replace(/\s{2,}.*$/, '')                     // zweite Spalte
      .replace(/[^\wäöüÄÖÜß.,&\-\/ ]/g, '')
      .trim().slice(0, 80);
  }

  function kategorie(text, steller) {
    const t = (steller + ' ' + text).toLowerCase();
    if (/zahnarzt|zahnärzt|kieferorthop|dental|dent\./.test(t)) return 'Zahnarzt';
    if (/apotheke/.test(t)) return 'Apotheke / Rezept';
    if (/krankenhaus|klinikum|kliniken|\bklinik\b|hospital|stationär/.test(t)) return 'Krankenhaus';
    if (/physio|ergotherap|logopäd|heilpraktik|psychotherap|osteopath|krankengymnast/.test(t)) return 'Therapie';
    if (/optik|brille|kontaktlinse|hörgerät|hörakust|sanitätshaus|orthopädietechn|hilfsmittel/.test(t)) return 'Hilfsmittel / Brille';
    return 'Arzt';
  }

  /** Hauptfunktion */
  function felderAusText(text) {
    const zeilen = String(text || '').split(/\r?\n/).map(z => z.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const voll = zeilen.join('\n');
    const rd = rechnungsdatum(zeilen, voll);
    const zz = zahlungsziel(zeilen, voll, rd.wert);
    const st = rechnungssteller(zeilen);
    const be = betrag(zeilen, voll);
    const nr = rechnungsnummer(zeilen);
    const em = email(voll);
    return {
      rechnungssteller: st.wert,
      abrechnungsstelle: st.abrechnungsstelle || '',
      kategorie: kategorie(voll, st.wert),
      rechnungsdatum: rd.wert,
      rechnungsnummer: nr.wert,
      betrag: be.wert,
      zahlungsziel: zz.wert,
      zielGeschaetzt: zz.geschaetzt,
      email: em.wert,
      unsicher: Object.entries({ rechnungssteller: st, rechnungsdatum: rd, rechnungsnummer: nr, betrag: be, zahlungsziel: zz })
        .filter(([, v]) => !v.sicher || v.wert === '' || v.wert === null).map(([k]) => k),
    };
  }

  // Wörter, die auf Gesundheitsdetails hindeuten – darf nicht in die Randdaten
  const SENSIBEL = [
    /psych/i, /onkolog/i, /tumor|krebs|karzinom/i, /diagnos/i, /befund/i, /\bicd\b/i,
    /hiv|aids|hepatitis/i, /sucht|entzug|abhängig/i, /schwanger|gynäk|frauenarzt/i,
    /urolog|venerolog|dermatolog|neurolog|kardiolog|gastroenterolog|rheumatolog|endokrinolog/i,
    /\btherapie\s+(?:gegen|bei|wegen)\b/i, /\b(mg|ml|tabletten?|kapseln?|tropfen)\b/i,
  ];
  const ICD = /\b[A-TV-Z][0-9]{2}\.[0-9]{1,2}[GVZA]?\b/;

  /** Prüft die Felder auf Gesundheitsdetails. Rückgabe: Liste von Hinweisen. */
  function sensibelPruefen(f) {
    const hinweise = [];
    const pruefe = (name, wert) => {
      const w = String(wert || '');
      if (!w) return;
      if (SENSIBEL.some(re => re.test(w)) || ICD.test(w)) {
        hinweise.push(name + ': „' + w + '“ klingt nach Fachrichtung, Diagnose oder Medikament – bitte neutral fassen (z. B. „Praxis Dr. Muster“).');
      }
    };
    pruefe('Rechnungssteller', f.rechnungssteller);
    pruefe('Abrechnung über', f.abrechnungsstelle);
    pruefe('Rechnungsnummer', f.rechnungsnummer);
    pruefe('E-Mail', f.email);
    return hinweise;
  }

  const api = { felderAusText, sensibelPruefen, datenIn, betraegeIn, plusTage };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.Extraktion = api;
})(typeof window !== 'undefined' ? window : globalThis);
