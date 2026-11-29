import { useMemo } from 'react';
import { useI18n } from '../lib/i18n.jsx';
import { projectTitle } from '../lib/projects.js';
import { rankProjectsByUrgency } from '../lib/projectHealth.js';

// One soft colour per status (desaturated, never a loud fill).
const TONE = { healthy: 'text-brand/90', watch: 'text-amber-400/90', critical: 'text-red-400/90' };

/**
 * "Salud de obra" (desktop only): the open jobs from the most urgent, each with its 0-100 score, its status colour and, only when it applies, the spending pace.
 * The numbers come from lib/projectHealth.js; this component only draws them. `projects` = the open jobs; nothing to show renders nothing (no empty box).
 */
export default function DesktopHealthPanel({ projects, now, onOpen }) {
  const { t } = useI18n();
  const ranked = useMemo(() => rankProjectsByUrgency(projects, { now }), [projects, now]);
  if (ranked.length === 0) return null;

  /** The pace line: "budget used up" | "spending ahead of schedule" (+ the days the money lasts, only when it would run out before the end). */
  const paceOf = ({ burn }) => {
    if (burn.pace === 'overrun') return t('health.pace.overrun');
    const parts = [];
    if (burn.pace === 'fast') parts.push(t('health.pace.fast'));
    if (burn.daysToBudgetZero !== null && burn.daysToBudgetZero < burn.totalDays - burn.elapsedDays) parts.push(t('health.pace.days', { n: String(burn.daysToBudgetZero) }));
    return parts.join(' · ');
  };

  return (
    <section data-testid="health-panel" aria-label={t('health.title')} className="mb-4">
      <h2 className="mb-1 px-3 text-xs font-light text-neutral-400">{t('health.title')}</h2>
      <ul className="space-y-1">
        {ranked.map(({ project, health }) => {
          const name = projectTitle(project) || t('proj.untitled');
          const pace = paceOf(health);
          return (
            <li key={project.id}>
              <button
                type="button"
                onClick={() => onOpen(project.id)}
                data-testid="health-row"
                data-project-id={project.id}
                data-status={health.status}
                aria-label={`${name}: ${health.score}, ${t(`health.status.${health.status}`)}`}
                className="flex min-h-[48px] w-full items-center gap-3 rounded-xl px-3 text-left transition hover:bg-white/5 active:scale-95 active:opacity-70"
              >
                <span data-testid="health-score" className={`w-10 shrink-0 text-right text-xl font-light tabular-nums ${TONE[health.status]}`}>
                  {health.score}
                </span>
                <span className="min-w-0 flex-1">
                  <span data-testid="health-name" className="block truncate text-sm font-normal text-neutral-200">
                    {name}
                  </span>
                  {pace && (
                    <span data-testid="health-pace" className="block truncate text-xs font-light text-neutral-400">
                      {pace}
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
