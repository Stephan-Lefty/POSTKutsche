/* Der Kalender.
 *
 * Ohne Rahmenwerk: Es ist eine Seite mit einem Raster und einer Seitenleiste.
 * Was React hier lösen würde, löst hier ein Neuzeichnen des Monats - bei
 * dreißig Kärtchen merkt das niemand, und eine Abhängigkeit weniger ist eine
 * Abhängigkeit weniger.
 */

const stand = {
  ersteWoche: null,      // Montag der obersten sichtbaren Woche
  letzteWoche: null,     // Montag der untersten
  projekte: [],
  netzwerke: {},
  palette: [],           // vorgeschlagene Projektfarben
  sichtbar: new Set(),   // Häkchen links - reine Ansichtssache
  offen: null,           // welcher Beitrag im Blatt steht
};

const $ = (auswahl) => document.querySelector(auswahl);

// -- Hilfen -----------------------------------------------------------------

async function hole(pfad, rumpf) {
  const antwort = await fetch(pfad, rumpf ? {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(rumpf),
  } : undefined);
  const daten = await antwort.json();
  if (!antwort.ok) throw new Error(daten.fehler || `Fehler ${antwort.status}`);
  return daten;
}

let meldungsUhr;
function melden(text, schlecht = false) {
  const kasten = $("#meldung");
  kasten.textContent = text;
  kasten.classList.toggle("schlecht", schlecht);
  kasten.hidden = false;
  clearTimeout(meldungsUhr);
  // Fehler länger stehen lassen - man liest sie nicht im Vorbeigehen.
  meldungsUhr = setTimeout(() => (kasten.hidden = true), schlecht ? 8000 : 3000);
}

const EMOJIS = ["👉", "✅", "⚠️", "💡", "🔧", "🏠", "🚪", "📍", "📅", "🕐",
  "📷", "🌿", "☀️", "❄️", "🔥", "👀", "✨", "❤️", "🙌", "📢"];

const ZEICHEN = { entwurf: "✎", rueckfrage: "?", freigegeben: "✓", erledigt: "↑" };

function zweistellig(n) { return String(n).padStart(2, "0"); }

/** Datum als YYYY-MM-DD in Ortszeit - ohne Umweg über UTC, sonst rutscht
 *  der Tag je nach Uhrzeit um eins. */
function tagesschluessel(d) {
  return `${d.getFullYear()}-${zweistellig(d.getMonth() + 1)}-${zweistellig(d.getDate())}`;
}

// -- Aufbau -----------------------------------------------------------------

async function anfangen() {
  const heute = new Date();
  stand.jahr = heute.getFullYear();
  stand.monat = heute.getMonth() + 1;

  const [projekte, netze, palette] = await Promise.all([
    hole("/api/projekte"), hole("/api/netzwerke"), hole("/api/projektfarben"),
  ]);
  stand.palette = palette;
  stand.projekte = projekte;
  netze.forEach((n) => (stand.netzwerke[n.kennung] = n));
  const versteckt = versteckteLesen();
  projekte.forEach((p) => {
    if (!versteckt.has(p.kennung)) stand.sichtbar.add(p.kennung);
  });

  spalteZeichnen();
  await monatLaden();

  $("#heute").onclick = () => {
    monatLaden();
    $("#rollbereich").scrollTop = 0;
  };
  rollenBeobachten();
  $("#blatt-zu").onclick = blattSchliessen;
  $("#thema").onclick = themaWechseln;

  const gemerkt = localStorage.getItem("thema");
  if (gemerkt) document.documentElement.dataset.thema = gemerkt;

  try {
    kampagneVorbereiten();
  } catch (fehler) {
    // Ein Fehler in der Wochenplanung darf den Kalender nicht mitreißen.
    melden(`Wochenplanung nicht verfügbar: ${fehler.message}`, true);
  }

  try {
    wissenVorbereiten();
  } catch (fehler) {
    melden(`Gelerntes nicht verfügbar: ${fehler.message}`, true);
  }

  try {
    eigenenVorbereiten();
    wochenformateVorbereiten();
    uebergabeVorbereiten();
  } catch (fehler) {
    melden(`Eigene Beiträge nicht verfügbar: ${fehler.message}`, true);
  }

  // Beim Start steht die Antwort noch nicht fest - der Dienst holt sie
  // nebenher. Deshalb gleich einmal fragen und dann in Ruhe weiter.
  denkerWachen();
  tippseiteWachen();
  setTimeout(denkerWachen, 8000);
  // Der erste Abruf stößt nur die Prüfung an; die Antwort steht ein paar
  // Sekunden später fest.
  setTimeout(tippseiteWachen, 9000);
  setInterval(denkerWachen, DENKER_NACHSEHEN);
  setInterval(tippseiteWachen, DENKER_NACHSEHEN * 6);
}

// -- Wochenplanung ----------------------------------------------------------

/** Die Kalenderwoche eines Datums nach ISO 8601.
 *
 * Nicht selbst zählen: Die erste Woche ist die mit dem ersten Donnerstag,
 * weshalb der 1. Januar mitunter in KW 52 des Vorjahres liegt. */
function kalenderwoche(d) {
  const hilfe = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  hilfe.setUTCDate(hilfe.getUTCDate() + 4 - (hilfe.getUTCDay() || 7));
  const jahresanfang = new Date(Date.UTC(hilfe.getUTCFullYear(), 0, 1));
  return {
    woche: Math.ceil(((hilfe - jahresanfang) / 86400000 + 1) / 7),
    jahr: hilfe.getUTCFullYear(),
  };
}

let kategorienAlle = [];
let kategorienHinweis = null;

/** Ob gerade eine Planung läuft. Daran hängt, was »Abbrechen« bedeutet. */
let planungLaeuft = false;

/** Bricht den laufenden Lauf ab und räumt weg, was er angelegt hat. */
async function planungAbbrechen() {
  const knopf = $("#k-zu");
  knopf.disabled = true;
  $("#k-stand").textContent =
    "Wird abgebrochen – der angefangene Beitrag wird noch fertig …";
  try {
    await hole("/api/kampagne/abbrechen", {});
  } catch (fehler) {
    /* Ein Dienst, der noch nicht neu gestartet wurde, kennt diesen Endpunkt
       nicht. Dann wenigstens das Fenster schließen wie früher - und sagen,
       warum der Lauf trotzdem weiterläuft, statt es zu verschweigen. */
    melden(`Abbrechen braucht einen Neustart des Dienstes – die Planung läuft
            im Hintergrund weiter. (${fehler.message})`, true);
    $("#kampagne").hidden = true;
    knopf.disabled = false;
  }
}

function kampagneVorbereiten() {
  const kasten = $("#kampagne");
  $("#kampagne-auf").onclick = () => {
    // Vorschlag: die kommende Woche. Für diese Woche zu planen geht auch,
    // dann liegen die ersten Termine aber schon in der Vergangenheit.
    const naechste = new Date();
    naechste.setDate(naechste.getDate() + 7);
    const kw = kalenderwoche(naechste);
    $("#k-woche").value = kw.woche;
    $("#k-jahr").value = kw.jahr;
    kasten.hidden = false;
  };
  /* Der Knopf tut zweierlei, je nachdem, ob gerade etwas läuft. Steht nichts
     an, schließt er das Fenster wie bisher. Läuft eine Planung, bricht er sie
     ab - denn genau das hat bisher gefehlt: Das Fenster zu schließen ließ den
     Lauf im Dienst weiterlaufen, Beiträge anlegen und die Sperre halten.

     Ohne Rückfrage: Wer während eines Laufs auf »Planung abbrechen« drückt,
     meint es. Escape und der Klick daneben schließen dagegen weiterhin nur
     das Fenster - wer den Kalender sehen will, will nicht abbrechen. */
  $("#k-zu").onclick = () => {
    if (!planungLaeuft) return void (kasten.hidden = true);
    planungAbbrechen();
  };
  kasten.onclick = (e) => { if (e.target === kasten) kasten.hidden = true; };

  const auswahl = $("#k-projekt");
  auswahl.innerHTML = "";
  /* Kampagnen brauchen Kategorien. Bei einem Shop ohne Schnittstelle kommen
     sie aus der Navigation oder aus der Projektdatei, bei einem Blog seit dem
     2026-09-05 aus WordPress selbst. Gesperrte Einträge sagen aber nicht,
     warum sie gesperrt sind - wer nur ein einziges Projekt wählen kann, hält
     die anderen für verschwunden. Deshalb steht der Grund dabei.

     Die beiden Shopware-Shops stehen seit dem 2026-08-31 als »seitenkarte«
     und sind damit wählbar. Der Grund für »shopware« bleibt trotzdem stehen:
     Wer ein Projekt über die Kommandozeile mit dieser Art anlegt, soll
     lesen, warum es nicht geht - und wohin es stattdessen gehört. */
  const PLANBAR = ["seitenkarte", "wordpress"];
  const GRUND = {
    shopware: "Store-API nicht angebunden - Art »seitenkarte« nehmen",
  };
  stand.projekte.forEach((p) => {
    const eintrag = document.createElement("option");
    eintrag.value = p.kennung;
    eintrag.textContent = PLANBAR.includes(p.art)
      ? p.name
      : `${p.name} - ${GRUND[p.art] || "keine Kategorien"}`;
    if (!PLANBAR.includes(p.art)) eintrag.disabled = true;
    auswahl.append(eintrag);
  });
  auswahl.onchange = kategorienLaden;

  // Alle sieben Tage vorbelegt. Bis zum 2026-08-31 waren es Montag bis
  // Freitag - das Wochenende hat sich aber als die bessere Zeit erwiesen:
  // Wer werktags auf der Baustelle steht, plant samstags, und die
  // Sendezeiten kennen dafür eigene Fenster (Sa 10:30 statt 6:30).
  // Abwählen geht mit einem Klick, Nachtragen kostet sieben.
  const tage = $("#k-tage");
  tage.innerHTML = "";
  ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"].forEach((name, nummer) => {
    const feld = document.createElement("input");
    feld.type = "checkbox";
    feld.value = nummer;
    feld.checked = true;
    const beschriftung = document.createElement("label");
    beschriftung.append(document.createTextNode(name), feld);
    tage.append(beschriftung);
  });

  const netze = $("#k-netze");
  netze.innerHTML = "";
  Object.values(stand.netzwerke).forEach((n) => {
    const feld = document.createElement("input");
    feld.type = "checkbox";
    feld.value = n.kennung;
    feld.checked = n.kennung === "facebook";
    const beschriftung = document.createElement("label");
    beschriftung.style.borderColor = n.farbe;
    beschriftung.append(feld, document.createTextNode(n.name));
    netze.append(beschriftung);
  });

  $("#k-suche").oninput = kategorienZeichnen;
  $("#k-bereich").onchange = kategorienZeichnen;
  $("#kampagne-form").onsubmit = kampagneAbschicken;

  // Escape schließt auch dann, wenn sonst nichts mehr reagiert. Am
  // 2026-08-28 hing die Maske, weil eine gescheiterte Kategorienabfrage die
  // Einrichtung abbrach - und damit auch die Zuweisung des Abbrechen-Knopfs.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#kampagne").hidden) $("#kampagne").hidden = true;
  });

  // Ohne await und ohne Abbruch: Ob die Kategorien laden, darf nicht
  // darüber entscheiden, ob die Knöpfe funktionieren.
  kategorienLaden().catch((fehler) => melden(fehler.message, true));
}

