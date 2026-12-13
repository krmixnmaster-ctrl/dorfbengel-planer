/**
 * Dorfbengel Setlist-Planer – Google Apps Script Web-App
 * Alle Daten liegen ausschließlich in dieser Google-Tabelle (Ralfs Google Drive).
 *
 * Tabellenblätter:
 *   Songs           – alle Songs und Vorschläge (eine Zeile pro Song)
 *   Ablauf          – Reihenfolge: Sets, Vorschlagsliste, Wartebereich
 *   Stimmen         – Daumen hoch / runter je Vorschlag
 *   Fremdsetlisten  – eingelesene Setlisten anderer Bands (nur Admin)
 *   Einstellungen   – Mail-Verteiler (für den Mail-Button)
 *   Musiker         – Bandmitglieder mit persönlichem Link (?u=<Token>) – nur Admin
 *
 * Admin = wer die Web-App mit ?k=<Admin-Schlüssel> öffnet (Schlüssel in den Skript-Eigenschaften).
 *
 * Berechtigungen bewusst minimal (verträglich mit Googles Erweitertem Sicherheitsprogramm):
 * ausschließlich diese eine Tabelle. Kein Zugriff auf Drive, Gmail oder externe Dienste.
 */

const SH = { SONGS: 'Songs', ABLAUF: 'Ablauf', STIMMEN: 'Stimmen', FREMD: 'Fremdsetlisten', EINST: 'Einstellungen', MUSIKER: 'Musiker' };
const MUSIKER_COLS = ['ID', 'Name', 'Token', 'Aktiv', 'Angelegt_am'];
const ADMIN_TOKEN = 'ADMIN';
const API_VERSION = 4;
// ---------------- Mehrere Bands ----------------
// Jede Band hat eigene Blätter (Songs, Ablauf, Stimmen, Musiker). Die Dorfbengel nutzen die ursprünglichen Blätter ohne Zusatz,
// weitere Bands bekommen den Zusatz „ · <Name>“. Fremdsetlisten und Einstellungen sind gemeinsam.
const BANDS_SHEET = 'Bands';
const BAND_COLS = ['ID', 'Name', 'Zusatz', 'Prosit', 'Prosit_Sek', 'Aktiv', 'Angelegt_am'];
const BAND_SCOPED = { Songs: 1, Ablauf: 1, Stimmen: 1, Musiker: 1 };
let CUR = { id: 'dorfbengel', name: 'Dorfbengel', suffix: '', prosit: true, prositSec: 90 };
const SONG_COLS = ['ID', 'Titel', 'Interpret', 'Lead', 'BPM', 'BPM_Quelle', 'Einschaetzung', 'Notiz', 'MP3', 'MIDI', 'Aktion', 'Medley',
  'Quelle', 'Eingereicht_von', 'Eingereicht_am', 'Kommentar', 'Token', 'Herkunft', 'Dauer'];
const KEYMAP = { ID: 'id', Titel: 't', Interpret: 'a', Lead: 'lead', BPM: 'bpm', BPM_Quelle: 'bpmSrc', Einschaetzung: 'st', Notiz: 'note',
  MP3: 'mp3', MIDI: 'midi', Aktion: 'act', Medley: 'medley', Quelle: 'src', Eingereicht_von: 'byName', Eingereicht_am: 'at',
  Kommentar: 'comment', Token: 'token', Herkunft: 'origin', Dauer: 'dur' };
const ABLAUF_COLS = ['Bereich', 'Set', 'Pos', 'ID', 'Titel'];
const STIMMEN_COLS = ['ID', 'Token', 'Name', 'Wert', 'Zeit'];
const FREMD_COLS = ['ArchivID', 'Band', 'Anlass', 'Eingelesen_am', 'Pos', 'Titel', 'Interpret', 'Notiz', 'Uebernommen_als'];

// ---------------- Web-App ----------------
/** Schnelltest im Editor: zeigt, ob die Tabelle gelesen werden kann. */
function testLesen() {
  const d = JSON.parse(getData('', ''));
  Logger.log('Songs: ' + Object.keys(d.songs).length + ', Sets: ' + d.layout.sets.length);
}

