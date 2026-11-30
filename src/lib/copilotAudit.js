// The auditor of BLIND SPOTS of a job: pure, deterministic and 100 % offline (no UI, no network, no AI). It only COMBINES engines that already exist:
// spending is ledger.expensesTotal / fx.baseOf, the budget burn is projectHealth.computeProjectHealth, the forecast is weatherService.readCardWeather (the CACHE:
// it never fetches) + weather.analyzeWeatherAlerts, prices are priceMemory. `detectProjectBlindSpots` returns verifiable findings, danger first;
// `formatBlindSpotQuestion` says ONE of them as one observation + one practical question (es / it / en), ready to be spoken.
//
// Six rules (kind, severity):
//   unfunded_spend    danger  real spending and not one client payment (the contractor is financing the job)
//   budget_overheat   danger >= 100 % of the budget, warn >= 85 %
//   weather_risk      danger / warn of the forecast in the next 7 days (cache)
//   overdue_reminder  warn    open reminders past their day
//   stale_logbook     warn    activity and no logbook note for more than 7 days, or spending with an empty logbook
//   price_spike       warn    a recent unit price far above the job's own earlier prices (or a spike handed in as `priceAlerts`)

import { baseOf } from './fx.js';
import { dayOf, expensesTotal } from './ledger.js';
import { buildPriceMemory, detectPriceDrift } from './priceMemory.js';
import { computeProjectHealth, rankProjectsByUrgency } from './projectHealth.js';
import { isClosed } from './projects.js';
import { analyzeWeatherAlerts, weatherPlace } from './weather.js';
import { readCardWeather } from './weatherService.js';
import { projectTotal } from './projectTotals.js';
import { getRegion } from './regions.js';

// ---- money and budget (the ONE home of both; copilot.js imports them and re-exports `formatMoney`: the dependency goes copilot.js -> copilotAudit.js, never back) ----
/** An amount in the money of the project's market (its currency, locale and decimals); a plain number when the market is unknown. Never throws. */
export function formatMoney(project, amount) {
  const n = Number(amount);
  const value = Number.isFinite(n) ? n : 0;
  const region = getRegion(project?.draft?.regionCode);
  if (!region) return String(Math.round(value * 100) / 100);
  try {
    return new Intl.NumberFormat(region.locale, { style: 'currency', currency: region.currency, minimumFractionDigits: region.digits, maximumFractionDigits: region.digits }).format(value);
  } catch {
    return String(Math.round(value * 100) / 100);
  }
}

/** The budget to compare with: the one given when it is a number > 0, else the project's own quote total, else null. */
export function budgetOf(project, budget, now) {
  if (typeof budget === 'number' && Number.isFinite(budget) && budget > 0) return budget;
  try {
    const total = projectTotal(project, now);
    return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : null;
  } catch {
    return null;
  }
}

export const AUDIT = Object.freeze({ budgetWarnPct: 85, budgetDangerPct: 100, staleDays: 7, weatherDays: 7, priceSpikePct: 20, priceRecentDays: 30, priorPrices: 2 });

const KIND_ORDER = ['unfunded_spend', 'budget_overheat', 'weather_risk', 'overdue_reminder', 'stale_logbook', 'price_spike'];
const DAY_MS = 24 * 60 * 60 * 1000;
const isObject = (x) => x !== null && typeof x === 'object';
const arr = (v) => (Array.isArray(v) ? v : []);
/** Typed text -> one short line without control characters, tags or braces (it is spoken and it travels inside a prompt). */
const tidy = (v, max = 60) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>{}*]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');
const nameOf = (p) => tidy(p?.draft?.project?.name);

// ---- days (shared with the Copilot) -------------------------------------------------------------------------------------------------------
/** UTC midnight of a 'YYYY-MM-DD' that is a real calendar day, else null. */
export const dayStamp = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof v === 'string' ? v : '');
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(t).getUTCMonth() === Number(m[2]) - 1 ? t : null;
};
/** Days from `from` to `to` (both 'YYYY-MM-DD'); null when either is not a day. */
export const daysBetween = (from, to) => {
  const a = dayStamp(from);
  const b = dayStamp(to);
  return a === null || b === null ? null : Math.round((b - a) / DAY_MS);
};

