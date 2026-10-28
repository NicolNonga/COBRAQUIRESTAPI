/** Fuso de todas as datas de calendário do negócio (vencimentos, prazos, "hoje"). Angola: UTC+1 todo o ano. */
export const LUANDA_TZ = 'Africa/Luanda';

const FMT = new Intl.DateTimeFormat('en-CA', { timeZone: LUANDA_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * Data de calendário em Luanda (YYYY-MM-DD), independentemente do fuso do servidor.
 * Nunca usar `toISOString().slice(0, 10)` para "hoje": entre as 00:00 e as 01:00 de Luanda dá o dia anterior.
 */
export const luandaDate = (d: Date): string => FMT.format(d);