async function kategorienLaden() {
  const liste = $("#k-kategorien");
  /* Beim ersten Mal am Tag wird der Bestand des Shops neu erhoben - über
     hundert Seiten, gut zwanzig Sekunden. Danach liegt er zwölf Stunden
     bereit. Wer das nicht weiß, hält das Formular für hängengeblieben und
     lädt neu, womit die Erhebung von vorn beginnt. */
  /* Ein Blog sagt seine Kategorien selbst - ein Abruf, keine Erhebung. Wer
     dort »das dauert eine halbe Minute« liest, wartet auf etwas, das schon
     da ist. */
  const gewaehltesProjekt = (stand.projekte || [])
    .find((p) => p.kennung === $("#k-projekt").value);
  liste.innerHTML = gewaehltesProjekt && gewaehltesProjekt.art === "wordpress"
    ? '<p class="schlagworte">Kategorien werden geholt …</p>'
    : '<p class="schlagworte">Kategorien werden geholt … Beim ersten Mal am Tag' +
      ' liest POSTKutsche dafür den ganzen Shop durch, das dauert etwa eine' +
      ' halbe Minute.</p>';
  try {
    const antwort = await hole(`/api/kategorien?projekt=${$("#k-projekt").value}`);
    /* Beide Antwortformen lesen. Statische Dateien liefert der Dienst
       direkt von der Platte - neues JavaScript läuft also schon, während
       der Python-Teil noch der alte ist, solange niemand den Dienst neu
       gestartet hat. Am 2026-08-31 genau so passiert: Die Bereiche
       verschwanden mitten in der Arbeit, weil das JS ein Feld suchte, das
       der laufende Dienst noch nicht schickte. */
    kategorienAlle = Array.isArray(antwort) ? antwort : (antwort.kategorien || []);
    kategorienHinweis = Array.isArray(antwort) ? null : (antwort.hinweis || null);
  } catch (fehler) {
    kategorienAlle = [];
    kategorienHinweis = null;
    liste.innerHTML = `<p class="schlagworte">${fehler.message}</p>`;
    return;
  }
  try {
    bereicheFuellen();
    kategorienZeichnen();
  } catch (fehler) {
    liste.innerHTML =
      `<p class="schlagworte">Kategorien nicht darstellbar: ${fehler.message}</p>`;
  }
}

/** Die obersten Zweige des Shops zur Auswahl – Türen, Garagentore, Zubehör.
 *
 * Ein Shop mit 158 Kategorien in einer Liste ist unbenutzbar; wer bei den
 * Türen anfangen will, soll nicht an Werkzeugen vorbeiscrollen.
 */
function bereicheFuellen() {
  const auswahl = $("#k-bereich");
  const bereiche = new Map();
  kategorienAlle.forEach((k) => {
    const erster = String(k.pfad).split("/")[0];
    bereiche.set(erster, (bereiche.get(erster) || 0) + (k.produkte > 0 ? 1 : 0));
  });

  /* Bei einem Blog liegt alles im selben Zweig. Eine Auswahl mit genau einem
     Eintrag ist keine Auswahl, sondern ein Bedienelement, das nichts tut -
     also weg damit. Das Feld wird dabei geleert, sonst filterte ein Bereich
     weiter, den man nicht mehr sehen und daher nicht mehr abwählen kann. */
  const echte = [...bereiche.entries()].filter(([, anzahl]) => anzahl > 0);
  const kasten = auswahl.closest("label") || auswahl;
  if (echte.length < 2) {
    auswahl.innerHTML = '<option value="">alle Bereiche</option>';
    auswahl.value = "";
    kasten.hidden = true;
    return;
  }
  kasten.hidden = false;

  auswahl.innerHTML = '<option value="">alle Bereiche</option>';
  echte.sort().forEach(([pfad, anzahl]) => {
    const eintrag = document.createElement("option");
    eintrag.value = pfad;
    // »shop-tueren« zu »Türen«: Das Wort »shop« steht in jedem Zweig und
    // trägt nichts bei. Die Umlaute zuerst, dann der große Anfangsbuchstabe -
    // umgekehrt stand dort »Tueren«, weil »tueren« nach dem Großschreiben
    // nicht mehr zu finden war.
    eintrag.textContent =
      `${pfad.replace(/^shop-/, "").replace("tueren", "türen")
             .replace("zubehoer", "zubehör")
             .replace(/^./, (c) => c.toUpperCase())} (${anzahl})`;
    auswahl.append(eintrag);
  });
}

function kategorienZeichnen() {
  const liste = $("#k-kategorien");
  const suche = $("#k-suche").value.trim().toLowerCase();
  const gewaehlt = new Set(
    [...liste.querySelectorAll("input:checked")].map((f) => f.value)
  );
  liste.innerHTML = "";

  /* Was der Abgleich mit der Navigation aussortiert hat, steht über der
     Liste. Wenn von 158 Kategorien 136 verschwinden, will man wissen, warum
     die Liste kürzer geworden ist, und nicht rätseln, ob etwas kaputt ist. */
  if (kategorienHinweis) {
    const zeile = document.createElement("p");
    zeile.className = "schlagworte";
    zeile.textContent = kategorienHinweis;
    liste.append(zeile);
  }

  // Kategorien ohne Produkte sind Übersichtsseiten - sie anzubieten führt
  // nur zu leeren Kampagnen.
  const bereich = $("#k-bereich").value;
  const treffer = kategorienAlle.filter(
    (k) => k.produkte > 0
      && (!bereich || String(k.pfad).startsWith(bereich))
      && (!suche || k.name.toLowerCase().includes(suche))
  );
  if (!treffer.length) {
    // Anhängen statt ersetzen: Der Hinweis darüber erklärt oft genau, warum
    // hier nichts steht.
    const leer = document.createElement("p");
    leer.className = "schlagworte";
    leer.textContent = "Nichts gefunden.";
    liste.append(leer);
    return;
  }

  treffer.forEach((k) => {
    const feld = document.createElement("input");
    feld.type = "checkbox";
    feld.value = k.adresse;
    feld.checked = gewaehlt.has(k.adresse);

    const beschriftung = document.createElement("label");
    // Die Gliederung des Shops beibehalten: Einrückung nach Tiefe.
    beschriftung.style.paddingLeft = `${(k.tiefe - 1) * 14}px`;
    const anzahl = document.createElement("span");
    anzahl.className = "anzahl";
    // Was schon dran war, steht dahinter - damit man beim Planen der
    // nächsten Woche nicht dieselbe Kategorie zweimal erwischt.
    anzahl.textContent = k.zuletzt ? `${k.produkte} · ${k.zuletzt}` : `${k.produkte}`;
    if (k.zuletzt) {
      anzahl.classList.add("gelaufen");
      anzahl.title = `Zuletzt bespielt: ${k.zuletzt}`;
    }
    beschriftung.append(feld, document.createTextNode(k.name), anzahl);
    liste.append(beschriftung);
  });
}

/** Zeigt, wohin die Bilder gelegt wurden – mit Pfad zum Kopieren.
 *
 * Der Pfad steht in einem eigenen Feld und nicht im Fließtext: Man will ihn
 * herausnehmen und in eine Dateiverwaltung einfügen, und aus einem Absatz
 * markiert man dabei den halben Satz mit.
 */
function ordnerZeigen(block, wo) {
  block.querySelectorAll(".ablageort").forEach((alt) => alt.remove());

  const kasten = document.createElement("div");
  kasten.className = "ablageort";

  const zeile = document.createElement("p");
  zeile.className = "schlagworte";
  zeile.textContent = wo.dateien.length === 1
    ? "Ein Bild liegt hier:" : `${wo.dateien.length} Bilder liegen hier:`;
  kasten.append(zeile);

  const pfad = document.createElement("input");
  pfad.type = "text";
  pfad.readOnly = true;
  pfad.className = "pfadfeld";
  pfad.value = wo.ordner;
  pfad.onclick = () => pfad.select();
  kasten.append(pfad);

  const knoepfe = document.createElement("div");
  knoepfe.className = "knoepfe";

  const kopie = document.createElement("button");
  kopie.className = "knopf leise";
  kopie.textContent = "Pfad kopieren";
  kopie.onclick = () => kopieren(wo.ordner, "Pfad kopiert.");
  knoepfe.append(kopie);

  /* Der Browser kann keinen Ordner öffnen - der Dienst schon, er läuft auf
     demselben Rechner. Klappt es nicht (kein xdg-open, anderes System),
     bleibt der Pfad zum Kopieren stehen. */
  const auf = document.createElement("button");
  auf.className = "knopf leise";
  auf.textContent = "Ordner öffnen";
  auf.onclick = async () => {
    try {
      const antwort = await hole("/api/ordner", {});
      if (!antwort.geoeffnet) {
        melden("Der Ordner ließ sich nicht öffnen – Pfad steht daneben.", true);
      }
    } catch (fehler) {
      melden(fehler.message, true);
    }
  };
  knoepfe.append(auf);

  kasten.append(knoepfe);
  block.append(kasten);
}

/** Welche Wochen zugeklappt sind – gemerkt wie die Projekthäkchen.
 *
 * Im Browser, also je Rechner: Was am Schreibtisch sinnvoll zugeklappt ist,
 * muss es auf dem Laptop nicht sein.
 */
const WOCHEN_SPEICHER = "postkutsche-wochen";

function wochenZustand() {
  try {
    return JSON.parse(localStorage.getItem(WOCHEN_SPEICHER) || "{}");
  } catch (fehler) {
    return {};
  }
}

/** Sagt dem Stilblatt, wie viele Wochen gerade offen sind.
 *
 * Bei einer einzigen soll sie fast den ganzen Bildschirm bekommen – genau
 * dafür klappt man die anderen ja zu.
 */
function wochenHoeheSetzen() {
  const offen = document.querySelectorAll(
    '.wochenkopf[aria-expanded="true"]').length;
  document.documentElement.style.setProperty(
    "--offene-wochen", String(Math.max(1, Math.min(offen, 4))));
}

function wochenKlappen(kennung) {
  const kopf = document.querySelector(`.wochenkopf[data-woche="${kennung}"]`);
  const zu = kopf.getAttribute("aria-expanded") === "true";
  kopf.setAttribute("aria-expanded", String(!zu));
  document.querySelectorAll(
    `.tag[data-woche="${kennung}"], .kw[data-woche="${kennung}"]`
  ).forEach((feld) => { feld.hidden = zu; });

  wochenHoeheSetzen();
  const stand = wochenZustand();
  stand[kennung] = zu;
  try {
    localStorage.setItem(WOCHEN_SPEICHER, JSON.stringify(stand));
  } catch (fehler) {
    // Ohne Speicher klappt es trotzdem, nur eben nicht über das Neuladen.
  }
}

/** Das Fenster »Beitrag von Hand«.
 *
 * Bis hierher entstand ein Beitrag nur aus einem abgerufenen Inhalt oder aus
 * der Wochenplanung. Für eine Ankündigung, die auf keiner eigenen Seite steht
 * – ein Termin, ein Dank, ein Hinweis –, gab es keinen Weg hinein.
 */
function eigenenVorbereiten() {
  const kasten = $("#eigener");
  const auswahl = $("#e-projekt");

  $("#eigener-auf").onclick = () => {
    auswahl.innerHTML = "";
    stand.projekte.forEach((p) => {
      const eintrag = document.createElement("option");
      eintrag.value = p.kennung;
      eintrag.textContent = p.name;
      auswahl.append(eintrag);
    });

    const netze = $("#e-netze");
    netze.innerHTML = "";
    Object.values(stand.netzwerke).forEach((n) => {
      const feld = document.createElement("input");
      feld.type = "checkbox";
      feld.value = n.kennung;
      const beschriftung = document.createElement("label");
      beschriftung.style.borderColor = n.farbe;
      beschriftung.append(feld, document.createTextNode(n.name));
      netze.append(beschriftung);
    });

    // Morgen, halb zehn: Ein Termin in der Vergangenheit wäre sofort fällig,
    // und heute ist der Tag meist schon verplant.
    const morgen = new Date();
    morgen.setDate(morgen.getDate() + 1);
    $("#e-tag").value = tagesschluessel(morgen);
    $("#e-zeit").value = "09:30";
    $("#e-titel").value = "";
    $("#e-text").value = "";
    $("#e-adresse").value = "";

    kasten.hidden = false;
    denkerZeigen();
  };

  $("#e-zu").onclick = () => (kasten.hidden = true);
  kasten.onclick = (e) => { if (e.target === kasten) kasten.hidden = true; };
  auswahl.onchange = denkerZeigen;
  $("#eigener-form").onsubmit = eigenenAnlegen;

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !kasten.hidden) kasten.hidden = true;
  });
}

