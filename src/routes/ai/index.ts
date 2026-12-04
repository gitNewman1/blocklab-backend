import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { optionalAuth, requireAuth } from '../../plugins/auth';
import { DesignService, DesignModelDetail } from '../../services/ai-design.service';
import { notify } from '../../services/notification.service';
import { config } from '../../config';

const prisma = new PrismaClient();
const designService = new DesignService();

const TERMINAL_JOB_STATUSES = ['done', 'failed'];

/** 批量统计 AI 模型点赞数与当前用户是否已赞 */
async function likeStats(modelIds: string[], viewerId?: string | null) {
  const ids = Array.from(new Set(modelIds));
  const counts = ids.length
    ? await prisma.aiModelLike.groupBy({ by: ['modelId'], where: { modelId: { in: ids } }, _count: { _all: true } })
    : [];
  const countMap = new Map(counts.map((c) => [c.modelId, c._count._all]));
  const likedSet = new Set<string>();
  if (viewerId && ids.length) {
    const liked = await prisma.aiModelLike.findMany({
      where: { userId: viewerId, modelId: { in: ids } },
      select: { modelId: true }
    });
    for (const l of liked) likedSet.add(l.modelId);
  }
  return {
    likeCount: (modelId: string) => countMap.get(modelId) ?? 0,
    liked: (modelId: string) => likedSet.has(modelId)
  };
}

const REVIEW_STATUSES = ['private', 'pending', 'approved', 'rejected'] as const;

type AiModelMetaRow = {
  modelId: string;
  userId: string;
  prompt: string;
  reviewStatus: string;
  featured: boolean;
  coverUrl: string | null;
  parts: number | null;
  colors: number | null;
  publishedAt: Date | null;
  createdAt: Date;
  [key: string]: unknown;
};

function absoluteUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  const base = config.storage.publicBaseUrl.replace(/\/+$/, '');
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

/** 任务完成后（或发布/精选前）回填 AiModelMeta 冗余字段：归属、prompt、封面、颗粒/颜色数 */
async function upsertMeta(params: {
  modelId: string;
  userId: string;
  prompt: string;
  detail?: DesignModelDetail | null;
}): Promise<AiModelMetaRow> {
  const { modelId, userId, prompt } = params;
  const detail = params.detail ?? (await designService.getModelDetail(modelId).catch(() => null));
  const coverUrl = absoluteUrl((detail?.previews as string[] | undefined)?.[0]) ?? null;
  const parts = detail?.partsJson?.totalParts ?? null;
  const colors = detail?.partsJson?.totalKinds ?? null;
  return prisma.aiModelMeta.upsert({
    where: { modelId },
    update: {
      userId,
      prompt,
      coverUrl: coverUrl ?? undefined,
      parts: parts ?? undefined,
      colors: colors ?? undefined
    },
    create: { modelId, userId, prompt, coverUrl, parts, colors }
  }) as Promise<AiModelMetaRow>;
}

function toModelCard(meta: AiModelMetaRow) {
  return {
    modelId: meta.modelId,
    prompt: meta.prompt,
    coverUrl: meta.coverUrl,
    parts: meta.parts,
    colors: meta.colors,
    reviewStatus: meta.reviewStatus,
    isPublic: meta.reviewStatus === 'approved',
    featured: meta.featured,
    createdAt: meta.createdAt,
    publishedAt: meta.publishedAt
  };
}

/** 进行中任务状态回填：拉取 design-service 最新状态，done 时固化归属与 meta */
async function syncJob(job: { id: string; userId: string; prompt: string; status: string; modelId: string | null }) {
  if (job.status === 'done' || job.status === 'failed') {
    return { jobId: job.id, status: job.status, modelId: job.modelId, progress: 100, stage: null, error: null };
  }
  const remote = await designService.getJob(job.id).catch(() => null);
  if (!remote) {
    return { jobId: job.id, status: job.status, modelId: job.modelId, progress: null, stage: null, error: null };
  }
  const next = {
    jobId: job.id,
    status: remote.status ?? job.status,
    modelId: remote.modelId ?? null,
    progress: remote.progress ?? null,
    stage: remote.stage ?? null,
    error: remote.error ?? null
  };
  await prisma.aiJob.update({
    where: { id: job.id },
    data: { status: next.status, modelId: next.modelId ?? null }
  });
  // 首次到达终态时写站内通知（客户端轮询回填与定时扫描共用此路径，天然去重）
  if (TERMINAL_JOB_STATUSES.includes(next.status) && !TERMINAL_JOB_STATUSES.includes(job.status)) {
    const done = next.status === 'done';
    await notify({
      userId: job.userId,
      type: done ? 'ai_job_done' : 'ai_job_failed',
      title: done ? 'AI 模型已生成' : 'AI 生成失败',
      body: done ? `「${job.prompt}」已生成完成，去看看吧` : `「${job.prompt}」生成失败，请重试`,
      refType: done ? 'aiModel' : 'aiJob',
      refId: done ? (next.modelId ?? null) : job.id
    });
  }
  if (next.status === 'done' && next.modelId) {
    await upsertMeta({ modelId: next.modelId, userId: job.userId, prompt: job.prompt }).catch(() => null);
  }
  return next;
}

