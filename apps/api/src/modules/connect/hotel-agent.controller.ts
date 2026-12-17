import { BadRequestException, ForbiddenException, Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsInt, IsUUID, Matches, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiKeyGuard, type ConnectPrincipal } from '../auth/api-key.guard';
import { Public } from '../auth/public.decorator';
import { MAX_ROOMS } from './hotel-agent.logic';
import { HotelAgentService } from './hotel-agent.service';

class VoiceContact {
  @IsString() @Matches(/^(?:\+?1)?[2-9]\d{2}[2-9]\d{6}$/) phone!: string;
  @IsOptional() @IsString() @Matches(/^[A-Za-z0-9]{4}$/) confirmation_suffix?: string;
}

class SendCode extends VoiceContact {
  @IsString() @Length(64, 64) selection!: string;
  @IsString() @Length(1, 128) request_id!: string;
}

class Challenge {
  @IsUUID() challenge_id!: string;
}

class CheckCode extends Challenge {
  @IsString() @Matches(/^[0-9]{4}$/) digits!: string;
}

class ChangeReceipt extends Challenge {
  @IsString() @Length(1, 128) operation!: string;
}

class StayLookupBody {
  @IsString() @Length(10, 12) phone!: string;
  @IsString() @Length(4, 4) confirmation_suffix!: string;
}

class ReserveBody {
  @IsString() @Length(1, 100) room_type!: string;
  @IsString() @Length(10, 10) check_in!: string;
  @IsString() @Length(10, 10) check_out!: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(MAX_ROOMS) @IsOptional() rooms?: number;
  @Type(() => Number) @IsInt() @Min(1) @Max(40) adults!: number;
  @Type(() => Number) @IsInt() @Min(0) @Max(40) @IsOptional() children?: number;
  @IsString() @Length(1, 100) first_name!: string;
  @IsString() @Length(1, 100) last_name!: string;
  @IsString() @Length(7, 30) phone!: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @Length(0, 500) special_requests?: string;
}

class ModifyBody {
  @IsOptional() @IsUUID() challenge_id?: string;
  @IsOptional() @IsString() @Length(10, 10) check_in?: string;
  @IsOptional() @IsString() @Length(10, 10) check_out?: string;
  @IsOptional() @IsString() @Length(1, 100) room_type?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(40) adults?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(40) children?: number;
  @IsOptional() @IsString() @Length(0, 500) special_requests?: string;
}

class CancelBody {
  @IsOptional() @IsUUID() challenge_id?: string;
  @IsOptional() @IsString() @Length(0, 300) reason?: string;
}

class NoteBody {
  @IsString() @Length(1, 1000) note!: string;
}

type Req = { connect?: ConnectPrincipal; headers?: Record<string, string> };

class ReceiptBody {
  @IsString() @Length(1, 80) confirmation_number!: string;
  @IsString() @Length(1, 128) booking_operation!: string;
  @IsString() @Length(1, 254) address!: string;
  @IsString() intent!: string;
}

function int(value: string | undefined, name: string, fallback?: number): number {
  if (value === undefined || value === '') {
    if (fallback === undefined) throw new BadRequestException(`${name} is required`);
    return fallback;
  }
  const n = Number(value);
  if (!Number.isInteger(n)) throw new BadRequestException(`${name} must be a whole number`);
  return n;
}

/**
 * Agent API addressed by hotel name: /api/v1/connect/hotels/{hotel name}/...
 * A property-scoped key may only address its own hotel; a platform key may address any.
 */
@ApiTags('Connect — hotel agent API')
@ApiSecurity('api-key')
@Public()
@UseGuards(ApiKeyGuard)
@Controller('connect/hotels/:hotelName')
export class HotelAgentController {
  constructor(private readonly hotels: HotelAgentService) {}

  @Get()
  @ApiOperation({ summary: 'Hotel information, policies and room types' })
  async info(@Param('hotelName') name: string, @Req() req: Req) {
    return this.hotels.info(await this.hotels.resolve(name, req.connect));
  }

  @Get('room-types')
  @ApiOperation({ summary: 'Room types with inventory, beds, occupancy and nightly price including tax' })
  async roomTypes(@Param('hotelName') name: string, @Req() req: Req) {
    const hotel = await this.hotels.resolve(name, req.connect);
    return { hotel: hotel.name, room_types: await this.hotels.roomTypes(hotel) };
  }

  @Get('availability')
  @ApiOperation({ summary: 'Availability and stay price per room type for every occupied night' })
  async availability(
    @Param('hotelName') name: string, @Req() req: Req,
    @Query('check_in') checkIn: string, @Query('check_out') checkOut: string,
    @Query('adults') adults?: string, @Query('children') children?: string,
    @Query('rooms') rooms?: string, @Query('room_type') roomType?: string,
  ) {
    const hotel = await this.hotels.resolve(name, req.connect);
    return { hotel: hotel.name, ...(await this.hotels.checkAvailability(hotel, {
      checkIn, checkOut, adults: int(adults, 'adults', 1), children: int(children, 'children', 0), rooms: int(rooms, 'rooms', 1),
      ...(roomType ? { roomType } : {}),
    })) };
  }

