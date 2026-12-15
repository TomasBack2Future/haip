import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { HotelAgentService } from './hotel-agent.service';

const HOTEL_ID = 'a0000002-0000-4000-a000-000000000002';
const property = {
  id: HOTEL_ID, name: 'Agora Hotel', address_line_1: '1280 Harbor Bay Parkway', city: 'San Diego', state_province: 'CA',
  postal_code: '92101', country_code: 'US', timezone: 'America/Los_Angeles', currency_code: 'USD',
  check_in_time: '15:00', check_out_time: '11:00', settings: { taxRate: 12.5 },
};
const deluxeRow = {
  id: 'dk', name: 'Deluxe King', code: 'DKG', max_occupancy: 2, total_rooms: 4, rate_plan_id: 'dk-bar', base_amount: '209.00',
  valid_from: null, valid_to: '2026-12-31', amenities: [],
};

/** db.execute answers by recognising which query the service sent. */
function makeDb(state: { booked: number; closed?: Array<{ s: string; e: string }> }, props = [property]) {
  const text = (q: any) => JSON.stringify(q?.queryChunks ?? q);
  return {
    execute: vi.fn(async (q: any) => {
      const s = text(q);
      if (s.includes('from properties')) return props;
      if (s.includes('haip_us_phone(') && s.includes(' as p')) return [{ p: '6195550101' }];
      if (s.includes('from room_types rt')) return [deluxeRow];
      if (s.includes('from rate_restrictions')) return (state.closed ?? []).map((c) => ({ rate_plan_id: 'dk-bar', ...c }));
      return [];
    }),
  };
}

function makeService(state: { booked: number; closed?: Array<{ s: string; e: string }> }, props?: any[]) {
  const db = makeDb(state, props);
  const booking = { book: vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); state.booked++; return { confirmationNumber: `HAIP-${state.booked}` }; }) };
  const service = new HotelAgentService(db as any, booking as any, { search: vi.fn() } as any);
  // Inventory: 4 Deluxe King rooms, minus what has been booked so far.
  (service as any).availability = {
    searchAvailability: vi.fn(async (_p: string, checkIn: string, checkOut: string) => {
      const out = [];
      for (let d = Date.parse(`${checkIn}T00:00:00Z`); d < Date.parse(`${checkOut}T00:00:00Z`); d += 86_400_000) {
        out.push({ roomTypeId: 'dk', date: new Date(d).toISOString().slice(0, 10), available: Math.max(0, 4 - state.booked) });
      }
      return out;
    }),
  };
  return { service, booking };
}

const stay = { roomType: 'Deluxe King', checkIn: '2026-12-01', checkOut: '2026-12-03', rooms: 1, adults: 2, children: 0,
  firstName: 'Jane', lastName: 'Doe', phone: '(619) 555-0101' };

