import {
  Body as RequestBody,
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PageDto } from '../../common/page.dto';
import { PRODUCT_CATALOG } from '../../config/product-catalog';
import { PrismaService } from '../../database/prisma.service';
import type { Order, OrderItem } from '../../generated/prisma/client';
import { SessionGuard, type AuthenticatedRequest } from '../auth/session.guard';
import { ChangeOrderStatusDto } from './change-order-status.dto';
import { ChangeOrderStatusService } from './change-order-status.service';
import { CreateOrderDto } from './create-order.dto';
import { CreateOrderService } from './create-order.service';

function orderDetails(order: Order & { items: OrderItem[] }) {
  return {
    ...order,
    totalAmount: order.totalAmount.toFixed(2),
    items: order.items.map((item) => ({ ...item, unitPrice: item.unitPrice.toFixed(2) })),
  };
}

@ApiTags('Orders')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly createOrder: CreateOrderService,
    private readonly changeStatus: ChangeOrderStatusService,
    private readonly prisma: PrismaService,
  ) {}

  @Post()
  async create(@Req() request: AuthenticatedRequest, @RequestBody() input: CreateOrderDto) {
    const items = input.items.map(({ productCode, quantity }) => {
      const product = PRODUCT_CATALOG.find((entry) => entry.productCode === productCode);
      if (!product) throw new BadRequestException('Produto indisponível no catálogo.');
      return { productName: product.productName, unitPrice: product.unitPrice, quantity };
    });
    const order = await this.createOrder.execute(request.user.id, {
      description: input.description,
      items,
    });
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
}