/** Sagt dazu, wer schreibt.
 *
 * Wer glaubt, es schreibe jemand, und in Wahrheit steht der Weg auf »hand«,
 * wundert sich sonst über ein Feld mit nur zwei Sätzen darin.
 */
async function denkerZeigen() {
  const zeile = $("#e-denker");
  zeile.textContent = "";
  try {
    const daten = await hole(`/api/denker?projekt=${$("#e-projekt").value}`);
    zeile.textContent = daten.schreibt
      ? `Den Text schreibt: ${daten.name}${daten.modell ? ` (${daten.modell})` : ""}.`
      : "Eingestellt ist »von Hand«: Titel und Text stehen danach im Entwurf, "
        + "geschrieben wird nichts.";
  } catch (fehler) {
    // Kein Grund, das Anlegen zu verhindern - es ist eine Auskunft.
    zeile.textContent = "";
  }
}

/** Wie oft nachgesehen wird, ob der Denker noch antwortet.
 *
 * Der Dienst merkt sich seinen Prüfstand eine Viertelstunde, dieser Abruf
 * kostet also fast nichts. Fünf Minuten heißt: Läuft die Anmeldung mitten
 * am Tag ab, sieht man es, bevor man eine Woche plant - und nicht erst an
 * der roten Zeile hinterher.
 */
const DENKER_NACHSEHEN = 5 * 60 * 1000;

/** Warnt, solange der eingestellte Denker nicht antwortet.
 *
 * `geht === null` heißt »noch nicht geprüft« und darf nicht warnen: Beim
 * Start steht die Antwort erst nach ein paar Sekunden fest, und eine
 * Warnung, die sich selbst widerruft, lernt man zu übersehen.
 */
/** Wacht darüber, dass die Tipp-Seite die laufende Woche zeigt.
 *
 * Geprüft wird die Seite selbst, nicht ein Kalender: Der Hinweis deckt
 * damit beides ab - den Tipp, der nicht geschrieben wurde, und die Datei,
 * die geschrieben, aber nicht hochgeladen wurde. Genau der zweite Fall ist
 * der, den man vergisst.
 *
 * `aktuell === null` heißt »noch nicht nachgesehen« und schweigt.
 */
async function tippseiteWachen() {
  const leiste = $("#tippwarnung");
  try {
    const daten = await hole("/api/tippseite");
    if (daten.aktuell === false) {
      leiste.textContent = daten.abhilfe;
      leiste.hidden = false;
    } else {
      leiste.hidden = true;
    }
  } catch (fehler) {
    leiste.hidden = true;
  }
}

/** Die Übergabe: Arbeitsstand mitnehmen oder zurückholen.
 *
 * Keine Synchronisation in beide Richtungen - zu jedem Zeitpunkt ist genau
 * ein Ort der gültige. Wer in die falsche Richtung greift, bekommt eine
 * Rückfrage: Der Dienst antwortet mit 409, wenn die Zielseite neuer ist.
 */
function uebergabeVorbereiten() {
  $("#u-hin").onclick = () => uebergabeLos("mitnehmen");
  $("#u-her").onclick = () => uebergabeLos("zurueckholen");
  uebergabeStand();
  // Ein Stick wird mitten in der Sitzung angesteckt - deshalb nachsehen,
  // aber selten: Der Ordner wird dabei durchgezählt.
  setInterval(uebergabeStand, 60000);
}

function mb(zahl) {
  return `${(zahl / 1024 / 1024).toFixed(1)} MB`;
}

async function uebergabeStand() {
  const zeile = $("#u-stand");
  const hin = $("#u-hin");
  const her = $("#u-her");
  try {
    const d = await hole("/api/uebergabe");
    if (!d.traeger) {
      zeile.textContent = "Kein Datenträger angesteckt.";
      hin.disabled = her.disabled = true;
      return;
    }
    hin.disabled = false;
    her.disabled = !d.dort.da;
    const dort = d.dort.da
      ? `${d.dort.dateien} Dateien, ${mb(d.dort.groesse)}`
      : "noch leer";
    // Welche Seite neuer ist, ist die einzige Angabe, die vor einem
    // Fehlgriff schützt - deshalb steht sie dabei und nicht im Kleingedruckten.
    const wo = {
      dort: " – dort ist der neuere Stand",
      hier: " – hier ist der neuere Stand",
      gleich: " – gleicher Stand",
    }[d.neuer] || "";
    zeile.textContent = `Stick: ${dort}${wo}`;
  } catch (fehler) {
    zeile.textContent = "";
    hin.disabled = her.disabled = true;
  }
}

async function uebergabeLos(richtung, trotzdem = false) {
  const wort = richtung === "mitnehmen" ? "Auf den Stick" : "Zurückholen";
  const knopf = richtung === "mitnehmen" ? $("#u-hin") : $("#u-her");
  knopf.disabled = true;
  knopf.textContent = "…";
  try {
    const d = await hole("/api/uebergabe/los", { richtung, trotzdem });
    melden(`${d.dateien} Dateien kopiert (${mb(d.groesse)}).`);
    await uebergabeStand();
  } catch (fehler) {
    // 409 heißt: Die Zielseite ist neuer. Hier wird gefragt und nicht
    // stillschweigend überschrieben.
    if (!trotzdem && /neuere Arbeit/.test(fehler.message)
        && confirm(`${fehler.message}\n\nTrotzdem kopieren?`)) {
      knopf.textContent = wort;
      return uebergabeLos(richtung, true);
    }
    melden(fehler.message, true);
  } finally {
    knopf.disabled = false;
    knopf.textContent = wort;
  }
}

async function denkerWachen() {
  const leiste = $("#denkerwarnung");
  try {
    const daten = await hole("/api/denker");
    if (daten.geht === false) {
      // Erst der Grund von dem, der nicht antwortet, dann unsere Abhilfe.
      // Die Abhilfe nennt schon selbst, wer nicht antwortet – den Namen
      // davorzusetzen ergäbe »X antwortet nicht. X antwortet nicht.«
      leiste.textContent = daten.grund
        ? `${daten.grund} – ${daten.abhilfe}`
        : daten.abhilfe;
      leiste.hidden = false;
    } else {
      leiste.hidden = true;
    }
  } catch (fehler) {
    // Antwortet der Dienst selbst nicht, ist das ein anderes Problem und
    // steht schon woanders. Hier nichts behaupten.
    leiste.hidden = true;
  }
}

async function eigenenAnlegen(e) {
  e.preventDefault();
  const netze = [...$("#e-netze").querySelectorAll("input:checked")]
    .map((f) => f.value);
  if (!netze.length) return melden("Wähle mindestens ein Netzwerk.", true);

  const knopf = $("#e-los");
  knopf.disabled = true;
  knopf.textContent = "Wird angelegt …";
  try {
    const antwort = await hole("/api/beitrag/neu", {
      projekt: $("#e-projekt").value,
      titel: $("#e-titel").value.trim(),
      text: $("#e-text").value.trim(),
      adresse: $("#e-adresse").value.trim(),
      geplant: `${$("#e-tag").value}T${$("#e-zeit").value}`,
      netzwerke: netze,
    });
    $("#eigener").hidden = true;
    await monatLaden();
    blattOeffnen(antwort.id);
    melden(antwort.meldung || `Angelegt für ${antwort.lesbar}.`,
           Boolean(antwort.meldung));
  } catch (fehler) {
    melden(fehler.message, true);
  } finally {
    knopf.disabled = false;
    knopf.textContent = "Anlegen";
  }
}

/** Die beiden Wochenformate: »Produkt der Woche« und »Tipp der Woche«.
 *
 * Sie erscheinen wöchentlich und unterscheiden sich nur darin, was man
 * hineingibt – beim Produkt einen Verweis in den Shop, beim Tipp ein Thema.
 * Alles andere ist gleich, deshalb steht das Fenster hier einmal und wird
 * zweimal ausgestattet. Zwei fast gleiche Funktionen wären nach der ersten
 * Änderung nicht mehr gleich.
 */
function wochenformateVorbereiten() {
  wochenfenster({
    kasten: "#produkt", knopf: "#produkt-auf", form: "#produkt-form",
    zu: "#p-zu", los: "#p-los", projekt: "#p-projekt", netze: "#p-netze",
    tag: "#p-tag", zeit: "#p-zeit", stand: "#p-stand",
    weg: "/api/woche/produkt", vorgabe: "produkt-woche",
    leeren: () => { $("#p-adresse").value = ""; },
    sammeln: () => ({ adresse: $("#p-adresse").value.trim() }),
  });
  wochenfenster({
    kasten: "#tipp", knopf: "#tipp-auf", form: "#tipp-form",
    zu: "#t-zu", los: "#t-los", projekt: "#t-projekt", netze: "#t-netze",
    tag: "#t-tag", zeit: "#t-zeit", stand: "#t-stand",
    weg: "/api/woche/tipp", vorgabe: "tipp-woche",
    leeren: () => {
      $("#t-thema").value = "";
      $("#t-hinweise").value = "";
      $("#t-bild").value = "";
    },
    sammeln: () => ({
      thema: $("#t-thema").value.trim(),
      hinweise: $("#t-hinweise").value.trim(),
      bild: $("#t-bild").value.trim(),
    }),
  });
}

function wochenfenster(f) {
  const kasten = $(f.kasten);
  const auswahl = $(f.projekt);

  $(f.knopf).onclick = () => {
    auswahl.innerHTML = "";
    stand.projekte.forEach((p) => {
      const eintrag = document.createElement("option");
      eintrag.value = p.kennung;
      eintrag.textContent = p.name;
      auswahl.append(eintrag);
    });

    // Gibt es das vorgesehene Projekt, ist die Frage beantwortet, bevor sie
    // gestellt wird - das Fenster heißt schon so. Fehlt es, bleibt die
    // Auswahl stehen, damit man nicht in einer Sackgasse sitzt.
    const vorgesehen = stand.projekte.some((p) => p.kennung === f.vorgabe);
    if (vorgesehen) auswahl.value = f.vorgabe;
    auswahl.closest("label").hidden = vorgesehen;

    const netze = $(f.netze);
    netze.innerHTML = "";
    Object.values(stand.netzwerke).forEach((n) => {
      const feld = document.createElement("input");
      feld.type = "checkbox";
      feld.value = n.kennung;
      // Die drei Netzwerke, für die diese Formate gedacht sind, stehen
      // angehakt da. Mastodon lässt sich dazunehmen, ist aber nicht gemeint.
      feld.checked = ["facebook", "instagram", "linkedin"].includes(n.kennung);
      const beschriftung = document.createElement("label");
      beschriftung.style.borderColor = n.farbe;
      beschriftung.append(feld, document.createTextNode(n.name));
      netze.append(beschriftung);
    });

    // Morgen, halb zehn – wie beim Beitrag von Hand und aus demselben Grund.
    const morgen = new Date();
    morgen.setDate(morgen.getDate() + 1);
    $(f.tag).value = tagesschluessel(morgen);
    $(f.zeit).value = "09:30";
    $(f.stand).hidden = true;
    f.leeren();
    kasten.hidden = false;
  };

  $(f.zu).onclick = () => (kasten.hidden = true);
  kasten.onclick = (e) => { if (e.target === kasten) kasten.hidden = true; };
  $(f.form).onsubmit = (e) => wochenformatAnlegen(e, f);

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !kasten.hidden) kasten.hidden = true;
  });
}

