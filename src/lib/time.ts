import { TZDate } from '@date-fns/tz';
import { addDays, addMinutes, startOfDay } from 'date-fns';
import { cityOf } from './cities.js';

export type BusinessDate = string;

const pad = (n: number) => String(n).padStart(2, '0');

/** The local calendar day in a city, as YYYY-MM-DD. */
export function businessDate(at: Date, city: string): BusinessDate {
  const local = new TZDate(at.getTime(), cityOf(city).timezone);
  return `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`;
}

/** The instant a local calendar day starts in a city. */
export function startOfBusinessDay(day: BusinessDate, city: string): Date {
  const [y, m, d] = parseDay(day);
  const local = new TZDate(y, m - 1, d, 0, 0, 0, cityOf(city).timezone);
  return new Date(startOfDay(local).getTime());
}

export function businessDayRange(day: BusinessDate, city: string): { from: Date; to: Date } {
  return { from: startOfBusinessDay(day, city), to: startOfBusinessDay(shiftDay(day, 1), city) };
}

export function shiftDay(day: BusinessDate, days: number): BusinessDate {
  const [y, m, d] = parseDay(day);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

/** 0 is Sunday, as in Date#getDay. */
export function weekdayOf(day: BusinessDate): number {
  const [y, m, d] = parseDay(day);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function parseDay(day: BusinessDate): [number, number, number] {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new Error(`Not a date: ${day}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Local wall clock time ("14:30" or "14:30:00") on a business day, as an instant. */
export function atLocalTime(day: BusinessDate, time: string, city: string): Date {
  const [y, m, d] = parseDay(day);
  const [hh = 0, mm = 0] = time.split(':').map(Number);
  return new Date(new TZDate(y, m - 1, d, hh, mm, 0, cityOf(city).timezone).getTime());
}

/** Minutes after local midnight, used to compare against opening hours. */
export function localMinutes(at: Date, city: string): number {
  const local = new TZDate(at.getTime(), cityOf(city).timezone);
  return local.getHours() * 60 + local.getMinutes();
}

export function timeToMinutes(time: string): number {
  const [hh = 0, mm = 0] = time.split(':').map(Number);
  return hh * 60 + mm;
}

export function formatLocal(
  at: Date,
  city: string,
  style: 'time' | 'date' | 'datetime' = 'datetime',
) {
  const { timezone } = cityOf(city);
  const options: Intl.DateTimeFormatOptions =
    style === 'time'
      ? { hour: '2-digit', minute: '2-digit', hour12: false }
      : style === 'date'
        ? { day: 'numeric', month: 'short', year: 'numeric' }
        : { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false };
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, ...options }).format(at);
}

export { addDays, addMinutes };

export const addSeconds = (at: Date, seconds: number) => new Date(at.getTime() + seconds * 1000);
export const minutesBetween = (from: Date, to: Date) => (to.getTime() - from.getTime()) / 60_000;
