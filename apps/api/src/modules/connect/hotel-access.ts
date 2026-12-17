import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { auditLogs, bookings, guests, hotelVoiceAccess as access, reservations, roomTypes } from '@telivityhaip/database';
import { EmailService } from '../agent/guest-comms/email.service';
import { receiptAddress, ReceiptEmailProvider } from '../agent/guest-comms/providers/receipt-email.provider';
import type { Hotel } from './hotel-agent.service';

type Selector = { phone: string; confirmation_suffix?: string };
type MailStatus = 'accepted' | 'not_sent' | 'unknown';
type Proof = typeof access.$inferSelect;
const hash = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const minute = 60_000;

/** A caller number is a routing hint. Never return the stored address to a voice client. */
export class HotelAccess {
  private readonly sessionHash: string;
  constructor(private readonly db: any, private readonly hotel: Hotel, session: string,
    private readonly email = new EmailService([new ReceiptEmailProvider()]),
    private readonly secret = process.env['HOTEL_OTP_KEY'] ?? '') {
    if (!session?.trim() || session.length > 256) throw new ForbiddenException();
    this.sessionHash = hash(session);
  }

  private async find(db: any, filter: Selector | { id: string }, lock = false) {
    const byId = 'id' in filter;
    if (!byId && (!/^(?:\+?1)?[2-9]\d{2}[2-9]\d{6}$/.test(filter.phone) ||
      (filter.confirmation_suffix !== undefined && !/^[A-Za-z0-9]{4}$/.test(filter.confirmation_suffix)))) {
      throw new BadRequestException('Invalid stay selector');
    }
    const query = db.select({
      id: reservations.id, phone: bookings.contactPhone, address: bookings.voiceReceiptEmail,
      first: guests.firstName, guest: guests.id, confirmation_number: bookings.confirmationNumber,
      status: reservations.status, room_type: roomTypes.name, check_in: reservations.arrivalDate,
      check_out: reservations.departureDate, nights: reservations.nights, adults: reservations.adults,
      children: reservations.children, total: reservations.totalAmount, currency: reservations.currencyCode,
    }).from(reservations).innerJoin(bookings, eq(bookings.id, reservations.bookingId))
      .innerJoin(guests, eq(guests.id, reservations.guestId)).innerJoin(roomTypes, eq(roomTypes.id, reservations.roomTypeId))
      .where(and(eq(reservations.propertyId, this.hotel.id), eq(bookings.propertyId, this.hotel.id),
        eq(roomTypes.propertyId, this.hotel.id), eq(guests.isDeleted, false),
        inArray(reservations.status, ['confirmed', 'checked_in']),
        byId ? eq(reservations.id, filter.id) : sql`haip_us_phone(${bookings.contactPhone}) = haip_us_phone(${filter.phone})`,
        !byId && filter.confirmation_suffix ? sql`right(${bookings.confirmationNumber},4) = ${filter.confirmation_suffix.toUpperCase()}` : undefined))
      .limit(2);
    const rows = await (lock ? query.for('update') : query);
    return rows.length === 1 ? rows[0] : null;
  }

  private contact(row: any) {
    return hash(this.hotel.id, row.id, row.guest, row.phone, row.address, row.confirmation_number);
  }

  async identify(filter: Selector) {
    const row = await this.find(this.db, {phone:filter.phone,confirmation_suffix:filter.confirmation_suffix});
    if (!row) return { status: 'unresolved' };
    if (!receiptAddress(row.address)) return { status: 'no_email', first_name: row.first };
    if (this.secret.length < 32 || !this.email.isConfigured()) return {status: 'unavailable'};
    return { status: 'eligible',
      first_name: row.first, selection: hash(this.sessionHash, this.contact(row)) };
  }

  private async mail(to: string, subject: string, text: string, idempotencyKey: string): Promise<MailStatus> {
    if (!receiptAddress(to) || !this.email.isConfigured()) return 'not_sent';
    try {
      const result = await this.email.send({ to, subject, text, html: '', idempotencyKey },
        { maxAttempts: 1, redactRecipient: true });
      return result.status === 'sent' ? 'accepted' : result.status === 'notSent' ? 'not_sent' : 'unknown';
    } catch { return 'unknown'; }
  }

  private where(id: string) {
    return and(eq(access.id, id), eq(access.propertyId, this.hotel.id), eq(access.sessionHash, this.sessionHash));
  }

  private mac(id: string, code: string) {
    return createHmac('sha256', this.secret).update(id + ':' + code).digest();
  }

