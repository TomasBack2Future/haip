import {
  Body, Controller, Delete, ForbiddenException, Get, Header, HttpCode, Param,
  ParseIntPipe, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AuditActorCtx, type AuditActor } from '../../common/audit/audit-actor';
import { ApiKeyGuard, type ConnectPrincipal } from '../auth/api-key.guard';
import { ConnectScopeGuard } from '../auth/connect-scope.guard';
import { RequirePermissions } from '../auth/permissions.decorator';
import { Public } from '../auth/public.decorator';
import { CreateFaqDto, SearchFaqDto, UpdateFaqDto } from './faq.dto';
import { FaqService } from './faq.service';

@ApiTags('FAQ')
@Controller('faq')
export class FaqController {
  constructor(private readonly faq: FaqService) {}

  @Get()
  @RequirePermissions('ops.read')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List FAQ entries for a property' })
  list(@Query('propertyId', ParseUUIDPipe) propertyId: string) {
    return this.faq.list(propertyId);
  }

  @Post()
  @RequirePermissions('ops.manage')
  @ApiOperation({ summary: 'Publish a FAQ entry' })
  create(@Body() dto: CreateFaqDto, @AuditActorCtx() actor: AuditActor) {
    return this.faq.create(dto.propertyId, dto, actor);
  }

  @Patch(':id')
  @RequirePermissions('ops.manage')
  @ApiOperation({ summary: 'Replace a FAQ entry at its current version' })
  update(@Param('id', ParseUUIDPipe) id: string, @Query('propertyId', ParseUUIDPipe) propertyId: string,
    @Body() dto: UpdateFaqDto, @AuditActorCtx() actor: AuditActor) {
    return this.faq.update(propertyId, id, dto, actor);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermissions('ops.manage')
  @ApiOperation({ summary: 'Delete a FAQ entry at its current version' })
  remove(@Param('id', ParseUUIDPipe) id: string, @Query('propertyId', ParseUUIDPipe) propertyId: string,
    @Query('version', ParseIntPipe) version: number, @AuditActorCtx() actor: AuditActor) {
    return this.faq.remove(propertyId, id, version, actor);
  }
}

@ApiTags('Connect — OTAIP Agent API')
@ApiSecurity('api-key')
@Public()
@UseGuards(ApiKeyGuard, ConnectScopeGuard)
@Controller('connect/faq')
export class ConnectFaqController {
  constructor(private readonly faq: FaqService) {}

  @Post('search')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Find current guest-facing FAQ answers within one property' })
  search(@Body() dto: SearchFaqDto, @Req() req: { connect?: ConnectPrincipal }) {
    // An authenticated property key pins the hotel. Platform and local demo
    // callers must explicitly identify one property, including empty searches.
    const propertyId = req.connect?.scope === 'property' ? req.connect.propertyId : dto.propertyId;
    if (!propertyId) throw new ForbiddenException('A property scope is required.');
    return this.faq.search(propertyId, dto.query);
  }
}
