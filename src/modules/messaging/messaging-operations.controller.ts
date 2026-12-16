import {
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PageDto } from '../../common/page.dto';
import { AdminGuard } from '../auth/admin.guard';
import { SessionGuard, type AuthenticatedRequest } from '../auth/session.guard';
import { MessagingOperationsService } from './messaging-operations.service';

@ApiTags('Messaging operations')
@ApiBearerAuth()
@UseGuards(SessionGuard, AdminGuard)
@Controller('admin/messaging')
export class MessagingOperationsController {
  constructor(private readonly operations: MessagingOperationsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Inspect the Outbox backlog and notification queue.' })
  overview() {
    return this.operations.overview();
  }

  @Get('outbox/failed')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List failed publication attempts without payloads.' })
  failedEvents(@Query() query: PageDto) {
    return this.operations.failedEvents(query);
  }

  @Get('notifications/failed')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List failed notification jobs without payloads.' })
  failedNotifications(@Query() query: PageDto) {
    return this.operations.failedNotifications(query);
  }

  @Post('outbox/:eventId/retry')
  @HttpCode(202)
  @ApiOperation({ summary: 'Schedule a failed Outbox event for publication.' })
  retryEvent(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.operations.retryEvent(eventId, request.user.id);
  }

  @Post('notifications/:eventId/retry')
  @HttpCode(202)
  @ApiOperation({ summary: 'Retry a failed notification job for this event.' })
  retryNotification(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.operations.retryNotification(eventId, request.user.id);
  }
}
