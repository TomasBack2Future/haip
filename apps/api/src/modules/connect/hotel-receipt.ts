import { createHash } from 'node:crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { auditLogs, bookings, reservations, roomTypes } from '@telivityhaip/database';
import { EmailService } from '../agent/guest-comms/email.service';
import { receiptAddress, ReceiptEmailProvider } from '../agent/guest-comms/providers/receipt-email.provider';
import type { Hotel } from './hotel-agent.service';

const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
type Status = 'accepted' | 'not_sent' | 'unknown';
type Binding = { session: string; operation: string };

export class HotelReceipt {
  constructor(private readonly db: any, private readonly email = new EmailService([new ReceiptEmailProvider()])) {}

  private async order(db: any, propertyId: string, confirmation: string) {
    const [row] = await db.select({
      id: reservations.id, bookingId: bookings.id, phone: bookings.contactPhone, number: bookings.confirmationNumber, room: roomTypes.name,
      arrival: reservations.arrivalDate, departure: reservations.departureDate,
      total: reservations.totalAmount, currency: reservations.currencyCode,
    }).from(reservations)
      .innerJoin(bookings, eq(bookings.id, reservations.bookingId))
      .innerJoin(roomTypes, eq(roomTypes.id, reservations.roomTypeId))
      .where(and(eq(reservations.propertyId, propertyId), eq(bookings.propertyId, propertyId),
        eq(roomTypes.propertyId, propertyId), eq(bookings.confirmationNumber, confirmation),
        eq(reservations.status, 'confirmed'))).limit(1).for('update');
    return row;
  }

  async bind(propertyId: string, number: string, binding: Binding) {
    const order = await this.order(this.db, propertyId, number);
    if (!order) return;
    await this.db.insert(auditLogs).values({ propertyId, entityType: 'reservation', entityId: order.id,
      action: 'receipt.eligible', description: hash(binding.session, binding.operation, JSON.stringify(order)) });
  }

  async request(hotel: Hotel, number: string, binding: Binding, address: string): Promise<{status: Status}> {
    if (!receiptAddress(address)) throw new BadRequestException('Unsupported recipient');
    if (!binding.session || !binding.operation) throw new ForbiddenException();
    const propertyId = hotel.id;
    const claim = await this.db.transaction(async (tx: any) => {
      // Lock only while claiming. A crash between the claim and acceptance stays unknown.
      const row = await this.order(tx, propertyId, number);
      if (!row) throw new ForbiddenException();
      const scope = { propertyId, entityType: 'reservation', entityId: row.id };
      const eligible = hash(binding.session, binding.operation, JSON.stringify(row));
      const intent = hash(propertyId, row.id, 'booking-confirmation', address.toLowerCase());
      const events: {action: string; description: string}[] = await tx.select({
        action: auditLogs.action, description: auditLogs.description,
      }).from(auditLogs).where(and(eq(auditLogs.propertyId, propertyId), eq(auditLogs.entityType, 'reservation'),
        eq(auditLogs.entityId, row.id)));
      if (!events.some(e => e.action === 'receipt.eligible' && e.description === eligible)) throw new ForbiddenException();
      const previous = events.find(e => e.action === 'receipt.claimed');
      if (previous) {
        if (previous.description !== intent) throw new ForbiddenException();
        const status: Status = events.some(e => e.action === 'receipt.accepted') ? 'accepted'
          : events.some(e => e.action === 'receipt.not_sent') ? 'not_sent' : 'unknown';
        return { status };
      }
      await tx.insert(auditLogs).values({ ...scope, action: 'receipt.claimed', description: intent });
      return { row, scope, intent };
    });
    if ('status' in claim) return { status: claim.status };
    const { row, scope, intent } = claim;
    let status: Status = 'not_sent';
    if (this.email.isConfigured()) {
      const result = await this.email.send({
        to: address, subject: 'Your hotel reservation confirmation', html: '', idempotencyKey: intent,
        text: [hotel.name, 'Reservation confirmed', 'Confirmation number: ' + row.number,
          'Room: ' + row.room, 'Check-in: ' + row.arrival, 'Check-out: ' + row.departure,
          'Total: ' + row.currency + ' ' + row.total].join('\n'),
      }, { maxAttempts: 1, redactRecipient: true });
      status = result.status === 'sent' ? 'accepted' : result.status === 'notSent' ? 'not_sent' : 'unknown';
    }
    await this.db.transaction(async (tx: any) => {
      if (status === 'accepted' && row.bookingId && row.phone) {
        // Persist only a confirmed recipient for this property and this exact booking contact.
        await tx.update(bookings).set({ voiceReceiptEmail: address }).where(and(
          eq(bookings.propertyId, propertyId), eq(bookings.id, row.bookingId), eq(bookings.contactPhone, row.phone)));
      }
      await tx.insert(auditLogs).values({ ...scope, action: 'receipt.' + status, description: intent });
    });
    return { status };
  }
}