const DAY_WORDS = {
  es: { today: 'hoy', tomorrow: 'mañana', yesterday: 'ayer', locale: 'es', day: (x) => `el ${x}`, date: (x) => `el ${x}` },
  it: { today: 'oggi', tomorrow: 'domani', yesterday: 'ieri', locale: 'it', day: (x) => x, date: (x) => `il ${x}` },
  en: { today: 'today', tomorrow: 'tomorrow', yesterday: 'yesterday', locale: 'en', day: (x) => `on ${x}`, date: (x) => `on ${x}` },
};
/** A day the way it is said: hoy / mañana / ayer, the weekday within 6 days ("el sábado"), else the date ("el 22 de octubre"); '' for anything that is not a day. */
export function dayWord(date, today, lang) {
  const diff = daysBetween(today, date);
  const w = DAY_WORDS[lang] ?? DAY_WORDS.es;
  if (diff === null) return '';
  if (diff === 0) return w.today;
  if (diff === 1) return w.tomorrow;
  if (diff === -1) return w.yesterday;
  try {
    const when = new Date(dayStamp(date));
    return Math.abs(diff) <= 6
      ? w.day(new Intl.DateTimeFormat(w.locale, { weekday: 'long', timeZone: 'UTC' }).format(when))
      : w.date(new Intl.DateTimeFormat(w.locale, { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(when));
  } catch {
    return date;
  }
}

/** The risks of analyzeWeatherAlerts, named for the ear. */
export const RISK_WORDS = Object.freeze({
  es: { heat: 'calor extremo', storm: 'tormenta eléctrica', snow: 'nieve', frost: 'heladas', wind: 'viento fuerte', rain: 'lluvia' },
  it: { heat: 'caldo estremo', storm: 'temporale', snow: 'neve', frost: 'gelo', wind: 'vento forte', rain: 'pioggia' },
  en: { heat: 'extreme heat', storm: 'thunderstorms', snow: 'snow', frost: 'frost', wind: 'strong wind', rain: 'rain' },
});

// ---- the forecast, from what is already on the device -------------------------------------------------------------------------------------
/**
 * The worst and nearest alert of the NEXT 7 DAYS of a job: from `weatherByProject[id]`, else the `weather` handed in, else the FRESH cache (readCardWeather). Never fetches.
 * @returns {{ hasReading: boolean, risk: { kind, severity, date, diff } | null }}
 */
export function weatherRiskOf(project, { weather, weatherByProject, weatherStorage, now } = {}) {
  const when = Number.isFinite(now) ? now : Date.now();
  try {
    const own = isObject(weatherByProject) ? weatherByProject[project?.id] : null;
    const reading = isObject(own) ? own : isObject(weather) ? weather : readCardWeather(weatherPlace(project, project?.draft?.regionCode), { storage: weatherStorage ?? undefined, now: when });
    if (!isObject(reading)) return { hasReading: false, risk: null };
    const today = dayOf(when);
    for (const a of analyzeWeatherAlerts(reading).alerts) {
      const diff = a.date ? daysBetween(today, a.date) : a.dayOffset;
      if (diff !== null && diff >= 0 && diff <= AUDIT.weatherDays) return { hasReading: true, risk: { kind: a.kind, severity: a.severity, date: a.date, diff } };
    }
    return { hasReading: true, risk: null };
  } catch {
    return { hasReading: false, risk: null }; // no readable forecast: nothing to say
  }
}

// ---- the rules ------------------------------------------------------------------------------------------------------------------------------
/** Open reminders past their day, the oldest first: [{ text, due }]. */
const overdueOf = (reminders, today) =>
  arr(reminders)
    .filter((r) => isObject(r) && r.done !== true && tidy(r.text) && dayStamp(r.dueDate) !== null && r.dueDate < today)
    .map((r) => ({ text: tidy(r.text, 80).replace(/[\s.;:,]+$/, ''), due: r.dueDate }))
    .sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));

