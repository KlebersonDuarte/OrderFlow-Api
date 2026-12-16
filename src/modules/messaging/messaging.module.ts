import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { MessagingService } from './messaging.service';
import { OutboxService } from './outbox.service';
import { OutboxDispatcherService } from './outbox-dispatcher.service';
import { NotificationProcessor } from './notification.processor';
import { NotificationService } from './notification.service';
import { NOTIFICATIONS_QUEUE } from './messaging.constants';
import { AuthModule } from '../auth/auth.module';
import { MessagingOperationsController } from './messaging-operations.controller';
import { MessagingOperationsService } from './messaging-operations.service';
import { DeliveryMonitor } from './delivery-monitor.service';
import { AlertWebhook } from './alert-webhook.service';

function parseRedisConnection(redisUrl: string) {
  const parsedUrl = new URL(redisUrl);
  const database = parsedUrl.pathname.replace(/^\//, '');

  return {
    host: parsedUrl.hostname,
    port: Number(parsedUrl.port || 6379),
    username: parsedUrl.username ? decodeURIComponent(parsedUrl.username) : undefined,
    password: parsedUrl.password ? decodeURIComponent(parsedUrl.password) : undefined,
    db: database ? Number(database) : 0,
    ...(parsedUrl.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}

@Module({
  imports: [
    AuthModule,
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        connection: parseRedisConnection(configService.getOrThrow<string>('REDIS_URL')),
      }),
    }),
    BullModule.registerQueue({
      name: NOTIFICATIONS_QUEUE,
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 1_000,
        },
        removeOnComplete: {
          age: 3_600,
          count: 1_000,
        },
        removeOnFail: false,
      },
    }),
  ],
  controllers: [MessagingOperationsController],
  providers: [
    DeliveryMonitor,
    AlertWebhook,
    MessagingOperationsService,
    MessagingService,
    OutboxService,
    OutboxDispatcherService,
    NotificationService,
    NotificationProcessor,
  ],
  exports: [MessagingService, OutboxService, OutboxDispatcherService],
})
export class MessagingModule {}
