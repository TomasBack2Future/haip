import { HotelAccess } from './hotel-access';
import { HotelReceipt } from './hotel-receipt';
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { auditLogs, bookings, guests, reservations, roomTypes } from '@telivityhaip/database';
import { DRIZZLE } from '../../database/database.module';
import type { ConnectPrincipal } from '../auth/api-key.guard';
import { FaqService } from '../faq/faq.service';
import { AvailabilityService } from '../reservation/availability.service';
import { ConnectBookingService } from './connect-booking.service';
import {
  MAX_ROOMS, type RoomTypeFacts, type StayEvaluation, evaluateStay, isIsoDate, maskEmail, nameMatches, nextConfirmationNumber,
  nightlyTax, splitParty, stayNights,
} from './hotel-agent.logic';

export interface Hotel {
  id: string;
  name: string;
  address: string;
  phone: string | null;
  email: string | null;
  website: string | null;
  timezone: string;
  currency: string;
  checkInTime: string;
  checkOutTime: string;
  taxPercent: number;
  /** Short confirmation numbers for new bookings, e.g. AH-1001 (HAIP's own numbers when unset). */
  confirmationPrefix: string | null;
  confirmationStart: number;
}

export interface StayQuery {
  checkIn: string;
  checkOut: string;
  rooms: number;
  adults: number;
  children: number;
  roomType?: string;
}

export interface ReservationInput extends StayQuery {
  roomType: string;
  firstName: string;
  lastName: string;
  phone: string;
  email?: string;
  specialRequests?: string;
}

interface RoomTypeDetails extends RoomTypeFacts {
  description: string | null;
  bedType: string | null;
  bedCount: number;
  squareMeters: number | null;
  floors: string | null;
  roomNumbers: string | null;
  accessibleRooms: string | null;
  amenities: string[];
}

