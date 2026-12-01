import Decimal from 'decimal.js';

/** Pure rules behind the hotel-name agent API, kept free of I/O so they can be tested directly. */

export const MAX_NIGHTS = 30;
export const MAX_ROOMS = 10;

export type StayStatus = 'available' | 'sold_out' | 'not_open' | 'over_capacity';

export interface RoomTypeFacts {
  roomTypeId: string;
  name: string;
  code: string;
  maxOccupancy: number;
  totalRooms: number;
  ratePlanId: string | null;
  nightlyRate: string | null;
  validFrom: string | null;
  validTo: string | null;
}

export interface NightAvailability {
  date: string;
  available: number;
}

export interface StayEvaluation {
  room_type: string;
  code: string;
  status: StayStatus;
  max_occupancy_per_room: number;
  total_rooms: number;
  available_rooms: number;
  unavailable_nights: string[];
  not_open_nights: string[];
  nightly_rate: string | null;
  nightly_tax: string | null;
  nightly_total: string | null;
  rooms: number;
  nights: number;
  subtotal: string | null;
  tax: string | null;
  total: string | null;
  currency: string;
}

const DAY = 86_400_000;

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Occupied nights of a stay: every date from check-in up to, but excluding, check-out. */
export function stayNights(checkIn: string, checkOut: string): string[] {
  if (!isIsoDate(checkIn) || !isIsoDate(checkOut)) throw new Error('Dates must be YYYY-MM-DD');
  const start = Date.parse(`${checkIn}T00:00:00Z`);
  const end = Date.parse(`${checkOut}T00:00:00Z`);
  if (end <= start) throw new Error('check_out must be after check_in');
  const count = Math.round((end - start) / DAY);
  if (count > MAX_NIGHTS) throw new Error(`A stay can be at most ${MAX_NIGHTS} nights`);
  return Array.from({ length: count }, (_, i) => new Date(start + i * DAY).toISOString().slice(0, 10));
}

/** Per-night tax rounded to cents, exactly as HAIP's booking total is computed. */
export function nightlyTax(rate: string, taxPercent: number): Decimal {
  return new Decimal(rate).times(new Decimal(taxPercent).div(100)).toDecimalPlaces(2);
}

export function evaluateStay(
  facts: RoomTypeFacts,
  nights: string[],
  availability: NightAvailability[],
  closedNights: Set<string>,
  party: { rooms: number; adults: number; children: number },
  taxPercent: number,
  currency: string,
): StayEvaluation {
  const byDate = new Map(availability.map((a) => [a.date, a.available]));
  const notOpen = nights.filter((night) =>
    !facts.ratePlanId || (facts.validFrom && night < facts.validFrom) || (facts.validTo && night > facts.validTo));
  const unavailable = nights.filter((night) =>
    !notOpen.includes(night) && (closedNights.has(night) || (byDate.get(night) ?? 0) < party.rooms));
  const nightsAvailable = nights.map((night) =>
    notOpen.includes(night) || closedNights.has(night) ? 0 : (byDate.get(night) ?? 0));
  const availableRooms = nightsAvailable.length ? Math.min(...nightsAvailable) : 0;
  const fits = facts.maxOccupancy * party.rooms >= party.adults + party.children;

  let status: StayStatus = 'available';
  if (notOpen.length) status = 'not_open';
  else if (unavailable.length) status = 'sold_out';
  else if (!fits) status = 'over_capacity';

  const base: StayEvaluation = {
    room_type: facts.name,
    code: facts.code,
    status,
    max_occupancy_per_room: facts.maxOccupancy,
    total_rooms: facts.totalRooms,
    available_rooms: availableRooms,
    unavailable_nights: unavailable,
    not_open_nights: notOpen,
    nightly_rate: null,
    nightly_tax: null,
    nightly_total: null,
    rooms: party.rooms,
    nights: nights.length,
    subtotal: null,
    tax: null,
    total: null,
    currency,
  };
  if (!facts.nightlyRate || notOpen.length) return base;

  // Each room is one reservation; HAIP taxes its stay subtotal once and rounds the room total.
  const rate = new Decimal(facts.nightlyRate);
  const roomSubtotal = rate.times(nights.length);
  const roomTotal = roomSubtotal.plus(roomSubtotal.times(taxPercent).div(100)).toDecimalPlaces(2);
  const tax = nightlyTax(facts.nightlyRate, taxPercent);
  return {
    ...base,
    nightly_rate: rate.toFixed(2),
    nightly_tax: tax.toFixed(2),
    nightly_total: rate.plus(tax).toFixed(2),
    subtotal: roomSubtotal.times(party.rooms).toFixed(2),
    tax: roomTotal.minus(roomSubtotal).times(party.rooms).toFixed(2),
    total: roomTotal.times(party.rooms).toFixed(2),
  };
}

/** Spread a party over several rooms, never leaving a room without an adult. */
export function splitParty(rooms: number, adults: number, children: number): Array<{ adults: number; children: number }> {
  if (adults < rooms) throw new Error('Each room needs at least one adult');
  return Array.from({ length: rooms }, (_, i) => ({
    adults: Math.floor(adults / rooms) + (i < adults % rooms ? 1 : 0),
    children: Math.floor(children / rooms) + (i < children % rooms ? 1 : 0),
  }));
}

export function maskEmail(email: string | null | undefined): string | null {
  if (!email || !email.includes('@')) return null;
  const [user, domain] = email.split('@');
  return `${user!.slice(0, 1)}***@${domain}`;
}

export function sameHotelName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** Spoken-name match for caller verification: first name, last name or full name, case- and space-insensitive. */
export function nameMatches(spoken: string, firstName: string, lastName: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const n = norm(spoken);
  return !!n && [firstName, lastName, `${firstName} ${lastName}`].map(norm).includes(n);
}

/** Next short confirmation number after the highest one already issued with this prefix. */
export function nextConfirmationNumber(prefix: string, issued: string[], start: number): string {
  const numbers = issued
    .filter((c) => c.startsWith(prefix) && /^\d+$/.test(c.slice(prefix.length)))
    .map((c) => Number(c.slice(prefix.length)));
  return `${prefix}${Math.max(start - 1, ...numbers) + 1}`;
}
