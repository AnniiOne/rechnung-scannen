/*
 * Rechnung scannen – läuft komplett im Browser.
 * Fotos → Seiten bearbeiten → Texterkennung (Tesseract, lokal) → Randdaten prüfen →
 *   (a) Original-PDF: nur teilen/herunterladen, verlässt das Gerät nur, wenn du es selbst teilst
 *   (b) Datenblatt-PDF (nur Randdaten) → Apps Script „Finanz-Scan“ → Drive Finanzen/00_Eingang
 * Erkannter Volltext und Fotos werden nie gespeichert (nur im Arbeitsspeicher, bis „Neue Rechnung“).
 */
(function () {
  'use strict';

  const $ = s => document.querySelector(s);
  const MAX_SEITE = 2000;        // längste Kante in Pixeln (~240 dpi bei A4)
  const JPEG_QUALI = 0.72;
  const SPEICHER_EINST = 'scanEinst';
  const SPEICHER_QUEUE = 'scanWarteschlange';

  const state = {
    seiten: [],      // {id, bild: ImageBitmap|HTMLImageElement, rot, crop:{x,y,w,h} (0..1), filter, canvas, thumb}
    felder: null,
    scanId: null,
    originalBlob: null,
    blattBlob: null,
    gesendet: false,
  };
  let worker = null;

  // ------------------------------------------------------------------ Navigation
  function zeigeSchritt(n) {
    [1, 2, 3].forEach(i => { $('#schritt' + i).hidden = i !== n; });
    document.querySelectorAll('.schritte span').forEach(s => s.classList.toggle('aktiv', Number(s.dataset.schritt) === n));
    window.scrollTo(0, 0);
  }

  // ------------------------------------------------------------------ Seiten
  async function bildLaden(datei) {
    try {
      return await createImageBitmap(datei, { imageOrientation: 'from-image' });
    } catch (e) {
      const url = URL.createObjectURL(datei);
      const img = new Image();
      await new Promise((ok, f) => { img.onload = ok; img.onerror = f; img.src = url; });
      URL.revokeObjectURL(url);
      return img;
    }
  }

  async function dateienHinzu(liste) {
    for (const datei of liste) {
      if (!datei.type.startsWith('image/')) continue;
      const bild = await bildLaden(datei);
      const seite = { id: Math.random().toString(36).slice(2), bild, rot: 0, crop: { x: 0, y: 0, w: 1, h: 1 }, filter: $('#chkFilter').checked };
      await seiteRendern(seite);
      state.seiten.push(seite);
    }
    seitenZeichnen();
  }

  /** Dreht, schneidet zu, skaliert und filtert eine Seite → seite.canvas */
  async function seiteRendern(seite) {
    const b = seite.bild;
    const bw = b.width, bh = b.height;
    const quer = seite.rot % 180 !== 0;
    const rw = quer ? bh : bw, rh = quer ? bw : bh;
    const cx = Math.round(seite.crop.x * rw), cy = Math.round(seite.crop.y * rh);
    const cw = Math.max(10, Math.round(seite.crop.w * rw)), ch = Math.max(10, Math.round(seite.crop.h * rh));
    const skala = Math.min(1, MAX_SEITE / Math.max(cw, ch));
    const out = document.createElement('canvas');
    out.width = Math.round(cw * skala); out.height = Math.round(ch * skala);
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, out.width, out.height);
    ctx.save();
    ctx.scale(skala, skala);
    ctx.translate(-cx, -cy);
    // Drehung um die Mitte des gedrehten Bildes
    ctx.translate(rw / 2, rh / 2);
    ctx.rotate(seite.rot * Math.PI / 180);
    ctx.drawImage(b, -bw / 2, -bh / 2);
    ctx.restore();
    if (seite.filter) dokumentFilter(ctx, out.width, out.height);
    seite.canvas = out;
    seite.thumb = out.toDataURL('image/jpeg', 0.5);
  }

  /** Graustufen + Kontrast strecken: Papier wird weiß, Schrift dunkel. */
  function dokumentFilter(ctx, w, h) {
    const daten = ctx.getImageData(0, 0, w, h);
    const p = daten.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < p.length; i += 4) {
      const g = (p[i] * 299 + p[i + 1] * 587 + p[i + 2] * 114) / 1000 | 0;
      p[i] = g; hist[g]++;
    }
    const n = p.length / 4;
    let lo = 0, hi = 255, s = 0;
    for (let i = 0; i < 256; i++) { s += hist[i]; if (s > n * 0.01) { lo = i; break; } }
    s = 0;
    for (let i = 255; i >= 0; i--) { s += hist[i]; if (s > n * 0.25) { hi = i; break; } } // Papier = obere 25 %
    if (hi - lo < 40) { lo = Math.max(0, hi - 120); }
    const lut = new Uint8ClampedArray(256);
    for (let i = 0; i < 256; i++) {
      let v = (i - lo) / (hi - lo);
      v = Math.min(1, Math.max(0, v));
      v = Math.pow(v, 1.4);            // Schrift etwas kräftiger
      lut[i] = v > 0.92 ? 255 : v * 255;
    }
    for (let i = 0; i < p.length; i += 4) { const v = lut[p[i]]; p[i] = p[i + 1] = p[i + 2] = v; }
    ctx.putImageData(daten, 0, 0);
  }

  function seitenZeichnen() {
    const ol = $('#seitenListe');
    ol.innerHTML = '';
    state.seiten.forEach((s, i) => {
      const li = document.createElement('li');
      li.className = 'seite';
      li.innerHTML = `<span class="nr">${i + 1}</span><img alt="Seite ${i + 1}" src="${s.thumb}">
        <span class="aktionen">
          <button data-a="zuschnitt" aria-label="Zuschneiden und drehen">✂</button>
          <button data-a="hoch" aria-label="Nach oben" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button data-a="weg" aria-label="Seite entfernen">✕</button>
        </span>`;
      li.querySelectorAll('button').forEach(btn => btn.addEventListener('click', () => seitenAktion(btn.dataset.a, i)));
      ol.appendChild(li);
    });
    $('#keineSeiten').hidden = state.seiten.length > 0;
    $('#btnWeiter1').disabled = state.seiten.length === 0;
  }

  function seitenAktion(a, i) {
    if (a === 'weg') { state.seiten.splice(i, 1); seitenZeichnen(); }
    if (a === 'hoch' && i > 0) { const [s] = state.seiten.splice(i, 1); state.seiten.splice(i - 1, 0, s); seitenZeichnen(); }
    if (a === 'zuschnitt') zuschnittOeffnen(state.seiten[i]);
    ergebnisVerwerfen();
  }

  // ------------------------------------------------------------------ Zuschneiden
  const zs = { seite: null, rot: 0, crop: null, bild: null, lage: null, ziehen: null };

  function zuschnittOeffnen(seite) {
    zs.seite = seite; zs.rot = seite.rot; zs.crop = { ...seite.crop };
    $('#dlgZuschnitt').showModal();
    requestAnimationFrame(zuschnittZeichnen);
  }

  function zuschnittZeichnen() {
    const cv = $('#zsCanvas');
    const r = cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    cv.width = r.width * dpr; cv.height = r.height * dpr;
    const ctx = cv.getContext('2d');
    ctx.scale(dpr, dpr);
    const b = zs.seite.bild, quer = zs.rot % 180 !== 0;
    const rw = quer ? b.height : b.width, rh = quer ? b.width : b.height;
    const sk = Math.min(r.width / rw, r.height / rh);
    const dw = rw * sk, dh = rh * sk, ox = (r.width - dw) / 2, oy = (r.height - dh) / 2;
    zs.lage = { ox, oy, dw, dh };
    ctx.clearRect(0, 0, r.width, r.height);
    ctx.save();
    ctx.translate(ox + dw / 2, oy + dh / 2);
    ctx.rotate(zs.rot * Math.PI / 180);
    ctx.drawImage(b, -b.width * sk / 2, -b.height * sk / 2, b.width * sk, b.height * sk);
    ctx.restore();
    const c = zs.crop;
    const x = ox + c.x * dw, y = oy + c.y * dh, w = c.w * dw, h = c.h * dh;
    ctx.fillStyle = 'rgba(0,0,0,.45)';
    ctx.fillRect(ox, oy, dw, y - oy);
    ctx.fillRect(ox, y + h, dw, oy + dh - y - h);
    ctx.fillRect(ox, y, x - ox, h);
    ctx.fillRect(x + w, y, ox + dw - x - w, h);
    ctx.strokeStyle = '#f2a65a'; ctx.lineWidth = 2; ctx.strokeRect(x, y, w, h);
    ctx.fillStyle = '#f2a65a';
    [[x, y], [x + w, y], [x, y + h], [x + w, y + h]].forEach(([px, py]) => { ctx.beginPath(); ctx.arc(px, py, 11, 0, 7); ctx.fill(); });
  }

  function zsPunkt(ev) {
    const r = $('#zsCanvas').getBoundingClientRect();
    const { ox, oy, dw, dh } = zs.lage;
    return { x: (ev.clientX - r.left - ox) / dw, y: (ev.clientY - r.top - oy) / dh, px: ev.clientX - r.left, py: ev.clientY - r.top };
  }

  function zsRunter(ev) {
    const p = zsPunkt(ev), c = zs.crop, { ox, oy, dw, dh } = zs.lage;
    const ecken = [['tl', c.x, c.y], ['tr', c.x + c.w, c.y], ['bl', c.x, c.y + c.h], ['br', c.x + c.w, c.y + c.h]];
    let best = null, dmin = 40;
    for (const [n, ex, ey] of ecken) {
      const d = Math.hypot(ox + ex * dw - p.px, oy + ey * dh - p.py);
      if (d < dmin) { dmin = d; best = n; }
    }
    if (!best && p.x > c.x && p.x < c.x + c.w && p.y > c.y && p.y < c.y + c.h) best = 'move';
    if (!best) return;
    zs.ziehen = { art: best, start: p, crop: { ...c } };
    $('#zsCanvas').setPointerCapture(ev.pointerId);
  }

  function zsZiehen(ev) {
    if (!zs.ziehen) return;
    const p = zsPunkt(ev), z = zs.ziehen, c0 = z.crop;
    const kl = v => Math.min(1, Math.max(0, v));
    const MIN = 0.1;
    let x1 = c0.x, y1 = c0.y, x2 = c0.x + c0.w, y2 = c0.y + c0.h;
    if (z.art === 'move') {
      const dx = p.x - z.start.x, dy = p.y - z.start.y;
      const nx = Math.min(1 - c0.w, Math.max(0, c0.x + dx)), ny = Math.min(1 - c0.h, Math.max(0, c0.y + dy));
      zs.crop = { x: nx, y: ny, w: c0.w, h: c0.h };
    } else {
      if (z.art.includes('l')) x1 = Math.min(kl(p.x), x2 - MIN);
      if (z.art.includes('r')) x2 = Math.max(kl(p.x), x1 + MIN);
      if (z.art.includes('t')) y1 = Math.min(kl(p.y), y2 - MIN);
      if (z.art.includes('b')) y2 = Math.max(kl(p.y), y1 + MIN);
      zs.crop = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }
    zuschnittZeichnen();
  }

  // ------------------------------------------------------------------ Texterkennung
  async function ocrStarten() {
    zeigeSchritt(2);
    $('#formular').hidden = true;
    $('#ocrStatus').hidden = false;
    const balken = $('#ocrBalken'), info = $('#ocrText');
    const n = state.seiten.length;
    let seiteNr = 0;
    try {
      if (!worker) {
        info.textContent = 'Texterkennung wird geladen (beim ersten Mal ca. 5 MB) …';
        worker = await Tesseract.createWorker('deu', 1, {
          workerPath: new URL('vendor/worker.min.js', location.href).href,
          corePath: new URL('vendor/core/', location.href).href,
          langPath: new URL('vendor/lang', location.href).href,
          gzip: true,
          logger: m => {
            if (m.status === 'recognizing text') {
              balken.style.width = Math.round(((seiteNr + m.progress) / n) * 100) + '%';
            }
          },
        });
      }
      let text = '';
      for (seiteNr = 0; seiteNr < n; seiteNr++) {
        info.textContent = `Lese Seite ${seiteNr + 1} von ${n} …`;
        const { data } = await worker.recognize(state.seiten[seiteNr].canvas);
        text += data.text + '\n';
      }
      state.felder = Extraktion.felderAusText(text);
      text = null; // Volltext sofort verwerfen
      balken.style.width = '100%';
      formularFuellen(state.felder);
    } catch (e) {
      console.error(e);
      info.textContent = 'Texterkennung fehlgeschlagen – bitte Felder von Hand ausfüllen.';
      state.felder = Extraktion.felderAusText('');
      formularFuellen(state.felder);
    }
  }

  function formularFuellen(f) {
    const form = $('#formular');
    form.rechnungssteller.value = f.rechnungssteller || '';
    form.abrechnungsstelle.value = f.abrechnungsstelle || '';
    form.kategorie.value = f.kategorie || 'Arzt';
    form.rechnungsdatum.value = f.rechnungsdatum || '';
    form.rechnungsnummer.value = f.rechnungsnummer || '';
    form.betrag.value = f.betrag != null ? f.betrag.toFixed(2).replace('.', ',') : '';
    form.zahlungsziel.value = f.zahlungsziel || '';
    form.zielGeschaetzt.checked = !!f.zielGeschaetzt;
    form.email.value = f.email || '';
    ['rechnungssteller', 'rechnungsdatum', 'rechnungsnummer', 'betrag', 'zahlungsziel']
      .forEach(k => form[k].classList.toggle('unsicher', (f.unsicher || []).includes(k)));
    $('#warnungen').hidden = true;
    $('#ocrStatus').hidden = true;
    form.hidden = false;
  }

  function formularLesen() {
    const form = $('#formular');
    const betrag = Number(String(form.betrag.value).replace(/\s|€/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));
    return {
      rechnungssteller: form.rechnungssteller.value.trim(),
      abrechnungsstelle: form.abrechnungsstelle.value.trim(),
      kategorie: form.kategorie.value,
      rechnungsdatum: form.rechnungsdatum.value,
      rechnungsnummer: form.rechnungsnummer.value.trim(),
      betrag: isNaN(betrag) ? null : Math.round(betrag * 100) / 100,
      zahlungsziel: form.zahlungsziel.value,
      zielGeschaetzt: form.zielGeschaetzt.checked,
      email: form.email.value.trim().toLowerCase(),
    };
  }

  let warnungBestaetigt = false;
  function formularAbschicken(ev) {
    ev.preventDefault();
    const f = formularLesen();
    if (!f.rechnungssteller || !f.rechnungsdatum || f.betrag == null) {
      zeigeWarnung(['Rechnungssteller, Rechnungsdatum und Betrag sind Pflicht.']);
      return;
    }
    const hinweise = Extraktion.sensibelPruefen(f);
    if (hinweise.length && !warnungBestaetigt) {
      zeigeWarnung(hinweise.concat(['Wenn es wirklich so bleiben soll: nochmal auf „Weiter“ tippen.']));
      warnungBestaetigt = true;
      return;
    }
    warnungBestaetigt = false;
    state.felder = f;
    if (!state.scanId) state.scanId = (crypto.randomUUID ? crypto.randomUUID() : 'scan-' + Date.now() + '-' + Math.random().toString(36).slice(2));
    pdfsErzeugen();
    zeigeSchritt(3);
  }

  function zeigeWarnung(liste) {
    const w = $('#warnungen');
    w.innerHTML = liste.map(t => '<p>' + t.replace(/</g, '&lt;') + '</p>').join('');
    w.hidden = false;
    w.scrollIntoView({ block: 'center' });
  }

  // ------------------------------------------------------------------ PDFs
  function dateiTeil(s) {
    return String(s || '').normalize('NFC').replace(/[\\/:*?"<>|,]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').slice(0, 40) || 'Unbekannt';
  }
  function betragText(b) { return b == null ? '' : b.toFixed(2).replace('.', ','); }
  function deDatum(iso) { return iso ? iso.split('-').reverse().join('.') : '–'; }

  function dateiname(art) {
    const f = state.felder;
    return `${f.rechnungsdatum}_${dateiTeil(f.rechnungssteller)}_${art}_${betragText(f.betrag)}.pdf`;
  }

  function pdfsErzeugen() {
    const { jsPDF } = window.jspdf;
    // (a) Original
    const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
    state.seiten.forEach((s, i) => {
      if (i > 0) doc.addPage('a4', 'portrait');
      const c = s.canvas;
      const pw = 210, ph = 297;
      const sk = Math.min(pw / c.width, ph / c.height);
      const w = c.width * sk, h = c.height * sk;
      doc.addImage(c.toDataURL('image/jpeg', JPEG_QUALI), 'JPEG', (pw - w) / 2, (ph - h) / 2, w, h, undefined, 'FAST');
    });
    doc.setProperties({ title: dateiname('Arztrechnung').replace(/\.pdf$/, ''), creator: 'Rechnung scannen' });
    state.originalBlob = doc.output('blob');

    // (b) Datenblatt – nur Randdaten
    const f = state.felder;
    const d = new jsPDF({ unit: 'mm', format: 'a4' });
    d.setFont('helvetica', 'bold'); d.setFontSize(16);
    d.text('Datenblatt Arztrechnung', 20, 25);
    d.setFont('helvetica', 'normal'); d.setFontSize(9);
    d.text('Nur Randdaten fuer Abrechnung und Register - ohne Diagnosen, Befunde, Medikamente.', 20, 32);
    d.text('Das Original wird separat aufbewahrt und bei Beihilfe/Krankenversicherung eingereicht.', 20, 37);
    const zeilen = [
      ['Rechnungssteller', f.rechnungssteller],
      ['Abrechnung ueber', f.abrechnungsstelle || '-'],
      ['Kategorie', f.kategorie],
      ['Rechnungsdatum', deDatum(f.rechnungsdatum)],
      ['Rechnungsnummer', f.rechnungsnummer || '-'],
      ['Rechnungsbetrag', betragText(f.betrag) + ' EUR'],
      ['Zahlungsziel', deDatum(f.zahlungsziel) + (f.zielGeschaetzt ? ' (geschaetzt)' : '')],
      ['E-Mail Rechnungssteller', f.email || '-'],
      ['Seiten im Original', String(state.seiten.length)],
      ['Originaldatei', dateiname('Arztrechnung')],
      ['Gescannt am', new Date().toLocaleString('de-DE')],
      ['Scan-ID', state.scanId],
    ];
    d.setFontSize(11);
    let y = 52;
    zeilen.forEach(([k, v]) => {
      d.setFont('helvetica', 'bold'); d.text(k, 20, y);
      d.setFont('helvetica', 'normal'); d.text(d.splitTextToSize(String(v), 110), 80, y);
      y += 9;
    });
    d.setFontSize(7); d.setTextColor(120);
    d.text('SCAN-APP-JSON ' + JSON.stringify(datenblattJson()), 20, 285, { maxWidth: 170 });
    d.setProperties({ title: 'Datenblatt ' + f.rechnungssteller, creator: 'Rechnung scannen' });
    state.blattBlob = d.output('blob');

    $('#origInfo').textContent = `${dateiname('Arztrechnung')} · ${state.seiten.length} S. · ${Math.round(state.originalBlob.size / 1024)} KB`;
    $('#blattInfo').textContent = dateiname('Arztrechnung-Datenblatt');
    status('', '');
  }

  function datenblattJson() {
    const f = state.felder;
    return {
      v: 1, scanId: state.scanId, rechnungssteller: f.rechnungssteller, abrechnungsstelle: f.abrechnungsstelle, kategorie: f.kategorie,
      rechnungsdatum: f.rechnungsdatum, rechnungsnummer: f.rechnungsnummer, betrag: f.betrag,
      zahlungsziel: f.zahlungsziel, zielGeschaetzt: f.zielGeschaetzt, email: f.email,
      seiten: state.seiten.length, originaldatei: dateiname('Arztrechnung'),
    };
  }

  async function originalTeilen() {
    const datei = new File([state.originalBlob], dateiname('Arztrechnung'), { type: 'application/pdf' });
    if (navigator.canShare && navigator.canShare({ files: [datei] })) {
      try {
        await navigator.share({ files: [datei], title: datei.name });
        status('Original geteilt.', 'ok');
        return;
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(datei);
    a.download = datei.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    status('Original heruntergeladen (Ordner „Downloads“).', 'ok');
  }

  function blattAnsehen() {
    const url = URL.createObjectURL(state.blattBlob);
    window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ------------------------------------------------------------------ Drive-Übertragung
  function einst() {
    try { return JSON.parse(localStorage.getItem(SPEICHER_EINST)) || {}; } catch (e) { return {}; }
  }

  function blobZuBase64(blob) {
    return new Promise((ok, f) => {
      const r = new FileReader();
      r.onload = () => ok(String(r.result).split(',')[1]);
      r.onerror = f;
      r.readAsDataURL(blob);
    });
  }

  async function senden(paket) {
    const e = einst();
    if (!e.url || !e.token) throw new Error('Bitte erst unter ⚙ Web-App-URL und Schlüssel eintragen.');
    const antwort = await fetch(e.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // kein CORS-Vorabcheck
      body: JSON.stringify({ ...paket, token: e.token }),
    });
    const daten = await antwort.json();
    if (!daten.ok) throw new Error(daten.fehler || 'Unbekannter Fehler');
    return daten;
  }

  async function anDriveSenden() {
    const btn = $('#btnDrive');
    btn.disabled = true;
    status('Sende Datenblatt …', '');
    const paket = {
      aktion: 'datenblatt',
      dateiname: dateiname('Arztrechnung-Datenblatt'),
      felder: datenblattJson(),
      pdf: await blobZuBase64(state.blattBlob),
    };
    try {
      const r = await senden(paket);
      state.gesendet = true;
      status((r.schonDa ? 'War schon in Drive: ' : 'In Drive abgelegt: ') + r.name, 'ok');
    } catch (e) {
      if (e instanceof TypeError || !navigator.onLine) {
        warteschlangeRein(paket);
        status('Kein Netz – wird automatisch nachgesendet, sobald du online bist.', 'fehler');
      } else {
        status('Fehler: ' + e.message, 'fehler');
        btn.disabled = false;
      }
    }
  }

  function warteschlange() {
    try { return JSON.parse(localStorage.getItem(SPEICHER_QUEUE)) || []; } catch (e) { return []; }
  }
  function warteschlangeSetzen(q) {
    try { localStorage.setItem(SPEICHER_QUEUE, JSON.stringify(q)); } catch (e) { /* voll */ }
    const p = $('#warteschlange');
    p.hidden = q.length === 0;
    p.textContent = q.length + ' Datenblatt/-blätter warten auf Übertragung.';
  }
  function warteschlangeRein(paket) {
    const q = warteschlange().filter(x => x.felder.scanId !== paket.felder.scanId);
    q.push(paket);
    warteschlangeSetzen(q);
  }
  async function warteschlangeAbarbeiten() {
    let q = warteschlange();
    if (!q.length || !navigator.onLine) return;
    for (const paket of [...q]) {
      try {
        await senden(paket);
        q = q.filter(x => x.felder.scanId !== paket.felder.scanId);
        warteschlangeSetzen(q);
      } catch (e) { break; }
    }
  }

  // ------------------------------------------------------------------ Allgemein
  function status(text, art) {
    const s = $('#speicherStatus');
    s.textContent = text;
    s.className = 'status-text ' + (art || '');
  }

  function ergebnisVerwerfen() {
    state.originalBlob = null; state.blattBlob = null; state.gesendet = false;
    $('#btnDrive').disabled = false;
  }

  function neu() {
    if (state.seiten.length && !state.gesendet && !confirm('Aktuellen Scan verwerfen?')) return;
    state.seiten = []; state.felder = null; state.scanId = null;
    ergebnisVerwerfen();
    seitenZeichnen();
    zeigeSchritt(1);
  }

  function einstellungenOeffnen() {
    const e = einst(), form = $('#formEinst');
    form.url.value = e.url || ''; form.token.value = e.token || '';
    $('#einstStatus').textContent = '';
    $('#dlgEinstellungen').showModal();
  }

  async function verbindungTesten() {
    const form = $('#formEinst'), st = $('#einstStatus');
    st.textContent = 'Teste …';
    try {
      const u = new URL(form.url.value.trim());
      const antwort = await fetch(u.href, {
        method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ aktion: 'ping', token: form.token.value.trim() }),
      });
      const d = await antwort.json();
      st.textContent = d.ok ? '✓ Verbindung ok – Ziel: ' + d.ordner : '✗ ' + d.fehler;
    } catch (e) {
      st.textContent = '✗ Keine Verbindung (' + e.message + ')';
    }
  }

  // ------------------------------------------------------------------ Start
  function start() {
    $('#inKamera').addEventListener('change', e => { dateienHinzu([...e.target.files]); e.target.value = ''; });
    $('#inGalerie').addEventListener('change', e => { dateienHinzu([...e.target.files]); e.target.value = ''; });
    $('#chkFilter').addEventListener('change', async e => {
      for (const s of state.seiten) { s.filter = e.target.checked; await seiteRendern(s); }
      seitenZeichnen(); ergebnisVerwerfen();
    });
    $('#btnWeiter1').addEventListener('click', () => { ergebnisVerwerfen(); ocrStarten(); });
    $('#formular').addEventListener('submit', formularAbschicken);
    $('#formular').addEventListener('input', () => { warnungBestaetigt = false; });
    $('#btnZurueck2').addEventListener('click', () => zeigeSchritt(1));
    $('#btnZurueck3').addEventListener('click', () => { zeigeSchritt(2); });
    $('#btnOriginal').addEventListener('click', originalTeilen);
    $('#btnDrive').addEventListener('click', anDriveSenden);
    $('#btnBlattAnsehen').addEventListener('click', blattAnsehen);
    $('#btnNeu').addEventListener('click', neu);
    $('#btnEinstellungen').addEventListener('click', einstellungenOeffnen);
    $('#btnTest').addEventListener('click', verbindungTesten);
    $('#formEinst').addEventListener('submit', () => {
      const form = $('#formEinst');
      try { localStorage.setItem(SPEICHER_EINST, JSON.stringify({ url: form.url.value.trim(), token: form.token.value.trim() })); } catch (e) { /* privat */ }
      warteschlangeAbarbeiten();
    });

    const cv = $('#zsCanvas');
    cv.addEventListener('pointerdown', zsRunter);
    cv.addEventListener('pointermove', zsZiehen);
    cv.addEventListener('pointerup', () => { zs.ziehen = null; });
    $('#zsAbbrechen').addEventListener('click', () => $('#dlgZuschnitt').close());
    $('#zsDrehen').addEventListener('click', () => {
      zs.rot = (zs.rot + 90) % 360;
      const c = zs.crop; // Zuschnitt mitdrehen (90° im Uhrzeigersinn)
      zs.crop = { x: 1 - c.y - c.h, y: c.x, w: c.h, h: c.w };
      zuschnittZeichnen();
    });
    $('#zsReset').addEventListener('click', () => { zs.crop = { x: 0, y: 0, w: 1, h: 1 }; zuschnittZeichnen(); });
    $('#zsOk').addEventListener('click', async () => {
      zs.seite.rot = zs.rot; zs.seite.crop = zs.crop;
      $('#dlgZuschnitt').close();
      await seiteRendern(zs.seite);
      seitenZeichnen();
    });
    window.addEventListener('resize', () => { if ($('#dlgZuschnitt').open) zuschnittZeichnen(); });
    window.addEventListener('online', warteschlangeAbarbeiten);

    warteschlangeSetzen(warteschlange());
    warteschlangeAbarbeiten();
    seitenZeichnen();
    if (!einst().url) $('#warteschlange').hidden = false, $('#warteschlange').textContent = 'Tipp: unter ⚙ einmal die Verbindung zu Drive eintragen.';
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  start();
})();
