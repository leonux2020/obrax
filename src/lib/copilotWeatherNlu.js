// The weather brain of the Copilot, PURE (no imports, no network, no clock): it understands a weather question as SLOTS and says the answer in 1-2 spoken sentences.
//
//   parseWeatherQuery(question, { history, lang })  -> { isWeather, facet, polarity?, targetTemp?, day?, windowDays, wantsTemps, lang }
//   composeWeatherAnswer(parsed, { projectName, days, alerts, lang, requestedWindow, today }) -> the spoken answer ('' when there is nothing to say)
//   formatForecastForGrounding({ projectName, place, days, windowDays }) -> ONE compact block of REAL data for Gemini (only when a question needs judgement)
//
// facet: 'complex' (ABSTENTION: advice / judgement of the work or another domain such as money -> the local engine must NOT answer with a template), 'target_temp' ("qué día habrá 32 grados"),
// 'extreme' (hottest / coldest day), 'specific_day' (today, tomorrow, sunday...), 'rain_check' ("qué día llueve"), 'summary' (everything else).
// `days` are Open-Meteo days `{ date: 'YYYY-MM-DD', tMin, tMax, rainMm, rainProb, windMax, sky }`, today first; `alerts` is the already spoken warning sentence (or '').

const LANGS = ['es', 'it', 'en'];
const fold = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9°\s]/g, ' ').replace(/\s+/g, ' ').trim();
const num = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : null);
const round = Math.round;

