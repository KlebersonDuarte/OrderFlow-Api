import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MessagingModule } from '../messaging/messaging.module';
import { AdminOrdersController } from './admin-orders.controller';
import { ChangeOrderStatusService } from './change-order-status.service';
import { CreateOrderService } from './create-order.service';
import { OrdersController } from './orders.controller';
import { PlaceOrderService } from './place-order.service';
import { ProductsController } from './products.controller';

@Module({
  imports: [AuthModule, MessagingModule],
  controllers: [OrdersController, ProductsController, AdminOrdersController],
  providers: [CreateOrderService, PlaceOrderService, ChangeOrderStatusService],
  exports: [CreateOrderService],
})
export class OrdersModule {}
