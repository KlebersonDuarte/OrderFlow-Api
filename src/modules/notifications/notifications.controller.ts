import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { PageDto } from '../../common/page.dto';
import { PrismaService } from '../../database/prisma.service';
import { SessionGuard, type AuthenticatedRequest } from '../auth/session.guard';

class NotificationQuery extends PageDto {
  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'Filter by read state.' })
  @IsOptional()
  @IsIn(['true', 'false'])
  read?: 'true' | 'false';
}

@ApiTags('Notifications')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({ summary: 'List your notifications, optionally filtered by read state.' })
  list(@Req() request: AuthenticatedRequest, @Query() { page, pageSize, read }: NotificationQuery) {
    return this.prisma.notification.findMany({
      where: {
        userId: request.user.id,
        ...(read !== undefined && { readAt: read === 'true' ? { not: null } : null }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        orderId: true,
        type: true,
        title: true,
        message: true,
        readAt: true,
        createdAt: true,
      },
    });
  }

  @Get('unread-count')
  @ApiOperation({ summary: 'Count your unread notifications across all pages.' })
  async unreadCount(@Req() request: AuthenticatedRequest) {
    const count = await this.prisma.notification.count({
      where: { userId: request.user.id, readAt: null },
    });
    return { count };
  }

  @Patch(':id/read')
  @ApiOperation({ summary: 'Mark a notification as read, preserving the first read time.' })
  async markRead(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const where = { id, userId: request.user.id };
    const select = { id: true, readAt: true };
    const [updated] = await this.prisma.notification.updateManyAndReturn({
      where: { ...where, readAt: null },
      data: { readAt: new Date() },
      select,
    });
    const result = updated ?? (await this.prisma.notification.findUnique({ where, select }));
    if (!result) throw new NotFoundException('Notificação não encontrada.');
    return result;
  }
}