async function wochenformatAnlegen(e, f) {
  e.preventDefault();
  const netze = [...$(f.netze).querySelectorAll("input:checked")]
    .map((k) => k.value);
  if (!netze.length) return melden("Wähle mindestens ein Netzwerk.", true);

  const knopf = $(f.los);
  const zeile = $(f.stand);
  knopf.disabled = true;
  knopf.textContent = "Wird angelegt …";
  // Der Lauf dauert: eine Anfrage an Claude und zwei Grafiken. Ohne diesen
  // Hinweis sieht es nach einer hängenden Oberfläche aus.
  zeile.textContent = "Text wird geschrieben, dann werden die Grafiken "
    + "gezeichnet. Das dauert etwa eine Minute.";
  zeile.hidden = false;
  try {
    const antwort = await hole(f.weg, {
      projekt: $(f.projekt).value,
      geplant: `${$(f.tag).value}T${$(f.zeit).value}`,
      netzwerke: netze,
      ...f.sammeln(),
    });
    $(f.kasten).hidden = true;
    await monatLaden();
    blattOeffnen(antwort.id);
    melden(antwort.meldung || `Angelegt für ${antwort.lesbar}.`,
           Boolean(antwort.meldung));
  } catch (fehler) {
    zeile.textContent = fehler.message;
    melden(fehler.message, true);
  } finally {
    knopf.disabled = false;
    knopf.textContent = "Anlegen";
  }
}

/** Das Fenster »Gelerntes«: ansehen, was aus Rückfragen gesammelt wurde.
 *
 * Ohne diese Ansicht wäre die Sammlung eine Einbahnstraße. Nach einem halben
 * Jahr steht dort etwas, das nicht mehr stimmt – ein Lieferant hat
 * gewechselt, eine Norm ist abgelöst –, und Claude schreibt es weiter in
 * jeden Beitrag, ohne dass jemand die Stelle findet.
 */
function wissenVorbereiten() {
  const kasten = $("#wissen");
  const auswahl = $("#w-projekt");

  $("#wissen-auf").onclick = () => {
    auswahl.innerHTML = "";
    stand.projekte.forEach((p) => {
      const eintrag = document.createElement("option");
      eintrag.value = p.kennung;
      eintrag.textContent = p.name;
      auswahl.append(eintrag);
    });
    kasten.hidden = false;
    wissenLaden();
  };
  $("#w-zu").onclick = () => (kasten.hidden = true);
  kasten.onclick = (e) => { if (e.target === kasten) kasten.hidden = true; };
  auswahl.onchange = wissenLaden;

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !kasten.hidden) kasten.hidden = true;
  });
}

async function wissenLaden() {
  const liste = $("#w-liste");
  liste.innerHTML = '<p class="schlagworte">Wird geholt …</p>';
  let daten;
  try {
    daten = await hole(`/api/wissen?projekt=${$("#w-projekt").value}`);
  } catch (fehler) {
    /* Der Endpunkt ist neu. Statische Dateien wirken sofort, der Python-Teil
       erst nach einem Neustart des Dienstes - bis dahin gibt es hier eine
       Fehlermeldung statt einer Liste, und die sollte sagen, was zu tun ist. */
    liste.innerHTML =
      `<p class="schlagworte">${fehler.message}<br>Falls der Dienst noch` +
      ` läuft, seit diese Ansicht dazugekommen ist: einmal neu starten.</p>`;
    return;
  }

  liste.innerHTML = "";
  if (!daten.eintraege.length) {
    liste.innerHTML =
      '<p class="schlagworte">Noch nichts gelernt. Sobald du eine Rückfrage' +
      ' beantwortest, steht sie hier.</p>';
    return;
  }

  daten.eintraege.forEach((e) => {
    const zeile = document.createElement("div");
    zeile.className = "wissenzeile";

    const text = document.createElement("div");
    text.className = "wissentext";
    if (e.frage) {
      const frage = document.createElement("p");
      frage.className = "fragetext";
      frage.textContent = e.frage;
      text.append(frage);
    }
    const antwort = document.createElement("p");
    antwort.textContent = e.antwort;
    text.append(antwort);

    const marke = document.createElement("span");
    marke.className = "anzahl";
    /* Nicht nur Farbe: Was allgemein gilt, steht auch als Wort da. Und wer
       mehr gesammelt hat, als in eine Anweisung passt, soll sehen, welche
       Einträge stillschweigend nicht mitgehen. */
    marke.textContent = e.allgemein
      ? (e.in_anweisung ? "gilt allgemein" : `über der Grenze von ${daten.grenze}`)
      : "nur dieses Produkt";
    if (e.allgemein && e.in_anweisung) marke.classList.add("gelaufen");
    if (!e.allgemein && e.adresse) marke.title = e.adresse;
    text.append(marke);

    const weg = document.createElement("button");
    weg.type = "button";
    weg.className = "schlicht";
    weg.textContent = "×";
    weg.title = "Diesen Eintrag streichen";
    weg.setAttribute("aria-label", `Streichen: ${e.antwort.slice(0, 60)}`);
    weg.onclick = async () => {
      weg.disabled = true;
      try {
        await hole("/api/wissen/streichen", { wissen: e.id });
        zeile.remove();
        melden("Gestrichen.");
      } catch (fehler) {
        melden(fehler.message, true);
        weg.disabled = false;
      }
    };

    zeile.append(text, weg);
    liste.append(zeile);
  });
}

/** Zeigt an, was aus dem Lauf geworden ist – und bleibt stehen. */
function berichtZeigen(bericht) {
  const kasten = $("#k-bericht");
  kasten.innerHTML = "";
  kasten.hidden = false;

  const kopf = document.createElement("h3");
  /* Nach einem Abbruch nicht »0 Entwürfe angelegt« - das liest sich wie ein
     Fehlschlag. Gesagt wird, was wirklich geschah: abgebrochen, und wie viel
     dabei wieder weggeräumt wurde. Stilles Verschwinden wäre das Schlimmste:
     Dann fragt man sich, wo die drei Entwürfe geblieben sind. */
  if (bericht.abgebrochen) {
    kopf.textContent = bericht.entfernt
      ? `Abgebrochen – ${bericht.entfernt} angefangene Entwürfe entfernt`
      : "Abgebrochen – es war noch nichts angelegt";
  } else {
    kopf.textContent = bericht.anzahl === 1
      ? "1 Entwurf angelegt"
      : `${bericht.anzahl} Entwürfe angelegt`;
  }
  kasten.append(kopf);

  bericht.angelegt.forEach((e) => {
    const zeile = document.createElement("div");
    zeile.className = "berichtzeile";
    const zeichen = e.rueckfragen ? "?" : (e.bild ? "✓" : "⚠");
    const titel = e.titel.length > 52 ? e.titel.slice(0, 52) + "…" : e.titel;
    zeile.textContent = `${zeichen}  ${e.lesbar}  ${titel}`;
    if (e.rueckfragen) zeile.title = "Rückfrage offen – nicht freigebbar";
    else if (!e.bild) zeile.title = "ohne Bild";
    kasten.append(zeile);
  });

  if (bericht.gescheitert.length) {
    const kopf2 = document.createElement("h3");
    kopf2.textContent = `${bericht.gescheitert.length} gescheitert`;
    kasten.append(kopf2);
    bericht.gescheitert.forEach((g) => {
      const zeile = document.createElement("div");
      zeile.className = "berichtzeile schlecht";
      zeile.textContent = `✗  ${g.titel.slice(0, 40)} – ${g.grund.slice(0, 60)}`;
      kasten.append(zeile);
    });
  }

  if (bericht.weggeraeumt?.length) {
    const hinweis = document.createElement("p");
    hinweis.className = "schlagworte";
    hinweis.textContent =
      `${bericht.weggeraeumt.length} verfallene Entwürfe wurden entfernt – ` +
      "Vorschläge, deren Termin ohne Freigabe verstrichen ist.";
    kasten.append(hinweis);
  }

  if (bericht.nicht_zugeordnet.length) {
    const hinweis = document.createElement("p");
    hinweis.className = "schlagworte";
    hinweis.textContent =
      `${bericht.nicht_zugeordnet.length} Produkte ließen sich keinem ` +
      "Hersteller zuordnen und wurden übergangen.";
    kasten.append(hinweis);
  }
  if (bericht.hinweis) {
    const hinweis = document.createElement("p");
    hinweis.className = "frage";
    hinweis.textContent = bericht.hinweis;
    kasten.append(hinweis);
  }

  const fertig = document.createElement("button");
  fertig.type = "button";
  fertig.className = "knopf";
  fertig.textContent = "Zum Kalender";
  fertig.onclick = () => {
    $("#kampagne").hidden = true;
    kasten.hidden = true;
  };
  kasten.append(fertig);
}

/** Eine Benachrichtigung des Systems, falls erlaubt.
 *
 * Wer den Lauf startet und dann in ein anderes Fenster wechselt, merkt sonst
 * nicht, dass er durch ist. Ohne Erlaubnis passiert schlicht nichts - danach
 * gefragt wird erst, wenn ein Lauf beginnt, nicht beim Öffnen der Seite.
 */
function benachrichtigen(bericht) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  // Ein Abbruch ist keine fertige Wochenplanung. Wer das Fenster verlassen
  // hat, soll auch in der Benachrichtigung lesen, dass aufgeräumt wurde.
  if (bericht.abgebrochen) {
    new Notification("POSTKutsche – Planung abgebrochen", {
      body: bericht.entfernt
        ? `${bericht.entfernt} angefangene Entwürfe wieder entfernt`
        : "Es war noch nichts angelegt",
      icon: "/static/icon-64.png",
    });
    return;
  }
  const text = bericht.gescheitert.length
    ? `${bericht.anzahl} angelegt, ${bericht.gescheitert.length} gescheitert`
    : `${bericht.anzahl} Entwürfe stehen im Kalender`;
  new Notification("POSTKutsche – Wochenplanung fertig", {
    body: text,
    icon: "/static/icon-64.png",
  });
}

/** Fragt, was mit kürzlich beworbenen Produkten geschehen soll.
 *
 * Drei Möglichkeiten statt der zwei, die ein confirm() hergibt: »trotzdem«,
 * »andere nehmen« oder abbrechen. Gibt die Wahl zurück oder null.
 */
