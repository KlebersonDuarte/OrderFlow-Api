import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ErrorCode, Queue } from 'bullmq';
import { isUUID } from 'class-validator';
import type { PageDto } from '../../common/page.dto';
import { PrismaService } from '../../database/prisma.service';
import { NOTIFICATIONS_QUEUE, OUTBOX_DISPATCH_CONFIG } from './messaging.constants';
import type { OrderNotificationJob } from './messaging.service';

@Injectable()
export class MessagingOperationsService {
  private readonly logger = new Logger(MessagingOperationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(NOTIFICATIONS_QUEUE) private readonly queue: Queue<OrderNotificationJob>,
  ) {}

  async overview() {
    const now = new Date();
    const [groups, oldest, expiredLeases, counts, paused] = await Promise.all([
      this.prisma.outboxEvent.groupBy({
        by: ['status'],
        where: { status: { in: ['PENDING', 'PROCESSING', 'FAILED'] } },
        _count: true,
      }),
      this.prisma.outboxEvent.findFirst({
        where: { status: 'PENDING', availableAt: { lte: now } },
        orderBy: { availableAt: 'asc' },
        select: { availableAt: true },
      }),
      this.prisma.outboxEvent.count({
        where: {
          status: 'PROCESSING',
          lockedAt: { lte: new Date(now.getTime() - OUTBOX_DISPATCH_CONFIG.LEASE_DURATION_MS) },
        },
      }),
      this.queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed'),
      this.queue.isPaused(),
    ]);
    const totals = { PENDING: 0, PROCESSING: 0, FAILED: 0 };
    for (const group of groups) {
      if (group.status !== 'PUBLISHED') totals[group.status] = group._count;
    }
    return {
      observedAt: now,
      outbox: {
        pending: totals.PENDING,
        processing: totals.PROCESSING,
        failed: totals.FAILED,
        expiredLeases,
        oldestReadyAt: oldest?.availableAt ?? null,
      },
      notifications: { paused, counts },
    };
  }

  failedEvents({ page, pageSize }: PageDto) {
    return this.prisma.outboxEvent.findMany({
      where: { status: 'FAILED' },
      select: { id: true, attempts: true, updatedAt: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
  }

  async failedNotifications({ page, pageSize }: PageDto) {
    const start = (page - 1) * pageSize;
    const jobs = await this.queue.getFailed(start, start + pageSize - 1);
    return jobs.map((job) => ({
      eventId:
        isUUID(job.data?.eventId) && job.id === 'outbox-' + job.data.eventId
          ? job.data.eventId
          : null,
      attempts: job.attemptsMade,
      finishedAt: job.finishedOn ? new Date(job.finishedOn) : null,
    }));
  }

  async retryEvent(eventId: string, actorId: string) {
    const result = await this.prisma.outboxEvent.updateMany({
      where: { id: eventId, status: 'FAILED' },
      data: {
        status: 'PENDING',
        attempts: 0,
        availableAt: new Date(),
        lockedAt: null,
        lastError: null,
      },
    });
    if (!result.count) {
      const event = await this.prisma.outboxEvent.findUnique({
        where: { id: eventId },
        select: { id: true },
      });
      if (!event) throw new NotFoundException('Evento não encontrado.');
      throw new ConflictException('Somente eventos com falha podem ser reenviados.');
    }
    this.logger.log({ event: 'outbox.retry_requested', eventId, actorId });
    return { eventId };
  }

  async retryNotification(eventId: string, actorId: string) {
    const job = await this.queue.getJob('outbox-' + eventId);
    if (!job) throw new NotFoundException('Tarefa não encontrada.');
    if (job.data?.eventId !== eventId)
      throw new ConflictException('Tarefa incompatível com o evento.');
    try {
      // BullMQ checks the failed state atomically when moving the retained job.
      await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        if (error.code === ErrorCode.JobNotExist)
          throw new NotFoundException('Tarefa não encontrada.');
        if (error.code === ErrorCode.JobNotInState || error.code === ErrorCode.JobLockNotExist) {
          throw new ConflictException('Somente tarefas com falha podem ser reenviadas.');
        }
      }
      throw error;
    }
    this.logger.log({ event: 'notification.retry_requested', eventId, actorId });
    return { eventId };
  }
}
