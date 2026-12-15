import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { MessagingService } from './messaging.service';
import { OutboxService } from './outbox.service';
import { OutboxDispatcherService } from './outbox-dispatcher.service';
import { NotificationProcessor } from './notification.processor';
import { NotificationService } from './notification.service';
import { NOTIFICATIONS_QUEUE } from './messaging.constants';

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
  providers: [
    MessagingService,
    OutboxService,
    OutboxDispatcherService,
    NotificationService,
    NotificationProcessor,
  ],
  exports: [MessagingService, OutboxService, OutboxDispatcherService],
})
export class MessagingModule {}