function wiederholungWaehlen(wiederholungen) {
  return new Promise((antworten) => {
    const huelle = document.createElement("div");
    huelle.className = "ueberlagerung";

    const kasten = document.createElement("div");
    kasten.className = "kasten";
    kasten.style.maxWidth = "460px";

    const titel = document.createElement("h2");
    titel.textContent = wiederholungen.length === 1
      ? "Ein Produkt war schon dran"
      : `${wiederholungen.length} Produkte waren schon dran`;
    kasten.append(titel);

    const erklaerung = document.createElement("p");
    erklaerung.className = "schlagworte";
    erklaerung.textContent = "In den letzten vier Wochen bereits beworben:";
    kasten.append(erklaerung);

    const liste = document.createElement("div");
    liste.className = "bericht";
    wiederholungen.forEach((w) => {
      const zeile = document.createElement("div");
      zeile.className = "berichtzeile";
      const titeltext = w.titel.length > 46 ? w.titel.slice(0, 46) + "…" : w.titel;
      zeile.textContent = `${titeltext}  –  ${w.lesbar}`;
      liste.append(zeile);
    });
    kasten.append(liste);

    const knoepfe = document.createElement("div");
    knoepfe.className = "knoepfe";

    const fertig = (wahl) => { huelle.remove(); antworten(wahl); };

    const andere = document.createElement("button");
    andere.type = "button";
    andere.className = "knopf";
    andere.textContent = "Andere Produkte nehmen";
    andere.onclick = () => fertig("ersetzen");

    const trotzdem = document.createElement("button");
    trotzdem.type = "button";
    trotzdem.className = "knopf leise";
    trotzdem.textContent = "Trotzdem einplanen";
    trotzdem.onclick = () => fertig("trotzdem");

    const weg = document.createElement("button");
    weg.type = "button";
    weg.className = "knopf leise";
    weg.textContent = "Abbrechen";
    weg.onclick = () => fertig(null);

    knoepfe.append(andere, trotzdem, weg);
    kasten.append(knoepfe);
    huelle.append(kasten);
    document.body.append(huelle);
    andere.focus();
  });
}

async function kampagneAbschicken(e) {
  e.preventDefault();
  const kategorien = [...$("#k-kategorien").querySelectorAll("input:checked")]
    .map((f) => f.value);
  if (!kategorien.length) {
    return melden("Wähle mindestens eine Kategorie.", true);
  }
  const netze = [...$("#k-netze").querySelectorAll("input:checked")].map((f) => f.value);
  if (!netze.length) return melden("Wähle mindestens ein Netzwerk.", true);

  const tage = [...$("#k-tage").querySelectorAll("input:checked")]
    .map((f) => Number(f.value));
  if (!tage.length) return melden("Wähle mindestens einen Wochentag.", true);

  // Erlaubnis erst hier erfragen, nicht beim Laden der Seite: Wer den Lauf
  // startet, wird die Benachrichtigung gleich brauchen.
  if ("Notification" in window && Notification.permission === "default") {
    Notification.requestPermission();
  }

  const knopf = $("#k-los");
  knopf.disabled = true;
  // Solange etwas läuft, heißt »Abbrechen« abbrechen und nicht schließen.
  // Die Beschriftung muss das sagen, sonst drückt man es versehentlich.
  planungLaeuft = true;
  $("#k-zu").textContent = "Planung abbrechen";
  $("#k-zu").disabled = false;
  $("#k-bericht").hidden = true;
  const jeTag = Number($("#k-jetag").value);
  const anzahlTage = $("#k-tage").querySelectorAll("input:checked").length;
  // Ehrlich sagen, wie lange es dauert: Je Beitrag ein Claude-Aufruf, und
  // der braucht seine halbe Minute. Ohne Hinweis hält man es für abgestürzt.
  $("#k-stand").textContent = "Produkte werden gesammelt …";
  $("#k-balken").hidden = false;
  $("#k-fuellung").style.width = "0%";

  // Alle zwei Sekunden nachfragen, wie weit es ist. Ein Ereignisstrom wäre
  // eleganter, aber für einen Lauf von wenigen Minuten ist Nachfragen
  // einfacher und geht auch dann, wenn die Verbindung kurz abreißt.
  const uhr = setInterval(async () => {
    try {
      const s = await hole("/api/lauf");
      if (!s.aktiv) return;
      const anteil = s.gesamt ? Math.round((s.getan / s.gesamt) * 100) : 0;
      $("#k-fuellung").style.width = `${anteil}%`;
      $("#k-stand").textContent = `${s.getan} von ${s.gesamt}: ${s.text}`;
    } catch { /* Zwischendurch mal keine Antwort ist kein Grund aufzuhören. */ }
  }, 2000);

  try {
    // Einmal zusammenstellen: Der Auftrag wird womöglich zweimal gebraucht -
    // einmal zum Prüfen, einmal zum Ausführen. Zweimal aufgeschrieben wiche
    // er irgendwann voneinander ab.
    const auftrag = {
      projekt: $("#k-projekt").value,
      thema: $("#k-thema").value,
      kalenderwoche: Number($("#k-woche").value),
      jahr: Number($("#k-jahr").value),
      kategorien,
      netzwerke: netze,
      je_tag: jeTag,
      tage,
      hersteller: $("#k-hersteller").value.split(",").map((h) => h.trim()).filter(Boolean),
    };
    let bericht = await hole("/api/kampagne", { ...auftrag, bestaetigt: false });

    // Waren Produkte in den letzten vier Wochen schon dran, wird gefragt -
    // mit drei Möglichkeiten. »Abbrechen« hieße sonst »gar nichts«, obwohl
    // meistens gemeint ist: nimm eben andere.
    if (bericht.rueckfrage) {
      const wahl = await wiederholungWaehlen(bericht.wiederholungen);
      if (!wahl) {
        $("#k-stand").textContent = "Abgebrochen – nichts angelegt.";
        return;
      }

      // Bei einer Wiederholung wird immer neu formuliert - ohne Rückfrage.
      // Es gibt keinen Fall, in dem wortgleich besser wäre: Facebook und
      // Instagram halten solche Beiträge zurück, und bei Mastodon liest sie
      // niemand zweimal.
      $("#k-stand").textContent = wahl === "ersetzen"
        ? "Andere Produkte werden gesucht …"
        : "Entwürfe entstehen …";
      bericht = await hole("/api/kampagne", {
        ...auftrag, bestaetigt: true, wiederholungen: wahl,
      });
    }

    // Das Formular bleibt offen und zeigt, was entstanden ist. Ein Lauf
    // dauert Minuten - wer in der Zeit etwas anderes macht, soll das
    // Ergebnis noch vorfinden und nicht nur eine Meldung verpasst haben.
    berichtZeigen(bericht);
    benachrichtigen(bericht);
    monatLaden();
  } catch (fehler) {
    melden(fehler.message, true);
  } finally {
    clearInterval(uhr);
    knopf.disabled = false;
    planungLaeuft = false;
    $("#k-zu").textContent = "Abbrechen";
    $("#k-zu").disabled = false;
    $("#k-balken").hidden = true;
    $("#k-stand").textContent = "";
  }
}

function themaWechseln() {
  const wurzel = document.documentElement;
  const neu = wurzel.dataset.thema === "dunkel" ? "hell" : "dunkel";
  wurzel.dataset.thema = neu;
  localStorage.setItem("thema", neu);
}

// -- Projektspalte ----------------------------------------------------------

const VERSTECKT = "versteckte-projekte";

/** Gemerkt werden die ausgeblendeten Projekte, nicht die sichtbaren: Ein
 *  Projekt, das später dazukommt, soll sichtbar sein und nicht heimlich
 *  fehlen, weil es in der alten Liste nicht stand. */
function versteckteLesen() {
  try {
    const roh = JSON.parse(localStorage.getItem(VERSTECKT) || "[]");
    return new Set(Array.isArray(roh) ? roh.map(String) : []);
  } catch (fehler) {
    // Ein beschädigter Eintrag darf den Kalender nicht aufhalten.
    return new Set();
  }
}

function versteckteMerken() {
  const aus = stand.projekte
    .map((p) => p.kennung)
    .filter((kennung) => !stand.sichtbar.has(kennung));
  localStorage.setItem(VERSTECKT, JSON.stringify(aus));
}

function spalteZeichnen() {
  const liste = $("#projekte");
  liste.innerHTML = "";

  stand.projekte.forEach((p) => {
    const zeile = document.createElement("li");
    if (!p.aktiv) zeile.className = "pausiert";

    const feld = document.createElement("input");
    feld.type = "checkbox";
    feld.checked = stand.sichtbar.has(p.kennung);
    // Das Häkchen räumt nur die Ansicht auf. Ob ein Projekt läuft oder
    // pausiert ist, ist etwas anderes und steht am Pausenzeichen.
    feld.onchange = () => {
      feld.checked ? stand.sichtbar.add(p.kennung) : stand.sichtbar.delete(p.kennung);
      versteckteMerken();
      monatLaden();
    };

    // Der Punkt ist ein Knopf: Ein Klick öffnet die Farbwahl. Er sitzt
    // außerhalb der Beschriftung, sonst schaltete jeder Klick zugleich das
    // Häkchen um.
    const punkt = document.createElement("button");
    punkt.className = "punkt punktknopf";
    punkt.style.background = p.farbe;
    punkt.title = `Farbe von ${p.name} ändern`;
    punkt.setAttribute("aria-label", `Farbe von ${p.name} ändern`);
    punkt.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      farbwahlOeffnen(p, punkt);
    };

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = p.name;

    const beschriftung = document.createElement("label");
    beschriftung.append(feld, name);
    zeile.append(punkt, beschriftung);

    if (!p.aktiv) {
      const pause = document.createElement("span");
      pause.textContent = "⏸";
      pause.title = "pausiert – wird nicht abgerufen und nicht gesendet";
      zeile.append(pause);
    }
    liste.append(zeile);
  });

  const marken = $("#netzwerke");
  marken.innerHTML = "";
  Object.values(stand.netzwerke).forEach((n) => {
    const zeile = document.createElement("li");
    // Kürzel und Name nebeneinander: Das Kürzel steht so auch in den
    // Kärtchen, der Name sagt, wofür es steht. Links ist Platz dafür.
    const kuerzel = document.createElement("span");
    kuerzel.className = "kuerzel";
    kuerzel.textContent = n.kuerzel;
    kuerzel.style.borderColor = n.farbe;
    kuerzel.style.color = n.farbe;

    const name = document.createElement("span");
    name.textContent = n.name;

    zeile.style.borderColor = n.farbe;
    zeile.append(kuerzel, name);
    marken.append(zeile);
  });
}

/** Kleine Farbwahl neben dem Projektpunkt.
 *
 * Die Palette hält Abstand zu den Netzwerkfarben - aber sie ist ein
 * Vorschlag, keine Vorschrift. Wer eine eigene Farbe will, nimmt den
 * Farbwähler daneben; gewarnt wird, nicht verboten.
 */
function farbwahlOeffnen(projekt, ankerknopf) {
  document.querySelector(".farbwahl")?.remove();

  const kasten = document.createElement("div");
  kasten.className = "farbwahl";

  const titel = document.createElement("div");
  titel.className = "farbwahl-titel";
  titel.textContent = projekt.name;
  kasten.append(titel);

  const raster = document.createElement("div");
  raster.className = "farbwahl-raster";
  stand.palette.forEach((eintrag) => {
    const knopf = document.createElement("button");
    knopf.className = "farbtupfer";
    knopf.style.background = eintrag.farbe;
    knopf.title = eintrag.farbe;
    if (eintrag.farbe === projekt.farbe) knopf.classList.add("gewaehlt");
    knopf.onclick = () => farbeSetzen(projekt, eintrag.farbe, kasten);
    raster.append(knopf);
  });
  kasten.append(raster);

  const eigene = document.createElement("label");
  eigene.className = "farbwahl-eigene";
  const feld = document.createElement("input");
  feld.type = "color";
  feld.value = projekt.farbe;
  feld.onchange = () => farbeSetzen(projekt, feld.value, kasten);
  eigene.append(document.createTextNode("eigene Farbe"), feld);
  kasten.append(eigene);

  ankerknopf.parentElement.append(kasten);

  // Klick daneben schließt. Erst im nächsten Durchlauf anmelden, sonst
  // fängt dieser Handler noch den Klick ab, der das Fenster geöffnet hat.
  setTimeout(() => {
    const zu = (e) => {
      if (!kasten.contains(e.target)) {
        kasten.remove();
        document.removeEventListener("click", zu);
      }
    };
    document.addEventListener("click", zu);
  }, 0);
}