/** The biggest price spike of a job: handed in (`priceAlerts`: { projectId?, material|name|label, diffPct }) or learned from its own recent prices; null when there is not enough data. */
function priceSpikeOf(project, priceAlerts, isSingle, when) {
  const given = arr(priceAlerts)
    .filter((a) => isObject(a) && (a.projectId === project.id || (isSingle && !a.projectId)) && (a.status === undefined || a.status === 'up'))
    .map((a) => ({ material: tidy(a.material ?? a.name ?? a.label), diffPct: Number(a.diffPct) }))
    .filter((a) => a.material && Number.isFinite(a.diffPct) && a.diffPct > 0)
    .sort((a, b) => b.diffPct - a.diffPct)[0];
  if (given) return given;
  let best = null;
  for (const e of buildPriceMemory([project]).values()) {
    const age = e.lastDate ? daysBetween(e.lastDate, dayOf(when)) : null;
    if (e.count < AUDIT.priorPrices + 1 || age === null || age < 0 || age > AUDIT.priceRecentDays) continue;
    const priorAvg = Math.round((e.avgPrice * 100 * e.count - e.lastPrice * 100) / (e.count - 1)) / 100; // the average of the EARLIER prices
    const drift = detectPriceDrift(e.label, e.lastPrice, { [e.key]: { avgPrice: priorAvg, count: e.count - 1 } }, { thresholdPct: AUDIT.priceSpikePct });
    if (drift.status === 'up' && (!best || drift.diffPct > best.diffPct)) best = { material: tidy(e.label), diffPct: drift.diffPct };
  }
  return best;
}

/**
 * The blind spots of the OPEN jobs, most urgent first (danger before warn; inside a level the most urgent job, then the order of the rules above). Closed jobs are never audited.
 * @param opts  { project (audit only this job) | projects (the portfolio), reminders, weather (reading of `project`), weatherByProject (by id), priceAlerts,
 *               now, budget (the quote total of `project`; else each job's own quote), weatherStorage }
 * @returns {{ id, projectId, projectName, kind, severity: 'danger'|'warn', evidence }[]}  `projectId: null` = a general reminder (portfolio only). Pure; never throws, never fetches.
 */
export function detectProjectBlindSpots(opts) {
  try {
    const o = isObject(opts) ? opts : {};
    const when = Number.isFinite(o.now) ? o.now : Date.now();
    const today = dayOf(when);
    const single = isObject(o.project) ? o.project : null;
    const list = (single ? [single] : arr(o.projects)).filter(isObject);
    const ranked = rankProjectsByUrgency(list, { now: when, budgets: (p) => budgetOf(p, p === single ? o.budget : null, when) });
    const out = [];
    const add = (rank, projectId, projectName, kind, severity, evidence) => out.push({ rank, f: { id: `${kind}:${projectId}`, projectId, projectName, kind, severity, evidence } });

    ranked.forEach(({ project: p, health }, rank) => {
      const id = typeof p.id === 'string' ? p.id : null;
      const name = nameOf(p);
      const regionCode = p.draft?.regionCode;
      const spent = expensesTotal(arr(p.expenses).filter(isObject));
      const payments = arr(p.payments).filter((x) => isObject(x) && baseOf(x) > 0);
      if (spent > 0 && !payments.length) add(rank, id, name, 'unfunded_spend', 'danger', { spent, regionCode });
      const pct = health.burn.spentPct;
      if (typeof pct === 'number' && pct >= AUDIT.budgetWarnPct) add(rank, id, name, 'budget_overheat', pct >= AUDIT.budgetDangerPct ? 'danger' : 'warn', { pct: Math.floor(pct), spent: health.burn.spent, regionCode });
      const { risk } = weatherRiskOf(p, { weather: p === single ? o.weather : undefined, weatherByProject: o.weatherByProject, weatherStorage: o.weatherStorage, now: when });
      if (risk) add(rank, id, name, 'weather_risk', risk.severity, { risk: risk.kind, date: risk.date, today });
      const late = overdueOf(arr(o.reminders).filter((r) => isObject(r) && r.projectId === p.id), today);
      if (late.length) add(rank, id, name, 'overdue_reminder', 'warn', { count: late.length, text: late[0].text });
      const last = Math.max(0, ...arr(p.logbook).filter((e) => isObject(e) && tidy(e.text) && Number(e.at) > 0).map((e) => Number(e.at)));
      if ((!last && spent > 0) || (last && when - last > AUDIT.staleDays * DAY_MS && (spent > 0 || payments.length))) {
        add(rank, id, name, 'stale_logbook', 'warn', { empty: !last, days: last ? Math.floor((when - last) / DAY_MS) : null });
      }
      const spike = priceSpikeOf(p, o.priceAlerts, p === single, when);
      if (spike) add(rank, id, name, 'price_spike', 'warn', spike);
    });

    if (!single) {
      const known = new Set(list.map((p) => p.id));
      const late = overdueOf(arr(o.reminders).filter((r) => isObject(r) && (!r.projectId || !known.has(r.projectId))), today);
      if (late.length) add(ranked.length, null, '', 'overdue_reminder', 'warn', { count: late.length, text: late[0].text });
    }
    const level = { danger: 0, warn: 1 };
    return out
      .map((x, i) => ({ ...x, i }))
      .sort((a, b) => level[a.f.severity] - level[b.f.severity] || a.rank - b.rank || KIND_ORDER.indexOf(a.f.kind) - KIND_ORDER.indexOf(b.f.kind) || a.i - b.i)
      .map((x) => x.f);
  } catch {
    return []; // silent healing: an audit that fails is just no audit
  }
}

