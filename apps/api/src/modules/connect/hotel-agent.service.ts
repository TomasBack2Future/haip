import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DRIZZLE } from '../../database/database.module';
import type { ConnectPrincipal } from '../auth/api-key.guard';
import { FaqService } from '../faq/faq.service';
import { AvailabilityService } from '../reservation/availability.service';
import { ConnectBookingService } from './connect-booking.service';
import {
  MAX_ROOMS, type RoomTypeFacts, type StayEvaluation, evaluateStay, isIsoDate, maskEmail, nightlyTax, splitParty, stayNights,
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
    return {
      hotel: hotel.name, phone: p, found: rows.length > 0,
      guests: rows.map((g: any) => ({ first_name: g.first_name, last_name: g.last_name, email: maskEmail(g.email),
        reservations: g.reservations, last_departure: g.last_departure })),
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

  /** Book `rooms` rooms of one type; serialised per hotel and room type so concurrent agents cannot oversell. */
  async reserve(hotel: Hotel, input: ReservationInput) {
    if (!input.firstName?.trim() || !input.lastName?.trim()) throw new BadRequestException('first_name and last_name are required');
    if (!input.roomType?.trim()) throw new BadRequestException('room_type is required');
    const phone = await this.normalizePhone(input.phone);
    const key = `${hotel.id}:${input.roomType.trim().toLowerCase()}`;
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.reserveLocked(hotel, { ...input, phone }));
    this.locks.set(key, run.catch(() => undefined));
    return run;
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
      confirmations.push(booked.confirmationNumber);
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

  async searchFaq(hotel: Hotel, query: string) {
    if (!query?.trim()) throw new BadRequestException('q is required');
    const { matches } = await this.faq.search(hotel.id, query);
    return { hotel: hotel.name, query, matches: matches.map((m: any) => ({ category: m.category, question: m.question, answer: m.answer })) };
  }
}