/** Agent-facing hotel operations addressed by the hotel's name instead of internal IDs. */
@Injectable()
export class HotelAgentService {
  private readonly availability: AvailabilityService;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    @Inject(DRIZZLE) private readonly db: any,
    private readonly booking: ConnectBookingService,
    private readonly faq: FaqService,
  ) {
    this.availability = new AvailabilityService(db);
  }

  async resolve(hotelName: string, principal?: ConnectPrincipal): Promise<Hotel> {
    const name = (hotelName ?? '').trim();
    if (!name) throw new BadRequestException('Hotel name is required');
    const rows = await this.db.execute(sql`select id, name, address_line_1, address_line_2, city, state_province, postal_code,
      country_code, phone, email, website, timezone, currency_code, check_in_time, check_out_time, settings
      from properties where is_active and lower(trim(name)) = lower(${name})`);
    if (!rows.length) throw new NotFoundException(`No hotel named "${name}"`);
    if (rows.length > 1) throw new ConflictException(`Several hotels are named "${name}"`);
    const p = rows[0];
    if (principal?.scope === 'property' && principal.propertyId !== p.id) {
      throw new ForbiddenException('This API key belongs to another hotel');
    }
    const address = [p.address_line_1, p.address_line_2, p.city, [p.state_province, p.postal_code].filter(Boolean).join(' '), p.country_code]
      .filter(Boolean).join(', ');
    return {
      id: p.id, name: p.name, address, phone: p.phone, email: p.email, website: p.website, timezone: p.timezone,
      currency: p.currency_code, checkInTime: p.check_in_time, checkOutTime: p.check_out_time,
      taxPercent: Number(p.settings?.taxRate ?? 0),
      confirmationPrefix: typeof p.settings?.confirmationPrefix === 'string' ? p.settings.confirmationPrefix : null,
      confirmationStart: Number(p.settings?.confirmationStart ?? 1001),
    };
  }

  private async roomTypeFacts(hotel: Hotel): Promise<RoomTypeDetails[]> {
    const rows = await this.db.execute(sql`select rt.id, rt.name, rt.code, rt.description, rt.max_occupancy, rt.bed_type, rt.bed_count,
        rt.square_meters, rt.floor, rt.amenities, rt.sort_order,
        coalesce(r.total, 0)::int as total_rooms, r.numbers, r.accessible,
        rp.id as rate_plan_id, rp.base_amount::text as base_amount, rp.valid_from::text as valid_from, rp.valid_to::text as valid_to
      from room_types rt
      left join lateral (select count(*) as total, string_agg(number, ', ' order by number) as numbers,
          string_agg(number, ', ' order by number) filter (where is_accessible) as accessible
        from rooms where room_type_id = rt.id and property_id = rt.property_id and is_active) r on true
      left join lateral (select id, base_amount, valid_from, valid_to from rate_plans
        where room_type_id = rt.id and property_id = rt.property_id and is_active and type = 'bar'
        order by sort_order, base_amount limit 1) rp on true
      where rt.property_id = ${hotel.id} and rt.is_active
      order by rt.sort_order, rt.name`);
    return rows.map((r: any) => ({
      roomTypeId: r.id, name: r.name, code: r.code, maxOccupancy: r.max_occupancy, totalRooms: r.total_rooms,
      ratePlanId: r.rate_plan_id, nightlyRate: r.base_amount, validFrom: r.valid_from, validTo: r.valid_to,
      description: r.description, bedType: r.bed_type, bedCount: r.bed_count, squareMeters: r.square_meters,
      floors: r.floor, roomNumbers: r.numbers, accessibleRooms: r.accessible, amenities: r.amenities ?? [],
    }));
  }

  async info(hotel: Hotel) {
    const types = await this.roomTypes(hotel);
    return {
      hotel: hotel.name, address: hotel.address, phone: hotel.phone, email: hotel.email, website: hotel.website,
      timezone: hotel.timezone, currency: hotel.currency, check_in_time: hotel.checkInTime, check_out_time: hotel.checkOutTime,
      tax_percent: hotel.taxPercent, total_rooms: types.reduce((n, t) => n + t.total_rooms, 0), room_types: types,
    };
  }

  async roomTypes(hotel: Hotel) {
    return (await this.roomTypeFacts(hotel)).map((t) => {
      const tax = t.nightlyRate ? nightlyTax(t.nightlyRate, hotel.taxPercent) : null;
      return {
        room_type: t.name, code: t.code, description: t.description, total_rooms: t.totalRooms,
        room_numbers: t.roomNumbers, accessible_rooms: t.accessibleRooms, floors: t.floors,
        max_occupancy_per_room: t.maxOccupancy, bed_type: t.bedType, bed_count: t.bedCount,
        square_meters: t.squareMeters, amenities: t.amenities,
        nightly_rate: t.nightlyRate ? Number(t.nightlyRate).toFixed(2) : null,
        nightly_tax: tax?.toFixed(2) ?? null,
        nightly_total: t.nightlyRate && tax ? tax.plus(t.nightlyRate).toFixed(2) : null,
        bookable_until: t.validTo, currency: hotel.currency,
      };
    });
  }

  private validateStay(q: StayQuery): string[] {
    if (!isIsoDate(q.checkIn) || !isIsoDate(q.checkOut)) throw new BadRequestException('check_in and check_out must be YYYY-MM-DD');
    if (!Number.isInteger(q.rooms) || q.rooms < 1 || q.rooms > MAX_ROOMS) throw new BadRequestException(`rooms must be 1 to ${MAX_ROOMS}`);
    if (!Number.isInteger(q.adults) || q.adults < 1) throw new BadRequestException('adults must be at least 1');
    if (!Number.isInteger(q.children) || q.children < 0) throw new BadRequestException('children must be 0 or more');
    if (q.adults < q.rooms) throw new BadRequestException('Each room needs at least one adult');
    try {
      return stayNights(q.checkIn, q.checkOut);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  private async closedNights(hotel: Hotel, ratePlanIds: string[], nights: string[]) {
    const closed = new Map<string, Set<string>>();
    if (!ratePlanIds.length) return closed;
    const rows = await this.db.execute(sql`select rate_plan_id, start_date::text as s, end_date::text as e from rate_restrictions
      where property_id = ${hotel.id} and is_closed and start_date <= ${nights[nights.length - 1]} and end_date >= ${nights[0]}
      and rate_plan_id in (${sql.join(ratePlanIds.map((id) => sql`${id}`), sql`, `)})`);
    for (const r of rows) {
      const set = closed.get(r.rate_plan_id) ?? new Set<string>();
      for (const night of nights) if (night >= r.s && night <= r.e) set.add(night);
      closed.set(r.rate_plan_id, set);
    }
    return closed;
  }

  async checkAvailability(hotel: Hotel, q: StayQuery): Promise<{ check_in: string; check_out: string; nights: number; results: StayEvaluation[] }> {
    const nights = this.validateStay(q);
    let types = await this.roomTypeFacts(hotel);
    if (q.roomType) {
      types = types.filter((t) => t.name.toLowerCase() === q.roomType!.trim().toLowerCase() || t.code.toLowerCase() === q.roomType!.trim().toLowerCase());
      if (!types.length) throw new NotFoundException(`${hotel.name} has no room type "${q.roomType}"`);
    }
    const daily = await this.availability.searchAvailability(hotel.id, q.checkIn, q.checkOut);
    const closed = await this.closedNights(hotel, types.map((t) => t.ratePlanId).filter(Boolean) as string[], nights);
    const order: Record<string, number> = { available: 0, over_capacity: 1, sold_out: 2, not_open: 3 };
    const results = types.map((t) => evaluateStay(
      t, nights, daily.filter((d) => d.roomTypeId === t.roomTypeId), closed.get(t.ratePlanId ?? '') ?? new Set(),
      { rooms: q.rooms, adults: q.adults, children: q.children }, hotel.taxPercent, hotel.currency,
    )).sort((a, b) => order[a.status]! - order[b.status]! || Number(a.total ?? Infinity) - Number(b.total ?? Infinity));
    return { check_in: q.checkIn, check_out: q.checkOut, nights: nights.length, results };
  }

  async roomStatus(hotel: Hotel, date: string) {
    if (!isIsoDate(date)) throw new BadRequestException('date must be YYYY-MM-DD');
    const next = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const summary = await this.checkAvailability(hotel, { checkIn: date, checkOut: next, rooms: 1, adults: 1, children: 0 });
    const rooms = await this.db.execute(sql`select rm.number, rm.floor, rt.name as room_type, rm.status, rm.is_accessible
      from rooms rm join room_types rt on rt.id = rm.room_type_id
      where rm.property_id = ${hotel.id} and rm.is_active order by rm.number`);
    return {
      hotel: hotel.name, date,
      room_types: summary.results.map((r) => ({
        room_type: r.room_type, total_rooms: r.total_rooms, available_rooms: r.status === 'available' ? r.available_rooms : 0,
        booked_rooms: r.status === 'available' ? r.total_rooms - r.available_rooms : r.total_rooms, status: r.status,
      })),
      rooms: rooms.map((r: any) => ({ room_number: r.number, floor: r.floor, room_type: r.room_type, housekeeping_status: r.status, accessible: r.is_accessible })),
    };
  }

  private async normalizePhone(phone: string): Promise<string> {
    const [row] = await this.db.execute(sql`select haip_us_phone(${phone ?? ''}) as p`);
    if (!row?.p) throw new BadRequestException('phone must be a valid US phone number');
    return row.p;
  }

  async guestsByPhone(hotel: Hotel, phone: string) {
    const p = await this.normalizePhone(phone);
    const rows = await this.db.execute(sql`select g.first_name, g.last_name, g.email, count(distinct r.id)::int as reservations,
        max(r.departure_date)::text as last_departure
      from reservations r join bookings b on b.id = r.booking_id join guests g on g.id = r.guest_id and not g.is_deleted
      where r.property_id = ${hotel.id} and (haip_us_phone(g.phone) = ${p} or b.contact_phone = ${p})
      group by g.id order by max(r.created_at) desc limit 5`);
    const upcoming = await this.db.execute(sql`select b.confirmation_number, rt.name as room_type, r.arrival_date::text as check_in,
        r.departure_date::text as check_out, r.status
      from reservations r join bookings b on b.id = r.booking_id join guests g on g.id = r.guest_id join room_types rt on rt.id = r.room_type_id
      join properties pr on pr.id = r.property_id
      where r.property_id = ${hotel.id} and (haip_us_phone(g.phone) = ${p} or b.contact_phone = ${p})
        and r.status in ('pending', 'confirmed', 'checked_in') and r.departure_date >= (now() at time zone pr.timezone)::date
      order by r.arrival_date limit 10`);
    return {
      hotel: hotel.name, phone: p, found: rows.length > 0,
      guests: rows.map((g: any) => ({ first_name: g.first_name, last_name: g.last_name, email: maskEmail(g.email),
        reservations: g.reservations, last_departure: g.last_departure })),
      upcoming_reservations: upcoming.map((u: any) => ({ confirmation_number: u.confirmation_number, room_type: u.room_type,
        check_in: u.check_in, check_out: u.check_out, status: u.status })),
    };
  }

  async reservations(hotel: Hotel, filter: { phone?: string; confirmationNumber?: string }) {
    if (!filter.phone && !filter.confirmationNumber) throw new BadRequestException('Provide phone or confirmation_number');
    const p = filter.phone ? await this.normalizePhone(filter.phone) : null;
    const rows = await this.db.execute(sql`select b.confirmation_number, r.status, rt.name as room_type, r.arrival_date::text as check_in,
        r.departure_date::text as check_out, r.nights, r.adults, r.children, r.total_amount::text as total, r.currency_code,
        g.first_name, g.last_name, rm.number as room_number, r.created_at
      from reservations r join bookings b on b.id = r.booking_id join guests g on g.id = r.guest_id
      join room_types rt on rt.id = r.room_type_id left join rooms rm on rm.id = r.room_id
      where r.property_id = ${hotel.id}
        and (${p}::text is null or haip_us_phone(g.phone) = ${p} or b.contact_phone = ${p})
        and (${filter.confirmationNumber ?? null}::text is null or b.confirmation_number = ${filter.confirmationNumber ?? null})
      order by r.arrival_date desc, r.created_at desc limit 20`);
    return {
      hotel: hotel.name, found: rows.length > 0,
      reservations: rows.map((r: any) => ({
        confirmation_number: r.confirmation_number, status: r.status, guest_name: `${r.first_name} ${r.last_name}`,
        room_type: r.room_type, room_number: r.room_number, check_in: r.check_in, check_out: r.check_out, nights: r.nights,
        adults: r.adults, children: r.children, total: r.total, currency: r.currency_code,
      })),
    };
  }

  voice(hotel: Hotel, principal: ConnectPrincipal | undefined, session?: string) {
    if (principal?.scope !== 'property' || principal.propertyId !== hotel.id || !principal.reservationContact) {
      throw new ForbiddenException();
    }
    return new HotelAccess(this.db, hotel, session ?? '');
  }

  async sendReceipt(hotel: Hotel, number: string, session: string, operation: string, address: string) {
    return new HotelReceipt(this.db).request(hotel, number, {session, operation}, address);
  }

  async reserve(hotel: Hotel, input: ReservationInput, binding?: {session: string; operation: string}) {
    if (!input.firstName?.trim() || !input.lastName?.trim()) throw new BadRequestException('first_name and last_name are required');
    if (!input.roomType?.trim()) throw new BadRequestException('room_type is required');
    const phone = await this.normalizePhone(input.phone);
    const key = `${hotel.id}:${input.roomType.trim().toLowerCase()}`;
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.reserveLocked(hotel, { ...input, phone }));
    this.locks.set(key, run.catch(() => undefined));
    const receipt = await run;
    if (binding && receipt.confirmation_numbers.length === 1) {
      // An optional communication failure cannot turn a confirmed booking into a failed write.
      try {
        await new HotelReceipt(this.db).bind(hotel.id, receipt.confirmation_numbers[0]!, binding);
      } catch { /* A missing grant safely disables delivery. */ }
    }
    return receipt;
  }

  private async reserveLocked(hotel: Hotel, input: ReservationInput) {
    const check = await this.checkAvailability(hotel, input);
    const offer = check.results[0]!;
    if (offer.status !== 'available') {
      throw new ConflictException({ message: `${offer.room_type} is ${offer.status.replace('_', ' ')} for these dates`, availability: offer });
    }
    const [facts] = (await this.roomTypeFacts(hotel)).filter((t) => t.name === offer.room_type);
    const parties = splitParty(input.rooms, input.adults, input.children);
    const confirmations = [];
    for (const party of parties) {
      const booked: any = await this.booking.book({
        propertyId: hotel.id, roomTypeId: facts!.roomTypeId, ratePlanId: facts!.ratePlanId!, checkIn: input.checkIn, checkOut: input.checkOut,
        guestFirstName: input.firstName.trim(), guestLastName: input.lastName.trim(), guestPhone: input.phone,
        ...(input.email ? { guestEmail: input.email } : {}), adults: party.adults, children: party.children,
        ...(input.specialRequests ? { specialRequests: input.specialRequests } : {}),
        paymentMethod: 'pay_at_property', clientPlatform: 'hotel-agent-api',
      } as any);
      confirmations.push(await this.shortConfirmation(hotel, booked.confirmationNumber));
    }
    const after = await this.checkAvailability(hotel, { ...input, rooms: 1 });
    return {
      status: 'confirmed', hotel: hotel.name, confirmation_numbers: confirmations, room_type: offer.room_type,
      check_in: input.checkIn, check_out: input.checkOut, nights: offer.nights, rooms: input.rooms,
      adults: input.adults, children: input.children, guest_name: `${input.firstName.trim()} ${input.lastName.trim()}`,
      phone: input.phone, nightly_rate: offer.nightly_rate, subtotal: offer.subtotal, tax: offer.tax, total: offer.total,
      currency: offer.currency, remaining_rooms_for_stay: after.results[0]?.available_rooms ?? 0,
    };
  }

  /** Replace HAIP's long confirmation number with the hotel's next short one, serialised per hotel. */
  private async shortConfirmation(hotel: Hotel, haipNumber: string): Promise<string> {
    if (!hotel.confirmationPrefix) return haipNumber;
    const prefix = hotel.confirmationPrefix;
    return this.db.transaction(async (tx: any) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${hotel.id + ':confirmation'}, 0))`);
      const issued = await tx.execute(sql`select confirmation_number from bookings
        where property_id = ${hotel.id} and confirmation_number like ${prefix + '%'}`);
      const next = nextConfirmationNumber(prefix, issued.map((r: any) => r.confirmation_number), hotel.confirmationStart);
      const updated = await tx.execute(sql`update bookings set confirmation_number = ${next}, updated_at = now()
        where property_id = ${hotel.id} and confirmation_number = ${haipNumber} returning confirmation_number`);
      if (updated.length !== 1) throw new ConflictException('The new booking could not be numbered');
      return next;
    });
  }

  private async reservationByConfirmation(hotel: Hotel, confirmationNumber: string) {
    const rows = await this.db.execute(sql`select r.id, r.status, r.arrival_date::text as check_in, r.departure_date::text as check_out,
        r.nights, r.adults, r.children, r.room_type_id, r.rate_plan_id, r.room_id, r.total_amount::text as total, r.currency_code,
        r.special_requests, b.confirmation_number, g.first_name, g.last_name, rt.name as room_type, rm.number as room_number
      from reservations r join bookings b on b.id = r.booking_id join guests g on g.id = r.guest_id
      join room_types rt on rt.id = r.room_type_id left join rooms rm on rm.id = r.room_id
      where r.property_id = ${hotel.id} and b.confirmation_number = ${(confirmationNumber ?? '').trim().toUpperCase()}`);
    if (!rows.length) throw new NotFoundException(`No reservation ${confirmationNumber} at ${hotel.name}`);
    return rows[0];
  }

  /** Match only the booking contact. A guest profile number may belong to a different person. */
  async lookupStay(hotelName: string, principal: ConnectPrincipal | undefined, phone: string, suffix: string) {
    if (principal?.scope !== 'property' || !principal.propertyId || !principal.reservationContact) {
      throw new ForbiddenException('A property reservation contact grant is required');
    }
    if (typeof phone !== 'string' || !/^(?:\+?1)?[0-9]{10}$/.test(phone) ||
        typeof suffix !== 'string' || !/^[A-Za-z0-9]{4}$/.test(suffix)) {
      throw new BadRequestException('Full US phone and four confirmation characters required');
    }
    const hotel = await this.resolve(hotelName, principal);
    const rows = await this.db.select({
      confirmation_number: bookings.confirmationNumber, status: reservations.status,
      room_type: roomTypes.name, check_in: reservations.arrivalDate, check_out: reservations.departureDate,
      nights: reservations.nights, adults: reservations.adults, children: reservations.children,
      total: reservations.totalAmount, currency: reservations.currencyCode,
    }).from(reservations)
      .innerJoin(bookings, eq(reservations.bookingId, bookings.id))
      .innerJoin(guests, eq(reservations.guestId, guests.id))
      .innerJoin(roomTypes, eq(reservations.roomTypeId, roomTypes.id))
      .where(and(eq(reservations.propertyId, hotel.id), eq(bookings.propertyId, hotel.id),
        eq(roomTypes.propertyId, hotel.id), eq(guests.isDeleted, false),
        inArray(reservations.status, ['confirmed', 'checked_in']),
        sql`right(${bookings.confirmationNumber}, 4) = ${suffix.toUpperCase()}`,
        sql`haip_us_phone(${bookings}.contact_phone) = haip_us_phone(${phone})`))
      .limit(2);
    if (rows.length !== 1) return { matched: false };
    return { matched: true, reservation: rows[0], timezone: hotel.timezone, check_in_time: hotel.checkInTime };
  }

  async verificationContact(hotelName: string, principal: ConnectPrincipal | undefined, name: string, reference?: string, suffix?: string, checkIn?: string) {
    if (principal?.scope !== 'property' || !principal.propertyId || !principal.reservationContact) {
      throw new ForbiddenException('A property reservation contact grant is required');
    }
    if (typeof name !== 'string' || !name.trim() || name.length > 100) {
      throw new BadRequestException('Guest name is required');
    }
    const bySuffix = suffix !== undefined;
    if (bySuffix) {
      if (reference !== undefined || typeof suffix !== 'string' || !/^[A-Za-z0-9]{4}$/.test(suffix)
          || typeof checkIn !== 'string' || !isIsoDate(checkIn)) {
        throw new BadRequestException('Provide a four-character confirmation suffix and arrival date');
      }
    } else if (typeof reference !== 'string' || !reference.trim() || reference.length > 100 || checkIn !== undefined) {
      throw new BadRequestException('Provide a confirmation number');
    }
    const locator = bySuffix
      ? sql`right(b.confirmation_number, 4) = ${suffix.toUpperCase()} and r.arrival_date = ${checkIn}::date
            and lower(trim(concat_ws(' ', g.first_name, g.last_name))) = lower(${name.trim().replace(/\s+/g, ' ')})`
      : sql`b.confirmation_number = ${reference!.trim().toUpperCase()}`;
    const hotel = await this.resolve(hotelName, principal);
    const rows = await this.db.execute(sql`select b.confirmation_number, haip_us_phone(b.contact_phone) as contact_phone,
      g.first_name, g.last_name from bookings b join reservations r on r.booking_id = b.id and r.property_id = b.property_id
      join guests g on g.id = r.guest_id and not g.is_deleted
      where b.property_id = ${hotel.id} and ${locator}
        and r.status in ('confirmed', 'checked_in') limit 2`);
    if (rows.length !== 1 || !rows[0].contact_phone || !nameMatches(name, rows[0].first_name, rows[0].last_name)) {
      return { matched: false };
    }
    return { matched: true, confirmation_number: rows[0].confirmation_number, contact_phone: rows[0].contact_phone };
  }

  /** Two-factor lookup: the spoken name plus a confirmation number, arrival date or the phone's last four digits. */
  async verify(hotel: Hotel, f: { name: string; confirmationNumber?: string; checkIn?: string; phoneLast4?: string }) {
    if (!f.name?.trim()) throw new BadRequestException('name is required');
    if (!f.confirmationNumber && !f.checkIn && !f.phoneLast4) {
      throw new BadRequestException('A second factor is required: confirmation_number, check_in or phone_last4');
    }
    if (f.checkIn && !isIsoDate(f.checkIn)) throw new BadRequestException('check_in must be YYYY-MM-DD');
    if (f.phoneLast4 && !/^\d{4}$/.test(f.phoneLast4)) throw new BadRequestException('phone_last4 must be four digits');
    const rows = await this.db.execute(sql`select b.confirmation_number, g.first_name, g.last_name
      from reservations r join bookings b on b.id = r.booking_id join guests g on g.id = r.guest_id
      where r.property_id = ${hotel.id}
        and (${f.confirmationNumber ?? null}::text is null or b.confirmation_number = upper(trim(${f.confirmationNumber ?? null})))
        and (${f.checkIn ?? null}::text is null or r.arrival_date = ${f.checkIn ?? null}::date)
        and (${f.phoneLast4 ?? null}::text is null or right(coalesce(b.contact_phone, haip_us_phone(g.phone), ''), 4) = ${f.phoneLast4 ?? null})
      order by r.arrival_date limit 20`);
    const matched = rows.filter((r: any) => nameMatches(f.name, r.first_name, r.last_name)).map((r: any) => r.confirmation_number);
    if (!matched.length) return { hotel: hotel.name, verified: false, reservations: [] };
    const all = await Promise.all(matched.map((c: string) => this.reservations(hotel, { confirmationNumber: c })));
    return { hotel: hotel.name, verified: true, reservations: all.flatMap((a) => a.reservations) };
  }

  /** Change dates, room type, party size or requests, re-checked exactly as a new booking would be. */
  async modify(hotel: Hotel, confirmationNumber: string, change: {
    checkIn?: string; checkOut?: string; roomType?: string; adults?: number; children?: number; specialRequests?: string;
  }, proof?: { access: HotelAccess; id: string; operation: string }) {
    const current = await this.reservationByConfirmation(hotel, confirmationNumber);
    if (!['pending', 'confirmed'].includes(current.status)) {
      throw new ConflictException(`A ${current.status.replace('_', ' ')} reservation cannot be changed`);
    }
    const types = await this.roomTypeFacts(hotel);
    const wanted = change.roomType?.trim().toLowerCase();
    const facts = wanted
      ? types.find((t) => t.name.toLowerCase() === wanted || t.code.toLowerCase() === wanted)
      : types.find((t) => t.roomTypeId === current.room_type_id);
    if (!facts) throw new NotFoundException(`${hotel.name} has no room type "${change.roomType}"`);
    const stay = {
      checkIn: change.checkIn ?? current.check_in, checkOut: change.checkOut ?? current.check_out, rooms: 1,
      adults: change.adults ?? current.adults, children: change.children ?? current.children,
    };
    const key = `${hotel.id}:${facts.name.toLowerCase()}`;
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      const nights = this.validateStay(stay);
      const daily = await this.availability.searchAvailability(hotel.id, stay.checkIn, stay.checkOut, facts.roomTypeId, undefined,
        { excludeReservationId: current.id });
      const closed = await this.closedNights(hotel, facts.ratePlanId ? [facts.ratePlanId] : [], nights);
      const offer = evaluateStay(facts, nights, daily, closed.get(facts.ratePlanId ?? '') ?? new Set(), stay, hotel.taxPercent, hotel.currency);
      if (offer.status !== 'available') {
        throw new ConflictException({ message: `${offer.room_type} is ${offer.status.replace('_', ' ')} for the new dates`, availability: offer });
      }
      // Keep the assigned room only if the type is unchanged and nobody else holds it on the new nights.
      let roomId: string | null = facts.roomTypeId === current.room_type_id ? current.room_id : null;
      if (roomId) {
        const clash = await this.db.execute(sql`select 1 from reservations where room_id = ${roomId} and id <> ${current.id}
          and status in ('pending', 'confirmed', 'checked_in') and arrival_date < ${stay.checkOut}::date and departure_date > ${stay.checkIn}::date limit 1`);
        if (clash.length) roomId = null;
      }
      await this.db.transaction(async (tx: any) => {
        await tx.execute(sql`update reservations set arrival_date = ${stay.checkIn}::date, departure_date = ${stay.checkOut}::date,
            nights = ${nights.length}, room_type_id = ${facts.roomTypeId}, rate_plan_id = ${facts.ratePlanId}, room_id = ${roomId},
            adults = ${stay.adults}, children = ${stay.children}, total_amount = ${offer.total},
            special_requests = ${change.specialRequests ?? current.special_requests ?? null}, updated_at = clock_timestamp()
          where id = ${current.id} and property_id = ${hotel.id}`);
        if (proof) await proof.access.bindChange(tx, proof.id, current.confirmation_number, proof.operation);
        await tx.insert(auditLogs).values({
          propertyId: hotel.id, action: 'update', entityType: 'reservation', entityId: current.id,
          description: 'Reservation changed through the hotel agent API',
          oldValue: { check_in: current.check_in, check_out: current.check_out, room_type: current.room_type, adults: current.adults,
            children: current.children, total: current.total },
          newValue: { check_in: stay.checkIn, check_out: stay.checkOut, room_type: facts.name, adults: stay.adults, children: stay.children,
            total: offer.total },
        });
      });
      return {
        status: 'modified', hotel: hotel.name, confirmation_number: current.confirmation_number, room_type: facts.name,
        check_in: stay.checkIn, check_out: stay.checkOut, nights: nights.length, adults: stay.adults, children: stay.children,
        previous: { room_type: current.room_type, check_in: current.check_in, check_out: current.check_out, total: current.total },
        subtotal: offer.subtotal, tax: offer.tax, total: offer.total, currency: offer.currency,
        price_difference: (Number(offer.total) - Number(current.total)).toFixed(2),
      };
    });
    this.locks.set(key, run.catch(() => undefined));
    return run;
  }

  async cancel(hotel: Hotel, confirmationNumber: string, reason?: string) {
    const current = await this.reservationByConfirmation(hotel, confirmationNumber);
    if (current.status === 'cancelled') {
      return { status: 'cancelled', hotel: hotel.name, confirmation_number: current.confirmation_number, already_cancelled: true };
    }
    const result: any = await this.booking.cancel(current.confirmation_number, reason?.trim() || 'Cancelled by the guest through the hotel agent');
    return {
      status: 'cancelled', hotel: hotel.name, confirmation_number: current.confirmation_number,
      cancellation_number: result.cancellationNumber, penalty_applied: result.penaltyApplied,
      penalty_amount: Number(result.penaltyAmount ?? 0).toFixed(2), refund_amount: Number(result.refundAmount ?? 0).toFixed(2),
      cancellation_policy: result.cancellationPolicy,
    };
  }

  async notes(hotel: Hotel, confirmationNumber: string) {
    const r = await this.reservationByConfirmation(hotel, confirmationNumber);
    const rows = await this.db.execute(sql`select body, created_at::text as created_at from reservation_notes
      where reservation_id = ${r.id} and property_id = ${hotel.id} and is_active order by created_at`);
    return { hotel: hotel.name, confirmation_number: r.confirmation_number, notes: rows.map((n: any) => ({ note: n.body, created_at: n.created_at })) };
  }

  async addNote(hotel: Hotel, confirmationNumber: string, body: string) {
    const text = (body ?? '').trim();
    if (!text) throw new BadRequestException('note is required');
    const r = await this.reservationByConfirmation(hotel, confirmationNumber);
    await this.db.execute(sql`insert into reservation_notes (property_id, reservation_id, body) values (${hotel.id}, ${r.id}, ${text})`);
    return this.notes(hotel, confirmationNumber);
  }

  async searchFaq(hotel: Hotel, query: string) {
    if (!query?.trim()) throw new BadRequestException('q is required');
    const { matches } = await this.faq.search(hotel.id, query);
    return { hotel: hotel.name, query, matches: matches.map((m: any) => ({ category: m.category, question: m.question, answer: m.answer })) };
  }
}