export async function aiRoutes(app: FastifyInstance) {
  // 创建一句话生成任务（代理 design-service 并记录归属）
  app.post('/design/jobs', {
    preHandler: requireAuth,
    schema: {
      tags: ['AI'],
      summary: '创建一句话生成任务（代理生成服务，归属当前用户）',
      body: {
        type: 'object',
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', minLength: 1, maxLength: 500 },
          size: { type: 'string', enum: ['small', 'medium', 'large'] },
          style: { type: 'string', maxLength: 500 },
          clientJobId: { type: 'string', maxLength: 200 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const body = (request.body ?? {}) as { prompt?: string; size?: string; style?: string; clientJobId?: string };
      const prompt = (body.prompt || '').trim();
      if (!prompt) {
        return reply.code(400).send({ success: false, message: 'prompt 不能为空', error: 'BAD_REQUEST' });
      }
      const userId = request.user!.userId;
      const { httpStatus, body: remote } = await designService.createJob({
        prompt,
        size: body.size,
        style: body.style,
        clientJobId: body.clientJobId,
        userId
      });
      const jobId = typeof remote.jobId === 'string' ? remote.jobId : null;
      if (!jobId) {
        return reply.code(502).send({ success: false, message: '生成服务返回异常', error: 'DESIGN_SERVICE_BAD_RESPONSE' });
      }
      await prisma.aiJob.upsert({
        where: { id: jobId },
        update: { userId, prompt, clientJobId: body.clientJobId ?? null },
        create: {
          id: jobId,
          userId,
          prompt,
          clientJobId: body.clientJobId ?? null,
          status: typeof remote.status === 'string' ? remote.status : 'queued'
        }
      });
      return reply.code(httpStatus === 200 ? 200 : 202).send({
        success: true,
        message: typeof remote.cached === 'boolean' && remote.cached ? '已复用相同提示词的既有任务' : '任务已创建',
        data: {
          jobId,
          status: remote.status ?? 'queued',
          modelId: remote.modelId ?? null,
          createdAt: remote.createdAt ?? null,
          cached: remote.cached === true
        }
      });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'AI create job failed');
      const unavailable = /fetch failed|ECONNREFUSED|timeout/i.test(error.message || '');
      return reply.code(unavailable ? 503 : 500).send({
        success: false,
        message: unavailable ? '生成服务暂不可用，请稍后重试' : error.message,
        error: unavailable ? 'DESIGN_SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR'
      });
    }
  });

  // 查询任务状态（仅任务归属人可查）
  app.get('/design/jobs/:jobId', {
    preHandler: requireAuth,
    schema: {
      tags: ['AI'],
      summary: '查询生成任务状态（仅归属人）',
      params: { type: 'object', required: ['jobId'], properties: { jobId: { type: 'string' } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { jobId } = request.params as { jobId: string };
      const job = await prisma.aiJob.findUnique({ where: { id: jobId } });
      if (!job) {
        return reply.code(404).send({ success: false, message: '任务不存在', error: 'JOB_NOT_FOUND' });
      }
      if (job.userId !== request.user!.userId) {
        return reply.code(403).send({ success: false, message: '无权访问该任务', error: 'FORBIDDEN' });
      }
      const view = await syncJob(job);
      return reply.send({ success: true, message: 'Job fetched', data: view });
    } catch (error: any) {
      request.log.error({ error: error.message }, 'AI query job failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // AI 模型列表：?userId= 我的 AI 模型；?featured=true&limit=6 官方精选（AI 灵感库）
  app.get('/models', {
    preHandler: optionalAuth,
    schema: {
      tags: ['AI'],
      summary: 'AI 模型列表（userId=我的模型 / featured=true 灵感库）',
      querystring: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          featured: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 50 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const query = (request.query ?? {}) as { userId?: string; featured?: boolean; limit?: number };
      const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 50);

      if (query.featured === true) {
        // 官方精选池（AI 灵感库）
        const metas = await prisma.aiModelMeta.findMany({
          where: { featured: true },
          orderBy: { updatedAt: 'desc' },
          take: limit
        });
        const stats = await likeStats(metas.map((m) => m.modelId), request.user?.userId ?? null);
        return reply.send({
          success: true,
          message: 'Featured AI models fetched',
          data: metas.map((m) => ({
            ...toModelCard(m as AiModelMetaRow),
            likeCount: stats.likeCount(m.modelId),
            liked: stats.liked(m.modelId),
            isAi: true
          }))
        });
      }

      const targetUserId = query.userId || request.user?.userId;
      if (!targetUserId) {
        return reply.code(401).send({ success: false, message: '未登录或登录已过期，请先登录', error: 'UNAUTHORIZED' });
      }
      if (request.user && request.user.userId !== targetUserId) {
        return reply.code(403).send({ success: false, message: '仅能查看本人的 AI 模型', error: 'FORBIDDEN' });
      }
      const jobs = await prisma.aiJob.findMany({
        where: { userId: targetUserId },
        orderBy: { createdAt: 'desc' },
        take: 50
      });
      const stats = await likeStats(
        jobs.filter((j) => j.modelId).map((j) => j.modelId as string),
        request.user!.userId
      );
      const cards = [];
      for (const job of jobs) {
        const view = await syncJob(job);
        const meta = view.modelId
          ? await prisma.aiModelMeta.findUnique({ where: { modelId: view.modelId } })
          : null;
        cards.push({
          jobId: job.id,
          modelId: view.modelId,
          prompt: meta?.prompt ?? job.prompt,
          status: view.status,
          isDone: view.status === 'done',
          coverUrl: meta?.coverUrl ?? null,
          parts: meta?.parts ?? null,
          colors: meta?.colors ?? null,
          likeCount: view.modelId ? stats.likeCount(view.modelId) : 0,
          liked: view.modelId ? stats.liked(view.modelId) : false,
          reviewStatus: meta?.reviewStatus ?? 'private',
          createdAt: job.createdAt
        });
      }
      return reply.send({ success: true, message: 'AI models fetched', data: cards });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'AI list models failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // AI 模型详情（合并生成服务数据与审核状态；非 approved 仅本人可见）
  app.get('/models/:modelId', {
    preHandler: optionalAuth,
    schema: {
      tags: ['AI'],
      summary: 'AI 模型详情（含 reviewStatus，兼容 isPublic）',
      params: { type: 'object', required: ['modelId'], properties: { modelId: { type: 'string' } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { modelId } = request.params as { modelId: string };
      const meta = await prisma.aiModelMeta.findUnique({ where: { modelId } });
      const isOwner = !!meta && !!request.user && meta.userId === request.user.userId;
      if (meta && meta.reviewStatus !== 'approved' && !isOwner) {
        return reply.code(404).send({ success: false, message: '模型不存在', error: 'AI_MODEL_NOT_FOUND' });
      }
      const detail = await designService.getModelDetail(modelId);
      if (!detail) {
        return reply.code(404).send({ success: false, message: '模型不存在', error: 'AI_MODEL_NOT_FOUND' });
      }
      return reply.send({
        success: true,
        message: 'AI model fetched',
        data: {
          modelId: detail.id,
          name: detail.name,
          prompt: meta?.prompt ?? detail.name,
          reviewStatus: meta?.reviewStatus ?? 'private',
          isPublic: (meta?.reviewStatus ?? 'private') === 'approved',
          coverUrl: meta?.coverUrl ?? absoluteUrl((detail.previews as string[] | undefined)?.[0]),
          parts: detail.partsJson?.totalParts ?? null,
          colors: detail.partsJson?.totalKinds ?? null,
          likeCount: await prisma.aiModelLike.count({ where: { modelId } }),
          liked: !!request.user && !!(await prisma.aiModelLike.findUnique({ where: { userId_modelId: { userId: request.user.userId, modelId } } })),
          partMeshes: detail.partMeshes ?? [],
          partsJson: detail.partsJson ?? null,
          stepsJson: detail.stepsJson ?? null,
          previews: (detail.previews as string[] | undefined)?.map((p) => absoluteUrl(p)) ?? [],
          createdAt: meta?.createdAt ?? null
        }
      });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'AI model detail failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 灵感广场：仅 approved，cursor 分页（cursor=上一页最后一条的 publishedAt）
  app.get('/plaza', {
    preHandler: optionalAuth,
    schema: {
      tags: ['AI'],
      summary: '灵感广场列表（仅审核通过的 AI 模型）',
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50 },
          cursor: { type: 'string', description: '分页游标：上一页最后一条的 publishedAt' }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const query = (request.query ?? {}) as { limit?: number; cursor?: string };
      const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 50);
      const cursor = query.cursor ? new Date(query.cursor) : null;
      const metas = await prisma.aiModelMeta.findMany({
        where: { reviewStatus: 'approved', ...(cursor && !Number.isNaN(cursor.valueOf()) ? { publishedAt: { lt: cursor } } : {}) },
        orderBy: { publishedAt: 'desc' },
        take: limit + 1
      });
      const hasMore = metas.length > limit;
      const page = hasMore ? metas.slice(0, limit) : metas;
      const stats = await likeStats(page.map((m) => m.modelId), request.user?.userId ?? null);
      return reply.send({
        success: true,
        message: 'Plaza fetched',
        data: page.map((m) => ({
          ...(toModelCard(m as AiModelMetaRow) as object),
          likeCount: stats.likeCount(m.modelId),
          liked: stats.liked(m.modelId),
          isAi: true
        })),
        nextCursor: hasMore ? (page[page.length - 1] as AiModelMetaRow).publishedAt?.toISOString() ?? null : null
      });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'AI plaza failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 公开到灵感广场：默认私密，提交后进入审核（pending）
  app.post('/models/:modelId/publish', {
    preHandler: requireAuth,
    schema: {
      tags: ['AI'],
      summary: '提交公开到灵感广场（进入审核）',
      params: { type: 'object', required: ['modelId'], properties: { modelId: { type: 'string' } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { modelId } = request.params as { modelId: string };
      const meta = await prisma.aiModelMeta.findUnique({ where: { modelId } });
      if (!meta) {
        return reply.code(404).send({ success: false, message: '模型不存在', error: 'AI_MODEL_NOT_FOUND' });
      }
      if (meta.userId !== request.user!.userId) {
        return reply.code(403).send({ success: false, message: '仅能操作本人的模型', error: 'FORBIDDEN' });
      }
      const nextStatus = meta.reviewStatus === 'approved' ? 'approved' : 'pending';
      const updated = await prisma.aiModelMeta.update({
        where: { modelId },
        data: { reviewStatus: nextStatus, publishedAt: nextStatus === 'approved' ? (meta.publishedAt ?? new Date()) : null }
      });
      return reply.send({
        success: true,
        message: nextStatus === 'approved' ? '该模型已审核通过并公开' : '已提交公开申请，等待审核',
        data: { modelId, reviewStatus: updated.reviewStatus, isPublic: updated.reviewStatus === 'approved' }
      });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'AI publish failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 撤回公开
  app.post('/models/:modelId/unpublish', {
    preHandler: requireAuth,
    schema: {
      tags: ['AI'],
      summary: '撤回公开（回到仅自己可见）',
      params: { type: 'object', required: ['modelId'], properties: { modelId: { type: 'string' } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { modelId } = request.params as { modelId: string };
      const meta = await prisma.aiModelMeta.findUnique({ where: { modelId } });
      if (!meta) {
        return reply.code(404).send({ success: false, message: '模型不存在', error: 'AI_MODEL_NOT_FOUND' });
      }
      if (meta.userId !== request.user!.userId) {
        return reply.code(403).send({ success: false, message: '仅能操作本人的模型', error: 'FORBIDDEN' });
      }
      const updated = await prisma.aiModelMeta.update({
        where: { modelId },
        data: { reviewStatus: 'private', publishedAt: null }
      });
      return reply.send({
        success: true,
        message: '已撤回公开',
        data: { modelId, reviewStatus: updated.reviewStatus, isPublic: false }
      });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'AI unpublish failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 切换式点赞/取消点赞 AI 模型（灵感广场、灵感库、模型详情均适用）
  app.post('/models/:modelId/like', {
    preHandler: requireAuth,
    schema: {
      tags: ['AI'],
      summary: '点赞或取消点赞 AI 模型',
      params: { type: 'object', required: ['modelId'], properties: { modelId: { type: 'string' } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { modelId } = request.params as { modelId: string };
      const userId = request.user!.userId;
      const meta = await prisma.aiModelMeta.findUnique({ where: { modelId } });
      if (!meta) {
        return reply.code(404).send({ success: false, message: '模型不存在', error: 'AI_MODEL_NOT_FOUND' });
      }
      const existing = await prisma.aiModelLike.findUnique({
        where: { userId_modelId: { userId, modelId } }
      });
      if (existing) {
        await prisma.aiModelLike.delete({ where: { id: existing.id } });
      } else {
        await prisma.aiModelLike.create({ data: { userId, modelId } });
        // 点赞通知：通知模型作者（自己点赞不发）
        if (meta.userId !== userId) {
          await notify({
            userId: meta.userId,
            type: 'like_received',
            title: '收到新点赞',
            body: `有人赞了你的 AI 模型「${meta.prompt}」`,
            refType: 'aiModel',
            refId: modelId
          });
        }
      }
      const likeCount = await prisma.aiModelLike.count({ where: { modelId } });
      return reply.send({
        success: true,
        message: existing ? 'Unliked' : 'Liked',
        data: { modelId, liked: !existing, likeCount }
      });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'AI model like failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });
}
