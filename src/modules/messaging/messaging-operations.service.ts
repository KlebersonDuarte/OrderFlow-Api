import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { ErrorCode, Queue } from 'bullmq';
import { isUUID } from 'class-validator';
import type { PageDto } from '../../common/page.dto';
import { PrismaService } from '../../database/prisma.service';
import {
  NOTIFICATIONS_QUEUE,
  NOTIFICATION_JOB_NAMES,
  OUTBOX_DISPATCH_CONFIG,
} from './messaging.constants';
import type { OrderNotificationJob } from './messaging.service';

@Injectable()
export class MessagingOperationsService {
  private readonly logger = new Logger(MessagingOperationsService.name);
  private cursor?: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @InjectQueue(NOTIFICATIONS_QUEUE) private readonly queue: Queue<OrderNotificationJob>,
  ) {}

  private overdue(now: Date) {
    const age = this.config.getOrThrow<number>('MESSAGING_STALE_AFTER_MS');
    return {
      status: 'PUBLISHED' as const,
      publishedAt: { lte: new Date(now.getTime() - age) },
      eventType: { in: Object.keys(NOTIFICATION_JOB_NAMES) },
      notification: null,
    };
  }

  async overview() {
    const now = new Date();
    const overdue = this.overdue(now);
    const [groups, oldest, expiredLeases, counts, paused, late] = await Promise.all([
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
      this.prisma.outboxEvent.findFirst({ where: overdue, select: { id: true } }),
    ]);
    const totals = { PENDING: 0, PROCESSING: 0, FAILED: 0 };
    for (const group of groups) {
      if (group.status !== 'PUBLISHED') totals[group.status] = group._count;
    }
    const alerts: string[] = [];
    if (totals.FAILED) alerts.push('OUTBOX_FAILED');
    if (expiredLeases) alerts.push('LEASE_EXPIRED');
    if (oldest && oldest.availableAt <= overdue.publishedAt.lte) alerts.push('OUTBOX_DELAYED');
    if (counts.failed) alerts.push('NOTIFICATION_FAILED');
    if (paused) alerts.push('QUEUE_PAUSED');
    if (late) alerts.push('DELIVERY_OVERDUE');
    return {
      observedAt: now,
      alerts,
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

  async recoverMissingJobs(now: Date) {
    const overdue = this.overdue(now);
    const take = OUTBOX_DISPATCH_CONFIG.BATCH_SIZE;
    // Advance past retained jobs so a page of failures cannot starve later deliveries.
    const candidates = await this.prisma.outboxEvent.findMany({
      where: { ...overdue, ...(this.cursor && { id: { gt: this.cursor } }) },
      orderBy: { id: 'asc' },
      select: { id: true },
      take,
    });
    const jobs = await Promise.all(candidates.map(({ id }) => this.queue.getJob('outbox-' + id)));
    const missing = candidates.filter((_, i) => !jobs[i]).map(({ id }) => id);
    let recovered = 0;
    if (missing.length) {
      // Recheck delivery and publication state atomically after the Redis lookup.
      const result = await this.prisma.outboxEvent.updateMany({
        where: { ...overdue, id: { in: missing } },
        data: {
          status: 'PENDING',
          attempts: 0,
          publishedAt: null,
          availableAt: new Date(),
          lockedAt: null,
          lastError: null,
        },
      });
      recovered = result.count;
    }
    this.cursor = candidates.length === take ? candidates.at(-1)?.id : undefined;
    return recovered;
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
