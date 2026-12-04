import { PrismaClient } from '@prisma/client';
import { DesignService } from './ai-design.service';

const prisma = new PrismaClient();
const designService = new DesignService();

const TERMINAL_JOB_STATUSES = ['done', 'failed'];
const AI_JOB_SCAN_INTERVAL_MS = 60_000;

export type NotificationInput = {
  userId: string;
  type: string;
  title: string;
  body?: string | null;
  refType?: string | null;
  refId?: string | null;
};

/** 写入一条站内通知。失败只记日志，不影响主流程。 */
export async function notify(input: NotificationInput): Promise<void> {
  try {
    await prisma.notification.create({
      data: {
        userId: input.userId,
        type: input.type,
        title: input.title,
        body: input.body ?? null,
        refType: input.refType ?? null,
        refId: input.refId ?? null
      }
    });
  } catch (error: any) {
    console.error('Create notification failed:', error?.message);
  }
}

/**
 * AI 生成任务定时兜底扫描：覆盖"客户端不再轮询"的场景，
 * 保证生成终态（done/failed）时用户也有站内通知。
 */
export async function scanPendingAiJobs(): Promise<void> {
  const pending = await prisma.aiJob.findMany({
    where: { status: { notIn: TERMINAL_JOB_STATUSES } },
    take: 50
  });
  for (const job of pending) {
    try {
      const remote = await designService.getJob(job.id).catch(() => null);
      if (!remote || !remote.status || remote.status === job.status) continue;

      await prisma.aiJob.update({
        where: { id: job.id },
        data: { status: remote.status, modelId: remote.modelId ?? null }
      });

      if (TERMINAL_JOB_STATUSES.includes(remote.status)) {
        const done = remote.status === 'done';
        await notify({
          userId: job.userId,
          type: done ? 'ai_job_done' : 'ai_job_failed',
          title: done ? 'AI 模型已生成' : 'AI 生成失败',
          body: done ? `「${job.prompt}」已生成完成，去看看吧` : `「${job.prompt}」生成失败，请重试`,
          refType: done ? 'aiModel' : 'aiJob',
          refId: done ? (remote.modelId ?? null) : job.id
        });
      }
    } catch (error: any) {
      console.error('AI job scan failed for', job.id, error?.message);
    }
  }
}

/** 启动定时兜底扫描（进程级，仅调用一次） */
export function startNotificationScans(): void {
  setInterval(() => {
    scanPendingAiJobs().catch((error) => console.error('AI job scan error:', error?.message));
  }, AI_JOB_SCAN_INTERVAL_MS);
}