// ---- the question ---------------------------------------------------------------------------------------------------------------------------
const CALM = {
  es: 'No veo nada raro por ahora; todo está en orden.',
  it: 'Per ora non vedo nulla di strano; è tutto in ordine.',
  en: 'I see nothing odd right now; everything is in order.',
};
const THIS_JOB = { es: 'esta obra', it: 'questo cantiere', en: 'this job' };

// one observation + one practical question per kind; `n` is the job, `where` the place of a reminder that may be general
const SAY = {
  es: {
    unfunded_spend: (n, e, m) => `En ${n} ya llevas ${m} gastados sin ningún cobro registrado del cliente. ¿Quieres anotar un recordatorio para pedir el adelanto?`,
    budget_overheat: (n, e) => (e.over ? `${n} ya superó el presupuesto, con el ${e.pct} % gastado. ¿Quieres revisar en qué se fue la diferencia?` : `${n} lleva el ${e.pct} % del presupuesto gastado. ¿Quieres revisar los gastos que faltan por pagar?`),
    weather_risk: (n, e) => `Se anuncia ${e.risk} ${e.when} en ${n}. ¿Quieres anotar un recordatorio para proteger o reprogramar los trabajos?`,
    overdue_reminder: (n, e) => (e.count === 1 ? `Tienes un recordatorio vencido${n ? ` en ${n}` : ''}: ${e.text}. ¿Lo resolviste o prefieres reprogramarlo?` : `Tienes ${e.count} recordatorios vencidos${n ? ` en ${n}` : ''}; el más antiguo es: ${e.text}. ¿Quieres repasarlos ahora?`),
    stale_logbook: (n, e) => (e.empty ? `En ${n} hay gastos registrados pero la bitácora está vacía. ¿Quieres anotar ahora cómo va la obra?` : `En ${n} la última nota de bitácora es de hace ${e.days} días. ¿Quieres anotar cómo va la obra hoy?`),
    price_spike: (n, e) => `En ${n}, ${e.material} subió un ${e.pct} % frente a tu precio habitual. ¿Quieres comparar con otro proveedor?`,
  },
  it: {
    unfunded_spend: (n, e, m) => `A ${n} hai già speso ${m} senza nessun incasso registrato dal cliente. Vuoi annotare un promemoria per chiedere l'anticipo?`,
    budget_overheat: (n, e) => (e.over ? `${n} ha superato il budget, con il ${e.pct} % speso. Vuoi controllare dove è andata la differenza?` : `${n} ha speso il ${e.pct} % del budget. Vuoi controllare le spese ancora da pagare?`),
    weather_risk: (n, e) => `Si annuncia ${e.risk} ${e.when} a ${n}. Vuoi annotare un promemoria per proteggere o riprogrammare i lavori?`,
    overdue_reminder: (n, e) => (e.count === 1 ? `Hai un promemoria scaduto${n ? ` a ${n}` : ''}: ${e.text}. Lo hai risolto o preferisci riprogrammarlo?` : `Hai ${e.count} promemoria scaduti${n ? ` a ${n}` : ''}; il più vecchio è: ${e.text}. Vuoi rivederli adesso?`),
    stale_logbook: (n, e) => (e.empty ? `A ${n} ci sono spese registrate ma il diario è vuoto. Vuoi annotare adesso come va il cantiere?` : `A ${n} l'ultima nota del diario risale a ${e.days} giorni fa. Vuoi annotare come va il cantiere oggi?`),
    price_spike: (n, e) => `A ${n}, ${e.material} è salito del ${e.pct} % rispetto al tuo prezzo abituale. Vuoi confrontarlo con un altro fornitore?`,
  },
  en: {
    unfunded_spend: (n, e, m) => `At ${n} you have already spent ${m} with no client payment recorded. Do you want to note a reminder to ask for the advance?`,
    budget_overheat: (n, e) => (e.over ? `${n} is over budget, with ${e.pct} % spent. Do you want to review where the difference went?` : `${n} has used ${e.pct} % of its budget. Do you want to review the expenses still to be paid?`),
    weather_risk: (n, e) => `Forecast: ${e.risk} ${e.when} at ${n}. Do you want to note a reminder to protect or reschedule the work?`,
    overdue_reminder: (n, e) => (e.count === 1 ? `You have one overdue reminder${n ? ` at ${n}` : ''}: ${e.text}. Did you finish it, or would you rather reschedule it?` : `You have ${e.count} overdue reminders${n ? ` at ${n}` : ''}; the oldest is: ${e.text}. Do you want to go over them now?`),
    stale_logbook: (n, e) => (e.empty ? `At ${n} there are recorded expenses but the logbook is empty. Do you want to note how the job is going now?` : `At ${n} the last logbook note is ${e.days} days old. Do you want to note how the job is going today?`),
    price_spike: (n, e) => `At ${n}, ${e.material} is up ${e.pct} % from your usual price. Do you want to compare it with another supplier?`,
  },
};

