import { describe, expect, it } from 'vitest';
import { evaluateStay, maskEmail, nameMatches, nextConfirmationNumber, nightlyTax, splitParty, stayNights, type RoomTypeFacts } from './hotel-agent.logic';

const deluxe: RoomTypeFacts = {
  roomTypeId: 'dk', name: 'Deluxe King', code: 'DKG', maxOccupancy: 2, totalRooms: 4,
  ratePlanId: 'dk-bar', nightlyRate: '209.00', validFrom: null, validTo: '2026-12-31',
};
const all = (nights: string[], available = 4) => nights.map((date) => ({ date, available }));
const party = { rooms: 1, adults: 2, children: 0 };

describe('hotel agent rules', () => {
  it('counts occupied nights up to but excluding check-out', () => {
    expect(stayNights('2026-12-11', '2026-12-13')).toEqual(['2026-12-11', '2026-12-12']);
    expect(() => stayNights('2026-12-13', '2026-12-13')).toThrow(/after check_in/);
    expect(() => stayNights('2026-02-30', '2026-03-02')).toThrow(/YYYY-MM-DD/);
  });

  it('prices a stay with 12.5% hotel tax on the subtotal, as the hotel brief and HAIP booking do', () => {
    expect(nightlyTax('169.00', 12.5).toFixed(2)).toBe('21.13');
    const nights = stayNights('2026-12-01', '2026-12-03');
    const r = evaluateStay(deluxe, nights, all(nights), new Set(), party, 12.5, 'USD');
    // Tax is applied to the stay subtotal once and the final amount rounded, as the hotel brief and HAIP booking do.
    expect(r).toMatchObject({ status: 'available', available_rooms: 4, nightly_rate: '209.00', nightly_tax: '26.13',
      nightly_total: '235.13', subtotal: '418.00', tax: '52.25', total: '470.25' });
  });

  it('marks a stop-sell night as sold out but not a stop-sell on the check-out date', () => {
    const through = stayNights('2026-12-11', '2026-12-13');
    expect(evaluateStay(deluxe, through, all(through), new Set(['2026-12-12']), party, 12.5, 'USD'))
      .toMatchObject({ status: 'sold_out', unavailable_nights: ['2026-12-12'], available_rooms: 0 });
    const before = stayNights('2026-12-11', '2026-12-12');
    expect(evaluateStay(deluxe, before, all(before), new Set(), party, 12.5, 'USD').status).toBe('available');
  });

  it('reports nights after the bookable window as not open and gives no price', () => {
    const nights = stayNights('2026-12-31', '2027-01-02');
    expect(evaluateStay(deluxe, nights, all(nights), new Set(), party, 12.5, 'USD'))
      .toMatchObject({ status: 'not_open', not_open_nights: ['2027-01-01'], total: null });
  });

  it('is sold out when fewer rooms remain than requested, and over capacity beyond max occupancy', () => {
    const nights = stayNights('2026-12-01', '2026-12-02');
    expect(evaluateStay(deluxe, nights, all(nights, 1), new Set(), { rooms: 2, adults: 2, children: 0 }, 12.5, 'USD').status).toBe('sold_out');
    expect(evaluateStay(deluxe, nights, all(nights), new Set(), { rooms: 1, adults: 2, children: 1 }, 12.5, 'USD').status).toBe('over_capacity');
  });

  it('splits a party across rooms with an adult in each', () => {
    expect(splitParty(2, 3, 1)).toEqual([{ adults: 2, children: 1 }, { adults: 1, children: 0 }]);
    expect(() => splitParty(3, 2, 0)).toThrow(/adult/);
  });

  it('masks guest email for phone lookups', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@example.com');
    expect(maskEmail(null)).toBeNull();
  });

  it('verifies a spoken name against first, last or full name only', () => {
    expect(nameMatches(' patrick ', 'Patrick', 'Demo')).toBe(true);
    expect(nameMatches('Patrick  Demo', 'Patrick', 'Demo')).toBe(true);
    expect(nameMatches('demo', 'Patrick', 'Demo')).toBe(true);
    expect(nameMatches('Pat', 'Patrick', 'Demo')).toBe(false);
    expect(nameMatches('', 'Patrick', 'Demo')).toBe(false);
  });

  it('issues short confirmation numbers after the highest one already used', () => {
    expect(nextConfirmationNumber('AH-', [], 1001)).toBe('AH-1001');
    expect(nextConfirmationNumber('AH-', ['AH-1001', 'AH-1027', 'HAIP-XYZ', 'AH-12x'], 1001)).toBe('AH-1028');
  });
});