describe('HotelAgentService', () => {
  it('resolves a hotel by name, case-insensitively', async () => {
    const { service } = makeService({ booked: 0 });
    await expect(service.resolve('  agora hotel ')).resolves.toMatchObject({ id: HOTEL_ID, taxPercent: 12.5 });
  });

  it('rejects an unknown hotel and a key that belongs to another hotel', async () => {
    await expect(makeService({ booked: 0 }, []).service.resolve('Nowhere Inn')).rejects.toBeInstanceOf(NotFoundException);
    await expect(makeService({ booked: 0 }).service.resolve('Agora Hotel', { scope: 'property', propertyId: 'other' }))
      .rejects.toBeInstanceOf(ForbiddenException);
    await expect(makeService({ booked: 0 }).service.resolve('Agora Hotel', { scope: 'property', propertyId: HOTEL_ID })).resolves.toBeTruthy();
  });

  it('only exposes the stored booking contact to a property verification credential', async () => {
    const row = { confirmation_number: 'AH-1003', first_name: 'Robin', last_name: 'Lee', contact_phone: '+12025550142' };
    const db = { execute: vi.fn().mockResolvedValue([row]) };
    const service = new HotelAgentService(db as any, {} as any, {} as any);
    const hotel = await makeService({ booked: 0 }).service.resolve('Agora Hotel');
    vi.spyOn(service, 'resolve').mockResolvedValue(hotel);
    const principal = { scope: 'property' as const, propertyId: HOTEL_ID, reservationContact: true };
    for (const denied of [undefined, { scope: 'platform' as const }, { ...principal, reservationContact: false }]) {
      await expect(service.verificationContact('Agora Hotel', denied, 'Robin Lee', 'AH-1003')).rejects.toThrow();
    }
    expect(db.execute).not.toHaveBeenCalled();
    const find = (name = 'Robin Lee') => service.verificationContact('Agora Hotel', principal, name, 'AH-1003');
    await expect(find()).resolves.toEqual({ matched: true, confirmation_number: 'AH-1003', contact_phone: row.contact_phone });
    await expect(find('Other Guest')).resolves.toEqual({ matched: false });
    const bySuffix = (suffix: string, date?: string) =>
      service.verificationContact('Agora Hotel', principal, 'Robin Lee', undefined, suffix, date);
    await expect(bySuffix('1003')).rejects.toThrow(BadRequestException);
    await expect(bySuffix('003', '2027-03-09')).rejects.toThrow(BadRequestException);
    await expect(bySuffix('1003', '2027-03-09')).resolves.toMatchObject({ matched: true, confirmation_number: 'AH-1003' });
    db.execute.mockResolvedValueOnce([row, { ...row, confirmation_number: 'BB-1003' }]);
    await expect(bySuffix('1003', '2027-03-09')).resolves.toEqual({ matched: false });
    for (const rows of [[], [row, row], [{ ...row, contact_phone: null }]]) {
      db.execute.mockResolvedValueOnce(rows);
      await expect(find()).resolves.toEqual({ matched: false });
    }
  });

  it('refuses to book a sold-out stay without creating a reservation', async () => {
    const { service, booking } = makeService({ booked: 0, closed: [{ s: '2026-12-02', e: '2026-12-02' }] });
    const hotel = await service.resolve('Agora Hotel');
    await expect(service.reserve(hotel, stay)).rejects.toBeInstanceOf(ConflictException);
    expect(booking.book).not.toHaveBeenCalled();
  });

  it('books each room separately and reports the remaining inventory', async () => {
    const state = { booked: 0 };
    const { service, booking } = makeService(state);
    const hotel = await service.resolve('Agora Hotel');
    const result = await service.reserve(hotel, { ...stay, rooms: 2, adults: 3, children: 1 });
    expect(booking.book).toHaveBeenCalledTimes(2);
    expect((booking.book.mock.calls[0] as any[])[0]).toMatchObject({ propertyId: HOTEL_ID, ratePlanId: 'dk-bar', adults: 2, children: 1, guestPhone: '6195550101' });
    expect(result).toMatchObject({ status: 'confirmed', confirmation_numbers: ['HAIP-1', 'HAIP-2'], total: '940.50', remaining_rooms_for_stay: 2 });
  });

  it('never sells the same last room to two concurrent callers', async () => {
    const state = { booked: 3 };
    const { service, booking } = makeService(state);
    const hotel = await service.resolve('Agora Hotel');
    const results = await Promise.allSettled([service.reserve(hotel, stay), service.reserve(hotel, { ...stay, firstName: 'John' })]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(booking.book).toHaveBeenCalledTimes(1);
  });

  describe('existing reservations', () => {
    const existing = {
      id: 'res-1', status: 'confirmed', check_in: '2026-12-02', check_out: '2026-12-05', nights: 3, adults: 2, children: 0,
      room_type_id: 'dk', rate_plan_id: 'dk-bar', room_id: 'room-401', total: '705.38', currency_code: 'USD', special_requests: null,
      confirmation_number: 'AH-1003', first_name: 'Patrick', last_name: 'Demo', room_type: 'Deluxe King', room_number: '401',
    };
    function withReservation(reservation: any, extra: (s: string) => any = () => undefined) {
      const state = { booked: 0 };
      const { service, booking } = makeService(state);
      const db: any = (service as any).db;
      const base = db.execute.getMockImplementation();
      const updates: string[] = [];
      db.execute.mockImplementation(async (q: any) => {
        const s = JSON.stringify(q?.queryChunks ?? q);
        const handled = extra(s);
        if (handled !== undefined) return handled;
        if (s.includes('r.special_requests, b.confirmation_number')) return reservation ? [reservation] : [];
        if (s.includes('from reservations where room_id')) return [];
        if (s.includes('update reservations')) { updates.push(s); return []; }
        return base(q);
      });
      db.transaction = vi.fn(async (fn: any) => fn({ execute: db.execute, insert: () => ({ values: async () => undefined }) }));
      (booking as any).cancel = vi.fn(async () => ({ cancellationNumber: 'CXL-1', penaltyApplied: false, penaltyAmount: 0, refundAmount: 705.38 }));
      return { service, booking, db, updates };
    }

    it('needs a second factor and reveals nothing for the wrong name', async () => {
      const { service } = withReservation(existing, (s) => s.includes('order by r.arrival_date limit 20')
        ? [{ confirmation_number: 'AH-1003', first_name: 'Patrick', last_name: 'Demo' }] : undefined);
      const hotel = await service.resolve('Agora Hotel');
      await expect(service.verify(hotel, { name: 'Patrick' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.verify(hotel, { name: 'Somebody', confirmationNumber: 'AH-1003' })).resolves.toMatchObject({ verified: false, reservations: [] });
    });

    it('re-checks a change without counting the reservation itself and stores the tax-inclusive total', async () => {
      const { service, updates } = withReservation(existing);
      const hotel = await service.resolve('Agora Hotel');
      const avail = (service as any).availability.searchAvailability;
      const result = await service.modify(hotel, 'ah-1003', { checkOut: '2026-12-06' });
      expect(avail).toHaveBeenLastCalledWith(HOTEL_ID, '2026-12-02', '2026-12-06', 'dk', undefined, { excludeReservationId: 'res-1' });
      expect(result).toMatchObject({ status: 'modified', nights: 4, subtotal: '836.00', tax: '104.50', total: '940.50', price_difference: '235.12' });
      expect(updates[0]).toContain('940.50');
    });

    it('refuses to change a cancelled reservation and cancels through HAIP', async () => {
      const { service, booking } = withReservation({ ...existing, status: 'cancelled' });
      const hotel = await service.resolve('Agora Hotel');
      await expect(service.modify(hotel, 'AH-1003', { adults: 1 })).rejects.toBeInstanceOf(ConflictException);
      await expect(service.cancel(hotel, 'AH-1003')).resolves.toMatchObject({ already_cancelled: true });
      expect((booking as any).cancel).not.toHaveBeenCalled();
      const live = withReservation(existing);
      const result = await live.service.cancel(await live.service.resolve('Agora Hotel'), 'AH-1003', 'plans changed');
      expect((live.booking as any).cancel).toHaveBeenCalledWith('AH-1003', 'plans changed');
      expect(result).toMatchObject({ status: 'cancelled', cancellation_number: 'CXL-1', refund_amount: '705.38' });
    });

    it('gives a new booking the next short confirmation number', async () => {
      const issued = [{ confirmation_number: 'AH-1026' }, { confirmation_number: 'AH-1027' }];
      const { service } = withReservation(existing, (s) => s.includes("confirmation_number like") ? issued
        : s.includes('update bookings set confirmation_number') ? [{ confirmation_number: 'AH-1028' }] : undefined);
      const hotel = { ...(await service.resolve('Agora Hotel')), confirmationPrefix: 'AH-', confirmationStart: 1001 };
      const result = await service.reserve(hotel, stay);
      expect(result.confirmation_numbers).toEqual(['AH-1028']);
    });
  });
});

describe('booking-bound phone and suffix lookup', () => {
  const grant = { scope: 'property' as const, propertyId: HOTEL_ID, reservationContact: true };
  const row = { confirmation_number: 'HA-AB12', room_type: 'Queen', status: 'confirmed' };
  const limit = vi.fn().mockResolvedValue([row]);
  const query = { from: vi.fn().mockReturnThis(), innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(), limit };
  const db = { select: vi.fn(() => query) };
  const service = new HotelAgentService(db as any, {} as any, {} as any);
  vi.spyOn(service, 'resolve').mockResolvedValue({ id: HOTEL_ID, timezone: 'UTC', checkInTime: '15:00' } as any);
  it('requires both full credentials and a scoped grant before a read', async () => {
    for (const denied of [undefined, { scope: 'platform' as const }, { ...grant, reservationContact: false }]) {
      await expect(service.lookupStay('Hotel', denied, '2025550142', 'ab12')).rejects.toThrow();
    }
    for (const [phone, suffix] of [['0142', 'ab12'], ['2025550142', '123'], ['2025550142', 'ab%2']] as const) {
      await expect(service.lookupStay('Hotel', grant, phone, suffix)).rejects.toThrow();
    }
    expect(db.select).not.toHaveBeenCalled();
  });
  it('returns a single scoped snapshot, failing closed on no match or ambiguity', async () => {
    const lookup = () => service.lookupStay('Hotel', grant, '+12025550142', 'ab12');
    await expect(lookup()).resolves.toEqual({matched: true, reservation: row, timezone: 'UTC', check_in_time: '15:00'});
    expect(limit).toHaveBeenCalledWith(2);
    for (const rows of [[], [row, row]]) {
      limit.mockResolvedValueOnce(rows);
      await expect(lookup()).resolves.toEqual({matched: false});
    }
  });
});