  @Get('rooms/status')
  @ApiOperation({ summary: 'Booked and available rooms per type for one night, plus each physical room' })
  async roomStatus(@Param('hotelName') name: string, @Req() req: Req, @Query('date') date: string) {
    return this.hotels.roomStatus(await this.hotels.resolve(name, req.connect), date);
  }

  @Post('reservations')
  @HttpCode(201)
  @ApiOperation({ summary: 'Book rooms; each booked room reduces the remaining inventory for the stay' })
  async reserve(@Param('hotelName') name: string, @Req() req: Req, @Body() body: ReserveBody) {
    const hotel = await this.hotels.resolve(name, req.connect);
    const session = req.headers?.['x-harness-session-id'];
    const operation = req.headers?.['idempotency-key'];
    return this.hotels.reserve(hotel, {
      roomType: body.room_type, checkIn: body.check_in, checkOut: body.check_out, rooms: body.rooms ?? 1,
      adults: body.adults, children: body.children ?? 0, firstName: body.first_name, lastName: body.last_name,
      phone: body.phone, ...(body.email ? { email: body.email } : {}),
      ...(body.special_requests ? { specialRequests: body.special_requests } : {}),
    }, session && operation ? {session, operation} : undefined);
  }

  @Post('reservations/confirmation-email')
  @HttpCode(200)
  @ApiOperation({ summary: 'Request one internal confirmation for a reservation created on this call' })
  async receipt(@Param('hotelName') name: string, @Req() req: Req, @Body() body: ReceiptBody) {
    if (body.intent !== 'booking-confirmation') throw new BadRequestException('Invalid intent');
    return this.hotels.sendReceipt(await this.hotels.resolve(name, req.connect), body.confirmation_number,
      req.headers?.['x-harness-session-id'] ?? '', body.booking_operation, body.address);
  }