/**
 * ONE finding (`findings[offset]`, the first by default) as ONE spoken answer: the concrete fact and ONE practical question, at most two sentences, no list, no "/100".
 * No finding (or an offset out of range) is one short calming sentence. An unknown language is Spanish; a bad offset is 0. Pure; it never throws.
 */
export function formatBlindSpotQuestion(findings, { lang, offset = 0 } = {}) {
  const l = lang === 'it' || lang === 'en' ? lang : 'es';
  try {
    const f = arr(findings)[Number.isInteger(offset) && offset >= 0 ? offset : 0];
    const say = isObject(f) ? SAY[l][f.kind] : null;
    if (!say) return CALM[l];
    const e = isObject(f.evidence) ? f.evidence : {};
    const name = tidy(f.projectName) || (f.projectId === null ? '' : THIS_JOB[l]);
    const money = formatMoney({ draft: { regionCode: e.regionCode } }, e.spent);
    const text = say(name, {
      ...e,
      over: Number(e.pct) >= AUDIT.budgetDangerPct,
      pct: Math.round(Number(e.pct ?? e.diffPct)),
      text: tidy(e.text, 80),
      material: tidy(e.material),
      risk: RISK_WORDS[l][e.risk] ?? tidy(e.risk),
      when: dayWord(e.date, e.today ?? e.date, l),
    }, money);
    return text.replace(/\s+/g, ' ').trim();
  } catch {
    return CALM[l];
  }
}
