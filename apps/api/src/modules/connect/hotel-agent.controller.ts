import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsInt, IsOptional, IsString, Length, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiKeyGuard, type ConnectPrincipal } from '../auth/api-key.guard';
import { Public } from '../auth/public.decorator';
import { MAX_ROOMS } from './hotel-agent.logic';
import { HotelAgentService } from './hotel-agent.service';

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

type Req = { connect?: ConnectPrincipal };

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
    return this.hotels.reserve(hotel, {
      roomType: body.room_type, checkIn: body.check_in, checkOut: body.check_out, rooms: body.rooms ?? 1,
      adults: body.adults, children: body.children ?? 0, firstName: body.first_name, lastName: body.last_name,
      phone: body.phone, ...(body.email ? { email: body.email } : {}),
      ...(body.special_requests ? { specialRequests: body.special_requests } : {}),
    });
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