  @Post('reservations/access/identify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Resolve a first name only for a unique active contact' })
  async voiceIdentify(@Param('hotelName') name: string, @Req() req: Req, @Body() body: VoiceContact) {
    const hotel = await this.hotels.resolve(name, req.connect);
    return this.hotels.voice(hotel, req.connect, req.headers?.['x-harness-session-id']).identify(body);
  }

  @Post('reservations/access/send')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send one code to the previously confirmed booking address' })
  async voiceSend(@Param('hotelName') name: string, @Req() req: Req, @Body() body: SendCode) {
    const hotel = await this.hotels.resolve(name, req.connect);
    return this.hotels.voice(hotel, req.connect, req.headers?.['x-harness-session-id']).send(body, body.selection, body.request_id);
  }

  @Post('reservations/access/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'Redeem one keypad input for this call' })
  async voiceVerify(@Param('hotelName') name: string, @Req() req: Req, @Body() body: CheckCode) {
    const hotel = await this.hotels.resolve(name, req.connect);
    return this.hotels.voice(hotel, req.connect, req.headers?.['x-harness-session-id']).verify(body.challenge_id, body.digits);
  }

  @Post('reservations/access/read')
  @HttpCode(200)
  @ApiOperation({ summary: 'Refresh the reservation authorized on this call' })
  async voiceRead(@Param('hotelName') name: string, @Req() req: Req, @Body() body: Challenge) {
    const hotel = await this.hotels.resolve(name, req.connect);
    return this.hotels.voice(hotel, req.connect, req.headers?.['x-harness-session-id']).read(body.challenge_id);
  }

  @Post('reservations/access/confirmation')
  @HttpCode(200)
  @ApiOperation({ summary: 'Request one confirmation for this completed change' })
  async voiceConfirmation(@Param('hotelName') name: string, @Req() req: Req, @Body() body: ChangeReceipt) {
    const hotel = await this.hotels.resolve(name, req.connect);
    return this.hotels.voice(hotel, req.connect, req.headers?.['x-harness-session-id']).confirmation(body.challenge_id, body.operation);
  }

  @Post('reservations/lookup')
  @HttpCode(200)
  @ApiOperation({ summary: 'Read one active reservation by its bound phone and confirmation ending' })
  async lookupStay(@Param('hotelName') hotel: string, @Req() req: Req, @Body() body: StayLookupBody) {
    // Voice calls must use the call-bound keypad challenge, including legacy clients.
    if (req.headers?.['x-harness-session-id']) throw new ForbiddenException();
    return this.hotels.lookupStay(hotel, req.connect, body.phone, body.confirmation_suffix);
  }

  @Get('reservations/verification-contact')
  @ApiOperation({ summary: 'Resolve the contact bound to one booking for the authorized hotel verification service' })
  async verificationContact(
    @Param('hotelName') hotel: string, @Req() req: Req,
    @Query('name') name: string, @Query('confirmation_number') confirmation?: string,
    @Query('confirmation_suffix') suffix?: string, @Query('check_in') checkIn?: string,
  ) {
    return this.hotels.verificationContact(hotel, req.connect, name, confirmation, suffix, checkIn);
  }

  @Get('reservations/verify')
  @ApiOperation({ summary: 'Two-factor lookup: name plus confirmation number, arrival date or phone last four digits' })
  async verify(
    @Param('hotelName') name: string, @Req() req: Req, @Query('name') guestName: string,
    @Query('confirmation_number') confirmationNumber?: string, @Query('check_in') checkIn?: string, @Query('phone_last4') phoneLast4?: string,
  ) {
    return this.hotels.verify(await this.hotels.resolve(name, req.connect), {
      name: guestName, ...(confirmationNumber ? { confirmationNumber } : {}), ...(checkIn ? { checkIn } : {}), ...(phoneLast4 ? { phoneLast4 } : {}),
    });
  }

  @Patch('reservations/:confirmationNumber')
  @ApiOperation({ summary: 'Change dates, room type, guests or requests; re-checked like a new booking' })
  async modify(@Param('hotelName') name: string, @Param('confirmationNumber') confirmation: string, @Req() req: Req, @Body() body: ModifyBody) {
    if (!Object.entries(body).some(([key, v]) => key !== 'challenge_id' && v !== undefined)) throw new BadRequestException('Nothing to change');
    const hotel = await this.hotels.resolve(name, req.connect);
    const session = req.headers?.['x-harness-session-id'];
    const proof = session || body.challenge_id ? {
      access: this.hotels.voice(hotel, req.connect, session), id: body.challenge_id ?? '',
      operation: req.headers?.['idempotency-key'] ?? '',
    } : undefined;
    if (proof) await proof.access.read(proof.id, confirmation);
    return this.hotels.modify(hotel, confirmation, {
      ...(body.check_in ? { checkIn: body.check_in } : {}), ...(body.check_out ? { checkOut: body.check_out } : {}),
      ...(body.room_type ? { roomType: body.room_type } : {}), ...(body.adults !== undefined ? { adults: body.adults } : {}),
      ...(body.children !== undefined ? { children: body.children } : {}),
      ...(body.special_requests !== undefined ? { specialRequests: body.special_requests } : {}),
    }, proof);
  }

  @Post('reservations/:confirmationNumber/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel a reservation under the hotel cancellation policy' })
  async cancel(@Param('hotelName') name: string, @Param('confirmationNumber') confirmation: string, @Req() req: Req, @Body() body: CancelBody) {
    const hotel = await this.hotels.resolve(name, req.connect);
    const session = req.headers?.['x-harness-session-id'];
    if (session || body?.challenge_id) {
      await this.hotels.voice(hotel, req.connect, session).read(body?.challenge_id ?? '', confirmation);
    }
    return this.hotels.cancel(hotel, confirmation, body?.reason);
  }

  @Get('reservations/:confirmationNumber/notes')
  @ApiOperation({ summary: 'Ops Notes on a reservation' })
  async notes(@Param('hotelName') name: string, @Param('confirmationNumber') confirmation: string, @Req() req: Req) {
    return this.hotels.notes(await this.hotels.resolve(name, req.connect), confirmation);
  }

  @Post('reservations/:confirmationNumber/notes')
  @HttpCode(201)
  @ApiOperation({ summary: 'Add an Ops Note to a reservation' })
  async addNote(@Param('hotelName') name: string, @Param('confirmationNumber') confirmation: string, @Req() req: Req, @Body() body: NoteBody) {
    return this.hotels.addNote(await this.hotels.resolve(name, req.connect), confirmation, body.note);
  }

  @Get('reservations')
  @ApiOperation({ summary: "A guest's reservations at this hotel, by phone number or confirmation number" })
  async reservations(
    @Param('hotelName') name: string, @Req() req: Req,
    @Query('phone') phone?: string, @Query('confirmation_number') confirmationNumber?: string,
  ) {
    return this.hotels.reservations(await this.hotels.resolve(name, req.connect), {
      ...(phone ? { phone } : {}), ...(confirmationNumber ? { confirmationNumber } : {}),
    });
  }

  @Get('guests')
  @ApiOperation({ summary: 'Guest profile at this hotel, matched by phone number' })
  async guests(@Param('hotelName') name: string, @Req() req: Req, @Query('phone') phone: string) {
    return this.hotels.guestsByPhone(await this.hotels.resolve(name, req.connect), phone);
  }

  @Get('faq')
  @ApiOperation({ summary: "Answers from this hotel's FAQ" })
  async faq(@Param('hotelName') name: string, @Req() req: Req, @Query('q') q: string) {
    return this.hotels.searchFaq(await this.hotels.resolve(name, req.connect), q);
  }
}
