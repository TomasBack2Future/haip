import { describe, expect, it, vi } from 'vitest';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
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
});
