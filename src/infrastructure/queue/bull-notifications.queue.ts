import { Queue, Worker, type Job } from "bullmq";

import { createRepeatingErrorLogger } from "../../common/logger/repeating-error-logger";
import { closeExhaustedJob, isFinalFailure } from "../../modules/notifications/exhausted-job";
import type {
  GoogleSaveCheckJob,
  NotificationJobQueue,
  NotificationService,
  PointsCreditNotificationJob,
  ReviewRequestJob
} from "../../modules/notifications/notification.service";
import { redisConnection } from "./bull-wallet-sync.queue";

export const NOTIFICATIONS_QUEUE = "wallet-notifications";

type NotificationQueueJob =
  | { kind: "notification"; notificationId: string }
  | { kind: "delivery"; deliveryId: string }
  | ({ kind: "points-credit" } & PointsCreditNotificationJob)
  | ({ kind: "google-save-check" } & GoogleSaveCheckJob)
  | ({ kind: "review-request" } & ReviewRequestJob);

export class BullNotificationQueue implements NotificationJobQueue {
  private readonly queue: Queue<NotificationQueueJob>;

  constructor(redisUrl: string) {
    this.queue = new Queue<NotificationQueueJob>(NOTIFICATIONS_QUEUE, {
      connection: redisConnection(redisUrl),
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: "exponential", delay: 2_000 },
        removeOnComplete: { age: 3_600, count: 1_000 },
        removeOnFail: { age: 7 * 24 * 3_600 }
      }
    });
  }

  async enqueueNotification(notificationId: string, delayMs = 0): Promise<void> {
    await this.queue.add(
      "notification",
      { kind: "notification", notificationId },
      { jobId: `notification-${notificationId}`, delay: delayMs }
    );
  }

  async enqueueDelivery(deliveryId: string, delayMs = 0): Promise<void> {
    await this.queue.add(
      "delivery",
      { kind: "delivery", deliveryId },
      { jobId: `delivery-${deliveryId}`, delay: delayMs }
    );
  }

  async enqueuePointsCredit(job: PointsCreditNotificationJob): Promise<void> {
    await this.queue.add("points-credit", { kind: "points-credit", ...job });
  }

  async enqueueGoogleSaveCheck(job: GoogleSaveCheckJob, delayMs: number): Promise<void> {
    await this.queue.add(
      "google-save-check",
      { kind: "google-save-check", ...job },
      { delay: delayMs }
    );
  }

  async enqueueReviewRequest(job: ReviewRequestJob, delayMs: number): Promise<void> {
    await this.queue.add(
      "review-request",
      { kind: "review-request", ...job },
      // One per visit: a retried visit hook does not queue a second request.
      { jobId: `review-request-${job.visitId}`, delay: delayMs }
    );
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}

export const createNotificationWorker = (
  redisUrl: string,
  service: NotificationService,
  concurrency = 5
): Worker<NotificationQueueJob> => {
  const worker = new Worker<NotificationQueueJob>(
    NOTIFICATIONS_QUEUE,
    async (job: Job<NotificationQueueJob>) => {
      if (job.data.kind === "notification") {
        await service.processNotification(job.data.notificationId);
        return;
      }

      if (job.data.kind === "delivery") {
        await service.processDelivery(job.data.deliveryId);
        return;
      }

      if (job.data.kind === "google-save-check") {
        await service.processGoogleSaveCheck(job.data);
        return;
      }

      if (job.data.kind === "review-request") {
        await service.processReviewRequest(job.data);
        return;
      }

      await service.processPointsCredit(job.data);
    },
    { connection: redisConnection(redisUrl), concurrency }
  );

  worker.on("failed", (job, error) => {
    console.error(`[notifications] job ${job?.id ?? "?"} failed:`, error.message);

    if (!job || !isFinalFailure(job.attemptsMade, job.opts.attempts ?? 1, error)) return;

    // Terminal on purpose, never a re-enqueue (see closeExhaustedJob). The catch is a second
    // line so this handler cannot raise an unhandled rejection either way.
    const close = closeExhaustedJob(service, job.data);

    void close?.catch((closeError: unknown) => {
      console.error("[notifications] could not close an exhausted job", {
        jobId: job.id,
        error: closeError instanceof Error ? closeError.name : "UNKNOWN"
      });
    });
  });
  worker.on("error", createRepeatingErrorLogger("[notifications] worker error:"));

  return worker;
};