function doGet(e) {
  const t = HtmlService.createTemplateFromFile('Index');
  t.adminKey = String((e && e.parameter && e.parameter.k) || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
  return t.evaluate()
    .setTitle('Dorfbengel Setlist-Planer')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

// ---------------- Hilfen ----------------
function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }
function sheet_(name, cols) {
  if (BAND_SCOPED[name]) name = name + CUR.suffix;
  let sh = ss_().getSheetByName(name);
  if (!sh) {
    sh = ss_().insertSheet(name);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}
function rows_(name, cols) {
  const sh = sheet_(name, cols);
  const n = sh.getLastRow();
  if (n < 2) return [];
  const vals = sh.getRange(2, 1, n - 1, cols.length).getValues();
  return vals.map(r => { const o = {}; cols.forEach((c, i) => o[c] = r[i]); return o; });
}
function writeAll_(name, cols, objs) {
  const sh = sheet_(name, cols);
  const n = sh.getLastRow();
  // Kopfzeile immer aktuell halten (neue Spalten werden so automatisch ergänzt)
  sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
  if (n > 1) sh.getRange(2, 1, n - 1, cols.length).clearContent();
  if (!objs.length) return;
  const rg = sh.getRange(2, 1, objs.length, cols.length);
  // Alles als Text speichern, damit Google Tabellen z. B. „1/2“ oder „2025“ nicht umdeutet – Datumsspalten ausgenommen
  rg.setNumberFormat('@');
  cols.forEach((c, i) => { if (/_am$|^Zeit$/.test(c)) sh.getRange(2, i + 1, objs.length, 1).setNumberFormat('dd.MM.yyyy HH:mm'); });
  rg.setValues(objs.map(o => cols.map(c => o[c] === undefined || o[c] === null ? '' : o[c])));
}
function isAdmin_(key) {
  const k = PropertiesService.getScriptProperties().getProperty('ADMIN_KEY');
  return !!k && key === k;
}
function needAdmin_(key) { if (!isAdmin_(key)) throw new Error('Nur für den Admin erlaubt.'); }
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { return fn(); } finally { lock.releaseLock(); }
}
function bandKey_(name) { return name + CUR.suffix; }
function readBands_() {
  const list = rows_(BANDS_SHEET, BAND_COLS).filter(r => r.ID).map(r => ({
    id: String(r.ID), name: String(r.Name || r.ID), suffix: String(r.Zusatz || ''),
    prosit: !(r.Prosit === false || String(r.Prosit).toLowerCase() === 'nein'),
    prositSec: Number(r.Prosit_Sek) || 90, aktiv: !(String(r.Aktiv).toLowerCase() === 'nein')
  }));
  if (!list.some(b => b.id === 'dorfbengel')) {
    list.unshift({ id: 'dorfbengel', name: 'Dorfbengel', suffix: '', prosit: true, prositSec: 90, aktiv: true });
    writeBands_(list);
  }
  return list;
}
function writeBands_(list) {
  writeAll_(BANDS_SHEET, BAND_COLS, list.map(b => ({ ID: b.id, Name: b.name, Zusatz: b.suffix, Prosit: b.prosit ? 'ja' : 'nein', Prosit_Sek: b.prositSec, Aktiv: b.aktiv ? 'ja' : 'nein', Angelegt_am: new Date() })));
}
/** Aktive Band für diesen Aufruf setzen; unbekannte ID → Dorfbengel. */
function useBand_(id) {
  const bands = readBands_();
  CUR = bands.find(b => b.id === id && b.aktiv) || bands.find(b => b.id === 'dorfbengel') || bands[0];
  return CUR;
}
function bandInfo_() { return { id: CUR.id, name: CUR.name, prosit: CUR.prosit, prositSec: CUR.prositSec }; }
function addBand(key, name) {
  needAdmin_(key); name = clean_(name, 40); if (!name) throw new Error('Bandname fehlt.');
  return withLock_(() => {
    const list = readBands_();
    if (list.some(b => b.name.toLowerCase() === name.toLowerCase())) throw new Error('Diese Band gibt es schon.');
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || newId_('b');
    const b = { id: list.some(x => x.id === id) ? id + '-' + list.length : id, name, suffix: ' · ' + name, prosit: true, prositSec: 90, aktiv: true };
    list.push(b); writeBands_(list);
    CUR = b; ['Songs', 'Ablauf', 'Stimmen', 'Musiker'].forEach(n => sheet_(n, n === 'Songs' ? SONG_COLS : n === 'Ablauf' ? ABLAUF_COLS : n === 'Stimmen' ? STIMMEN_COLS : MUSIKER_COLS));
    return b.id;
  });
}
function updateBand(key, id, props) {
  needAdmin_(key);
  return withLock_(() => {
    const list = readBands_(); const b = list.find(x => x.id === id); if (!b) throw new Error('Band nicht gefunden.');
    if (props.name && clean_(props.name, 40)) b.name = clean_(props.name, 40);   // Blattnamen (Zusatz) bleiben unverändert
    if (props.prosit !== undefined) b.prosit = !!props.prosit;
    if (props.prositSec) b.prositSec = Math.max(0, Math.min(1800, Number(props.prositSec) || 90));
    writeBands_(list);
    if (props.mailTo !== undefined) { CUR = b; setSetting_(bandKey_('Mail-Verteiler Band'), clean_(props.mailTo, 2000)); }
    return true;
  });
}
function setting_(name) {
  const r = rows_(SH.EINST, ['Einstellung', 'Wert']).find(x => x.Einstellung === name);
  return r ? String(r.Wert || '').trim() : '';
}
function songFromRow_(r) {
  const s = {};
  SONG_COLS.forEach(c => {
    let v = r[c];
    if (v === '' || v === null || v === undefined) return;
    if (c === 'MP3' || c === 'MIDI') { if (v === true || String(v).toLowerCase() === 'ja' || String(v).toLowerCase() === 'true') s[KEYMAP[c]] = true; return; }
    if (c === 'Medley') { s.medley = String(v).split('\n').map(x => x.trim()).filter(String); return; }
    if (c === 'Eingereicht_am') { s.at = v instanceof Date ? v.getTime() : Number(v) || Date.parse(v) || ''; return; }
    s[KEYMAP[c]] = v instanceof Date ? v.toISOString() : String(v);
  });
  return s;
}
function rowFromSong_(id, s) {
  return {
    ID: id, Titel: s.t || '', Interpret: s.a || '', Lead: s.lead || '', BPM: s.bpm || '', BPM_Quelle: s.bpmSrc || '',
    Einschaetzung: s.st || '', Notiz: s.note || '', MP3: s.mp3 ? 'ja' : '', MIDI: s.midi ? 'ja' : '', Aktion: s.act || '',
    Medley: (s.medley || []).join('\n'), Quelle: s.src || '', Eingereicht_von: s.byName || '', Eingereicht_am: s.at ? new Date(Number(s.at)) : '',
    Kommentar: s.comment || '', Token: s.token || '', Herkunft: s.origin || '', Dauer: s.dur || ''
  };
}
function readSongs_() {
  const out = {};
  rows_(SH.SONGS, SONG_COLS).forEach(r => { if (r.ID) out[String(r.ID)] = songFromRow_(r); });
  return out;
}
function writeSongs_(songs) {
  writeAll_(SH.SONGS, SONG_COLS, Object.keys(songs).map(id => rowFromSong_(id, songs[id])));
}
function readLayout_(songs) {
  const rows = rows_(SH.ABLAUF, ABLAUF_COLS);
  const sets = [], setIdx = {}, pool = [], wait = [];
  rows.forEach(r => {
    const id = String(r.ID || ''); if (!id) return;
    if (r.Bereich === 'Set') {
      const nm = String(r.Set || 'Set');
      if (!(nm in setIdx)) { setIdx[nm] = sets.length; sets.push({ name: nm, ids: [] }); }
      sets[setIdx[nm]].ids.push(id);
    } else if (r.Bereich === 'Warten') wait.push(id);
    else pool.push(id);
  });
  // leere Sets merken
  const leer = setting_(bandKey_('Leere Sets'));
  if (leer) leer.split('|').forEach(x => { const nm = x.trim(); if (nm && !(nm in setIdx)) { setIdx[nm] = sets.length; sets.push({ name: nm, ids: [] }); } });
  if (!sets.length) sets.push({ name: 'Set 1', ids: [] });
  return { sets, pool, wait };
}
function writeLayout_(layout, songs) {
  const out = [];
  const title = id => id.indexOf('prosit-') === 0 ? 'EIN PROSIT' : ((songs[id] || {}).t || '');
  layout.sets.forEach(st => st.ids.forEach((id, i) => out.push({ Bereich: 'Set', Set: st.name, Pos: i + 1, ID: id, Titel: title(id) })));
  (layout.pool || []).forEach((id, i) => out.push({ Bereich: 'Vorschläge', Set: '', Pos: i + 1, ID: id, Titel: title(id) }));
  (layout.wait || []).forEach((id, i) => out.push({ Bereich: 'Warten', Set: '', Pos: i + 1, ID: id, Titel: title(id) }));
  writeAll_(SH.ABLAUF, ABLAUF_COLS, out);
  const empty = layout.sets.filter(s => !s.ids.length).map(s => s.name).join('|');
  setSetting_(bandKey_('Leere Sets'), empty);
}
function setSetting_(name, value) {
  const sh = sheet_(SH.EINST, ['Einstellung', 'Wert']);
  const rows = rows_(SH.EINST, ['Einstellung', 'Wert']);
  const i = rows.findIndex(r => r.Einstellung === name);
  if (i > -1) sh.getRange(i + 2, 2).setValue(value);
  else sh.appendRow([name, value]);
}
function newId_(p) { return p + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function clean_(s, max) { return String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max || 200); }

// ---------------- Lesen ----------------
function getData(key, token, band) {
  const admin = isAdmin_(key);
  enterBand_(key, token, band);
  const members = readMembers_();
  const byToken = {}; members.forEach(m => { if (m.token) byToken[m.token] = m; });
  const me = resolveUser_(key, token, members);
  const myTok = me ? me.token : '';
  const nameOf = (tok, fallback) => tok === ADMIN_TOKEN ? 'Ralf' : (byToken[tok] ? byToken[tok].name : String(fallback || ''));
  const songs = readSongs_();
  const layout = readLayout_(songs);
  const votes = {}, mine = {};
  rows_(SH.STIMMEN, STIMMEN_COLS).forEach(r => {
    const id = String(r.ID), v = Number(r.Wert), tok = String(r.Token || '');
    if (!votes[id]) votes[id] = { u: 0, d: 0, up: [], down: [] };
    const nm = nameOf(tok, r.Name);
    if (v === 1) { votes[id].u++; votes[id].up.push(nm); }
    if (v === -1) { votes[id].d++; votes[id].down.push(nm); }
    if (myTok && tok === myTok) mine[id] = v;
  });
  // Felder, die nur der Admin sieht, entfernen
  Object.keys(songs).forEach(id => {
    const s = songs[id];
    if (s.token) s.byName = nameOf(s.token, s.byName);
    if (myTok && s.token === myTok) s.mine = true;
    delete s.token;
    if (!admin) delete s.origin;
  });
  const res = { api: API_VERSION, admin, band: bandInfo_(), me: me ? { name: me.name } : null, songs, layout, votes, myVotes: mine, now: Date.now() };
  if (admin) {
    res.archive = readArchive_(); res.mailTo = setting_(bandKey_('Mail-Verteiler Band'));
    res.bands = readBands_().filter(b => b.aktiv).map(b => ({ id: b.id, name: b.name, prosit: b.prosit, prositSec: b.prositSec }));
    res.members = members.filter(m => m.aktiv).map(m => ({ id: m.id, name: m.name, token: m.token }));
  }
  // Als Text übertragen – google.script.run verträgt keine Datumswerte o. Ä. in Objekten
  return JSON.stringify(res);
}

// ---------------- Musiker (persönliche Links) ----------------
function readMembers_() {
  return rows_(SH.MUSIKER, MUSIKER_COLS).filter(r => r.ID).map(r => ({
    id: String(r.ID), name: String(r.Name || ''), token: String(r.Token || ''),
    aktiv: !(r.Aktiv === false || String(r.Aktiv).toLowerCase() === 'nein'), at: r.Angelegt_am
  }));
}
function writeMembers_(members) {
  writeAll_(SH.MUSIKER, MUSIKER_COLS, members.map(m => ({ ID: m.id, Name: m.name, Token: m.token, Aktiv: m.aktiv ? 'ja' : 'nein', Angelegt_am: m.at instanceof Date ? m.at : new Date() })));
}
function newToken_() { return Utilities.getUuid().replace(/-/g, ''); }
/** Band für diesen Aufruf bestimmen: Admin wählt frei, Musiker landet immer in der Band seines Links. */
function enterBand_(key, token, band) {
  if (isAdmin_(key)) return useBand_(clean_(band, 60) || 'dorfbengel');
  token = clean_(token, 64);
  if (token) {
    for (const b of readBands_()) {
      if (!b.aktiv) continue;
      CUR = b;
      if (readMembers_().some(m => m.aktiv && m.token === token)) return CUR;
    }
  }
  return useBand_(clean_(band, 60) || 'dorfbengel');
}
/** Wer ist das? Admin-Schlüssel → Ralf; persönlicher Token → Musiker; sonst niemand (nur Ansicht). */
function resolveUser_(key, token, members) {
  if (isAdmin_(key)) return { token: ADMIN_TOKEN, name: 'Ralf' };
  token = clean_(token, 64);
  if (!token) return null;
  const m = (members || readMembers_()).find(x => x.aktiv && x.token === token);
  return m ? { token: m.token, name: m.name } : null;
}
function needUser_(key, token) {
  const u = resolveUser_(key, token);
  if (!u) throw new Error('Zum Vorschlagen und Abstimmen bitte deinen persönlichen Link verwenden (von Ralf).');
  return u;
}
function addMembers(key, band, names) {
  needAdmin_(key); enterBand_(key, '', band);
  return withLock_(() => {
    const ms = readMembers_(); let n = 0;
    (names || []).map(x => clean_(x, 40)).filter(String).forEach(nm => {
      if (ms.some(m => m.aktiv && m.name.toLowerCase() === nm.toLowerCase())) return;
      ms.push({ id: newId_('m'), name: nm, token: newToken_(), aktiv: true, at: new Date() }); n++;
    });
    writeMembers_(ms); return n;
  });
}
function renameMember(key, band, id, name) {
  needAdmin_(key); enterBand_(key, '', band); name = clean_(name, 40); if (!name) throw new Error('Name fehlt.');
  return withLock_(() => { const ms = readMembers_(); const m = ms.find(x => x.id === id); if (!m) throw new Error('Musiker nicht gefunden.'); m.name = name; writeMembers_(ms); return true; });
}
/** Neuer Link: alter Link wird ungültig; Vorschläge und Stimmen bleiben dem Musiker zugeordnet. */
function renewMember(key, band, id) {
  needAdmin_(key); enterBand_(key, '', band);
  return withLock_(() => {
    const ms = readMembers_(); const m = ms.find(x => x.id === id); if (!m) throw new Error('Musiker nicht gefunden.');
    const old = m.token, neu = newToken_(); m.token = neu; writeMembers_(ms);
    if (old) {
      const songs = readSongs_(); let ch = false;
      Object.keys(songs).forEach(k => { if (songs[k].token === old) { songs[k].token = neu; ch = true; } });
      if (ch) writeSongs_(songs);
      const st = rows_(SH.STIMMEN, STIMMEN_COLS); let ch2 = false;
      st.forEach(r => { if (String(r.Token) === old) { r.Token = neu; ch2 = true; } });
      if (ch2) writeAll_(SH.STIMMEN, STIMMEN_COLS, st);
    }
    return neu;
  });
}
/** Entfernen = Link sperren. Vorschläge und Stimmen bleiben erhalten. */
function removeMember(key, band, id) {
  needAdmin_(key); enterBand_(key, '', band);
  return withLock_(() => { const ms = readMembers_(); const m = ms.find(x => x.id === id); if (!m) return true; m.aktiv = false; writeMembers_(ms); return true; });
}

// ---------------- Admin: Setlist ----------------
function saveLayout(key, band, layout) {
  needAdmin_(key); enterBand_(key, '', band);
  return withLock_(() => { writeLayout_(layout, readSongs_()); return true; });
}
function saveSong(key, band, id, song) {
  needAdmin_(key); enterBand_(key, '', band);
  return withLock_(() => {
    const songs = readSongs_();
    const old = songs[id] || {};
    const s = Object.assign({}, old, song);
    Object.keys(s).forEach(k => { if (s[k] === '' || s[k] === null || s[k] === false) delete s[k]; });
    if (old.token) s.token = old.token;
    if (!s.src) s.src = 'vorschlag';
    songs[id] = s;
    writeSongs_(songs);
    if (!old.t) { // neuer Song: oben in die Vorschläge
      const layout = readLayout_(songs);
      if (layout.pool.indexOf(id) < 0) { layout.pool.unshift(id); writeLayout_(layout, songs); }
    }
    return true;
  });
}
function deleteSong(key, band, id) {
  needAdmin_(key); enterBand_(key, '', band);
  return withLock_(() => {
    const songs = readSongs_(); delete songs[id]; writeSongs_(songs);
    const l = readLayout_(songs);
    l.pool = l.pool.filter(x => x !== id); l.wait = l.wait.filter(x => x !== id); l.sets.forEach(s => s.ids = s.ids.filter(x => x !== id));
    writeLayout_(l, songs);
    return true;
  });
}

// ---------------- Bandmitglieder: Vorschläge & Stimmen ----------------
function submitSuggestion(key, token, band, data) {
  enterBand_(key, token, band);
  const u = needUser_(key, token);
  const t = clean_(data.t), a = clean_(data.a), c = clean_(data.comment, 1000);
  if (!t || !a || !c) throw new Error('Titel, Interpret und Kommentar sind Pflicht.');
  const bpm = clean_(data.bpm, 20).replace(/[^0-9]/g, '');
  const bpmSrc = bpm && data.bpmSrc === 'Deezer' ? 'Deezer' : '';
  return withLock_(() => {
    const songs = readSongs_();
    const id = newId_('e');
    const dur = validDur_(data.dur) ? String(data.dur) : '';
    songs[id] = { t, a, lead: clean_(data.lead, 60), comment: c, bpm, bpmSrc, dur, src: 'einreichung', byName: u.name, at: Date.now(), token: u.token };
    writeSongs_(songs);
    return { id, bpm, bpmSrc };
  });
}
function editOwnSuggestion(key, token, band, id, data) {
  enterBand_(key, token, band);
  const u = needUser_(key, token);
  return withLock_(() => {
    const songs = readSongs_(); const s = songs[id];
    if (!s || s.token !== u.token) throw new Error('Nur eigene Vorschläge können geändert werden.');
    if (inSetlist_(id, songs)) throw new Error('Der Song ist schon in der Setlist – Änderungen bitte über Ralf.');
    s.t = clean_(data.t) || s.t; s.a = clean_(data.a) || s.a; s.lead = clean_(data.lead, 60); s.comment = clean_(data.comment, 1000) || s.comment;
    const b = clean_(data.bpm, 20).replace(/[^0-9]/g, '');
    if (b !== String(s.bpm || '')) { s.bpm = b; s.bpmSrc = data.bpmSrc === 'Deezer' && b ? 'Deezer' : ''; }
    if (validDur_(data.dur)) s.dur = String(data.dur);
    writeSongs_(songs); return true;
  });
}
function deleteOwnSuggestion(key, token, band, id) {
  enterBand_(key, token, band);
  const u = needUser_(key, token);
  return withLock_(() => {
    const songs = readSongs_(); const s = songs[id];
    if (!s || s.token !== u.token) throw new Error('Nur eigene Vorschläge können gelöscht werden.');
    if (inSetlist_(id, songs)) throw new Error('Der Song ist schon in der Setlist.');
    delete songs[id]; writeSongs_(songs); return true;
  });
}
function inSetlist_(id, songs) {
  const l = readLayout_(songs);
  return l.sets.some(s => s.ids.indexOf(id) > -1) || l.wait.indexOf(id) > -1;
}
function vote(key, token, band, id, value) {
  enterBand_(key, token, band);
  const u = needUser_(key, token);
  value = Number(value); id = clean_(id, 80);
  return withLock_(() => {
    const sh = sheet_(SH.STIMMEN, STIMMEN_COLS);
    const rows = rows_(SH.STIMMEN, STIMMEN_COLS);
    const i = rows.findIndex(r => String(r.ID) === id && String(r.Token) === u.token);
    if (i > -1) {
      if (value === 0 || Number(rows[i].Wert) === value) sh.deleteRow(i + 2);
      else sh.getRange(i + 2, 3, 1, 3).setValues([[u.name, value, new Date()]]);
    } else if (value === 1 || value === -1) sh.appendRow([id, u.token, u.name, value, new Date()]);
    return true;
  });
}

// ---------------- BPM ----------------
// Die BPM-Suche läuft im Browser des Admins (Googles Sicherheitsprogramm erlaubt dem Skript keine externen Abrufe).
function saveBpms(key, band, map, src) {
  const m = {}; Object.keys(map || {}).forEach(id => m[id] = { bpm: map[id] });
  return saveFields(key, band, m, src);
}
/** Mehrere Songs auf einmal ergänzen: map = { id: { bpm?, dur? } } */
function saveFields(key, band, map, src) {
  needAdmin_(key); enterBand_(key, '', band);
  return withLock_(() => {
    const songs = readSongs_(); let n = 0;
    Object.keys(map || {}).forEach(id => {
      const s = songs[id], v = map[id] || {}; if (!s) return;
      if (v.bpm) { s.bpm = String(v.bpm); s.bpmSrc = clean_(src, 30) || 'automatisch'; n++; }
      if (v.dur && validDur_(v.dur)) { s.dur = String(v.dur); n++; }
    });
    if (n) writeSongs_(songs);
    return n;
  });
}
function validDur_(d) { return /^\d{1,2}:\d{2}$/.test(String(d)) || String(d) === 'prüfen'; }

// ---------------- Admin: Fremdsetlisten ----------------
function readArchive_() {
  const out = {};
  rows_(SH.FREMD, FREMD_COLS).forEach(r => {
    const id = String(r.ArchivID || ''); if (!id) return;
    if (!out[id]) out[id] = { id, band: String(r.Band || ''), anlass: String(r.Anlass || ''), at: r.Eingelesen_am instanceof Date ? r.Eingelesen_am.getTime() : 0, rows: [] };
    out[id].rows.push({ pos: Number(r.Pos) || out[id].rows.length + 1, t: String(r.Titel || ''), a: String(r.Interpret || ''), note: String(r.Notiz || ''), taken: String(r.Uebernommen_als || '') });
  });
  return Object.keys(out).map(k => out[k]).sort((x, y) => y.at - x.at);
}
function saveArchive(key, band, anlass, rows) {
  needAdmin_(key);
  band = clean_(band, 80); if (!band) throw new Error('Bandname fehlt.');
  return withLock_(() => {
    const sh = sheet_(SH.FREMD, FREMD_COLS);
    const id = newId_('f'); const now = new Date();
    const out = rows.filter(r => clean_(r.t)).map((r, i) => [id, band, clean_(anlass, 120), now, i + 1, clean_(r.t), clean_(r.a), clean_(r.note, 200), '']);
    if (out.length) sh.getRange(sh.getLastRow() + 1, 1, out.length, FREMD_COLS.length).setValues(out);
    return id;
  });
}
function deleteArchive(key, archivId) {
  needAdmin_(key);
  return withLock_(() => {
    const rows = rows_(SH.FREMD, FREMD_COLS).filter(r => String(r.ArchivID) !== archivId);
    writeAll_(SH.FREMD, FREMD_COLS, rows); return true;
  });
}
/** Ausgewählte Titel einer Fremdsetliste in die Vorschlagsliste übernehmen. */
function importFromArchive(key, band, archivId, positions) {
  needAdmin_(key); enterBand_(key, '', band);
  const arch = readArchive_().find(x => x.id === archivId);
  if (!arch) throw new Error('Archiv nicht gefunden.');
  const pick = arch.rows.filter(r => positions.indexOf(r.pos) > -1 && !r.taken);
  return withLock_(() => {
    const songs = readSongs_(); const layout = readLayout_(songs);
    const exists = {}; Object.keys(songs).forEach(id => exists[(songs[id].t + '|' + (songs[id].a || '')).toLowerCase()] = id);
    const taken = {}; let added = 0, dup = 0;
    pick.forEach((r, i) => {
      const k = (r.t + '|' + (r.a || '')).toLowerCase();
      if (exists[k]) { taken[r.pos] = exists[k]; dup++; return; }
      const id = newId_('x');
      songs[id] = { t: r.t, a: r.a, src: 'vorschlag', byName: 'Ralf', at: Date.now(),
        comment: r.note || '', origin: arch.band + (arch.anlass ? ' – ' + arch.anlass : '') };
      layout.pool.unshift(id); taken[r.pos] = id; exists[k] = id; added++;
    });
    writeSongs_(songs); writeLayout_(layout, songs);
    // Übernahme im Archiv vermerken
    const all = rows_(SH.FREMD, FREMD_COLS).map(r => { if (String(r.ArchivID) === archivId && taken[Number(r.Pos)]) r.Uebernommen_als = taken[Number(r.Pos)]; return r; });
    writeAll_(SH.FREMD, FREMD_COLS, all);
    return { added, dup };
  });
}

/**
 * Eingelesene Setlist in die aktuelle Band übernehmen.
 * rows: [{ set: 'Set 1', prosit?: true, t, a, lead, act }] – Sets werden in der Reihenfolge des ersten Auftretens angehängt.
 * Songs, die es in der Band schon gibt (Titel + Interpret), werden wiederverwendet.
 */
function importSetlist(key, band, rows) {
  needAdmin_(key); enterBand_(key, '', band);
  return withLock_(() => {
    const songs = readSongs_(); const layout = readLayout_(songs);
    const placed = {}; layout.sets.forEach(s => s.ids.forEach(x => placed[x] = 1)); layout.wait.forEach(x => placed[x] = 1);
    const byKey = {}; Object.keys(songs).forEach(id => byKey[(String(songs[id].t) + '|' + String(songs[id].a || '')).toLowerCase()] = id);
    const sets = []; const idx = {}; let added = 0, reused = 0, prosits = 0; const toWait = [], inSet = {};
    // leeres Standard-Set weglassen, wenn die Band noch leer ist
    if (layout.sets.length === 1 && !layout.sets[0].ids.length) layout.sets = [];
    (rows || []).forEach(r => {
      const sn = clean_(r.set, 40) || 'Set 1';
      const isWait = /^warte/i.test(sn);
      if (!isWait && !(sn in idx)) { idx[sn] = sets.length; sets.push({ name: sn, ids: [] }); }
      const st = isWait ? null : sets[idx[sn]];
      if (r.prosit) { if (st) { st.ids.push(newId_('prosit')); prosits++; } return; }
      const t = clean_(r.t); if (!t) return;
      const a = clean_(r.a), k = (t + '|' + a).toLowerCase();
      let id = byKey[k];
      const med = Array.isArray(r.medley) ? r.medley.map(x => clean_(x, 200)).filter(String).slice(0, 40) : [];
      if (id) { reused++; if (r.lead && !songs[id].lead) songs[id].lead = clean_(r.lead, 60);
        if (med.length && !(songs[id].medley && songs[id].medley.length)) songs[id].medley = med;
        if (r.note && !songs[id].note) songs[id].note = clean_(r.note, 200); }
      else {
        id = newId_('s'); byKey[k] = id; added++;
        songs[id] = { t, a, lead: clean_(r.lead, 60), act: clean_(r.act, 10), note: clean_(r.note, 200), src: 'setlist', byName: 'Ralf' };
        if (med.length) songs[id].medley = med;
        Object.keys(songs[id]).forEach(x => { if (songs[id][x] === '') delete songs[id][x]; });
      }
      layout.pool = layout.pool.filter(x => x !== id);
      if (!st) { if (toWait.indexOf(id) < 0) toWait.push(id); return; }
      layout.wait = layout.wait.filter(x => x !== id);
      st.ids.push(id); inSet[id] = 1;
    });
    let wait = 0;
    toWait.forEach(id => { if (inSet[id] || placed[id] && layout.wait.indexOf(id) < 0) return; if (layout.wait.indexOf(id) < 0) { layout.wait.push(id); wait++; } });
    sets.forEach(s => {
      // Setnamen eindeutig halten
      let nm = s.name, i = 2; while (layout.sets.some(x => x.name === nm)) nm = s.name + ' (' + (i++) + ')';
      layout.sets.push({ name: nm, ids: s.ids });
    });
    writeSongs_(songs); writeLayout_(layout, songs);
    return { added, reused, prosits, wait, sets: sets.length };
  });
}

// ---------------- Einrichtung (einmalig im Editor ausführen) ----------------
function einrichten() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('ADMIN_KEY')) props.setProperty('ADMIN_KEY', Utilities.getUuid().replace(/-/g, '').slice(0, 20));
  sheet_(SH.SONGS, SONG_COLS); sheet_(SH.ABLAUF, ABLAUF_COLS); sheet_(SH.STIMMEN, STIMMEN_COLS); sheet_(SH.FREMD, FREMD_COLS); sheet_(SH.MUSIKER, MUSIKER_COLS);
  const e = sheet_(SH.EINST, ['Einstellung', 'Wert']);
  if (!setting_('Mail-Verteiler Band') && e.getLastRow() < 2) {
    e.appendRow(['Mail-Verteiler Band', '']);
    e.appendRow(['Leere Sets', '']);
  }
  if (rows_(SH.SONGS, SONG_COLS).length === 0 && typeof SEED !== 'undefined') {
    writeSongs_(SEED.songs);
    writeLayout_(SEED.layout, SEED.songs);
  }
  const d = ss_().getSheetByName('Tabellenblatt1') || ss_().getSheetByName('Sheet1');
  if (d && d.getLastRow() === 0 && ss_().getSheets().length > 1) ss_().deleteSheet(d);
  Logger.log('Einrichtung fertig. Admin-Schlüssel: ' + props.getProperty('ADMIN_KEY'));
}
/** Nach dem Bereitstellen ausführen: zeigt Band-Link und Admin-Link im Protokoll. */
function linksAnzeigen() {
  const url = ScriptApp.getService().getUrl();
  const k = PropertiesService.getScriptProperties().getProperty('ADMIN_KEY');
  Logger.log('Link für die Band:  ' + url);
  Logger.log('Dein Admin-Link (NICHT weitergeben):  ' + url + '?k=' + k);
}
/** Falls der Admin-Link versehentlich weitergegeben wurde: neuen Schlüssel erzeugen. */
function adminSchluesselErneuern() {
  PropertiesService.getScriptProperties().setProperty('ADMIN_KEY', Utilities.getUuid().replace(/-/g, '').slice(0, 20));
  linksAnzeigen();
}