  async send(filter: Selector, selection: string, requestId: string) {
    if (this.secret.length < 32 || !requestId || !selection) return { status: 'unavailable' };
    const propertyId = this.hotel.id;
    const id = randomUUID();
    const code = String(randomInt(10000)).padStart(4, '0');
    const requestHash = hash(selection, requestId);
    const claim = await this.db.transaction(async (tx: any) => {
      const row = await this.find(tx, {phone:filter.phone,confirmation_suffix:filter.confirmation_suffix}, true);
      if (!row || !receiptAddress(row.address) || selection !== hash(this.sessionHash, this.contact(row))) {
        return { status: 'unavailable' };
      }
      const scope = and(eq(access.propertyId, propertyId), eq(access.reservationId, row.id));
      const recent: Proof[] = await tx.select().from(access).where(and(scope,
        gt(access.createdAt, new Date(Date.now() - 15 * minute)))).orderBy(desc(access.createdAt));
      const prior = recent.find(p => p.sessionHash === this.sessionHash && p.requestHash === requestHash);
      if (prior) return prior.state === 'sent' && prior.expiresAt > new Date()
        ? { status: 'accepted', challenge_id: prior.id } : { status: 'already_requested' };
      if (recent.length >= 3 || recent.some(p => Date.now() - p.createdAt.getTime() < minute)) {
        return { status: 'rate_limited' };
      }
      await tx.update(access).set({ state: 'replaced', verifier: null })
        .where(and(scope, inArray(access.state, ['sending', 'sent'])));
      await tx.insert(access).values({ propertyId, reservationId: row.id, id, requestHash,
        sessionHash: this.sessionHash, contactHash: this.contact(row), state: 'sending',
        verifier: this.mac(id, code).toString('hex'), expiresAt: new Date(Date.now() + 5 * minute) });
      return { to: row.address };
    });
    if (!claim.to) return claim;
    const status = await this.mail(claim.to, 'Your hotel verification code',
      [this.hotel.name, 'Your verification code is ' + code + '. It expires in five minutes.',
        'Enter it on your phone keypad only. Do not read it aloud.'].join('\n'), id);
    const saved = await this.db.update(access).set(status === 'accepted' ? { state: 'sent' } :
      { state: status, verifier: null }).where(and(this.where(id), eq(access.state, 'sending'))).returning({id: access.id});
    return saved.length && status === 'accepted' ? { status, challenge_id: id } : { status: status === 'accepted' ? 'expired' : status };
  }

  async verify(id: string, digits: string) {
    if (!/^[0-9]{4}$/.test(digits) || this.secret.length < 32) return { status: 'invalid' };
    return this.db.transaction(async (tx: any) => {
      const [p]: Proof[] = await tx.select().from(access).where(this.where(id)).for('update');
      if (!p || p.state !== 'sent' || !p.verifier || p.expiresAt <= new Date()) return { status: 'expired' };
      const matched = timingSafeEqual(this.mac(id, digits), Buffer.from(p.verifier, 'hex'));
      const attempts = p.attempts + 1;
      if (!matched) {
        await tx.update(access).set(attempts >= 3 ? { attempts, state: 'locked', verifier: null } : { attempts })
          .where(this.where(id));
        return { status: attempts >= 3 ? 'locked' : 'incorrect' };
      }
      const row = await this.find(tx, { id: p.reservationId });
      if (!row || this.contact(row) !== p.contactHash) return { status: 'expired' };
      await tx.update(access).set({ state: 'verified', verifier: null, expiresAt: new Date(Date.now() + 10 * minute) })
        .where(this.where(id));
      await tx.insert(auditLogs).values({ propertyId: this.hotel.id, entityType: 'reservation',
        entityId: row.id, action: 'voice.verified', description: hash(id) });
      return this.details(row);
    });
  }

  private details(row: any) {
    const { id, phone, address, guest, first, ...reservation } = row;
    return { status: 'verified', reservation, timezone: this.hotel.timezone, check_in_time: this.hotel.checkInTime };
  }

  private async proof(tx: any, id: string, lock = false) {
    if (!id) throw new ForbiddenException();
    const query = tx.select().from(access).where(and(this.where(id), eq(access.state, 'verified'),
      gt(access.expiresAt, new Date())));
    const [p]: Proof[] = await (lock ? query.for('update') : query);
    if (!p) throw new ForbiddenException();
    const row = await this.find(tx, { id: p.reservationId }, lock);
    if (!row || this.contact(row) !== p.contactHash) throw new ForbiddenException();
    return { p, row };
  }

  async read(id: string, number?: string) {
    const { row } = await this.proof(this.db, id);
    if (number && row.confirmation_number !== number) throw new ForbiddenException();
    return this.details(row);
  }

  async bindChange(tx: any, id: string, number: string, operation: string) {
    const { row, p } = await this.proof(tx, id, true);
    if (row.confirmation_number !== number || !operation) throw new ForbiddenException();
    // A retry must not reset the delivery claim or commit another change.
    if (p.changeOperation === hash(operation)) throw new ConflictException('Change already recorded');
    await tx.update(access).set({ changeOperation: hash(operation), changeSnapshot: hash(JSON.stringify(row)),
      mailStatus: null }).where(this.where(id));
  }

  async confirmation(id: string, operation: string) {
    const claim = await this.db.transaction(async (tx: any) => {
      const { row, p } = await this.proof(tx, id, true);
      if (p.changeOperation !== hash(operation) || p.changeSnapshot !== hash(JSON.stringify(row))) throw new ForbiddenException();
      if (p.mailStatus) return { status: p.mailStatus };
      await tx.update(access).set({ mailStatus: 'unknown' }).where(this.where(id));
      return { row };
    });
    if (!claim.row) return claim;
    const row = claim.row;
    const status = await this.mail(row.address, 'Your updated hotel reservation',
      [this.hotel.name, 'Reservation updated', 'Confirmation number: ' + row.confirmation_number,
        'Room: ' + row.room_type, 'Check-in: ' + row.check_in, 'Check-out: ' + row.check_out,
        'Total: ' + row.currency + ' ' + row.total].join('\n'), hash(id, operation));
    await this.db.update(access).set({ mailStatus: status }).where(and(this.where(id), eq(access.changeOperation, hash(operation))));
    return { status };
  }
}