async function farbeSetzen(projekt, farbe, kasten) {
  try {
    const antwort = await hole("/api/projektfarbe",
                               { projekt: projekt.kennung, farbe });
    projekt.farbe = antwort.farbe;
    kasten.remove();
    spalteZeichnen();
    monatLaden();
    melden(antwort.warnung || `Farbe von ${projekt.name} geändert.`,
           Boolean(antwort.warnung));
  } catch (fehler) {
    melden(fehler.message, true);
  }
}

// -- Rollende Wochenansicht -------------------------------------------------
//
// Statt eines Monatsrasters eine Liste von Wochen: die laufende und fünf
// weitere. Wer weiter blättert, lädt nach - nach oben in die Vergangenheit,
// nach unten in die Zukunft.
//
// Der Grund gegen das Monatsraster: Geplant wird über den Monatswechsel
// hinweg. Wer Ende August die KW 36 vorbereitet, sieht im Augustraster nur
// den 31. und muss blättern - ausgerechnet an der Stelle, an der er arbeitet.

const WOCHEN_SICHTBAR = 6;

/** Der Montag der Woche, in der ein Datum liegt. */
function montagVon(d) {
  const m = new Date(d);
  m.setDate(m.getDate() - ((m.getDay() + 6) % 7));
  m.setHours(0, 0, 0, 0);
  return m;
}

function tageSpaeter(d, n) {
  const neu = new Date(d);
  neu.setDate(neu.getDate() + n);
  return neu;
}

async function monatLaden() {
  // Der Name bleibt, damit die übrigen Aufrufe nicht alle geändert werden
  // müssen - gemeint ist: den sichtbaren Bereich neu zeichnen.
  stand.ersteWoche = montagVon(new Date());
  stand.letzteWoche = tageSpaeter(stand.ersteWoche, (WOCHEN_SICHTBAR - 1) * 7);
  $("#raster").innerHTML = "";
  await bereichZeichnen(stand.ersteWoche, stand.letzteWoche, "unten");
  titelSetzen();
}

function titelSetzen() {
  const von = stand.ersteWoche;
  const bis = tageSpaeter(stand.letzteWoche, 6);
  const form = { day: "2-digit", month: "short" };
  $("#monatstitel").textContent =
    `${von.toLocaleDateString("de-DE", form)} – ${bis.toLocaleDateString("de-DE", { ...form, year: "numeric" })}`;
}

async function beitraegeHolen(von, bis) {
  const frage = new URLSearchParams({
    von: tagesschluessel(von),
    bis: tagesschluessel(tageSpaeter(bis, 7)),
  });
  stand.projekte.forEach((p) => {
    if (stand.sichtbar.has(p.kennung)) frage.append("projekt", p.kennung);
  });
  const daten = await hole(`/api/beitraege?${frage}`);
  return daten.beitraege;
}

let laedtGerade = false;

async function bereichZeichnen(vonMontag, bisMontag, richtung) {
  if (laedtGerade) return;
  laedtGerade = true;
  const raster = $("#raster");

  let beitraege;
  try {
    beitraege = await beitraegeHolen(vonMontag, bisMontag);
  } catch (fehler) {
    melden(fehler.message, true);
    laedtGerade = false;
    return;
  }

  const nachTag = new Map();
  beitraege.forEach((b) => {
    const schluessel = b.geplant_ort.slice(0, 10);
    if (!nachTag.has(schluessel)) nachTag.set(schluessel, []);
    nachTag.get(schluessel).push(b);
  });

  const heute = tagesschluessel(new Date());
  const stuecke = document.createDocumentFragment();
  const wochen = Math.round((bisMontag - vonMontag) / 604800000) + 1;

  for (let w = 0; w < wochen; w++) {
    const montag = tageSpaeter(vonMontag, w * 7);
    const kw = kalenderwoche(montag);

    // Jede Woche ist ein Klappfach. Die Titel bleiben vollständig – wer
    // Platz braucht, klappt zu, statt dass das Programm Text wegnimmt.
    const kennung = `${kw.jahr}-${kw.woche}`;
    const kopf = document.createElement("button");
    kopf.type = "button";
    kopf.className = "wochenkopf";
    kopf.dataset.woche = kennung;
    const sonntag = tageSpaeter(montag, 6);
    kopf.textContent =
      `KW ${kw.woche} · ${montag.toLocaleDateString("de-DE", { day: "2-digit", month: "long" })}` +
      ` bis ${sonntag.toLocaleDateString("de-DE", { day: "2-digit", month: "long" })}`;
    if (kw.woche === kalenderwoche(new Date()).woche
        && kw.jahr === kalenderwoche(new Date()).jahr) {
      kopf.classList.add("jetzt");
      kopf.textContent += " · diese Woche";
    }
    const jetzt = kalenderwoche(new Date());
    // Offen ist die laufende Woche, alles andere ist zu – auch die
    // kommenden. Sonst wächst die Zahl der offenen Wochen beim Scrollen,
    // weil ständig neue nachgeladen werden, und die aufgeklappte Woche
    // schrumpft wieder zusammen. Was man von Hand umgestellt hat, gilt
    // weiter; sonst kämpfte man gegen die Ansicht an.
    const gemerkt = wochenZustand()[kennung];
    const laufend = kw.jahr === jetzt.jahr && kw.woche === jetzt.woche;
    const zu = gemerkt === undefined ? !laufend : gemerkt;
    kopf.setAttribute("aria-expanded", String(!zu));
    kopf.onclick = () => wochenKlappen(kennung);
    stuecke.append(kopf);

    const kwFeld = document.createElement("div");
    kwFeld.className = "kw";
    kwFeld.dataset.woche = kennung;
    kwFeld.textContent = kw.woche;
    if (zu) kwFeld.hidden = true;
    stuecke.append(kwFeld);

    for (let i = 0; i < 7; i++) {
      const tag = tageSpaeter(montag, i);
      const schluessel = tagesschluessel(tag);
      const kasten = document.createElement("div");
      kasten.className = "tag" + (schluessel === heute ? " heute" : "");
      kasten.dataset.tag = schluessel;
      kasten.dataset.woche = kennung;
      if (zu) kasten.hidden = true;

      const zahl = document.createElement("span");
      zahl.className = "zahl";
      zahl.textContent = tag.getDate() === 1
        ? tag.toLocaleDateString("de-DE", { day: "numeric", month: "short" })
        : tag.getDate();
      kasten.append(zahl);

      (nachTag.get(schluessel) || [])
        .sort((a, b) => a.geplant.localeCompare(b.geplant))
        .forEach((b) => kasten.append(kaertchen(b)));

      ablegenErlauben(kasten);
      stuecke.append(kasten);
    }
  }

  const bereich = $("#rollbereich");
  if (richtung === "oben") {
    // Beim Nachladen nach oben rutscht der Inhalt weg. Die Rollposition wird
    // um die dazugekommene Höhe verschoben, sonst springt die Ansicht.
    const vorher = bereich.scrollHeight;
    raster.prepend(stuecke);
    bereich.scrollTop += bereich.scrollHeight - vorher;
  } else {
    raster.append(stuecke);
  }
  // Nach beiden Richtungen: Die nachgeladenen Wochen zählen mit, und nur
  // dann stimmt die Höhe der offenen. Stand vorher im else-Zweig und griff
  // deshalb beim Nachladen nach oben nie.
  wochenHoeheSetzen();
  laedtGerade = false;
}

function rollenBeobachten() {
  const bereich = $("#rollbereich");
  bereich.onscroll = async () => {
    if (laedtGerade) return;
    const rest = bereich.scrollHeight - bereich.scrollTop - bereich.clientHeight;

    if (rest < 200) {
      const neuVon = tageSpaeter(stand.letzteWoche, 7);
      stand.letzteWoche = tageSpaeter(neuVon, 21);
      await bereichZeichnen(neuVon, stand.letzteWoche, "unten");
      titelSetzen();
    } else if (bereich.scrollTop < 200) {
      const neuBis = tageSpaeter(stand.ersteWoche, -7);
      stand.ersteWoche = tageSpaeter(neuBis, -21);
      await bereichZeichnen(stand.ersteWoche, neuBis, "oben");
      titelSetzen();
    }
  };
}

function kaertchen(b) {
  const kasten = document.createElement("button");
  kasten.className = "kaertchen";
  // Beim Nachladen werden alle Kärtchen neu gebaut. Ohne das hier verlöre
  // der gerade offene Beitrag seine Markierung, sobald man weiterscrollt.
  if (stand.offen === b.id) kasten.classList.add("offen");
  kasten.draggable = true;
  kasten.dataset.id = b.id;

  // Ein Segment je Netzwerk. Ein Beitrag in drei Netzen bleibt ein Kärtchen.
  const streifen = document.createElement("div");
  streifen.className = "streifen";
  (b.netzwerke.length ? b.netzwerke : ["_"]).forEach((n) => {
    const teil = document.createElement("span");
    teil.style.background = stand.netzwerke[n]?.farbe || "var(--linie)";
    streifen.append(teil);
  });

  const kopf = document.createElement("div");
  kopf.className = "kopfzeile";
  const punkt = document.createElement("span");
  punkt.className = "punkt";
  punkt.style.background = b.farbe;
  const zeit = document.createElement("span");
  zeit.className = "zeit";
  zeit.textContent = `${b.geplant_ort.slice(11, 16)} · ${b.projekt_name}`;
  kopf.append(punkt, zeit);

  const titel = document.createElement("div");
  titel.className = "titel";
  titel.textContent = b.titel;

  const fuss = document.createElement("div");
  fuss.className = "fuss";
  b.netzwerke.forEach((n) => {
    const kuerzel = document.createElement("span");
    kuerzel.className = "kuerzel";
    kuerzel.textContent = stand.netzwerke[n]?.kuerzel || n.slice(0, 2).toUpperCase();
    kuerzel.style.borderColor = stand.netzwerke[n]?.farbe || "var(--linie)";
    fuss.append(kuerzel);
  });

  const zustand = document.createElement("span");
  if (b.rueckfragen > 0) {
    zustand.className = "zustand warnung";
    zustand.textContent = ZEICHEN.rueckfrage;
    zustand.title = `${b.rueckfragen} Rückfrage(n) offen – nicht freigebbar`;
  } else if (b.ohne_bild.length) {
    zustand.className = "zustand warnung";
    zustand.textContent = "⚠";
    zustand.title = `Kein Bild für: ${b.ohne_bild.join(", ")}`;
  } else if (b.zustand === "freigegeben") {
    zustand.className = "zustand gut";
    zustand.textContent = ZEICHEN.freigegeben;
    zustand.title = "freigegeben";
  } else {
    zustand.className = "zustand";
    zustand.textContent = ZEICHEN[b.zustand] || ZEICHEN.entwurf;
    zustand.title = b.zustand;
  }
  fuss.append(zustand);

  kasten.append(streifen, kopf, titel, fuss);
  kasten.onclick = () => blattOeffnen(b.id);
  kasten.ondragstart = (e) => {
    e.dataTransfer.setData("text/plain", String(b.id));
    kasten.classList.add("zieht");
  };
  kasten.ondragend = () => kasten.classList.remove("zieht");
  return kasten;
}