/** The words of a weather question, per language, on folded text (the intent table of copilot.js uses them: ONE place). */
export const WEATHER_WORDS = {
  es: /\b(?:clima|pronosticos?|meteorologi\w*|temperaturas?|grados|calor|caluros\w+|frio|(?:maxima|minima)s? mas (?:alta|baja)|(?:maxima|minima)s? (?:de hoy|de manana|del dia|prevista|esperada)|(?:maxima|minima) y (?:la )?(?:maxima|minima)|previsiones? del (?:tiempo|clima)|(?:como|que) (?:(?:va a|iba a) (?:ser|estar|hacer) |(?:sera|seria|estara|estaria|viene|vendra|vendria|esta|estaba|va|hara|haria|hay|habra|habria|tendremos|tendra|tendria) )(?:el |la |un )?(?:clima|tiempo\b(?! de\b))|que (?:tiempo|clima) (?:hara|haria|hace|habra|habria|tendremos|tendra|tendria|viene|vendra|se espera|espera\w*))\b/,
  it: /\b(?:meteo|previsioni|previsione|temperatur[ae]|gradi|caldo|freddo|(?:massima|minima) piu (?:alta|bassa)|che tempo (?:fara|fa|farebbe|ci sara|ci sarebbe|avremo|avra|avrebbe)|come (?:sara|sarebbe|sta|stara|va|viene|e) (?:il |lo )?tempo\b(?! di\b))\b/,
  en: /\b(?:weather|forecast|temperatures|(?:the|current|outside|today) temperature|degrees|how (?:hot|cold)|hottest|warmest|coldest|coolest)\b/,
};
// rain, wind and frost are weather only when ASKED about ("qué día llueve", "hay viento mañana"), never in an order to write ("deja constancia de la lluvia de hoy")
const PHENOMENON = {
  es: /\b(?:lluvias?|llueve|llover|llovera|lloviendo|vientos?|heladas?)\b/,
  it: /\b(?:piove|pioggia|piogge|vento|gelo|gelata)\b/,
  en: /\b(?:rain|rains|raining|rainy|wind|windy|frost|freezing)\b/,
};
const ASKING = {
  es: /\b(?:que dia|cual dia|por que|cuando|habra|hay|hara|va a|vendra|llueve|llovera|hace)\b/,
  it: /\b(?:che giorno|quale giorno|perche|quando|ci sara|c e|fara|piove|ci sono)\b/,
  en: /\b(?:which day|what day|why|when|will|is there|are there|any|how)\b/,
};
// judgement / advice about the WORK, or another domain (money, clients): the local template must not hijack it
const ADVICE = {
  es: /\b(?:conviene|conveniente|recomiendas?|recomendable|aconsejas?|debo|deberia|mejor dia|que dia (?:es )?mejor|por que|porque|vale la pena)\b/,
  it: /\b(?:consigli\w*|conviene|devo|dovrei|meglio|migliore|perche)\b/,
  en: /\b(?:should i|best (?:day|time)|better (?:day|time)|recommend\w*|advis\w*|why|worth)\b/,
};
const CAN = /\b(?:puedo|se puede|posso|si puo|can i)\b/; // "puedo hormigonar el domingo": a question of judgement only together with a job of the work
const FINANCE = {
  es: /\b(?:cobr\w*|pag(?:o|os|ar|ado|ados|ue\w*)|deud\w*|deben|me debe|gast\w*|client\w*|presupuest\w*|factur\w*|anticip\w*|dinero|plata)\b/,
  it: /\b(?:incass\w*|pagament\w*|debit\w*|devono|spes[aeo]|client\w*|budget|fattur\w*|anticip\w*|soldi)\b/,
  en: /\b(?:collect\w*|payments?|pay|debts?|owe\w*|expens\w*|spend\w*|spent|clients?|customers?|budget|invoice\w*|advance|money)\b/,
};
const WORK = /\b(?:hormigon\w*|pintar|pintura|colar|echar|vaciar|techar|enlucir|estucar|aplicar|trabajar|dipingere|gettare|lavorare|colare|pour\w*|paint\w*|cast|work)\b/;
const DAYQ = /\b(?:que dia|cual dia|cuando|en que fecha|que fecha|che giorno|quale giorno|quando|in che data|che data|which day|what day|when|what date)\b/;
const SPAN = /\b(\d{1,3}|un|una|dos|tres|one|two|three|due|tre)\s*(dias?|days?|giorni|semanas?|weeks?|settimane)\b/;
const NUMBER_WORDS = { un: 1, una: 1, one: 1, dos: 2, two: 2, due: 2, tres: 3, three: 3, tre: 3 };
const TEMP_WORDS = /\b(?:temperaturas?|temperatur[ae]|temperatures?|grados|gradi|degrees|maxim[ao]s?|minim[ao]s?|massim[ao]|calor|frio|caldo|freddo|how (?:hot|cold))\b/;
const HOT = /\b(?:mas calor|caluros\w+|mas calido|maxima mas alta|temperatura mas alta|piu caldo|massima piu alta|hottest|warmest|hotter|highest temperature|most hot)\b/;
const COLD = /\b(?:mas frio|mas helad\w+|minima mas baja|temperatura mas baja|piu freddo|minima piu bassa|coldest|coolest|colder|lowest temperature|most cold)\b/;
const RAIN = /\b(?:lluvias?|llueve|llover|llovera|lloviendo|piove|pioggia|piogge|rain|rains|raining|rainy)\b/;
const REL = [[/\bpasado manana\b|\bdopodomani\b|\bday after tomorrow\b/, 2], [/(?<!(?:esta|la|por la|de la) )\bmanana\b|\bdomani\b|\btomorrow\b/, 1], [/\bhoy\b|\boggi\b|\btoday\b/, 0]];
const WEEKDAYS = [['domingo', 'domenica', 'sunday'], ['lunes', 'lunedi', 'monday'], ['martes', 'martedi', 'tuesday'], ['miercoles', 'mercoledi', 'wednesday'], ['jueves', 'giovedi', 'thursday'], ['viernes', 'venerdi', 'friday'], ['sabado', 'sabato', 'saturday']];
// "cómo estará el domingo" says weather by itself; "y el domingo?" only after a weather turn
const DAY_ANY = '(?:pasado manana|manana|hoy|domani|dopodomani|oggi|today|tomorrow|domingo|lunes|martes|miercoles|jueves|viernes|sabado|domenica|lunedi|martedi|mercoledi|giovedi|venerdi|sabato|sunday|monday|tuesday|wednesday|thursday|friday|saturday)';
const alone = (head, art, tail = '') => new RegExp(`^${head} (?:${art})?${DAY_ANY}${tail}(?: \\w+){0,3}$`);
const ALONE = {
  es: alone('(?:y )?como (?:estara|sera|hara|va a estar|va a ser|queda|viene)', 'el |la '),
  it: alone('(?:e )?(?:come (?:sara|stara|e)|com e)', 'il |lo '),
  en: alone('(?:and )?how(?: will| is| s)?(?: it)?(?: be)?', 'on |the ', '(?: be)?'),
};
const FOLLOW = { es: new RegExp(`^y (?:para )?(?:el |la )?${DAY_ANY}$`), it: new RegExp(`^e (?:per )?(?:il |lo )?${DAY_ANY}$`), en: new RegExp(`^(?:and|what about) (?:on |the )?${DAY_ANY}$`) };

