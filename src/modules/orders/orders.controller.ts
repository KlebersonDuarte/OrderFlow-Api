import {
  Body as RequestBody,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response as ExpressResponse } from 'express';
import { PageDto } from '../../common/page.dto';
import { PrismaService } from '../../database/prisma.service';
import { SessionGuard, type AuthenticatedRequest } from '../auth/session.guard';
import { ChangeOrderStatusDto } from './change-order-status.dto';
import { ChangeOrderStatusService } from './change-order-status.service';
import { CreateOrderDto } from './create-order.dto';
import { orderDetails } from './order-details';
import { PlaceOrderService } from './place-order.service';

@ApiTags('Orders')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly placeOrder: PlaceOrderService,
    private readonly changeStatus: ChangeOrderStatusService,
    private readonly prisma: PrismaService,
  ) {}

  @Post()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Reuse the same key when retrying one order. A UUID is recommended.',
    schema: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' },
  })
  @ApiCreatedResponse({ description: 'New order created.' })
  @ApiOkResponse({ description: 'Previously created order returned with its current status.' })
  @ApiConflictResponse({ description: 'The key was used for a different request.' })
  async create(
    @Req() request: AuthenticatedRequest,
    @RequestBody() input: CreateOrderDto,
    @Res({ passthrough: true }) response: ExpressResponse,
  ) {
    const { order, replayed } = await this.placeOrder.execute(
      request.user.id,
      input,
      request.get('Idempotency-Key'),
    );
    if (replayed) response.status(200);
    return orderDetails(order);
  }

  @Get()
  async list(@Req() request: AuthenticatedRequest, @Query() { page, pageSize }: PageDto) {
    const orders = await this.prisma.order.findMany({
      where: { userId: request.user.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return orders.map((order) => ({ ...order, totalAmount: order.totalAmount.toFixed(2) }));
  }

  @Get(':id')
  async get(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const order = await this.prisma.order.findUnique({
      where: { id, userId: request.user.id },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    if (!order) throw new NotFoundException('Pedido não encontrado.');
    return orderDetails(order);
  }

  @Patch(':id/status')
  @ApiOperation({ summary: 'Customers cancel their own pending orders. Admins advance one step.' })
  updateStatus(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @RequestBody() input: ChangeOrderStatusDto,
  ) {
    return this.changeStatus.execute(request.user, id, input.status);
  }

  @Get(':id/history')
  @ApiOperation({ summary: 'List recorded status changes for your order, oldest first.' })
  async history(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    const order = await this.prisma.order.findUnique({
      where: { id, userId: request.user.id },
      select: {
        history: {
          orderBy: { id: 'asc' },
          select: { previousStatus: true, status: true, actorRole: true, changedAt: true },
        },
      },
    });
    if (!order) throw new NotFoundException('Pedido não encontrado.');
    return order.history;
  }
}
