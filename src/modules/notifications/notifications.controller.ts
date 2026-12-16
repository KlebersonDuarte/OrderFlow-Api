import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { PageDto } from '../../common/page.dto';
import { PrismaService } from '../../database/prisma.service';
import { SessionGuard, type AuthenticatedRequest } from '../auth/session.guard';

@ApiTags('Notifications')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  list(@Req() request: AuthenticatedRequest, @Query() { page, pageSize }: PageDto) {
    return this.prisma.notification.findMany({
      where: { userId: request.user.id },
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
}