function ablegenErlauben(kasten) {
  kasten.ondragover = (e) => { e.preventDefault(); kasten.classList.add("ziel"); };
  kasten.ondragleave = () => kasten.classList.remove("ziel");
  kasten.ondrop = async (e) => {
    e.preventDefault();
    kasten.classList.remove("ziel");
    const id = Number(e.dataTransfer.getData("text/plain"));
    if (!id) return;

    // Die Uhrzeit bleibt, nur der Tag ändert sich - wer ein Kärtchen
    // verschiebt, will es an einem anderen Tag, nicht zu anderer Stunde.
    const alt = document.querySelector(`.kaertchen[data-id="${id}"] .zeit`);
    const uhrzeit = alt ? alt.textContent.slice(0, 5) : "12:00";
    try {
      const e2 = await hole("/api/verschieben", {
        id, geplant: `${kasten.dataset.tag} ${uhrzeit}`,
      });
      melden(`Verschoben auf ${e2.lesbar}`);
      monatLaden();
    } catch (fehler) {
      melden(fehler.message, true);
    }
  };
}

// -- Blatt ------------------------------------------------------------------

/* Markiert das Kärtchen, dessen Beitrag gerade offen ist.
   Wird auch beim Zeichnen aufgerufen: Die Kärtchen werden bei jedem
   Nachladen neu erzeugt, eine einmal gesetzte Klasse wäre danach weg. */
function auswahlZeigen() {
  document.querySelectorAll(".kaertchen.offen")
    .forEach((k) => k.classList.remove("offen"));
  if (stand.offen === null || stand.offen === undefined) return;
  const kasten = document.querySelector(`.kaertchen[data-id="${stand.offen}"]`);
  if (kasten) kasten.classList.add("offen");
}

function blattSchliessen() {
  $("#blatt").hidden = true;
  stand.offen = null;
  auswahlZeigen();
}

async function blattOeffnen(id) {
  let b;
  try {
    b = await hole(`/api/beitrag/${id}`);
  } catch (fehler) {
    return melden(fehler.message, true);
  }
  stand.offen = id;
  auswahlZeigen();

  const kaertchenDaten = document.querySelector(`.kaertchen[data-id="${id}"] .titel`);
  $("#blatt-titel").textContent = kaertchenDaten ? kaertchenDaten.textContent : `Beitrag ${id}`;

  const inhalt = $("#blatt-inhalt");
  inhalt.innerHTML = "";

  /* Termin und Uhrzeit zum Ändern. Ziehen im Kalender verschiebt nur den
     Tag; die Uhrzeit kam bisher starr aus den Sendezeiten und ließ sich
     überhaupt nicht anfassen. Ein Vorschlag, den man nicht übergehen kann,
     ist keiner - und wer weiß, dass am Dienstag um acht seine Leute in der
     Werkstatt stehen, soll das eintragen können.

     Ein einzelnes datetime-local statt zweier Felder: Der Browser bringt
     Kalender und Uhr mit, und Datum und Zeit gehören zusammen. Gespeichert
     wird beim Verlassen des Feldes, nicht bei jedem Tastendruck - sonst
     entstünde für »08:30« ein Termin um 00:00, sobald die erste Ziffer
     steht. */
  const wann = document.createElement("p");
  wann.className = "schlagworte";
  wann.append(document.createTextNode("Geplant: "));

  const termin = document.createElement("input");
  termin.type = "datetime-local";
  termin.className = "terminfeld";
  termin.value = b.geplant_ort.slice(0, 16);
  termin.disabled = b.zustand === "erledigt";
  termin.title = termin.disabled
    ? "Dieser Beitrag ist erschienen - sein Termin ist ein Beleg."
    : "Tag und Uhrzeit ändern";
  termin.onchange = async () => {
    try {
      const antwort = await hole("/api/verschieben", { id, geplant: termin.value });
      melden(`Verschoben auf ${antwort.lesbar || termin.value}.`);
      monatLaden();
    } catch (fehler) {
      melden(fehler.message, true);
      termin.value = b.geplant_ort.slice(0, 16);  // zurück auf den alten Stand
    }
  };
  wann.append(termin, document.createTextNode(` · ${b.zustand}`));
  inhalt.append(wann);

  /* »hand:…« ist keine Adresse, sondern die Kennung eines selbst angelegten
     Beitrags. Sie muss in der Ablage stehen, damit zwei Ankündigungen mit
     demselben Titel zwei Beiträge bleiben - im Blatt hat sie nichts zu
     suchen, und in den Text gehört sie schon gar nicht. */
  const quelle = (b.quelle || "").startsWith("hand:") ? "" : b.quelle;

  if (quelle) {
    // Der Verweis gehört sichtbar ins Blatt: Beim Einstellen von Hand braucht
    // man ihn zum Anklicken und zum Kopieren.
    const zeile = document.createElement("p");
    zeile.className = "quelle";
    const verweis = document.createElement("a");
    verweis.href = quelle;
    verweis.target = "_blank";
    verweis.rel = "noopener";
    verweis.textContent = quelle;
    const holen = document.createElement("button");
    holen.className = "klein";
    holen.textContent = "kopieren";
    holen.onclick = () => kopieren(quelle, "Verweis kopiert.");
    zeile.append(verweis, holen);
    inhalt.append(zeile);
  }

  b.fassungen.forEach((f) => inhalt.append(fassungsblock(id, f, quelle)));

  const knoepfe = document.createElement("div");
  knoepfe.className = "knoepfe";

  /* Freigeben heißt »darf raus«, nicht »ist raus«. Bis der Beitrag draußen
     ist, fehlen im Handbetrieb noch drei Schritte: kopieren, drüben
     einstellen, hier abhaken. Wer nur den Knopf sieht, hält das eine für das
     andere - deshalb sagt der Knopf jetzt, wo man steht, statt unverändert
     stehenzubleiben und sich beliebig oft drücken zu lassen. */
  if (b.zustand === "freigegeben" || b.zustand === "erledigt") {
    const stand_ = document.createElement("span");
    stand_.className = "schlagworte";
    stand_.textContent = b.zustand === "erledigt"
      ? "✓ erledigt - dieser Beitrag ist draußen"
      : "✓ freigegeben - fehlt noch: bei jedem Netzwerk einstellen und abhaken";
    knoepfe.append(stand_);
  } else {
    const frei = document.createElement("button");
    frei.className = "knopf";
    frei.textContent = "Freigeben";
    frei.onclick = async () => {
      try {
        await hole("/api/freigeben", { id });
        melden("Freigegeben. Zum Veröffentlichen noch kopieren und abhaken.");
        monatLaden();
        blattOeffnen(id);
      } catch (fehler) {
        melden(fehler.message, true);
      }
    };
    knoepfe.append(frei);
  }

  /* Löschen gibt es nur, solange nichts erschienen ist. Die Ablage weist
     Veröffentlichtes ohnehin ab; den Knopf hier trotzdem wegzulassen ist
     freundlicher, als ihn anzubieten und dann abzulehnen. */
  if (b.zustand !== "erledigt") {
    const weg = document.createElement("button");
    weg.className = "knopf leise";
    weg.textContent = "Löschen";
    weg.onclick = async () => {
      if (!confirm("Diesen Beitrag löschen? Das lässt sich nicht rückgängig machen.")) return;
      try {
        await hole("/api/entfernen", { id });
        melden("Gelöscht.");
        blattSchliessen();
        monatLaden();
      } catch (fehler) {
        melden(fehler.message, true);
      }
    };
    knoepfe.append(weg);
  }
  inhalt.append(knoepfe);

  $("#blatt").hidden = false;
}

async function kopieren(text, meldungstext) {
  try {
    await navigator.clipboard.writeText(text);
    melden(meldungstext);
  } catch {
    // Ohne sicheren Kontext verweigert der Browser die Zwischenablage.
    const hilfsfeld = document.createElement("textarea");
    hilfsfeld.value = text;
    document.body.append(hilfsfeld);
    hilfsfeld.select();
    melden("Bitte mit Strg+C kopieren – der Text ist markiert.", true);
    setTimeout(() => hilfsfeld.remove(), 15000);
  }
}

/** Der fertige Beitrag, so wie er ins jeweilige Netzwerk gehört.
 *
 * Die Unterschiede sind nicht Geschmackssache: Bei Instagram ist ein Verweis
 * im Text nicht anklickbar, dort steht er nur als Hinweis. Bei Facebook und
 * LinkedIn gehört er ans Ende. Bei Mastodon darf danach nichts mehr kommen.
 */
function fertigerText(f, quelle) {
  const text = f.feld ? f.feld.value : f.text;
  const teile = [text];
  const netz = f.netzwerk;

  // Steht die Adresse schon im Text, wird sie nicht noch einmal angehängt.
  // Claude soll sie nicht mitschreiben, aber wer von Hand nachbessert, tut
  // es womöglich doch - und zwei Links im selben Beitrag sehen nach Pfusch
  // aus. Am 2026-08-28 in einem echten Facebook-Beitrag passiert.
  const schonDrin = quelle && text.includes(quelle);

  if (quelle && !schonDrin && netz !== "instagram") {
    teile.push("", quelle);
  }
  if (f.schlagworte) {
    teile.push("", f.schlagworte.split(" ").map((w) => `#${w}`).join(" "));
  }
  if (quelle && netz === "instagram" && !schonDrin) {
    teile.push("", "Verweis im Profil.");
  }
  return teile.join("\n");
}

function emojiLeiste(feld) {
  const leiste = document.createElement("div");
  leiste.className = "emojis";
  EMOJIS.forEach((zeichen) => {
    const knopf = document.createElement("button");
    knopf.type = "button";
    knopf.textContent = zeichen;
    knopf.title = `${zeichen} einfügen`;
    knopf.onclick = () => {
      // An der Schreibmarke einfügen, nicht am Ende - sonst muss man es
      // hinterher doch wieder verschieben.
      const stelle = feld.selectionStart ?? feld.value.length;
      feld.value = feld.value.slice(0, stelle) + zeichen + feld.value.slice(feld.selectionEnd ?? stelle);
      feld.focus();
      feld.selectionStart = feld.selectionEnd = stelle + zeichen.length;
      feld.dispatchEvent(new Event("input"));
    };
    leiste.append(knopf);
  });
  return leiste;
}

