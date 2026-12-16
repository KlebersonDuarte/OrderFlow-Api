import { Module } from '@nestjs/common';
import { MessagingModule } from '../messaging/messaging.module';
import { CreateOrderService } from './create-order.service';

@Module({
  imports: [MessagingModule],
  providers: [CreateOrderService],
  exports: [CreateOrderService],
})
export class OrdersModule {}