const forAudience = /\b(?:para|for|per|pour)\s+(?:el |la |il |the )?(?:client\w*|customers?)\b/g; // "pronóstico para el cliente" is who it is for, not money
const weatherLangs = (text) => LANGS.filter((l) => WEATHER_WORDS[l].test(text) || (PHENOMENON[l].test(text) && ASKING[l].test(text)));
const isWeatherText = (text) => weatherLangs(text).length > 0;
const spanOf = (text) => {
  const m = SPAN.exec(text);
  if (!m) return 0;
  const n = (NUMBER_WORDS[m[1]] ?? Number(m[1])) * (/^(?:sem|week|sett)/.test(m[2]) ? 7 : 1);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 16) : 0;
};
const dayOfQuestion = (text) => {
  for (const [rx, n] of REL) if (rx.test(text)) return { kind: 'offset', n };
  const wd = WEEKDAYS.findIndex((names) => names.some((w) => new RegExp(`\\b${w}\\b`).test(text)));
  return wd >= 0 ? { kind: 'weekday', n: wd } : null;
};
const targetOf = (text) => {
  if (!DAYQ.test(text)) return null;
  const deg = /\b(\d{1,2})\s*(?:°|grados?|gradi|degrees?)/.exec(text);
  const verb = /\b(?:hara|habra|llega|llegara|alcanza|alcanzara|sera|saranno|sara|will|reach|hit|be)\s+(?:a |de |to )?(\d{2})\b(?!\s*(?:dias?|days?|giorni|semanas?|weeks?|settimane))/.exec(text);
  const n = Number((deg ?? verb)?.[1]);
  return Number.isFinite(n) && n <= 55 ? n : null;
};
/** History of the chat -> the window the conversation was talking about (the last weather turn of the user that named one), or 0. */
const inheritedWindow = (history) => {
  const turns = (Array.isArray(history) ? history : []).filter((m) => m && typeof m === 'object' && m.role === 'user' && typeof m.text === 'string').slice(-6).reverse();
  for (const m of turns) {
    const text = fold(m.text.slice(0, 600));
    if (isWeatherText(text) && spanOf(text)) return spanOf(text);
  }
  return 0;
};
const weatherTurn = (history) => (Array.isArray(history) ? history : []).slice(-4).some((m) => m && typeof m.text === 'string' && m.role === 'user' && isWeatherText(fold(m.text.slice(0, 600))));

/** A question -> its slots. `facet` is null when it is not a weather question; the language is the one of the words that matched (`lang` only breaks a tie). */
export function parseWeatherQuery(question, { history, lang = 'es' } = {}) {
  const text = fold(question);
  const target = targetOf(text);
  const advice = LANGS.some((l) => ADVICE[l].test(text)) || (CAN.test(text) && WORK.test(text));
  const judged = advice && WORK.test(text) && (/\b(?:dia|day|giorno|semana|week|settimana)\b/.test(text) || dayOfQuestion(text) !== null || LANGS.some((l) => PHENOMENON[l].test(text)));
  const implicit = LANGS.filter((l) => ALONE[l].test(text) || (FOLLOW[l].test(text) && weatherTurn(history)));
  const matched = weatherLangs(text);
  const isWeather = matched.length > 0 || target !== null || judged || implicit.length > 0;
  const own = spanOf(text);
  const langs = matched.length ? matched : implicit;
  const language = langs.length === 1 ? langs[0] : LANGS.includes(lang) ? lang : 'es';
  const out = { isWeather, facet: null, day: null, windowDays: own || (isWeather ? inheritedWindow(history) : 0) || 7, wantsTemps: false, lang: language, langs };
  if (!isWeather) return out;
  const day = own ? null : dayOfQuestion(text);
  const hot = HOT.test(text);
  const cold = COLD.test(text);
  out.wantsTemps = TEMP_WORDS.test(text) || own > 0;
  if (advice || LANGS.some((l) => FINANCE[l].test(text.replace(forAudience, ' ')))) out.facet = 'complex';
  else if (target !== null) Object.assign(out, { facet: 'target_temp', targetTemp: target, wantsTemps: true });
  else if (hot || cold) Object.assign(out, { facet: 'extreme', polarity: hot ? 'max' : 'min', wantsTemps: true });
  else if (day) Object.assign(out, { facet: 'specific_day', day });
  else if (RAIN.test(text) && !out.wantsTemps) out.facet = 'rain_check';
  else out.facet = 'summary';
  return out;
}