function fassungsblock(beitragId, f, quelle) {
  const netz = stand.netzwerke[f.netzwerk] || {};
  const block = document.createElement("div");
  block.className = "fassung";

  const kopf = document.createElement("h3");
  const marke = document.createElement("span");
  marke.className = "kuerzel";
  marke.textContent = netz.kuerzel || f.netzwerk;
  marke.style.borderColor = netz.farbe || "var(--linie)";
  kopf.append(marke, document.createTextNode(netz.name || f.netzwerk));
  if (f.von_hand) {
    const merk = document.createElement("span");
    merk.className = "schlagworte";
    merk.textContent = "· von Hand bearbeitet";
    kopf.append(merk);
  }
  block.append(kopf);

  if (f.rueckfrage) {
    // Frage plus Antwortfeld. Ohne die Möglichkeit zu antworten bliebe nur,
    // den Text von Hand zu ergänzen - dann lernt niemand etwas, und beim
    // nächsten Produkt kommt dieselbe Frage wieder.
    const kasten = document.createElement("div");
    kasten.className = "frage";

    const frage = document.createElement("p");
    frage.className = "fragetext";
    frage.textContent = f.rueckfrage;
    kasten.append(frage);

    const feld = document.createElement("textarea");
    feld.className = "antwortfeld";
    feld.rows = 2;
    feld.placeholder = "Antwort … (Strg+Enter zum Absenden)";
    kasten.append(feld);

    /* Der Schalter, an dem die ganze Sammelei haengt. Nicht jede Antwort ist
       eine Regel: »Welche Hoehen hat diese Tuer?« gilt fuer dieses eine
       Produkt, »die Lieferzeit gehoert nicht in den Text« fuer alles. Wer
       beides gleich behandelt, fuettert Claude nach einem halben Jahr mit
       dreissig Sonderfaellen.

       Nicht vorbelegt, und das mit Absicht: Der Benutzer weiss es besser als
       jeder Automat, und die harmlosere Annahme ist die engere. Eine falsch
       verallgemeinerte Regel steht bei jedem kuenftigen Entwurf im Weg. */
    const merken = document.createElement("label");
    merken.className = "merkschalter";
    const haken = document.createElement("input");
    haken.type = "checkbox";
    merken.append(haken, document.createTextNode(
      " Gilt allgemein für dieses Projekt (sonst nur für dieses Produkt)"));
    kasten.append(merken);

    const knopf = document.createElement("button");
    knopf.type = "button";
    knopf.className = "knopf";
    knopf.textContent = "Antworten und nachbessern";
    const absenden = async () => {
      const antwort = feld.value.trim();
      if (!antwort) return melden("Ohne Antwort geht es nicht.", true);
      knopf.disabled = true;
      knopf.textContent = "Claude bessert nach …";
      try {
        const neu = await hole("/api/antwort",
          { fassung: f.id, antwort, allgemein: haken.checked });
        /* »gemerkt« fehlt, solange der Dienst noch der alte ist - statische
           Dateien wirken sofort, der Python-Teil erst nach einem Neustart.
           Dann wird eben nichts ueber das Merken gesagt. */
        const dazu = neu.gemerkt
          ? (neu.allgemein ? " Gemerkt: gilt ab jetzt für das ganze Projekt."
                           : " Gemerkt: gilt für dieses Produkt.")
          : "";
        melden(neu.rueckfrage
          ? "Nachgebessert – aber es ist noch eine Frage offen." + dazu
          : "Nachgebessert." + dazu, Boolean(neu.rueckfrage));
        blattOeffnen(beitragId);
        monatLaden();
      } catch (fehler) {
        melden(fehler.message, true);
        knopf.disabled = false;
        knopf.textContent = "Antworten und nachbessern";
      }
    };
    knopf.onclick = absenden;
    feld.onkeydown = (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) absenden();
    };
    kasten.append(knopf);
    block.append(kasten);
  }

  if (f.bild) {
    // Das Bild gehört sichtbar dazu: Man gibt keinen Beitrag frei, dessen
    // Bild man nicht gesehen hat. Zwei Bilder stehen nebeneinander, in der
    // Reihenfolge, in der sie herausgehen - das erste ist das, was in der
    // Vorschau der Netzwerke erscheint.
    const reihe = document.createElement("div");
    reihe.className = "bildreihe";
    [f.bild, f.bild2].filter(Boolean).forEach((quelle, i) => {
      const bild = document.createElement("img");
      bild.src = quelle;
      bild.alt = "";
      bild.className = "vorschau";
      bild.loading = "lazy";
      bild.title = i === 0 ? "Erstes Bild" : "Zweites Bild";
      reihe.append(bild);
    });
    block.append(reihe);

    /* Was auf dem Bild zu sehen ist – für Menschen, die es nicht sehen.
       Auf Mastodon ist das keine Kür, dort wird danach gefragt. Das Feld
       steht direkt unter dem Bild, weil man zum Beschreiben hinsehen muss.
       Nur fürs erste Bild bei Versand über die Schnittstelle; das zweite
       geht ohnehin nur von Hand raus und wird dann dort beschrieben. */
    f.bildtextFelder = [];
    [[f.bild, f.bild_text, "Erstes Bild"],
     [f.bild2, f.bild_text2, "Zweites Bild"]]
      .filter(([quelle]) => quelle)
      .forEach(([, wert, benennung], i) => {
        const zeile = document.createElement("label");
        zeile.className = "bildtext";
        const kopf = document.createElement("span");
        kopf.textContent = (f.bild2 ? `${benennung}: ` : "") + "Bildbeschreibung";
        const eingabe = document.createElement("input");
        eingabe.type = "text";
        eingabe.value = wert || "";
        eingabe.placeholder = "Was ist zu sehen?";
        zeile.append(kopf, eingabe);
        block.append(zeile);
        f.bildtextFelder[i] = eingabe;
      });

    /* Über die Schnittstelle geht nur das erste Bild raus. Das
       stillschweigend zu tun waere die schlechtere Loesung: Wer zwei Bilder
       ausgesucht hat, soll nicht erst am veroeffentlichten Beitrag merken,
       dass eines fehlt. */
    if (f.bild2 && f.versandart === "schnittstelle") {
      const nur_eines = document.createElement("p");
      nur_eines.className = "schlagworte";
      nur_eines.textContent =
        "Beim automatischen Senden geht nur das erste Bild raus." +
        " Für beide: auf Handbetrieb stellen.";
      block.append(nur_eines);
    }
  } else if (netz.bild_pflicht) {
    const fehlt = document.createElement("p");
    fehlt.className = "frage";
    fehlt.textContent = "Kein Bild – ohne Bild nimmt dieses Netzwerk nichts an.";
    block.append(fehlt);
  }

  const feld = document.createElement("textarea");
  feld.value = f.text;
  block.append(feld);

  f.feld = feld;
  block.append(emojiLeiste(feld));

  const zaehler = document.createElement("div");
  zaehler.className = "zaehler";
  const zaehlen = () => {
    const n = feld.value.length;
    zaehler.textContent = `${n} von ${netz.zeichen_max} Zeichen`;
    zaehler.classList.toggle("zuviel", n > (netz.zeichen_max || 1e9));
  };
  feld.oninput = zaehlen;
  zaehlen();
  block.append(zaehler);

  if (f.schlagworte) {
    const worte = document.createElement("p");
    worte.className = "schlagworte";
    worte.textContent = f.schlagworte.split(" ").map((w) => `#${w}`).join(" ");
    block.append(worte);
  }

  const knoepfe = document.createElement("div");
  knoepfe.className = "knoepfe";

  const sichern = document.createElement("button");
  sichern.className = "knopf leise";
  sichern.textContent = "Übernehmen";
  sichern.onclick = async () => {
    try {
      const nutzlast = { fassung: f.id, text: feld.value };
      // Nur mitschicken, was es auch gibt: Ohne Bild steht kein Feld da,
      // und ein leerer Wert würde eine vorhandene Beschreibung löschen.
      const felder = f.bildtextFelder || [];
      if (felder[0]) nutzlast.bild_text = felder[0].value;
      if (felder[1]) nutzlast.bild_text2 = felder[1].value;
      await hole("/api/bearbeiten", nutzlast);
      melden("Übernommen.");
      blattOeffnen(beitragId);
      monatLaden();
    } catch (fehler) {
      melden(fehler.message, true);
    }
  };

  // Der Handbetrieb: Text kopieren, bei Facebook oder Instagram einstellen,
  // danach abhaken. Kein Markdown, keine Auszeichnung - genau der Text, der
  // dort hineingehört.
  const alles = document.createElement("button");
  alles.className = "knopf";
  alles.textContent = "Alles kopieren";
  alles.title = "Text, Verweis und Schlagwörter – fertig zum Einfügen";
  alles.onclick = () => kopieren(fertigerText(f, quelle),
                                 "Beitrag in der Zwischenablage.");

  const nurText = document.createElement("button");
  nurText.className = "knopf leise";
  nurText.textContent = "Nur Text";
  nurText.onclick = () => kopieren(feld.value, "Text kopiert.");

  knoepfe.append(alles, sichern, nurText);

  /* »Bild speichern« stand hier bis zum 2026-08-31. Es lud über den Browser
     herunter, und wohin, entschied der Browser - meist in die Downloads,
     zwischen alles andere. Das Ablegen unter Dokumente kann dasselbe besser:
     ein Ordner je Woche, den man gezielt leeren kann.

     Zwei Knöpfe, die fast dasselbe tun, sind schlimmer als einer, der es
     ganz tut - der Benutzer hat prompt den falschen erwischt und hielt das
     Ablegen für kaputt. Deshalb ist der alte weg, nicht bloß umbenannt. */

  if (f.bild) {
    /* Der Weg, den der Benutzer eigentlich will: nicht in den Downloads
       suchen, sondern einen Ordner haben, den er gezielt leeren kann.
       Wohin ein Download geht, entscheidet der Browser; der Dienst läuft
       aber auf demselben Rechner und kann die Datei hinlegen. */
    const ablegen = document.createElement("button");
    ablegen.className = "knopf leise";
    ablegen.textContent = f.bild2 ? "Beide unter Dokumente ablegen"
                                  : "Unter Dokumente ablegen";
    ablegen.onclick = async () => {
      ablegen.disabled = true;
      try {
        const wo = await hole("/api/ablegen", { fassung: f.id });
        ordnerZeigen(block, wo);
        melden(`${wo.dateien.length} Bild(er) abgelegt.`);
      } catch (fehler) {
        melden(fehler.message, true);
      }
      ablegen.disabled = false;
    };
    knoepfe.append(ablegen);
  }

  // Eigenes Bild einsetzen, wenn das gewählte nicht passt - und ein zweites
  // dazunehmen, das die Quelle nicht hergibt.
  const waehlen = (nr, knopf) => {
    const waehler = document.createElement("input");
    waehler.type = "file";
    waehler.accept = "image/*";
    waehler.hidden = true;
    waehler.onchange = () => {
      const datei = waehler.files[0];
      if (!datei) return;
      const leser = new FileReader();
      leser.onload = async () => {
        try {
          await hole("/api/bild",
                     { fassung: f.id, daten: leser.result, nummer: nr });
          melden(nr === 1 ? "Bild gesetzt." : "Zweites Bild gesetzt.");
          blattOeffnen(beitragId);
        } catch (fehler) {
          melden(fehler.message, true);
        }
      };
      leser.readAsDataURL(datei);
    };
    knopf.onclick = () => waehler.click();
    knoepfe.append(knopf, waehler);
  };

  const tauschen = document.createElement("button");
  tauschen.className = "knopf leise";
  tauschen.textContent = f.bild ? "Bild ersetzen" : "Bild wählen";
  waehlen(1, tauschen);

  // Das zweite erst anbieten, wenn es ein erstes gibt: Ein Beitrag mit
  // Bild 2 und ohne Bild 1 waere keine Reihenfolge mehr.
  if (f.bild) {
    const zweites = document.createElement("button");
    zweites.className = "knopf leise";
    zweites.textContent = f.bild2 ? "Zweites Bild ersetzen" : "Zweites Bild";
    waehlen(2, zweites);

    if (f.bild2) {
      const weg = document.createElement("button");
      weg.className = "knopf leise";
      weg.textContent = "Zweites Bild weg";
      weg.onclick = async () => {
        try {
          await hole("/api/bild/weg", { fassung: f.id, nummer: 2 });
          melden("Zweites Bild entfernt.");
          blattOeffnen(beitragId);
        } catch (fehler) {
          melden(fehler.message, true);
        }
      };
      knoepfe.append(weg);
    }
  }

  if (f.zustand !== "gesendet" && f.zustand !== "abgeholt") {
    const abhaken = document.createElement("button");
    abhaken.className = "knopf leise";
    abhaken.textContent = "Von Hand veröffentlicht";
    abhaken.onclick = async () => {
      try {
        await hole("/api/abgehakt", { fassung: f.id });
        melden("Als veröffentlicht vermerkt.");
        blattOeffnen(beitragId);
        monatLaden();
      } catch (fehler) {
        melden(fehler.message, true);
      }
    };
    knoepfe.append(abhaken);
  } else {
    const fertig = document.createElement("span");
    fertig.className = "schlagworte";
    fertig.textContent = f.zustand === "abgeholt" ? "✋ von Hand veröffentlicht" : "↑ gesendet";
    knoepfe.append(fertig);
  }

  block.append(knoepfe);
  return block;
}

anfangen().catch((fehler) => melden(`Start fehlgeschlagen: ${fehler.message}`, true));
