import { GAME_VERSION, YANDEX_METRIKA_ID } from './game/constants';

export type AnalyticsParams = Record<string, string | number | boolean>;

type MetrikaFn = (
  id: number,
  method: 'reachGoal',
  goal: string,
  params: AnalyticsParams
) => void;

let currentRunId = '';

/**
 * Генерирует новый идентификатор попытки для разделения забегов в аналитике.
 */
export function startNewAttempt(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    currentRunId = crypto.randomUUID();
  } else {
    currentRunId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }
  return currentRunId;
}

/**
 * Единая точка отправки обезличенных событий в Яндекс Метрику.
 * Игра продолжает работать даже при блокировке скрипта аналитики.
 */
export function track(event: string, params: AnalyticsParams = {}): void {
  const data: AnalyticsParams = {
    ...params,
    game_version: GAME_VERSION,
    run_id: currentRunId,
  };
  if (import.meta.env.DEV) {
    console.log('[analytics]', event, data);
  }
  const ym = (window as Window & { ym?: MetrikaFn }).ym;
  if (typeof ym === 'function') {
    try {
      ym(YANDEX_METRIKA_ID, 'reachGoal', event, data);
    } catch (error) {
      console.warn('Analytics error', error);
    }
  }
}