// ---- composition ---------------------------------------------------------------------------------------------------------------------------------
const DAYS = { es: ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'], it: ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'], en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] };
const TEXT = {
  es: {
    head: (n) => `En ${n}, `, now: 'hoy', next: 'mañana', on: (w, d) => `el ${w} ${d}`, join: ' y ', more: 'días más', unit: 'grados', lh: (a, b) => `mínima de ${a} y máxima de ${b}`,
    today: (a, b) => `hoy mínima de ${a} y máxima de ${b} grados`, range: (n, a, b) => `en los próximos ${n} días, entre ${a} y ${b} grados`,
    hit: (t, l) => `habrá ${t} grados ${l}`, miss: (t, n, l, lh) => `ningún día de los próximos ${n} días llega a ${t} grados; el más cercano es ${l}, con ${lh}`,
    max: (l, v) => `el día más caluroso será ${l}, con máxima de ${v} grados`, min: (l, v) => `el día más frío será ${l}, con mínima de ${v} grados`,
    rain: (l) => `se espera lluvia ${l}`, dry: (n) => `no se espera lluvia en los próximos ${n} días`, with: ', con ', extras: ['lluvia', 'viento fuerte'], none: 'No tengo el pronóstico de ese día.', partial: (n) => `Solo pude ver los próximos ${n} días.`,
  },
  it: {
    head: (n) => `A ${n}, `, now: 'oggi', next: 'domani', on: (w, d) => `${w} ${d}`, join: ' e ', more: 'giorni in più', unit: 'gradi', lh: (a, b) => `minima di ${a} e massima di ${b}`,
    today: (a, b) => `oggi minima di ${a} e massima di ${b} gradi`, range: (n, a, b) => `nei prossimi ${n} giorni, tra ${a} e ${b} gradi`,
    hit: (t, l) => `ci saranno ${t} gradi ${l}`, miss: (t, n, l, lh) => `nessun giorno dei prossimi ${n} giorni arriva a ${t} gradi; il più vicino è ${l}, con ${lh}`,
    max: (l, v) => `il giorno più caldo sarà ${l}, con massima di ${v} gradi`, min: (l, v) => `il giorno più freddo sarà ${l}, con minima di ${v} gradi`,
    rain: (l) => `è prevista pioggia ${l}`, dry: (n) => `non è prevista pioggia nei prossimi ${n} giorni`, with: ', con ', extras: ['pioggia', 'vento forte'], none: 'Non ho le previsioni di quel giorno.', partial: (n) => `Ho potuto vedere solo i prossimi ${n} giorni.`,
  },
  en: {
    head: (n) => `At ${n}, `, now: 'today', next: 'tomorrow', on: (w, d) => `on ${w} ${d}`, join: ' and ', more: 'more days', unit: 'degrees', lh: (a, b) => `a low of ${a} and a high of ${b}`,
    today: (a, b) => `today the low is ${a} and the high ${b} degrees`, range: (n, a, b) => `over the next ${n} days, between ${a} and ${b} degrees`,
    hit: (t, l) => `it reaches ${t} degrees ${l}`, miss: (t, n, l, lh) => `no day in the next ${n} days reaches ${t} degrees; the closest is ${l}, with ${lh}`,
    max: (l, v) => `the hottest day will be ${l}, with a high of ${v} degrees`, min: (l, v) => `the coldest day will be ${l}, with a low of ${v} degrees`,
    rain: (l) => `rain is expected ${l}`, dry: (n) => `no rain is expected in the next ${n} days`, with: ', with ', extras: ['rain', 'strong wind'], none: "I don't have the forecast for that day.", partial: (n) => `I could only see the next ${n} days.`,
  },
};
const list = (xs, and) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')}${and}${xs[xs.length - 1]}`);
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const pad = (n) => String(n).padStart(2, '0');
const parts = (iso) => String(iso).split('-').map(Number);
const dayIndex = (iso) => { const [y, m, d] = parts(iso); return new Date(y, m - 1, d).getDay(); };
const shift = (iso, n) => { const [y, m, d] = parts(iso); const t = new Date(y, m - 1, d + n); return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`; };
const rainy = (d) => d.sky === 'rain' || d.sky === 'storm' || (num(d.rainMm) ?? 0) >= 2 || (num(d.rainProb) ?? 0) >= 50;
const usable = (days) => (Array.isArray(days) ? days : []).filter((d) => d && typeof d.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.date) && num(d.tMin) !== null && num(d.tMax) !== null);

/** The spoken answer for the slots of a question and the days of the forecast; '' when there is nothing believable to say. */
export function composeWeatherAnswer(parsed, { projectName = '', days, alerts = '', lang, requestedWindow, today } = {}) {
  const p = parsed && typeof parsed === 'object' ? parsed : {};
  const l = LANGS.includes(lang) ? lang : LANGS.includes(p.lang) ? p.lang : 'es';
  const t = TEXT[l];
  const all = usable(days);
  const first = today ?? all[0]?.date;
  const asked = Math.max(1, Math.min(16, Number(requestedWindow) || p.windowDays || 7));
  const win = all.slice(0, asked);
  const name = String(projectName ?? '').trim();
  const label = (iso) => (iso === first ? t.now : iso === shift(first, 1) ? t.next : t.on(DAYS[l][dayIndex(iso)], parts(iso)[2]));
  const lh = (d) => t.lh(round(d.tMin), round(d.tMax));
  const say = (s) => (name ? `${t.head(name)}${s}.` : `${cap(s)}.`);
  const partial = win.length < asked ? ` ${t.partial(win.length)}` : '';
  const summary = () => {
    const f = win[0];
    const bits = [];
    if (f && f.date === first) bits.push(t.today(round(f.tMin), round(f.tMax)));
    if (win.length > 1) bits.push(t.range(win.length, round(Math.min(...win.map((d) => d.tMin))), round(Math.max(...win.map((d) => d.tMax)))));
    const figures = bits.join('; ');
    if (!figures) return ''; // nothing believable to add to a warning: the caller keeps its own honest sentence
    return alerts ? [alerts, p.wantsTemps ? `${cap(figures)}.` : ''].filter(Boolean).join(' ') : say(figures);
  };
  if (!win.length) return '';
  switch (p.facet) {
    case 'target_temp': {
      const T = Number(p.targetTemp);
      const exact = win.filter((d) => round(d.tMax) === T || round(d.tMin) === T);
      const hits = (exact.length ? exact : win.filter((d) => d.tMin <= T && T <= d.tMax)).slice(0, 3);
      if (hits.length) return say(t.hit(T, list(hits.map((d) => `${label(d.date)} (${lh(d)})`), t.join))) + partial;
      const gap = (d) => (T > d.tMax ? T - d.tMax : d.tMin - T);
      const near = win.reduce((best, d) => (gap(d) < gap(best) ? d : best), win[0]);
      return say(t.miss(T, win.length, label(near.date), lh(near))) + partial;
    }
    case 'extreme': {
      const best = win.reduce((b, d) => (p.polarity === 'min' ? (d.tMin < b.tMin ? d : b) : d.tMax > b.tMax ? d : b), win[0]);
      return say(p.polarity === 'min' ? t.min(label(best.date), round(best.tMin)) : t.max(label(best.date), round(best.tMax))) + partial;
    }
    case 'specific_day': {
      const d = p.day?.kind === 'weekday' ? win.find((x) => dayIndex(x.date) === p.day.n) : first ? win.find((x) => x.date === shift(first, p.day?.n ?? 0)) : null;
      if (!d) return t.none;
      const extra = [rainy(d) ? t.extras[0] : '', (num(d.windMax) ?? 0) >= 45 ? t.extras[1] : ''].filter(Boolean);
      return say(`${label(d.date)}: ${lh(d)} ${t.unit}${extra.length ? `${t.with}${list(extra, t.join)}` : ''}`);
    }
    case 'rain_check': {
      const wet = win.filter(rainy).map((d) => label(d.date));
      const shown = wet.slice(0, 4).concat(wet.length > 4 ? [`${wet.length - 4} ${t.more}`] : []);
      return say(wet.length ? t.rain(list(shown, t.join)) : t.dry(win.length)) + partial;
    }
    default:
      return summary();
  }
}

/** ONE compact block of the real forecast (<= 16 days: date, min/max, rain / wind when relevant) for Gemini, only when the question needs judgement; '' without days. */
export function formatForecastForGrounding({ projectName = '', place = '', days, windowDays } = {}) {
  const win = usable(days).slice(0, Math.max(1, Math.min(16, Number(windowDays) || 16)));
  if (!win.length) return '';
  const clean = (v) => String(v ?? '').replace(/[<>\n]/g, ' ').trim().slice(0, 60);
  const line = (d) => `${DAYS.es[dayIndex(d.date)].slice(0, 3)} ${d.date.slice(5)} ${round(d.tMin)}/${round(d.tMax)}${rainy(d) ? ` lluvia${num(d.rainMm) ? ` ${round(d.rainMm)}mm` : ''}` : ''}${(num(d.windMax) ?? 0) >= 45 ? ` viento ${round(d.windMax)}km/h` : ''}`;
  const where = [clean(projectName), clean(place)].filter(Boolean).join(', ');
  return `<CUBRAX_WEATHER>Pronóstico real (Open-Meteo)${where ? ` de ${where}` : ''}, ${win.length} días, °C mín/máx: ${win.map(line).join('; ')}. Usa SOLO estos datos del clima para responder con criterio de obra.</CUBRAX_WEATHER>`;
}
