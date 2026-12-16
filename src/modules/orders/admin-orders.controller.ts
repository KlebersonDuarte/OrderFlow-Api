import { Controller, ForbiddenException, Get, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOperation,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Length } from 'class-validator';
import { PageDto } from '../../common/page.dto';
import { PrismaService } from '../../database/prisma.service';
import { SessionGuard, type AuthenticatedRequest } from '../auth/session.guard';
import { orderDetails } from './order-details';

const OPEN_STATUSES = ['PENDING', 'PROCESSING'] as const;

class OpenOrdersQuery extends PageDto {
  @ApiPropertyOptional({ enum: [...OPEN_STATUSES] })
  @IsOptional()
  @IsIn(OPEN_STATUSES)
  status?: (typeof OPEN_STATUSES)[number];

  @ApiPropertyOptional({ description: 'Exact order code.' })
  @IsOptional()
  @IsString()
  @Length(1, 30)
  code?: string;
}

@ApiTags('Order operations')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('admin/orders')
export class AdminOrdersController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({ summary: 'List open orders for processing, oldest first.' })
  @ApiForbiddenResponse({ description: 'Requires the ADMIN role.' })
  async list(@Req() request: AuthenticatedRequest, @Query() query: OpenOrdersQuery) {
    if (request.user.role !== 'ADMIN') {
      throw new ForbiddenException('Acesso restrito à administração.');
    }

    const orders = await this.prisma.order.findMany({
      where: {
        status: query.status ?? { in: [...OPEN_STATUSES] },
        code: query.code,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      select: {
        id: true,
        code: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        totalAmount: true,
        items: {
          orderBy: { id: 'asc' },
          select: { productName: true, quantity: true, unitPrice: true },
        },
      },
    });
    return orders.map(orderDetails);
  }
}
