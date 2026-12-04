import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { DesignService } from '../../services/ai-design.service';
import { config } from '../../config';
import { notify } from '../../services/notification.service';

const prisma = new PrismaClient();
const designService = new DesignService();

function configPublicBase(): string {
  return config.storage.publicBaseUrl.replace(/\/+$/, '');
}

/**
 * 管理端：AI 模型审核队列与官方精选设置。
 * 与其余 admin 路由一致，依赖网络层/内网访问控制防护。
 */
export async function adminAiReviewRoutes(app: FastifyInstance) {
  // 审核队列：?status=pending|approved|rejected|private 不传=全部
  app.get('/reviews', {
    schema: {
      tags: ['Admin Data'],
      summary: 'AI 模型审核队列（按 reviewStatus 过滤）',
      querystring: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['private', 'pending', 'approved', 'rejected'] },
          limit: { type: 'integer', minimum: 1, maximum: 100 }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const query = (request.query ?? {}) as { status?: string; limit?: number };
      const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);
      const rows = await prisma.aiModelMeta.findMany({
        where: query.status ? { reviewStatus: query.status } : {},
        orderBy: { updatedAt: 'desc' },
        take: limit
      });
      return reply.send({
        success: true,
        data: rows.map((m) => ({
          modelId: m.modelId,
          userId: m.userId,
          prompt: m.prompt,
          reviewStatus: m.reviewStatus,
          featured: m.featured,
          coverUrl: m.coverUrl,
          parts: m.parts,
          colors: m.colors,
          reviewNote: m.reviewNote,
          reviewedBy: m.reviewedBy,
          reviewedAt: m.reviewedAt,
          publishedAt: m.publishedAt,
          createdAt: m.createdAt
        }))
      });
    } catch (error: any) {
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 审核通过：写入灵感广场并回填展示冗余字段
  app.post('/reviews/:modelId/approve', {
    schema: {
      tags: ['Admin Data'],
      summary: '审核通过（写入灵感广场）',
      params: { type: 'object', required: ['modelId'], properties: { modelId: { type: 'string' } } },
      body: { type: 'object', properties: { note: { type: 'string', maxLength: 500 } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { modelId } = request.params as { modelId: string };
      const body = (request.body ?? {}) as { note?: string };
      const meta = await prisma.aiModelMeta.findUnique({ where: { modelId } });
      if (!meta) {
        return reply.code(404).send({ success: false, message: '模型不存在', error: 'AI_MODEL_NOT_FOUND' });
      }
      let coverUrl = meta.coverUrl;
      let parts = meta.parts;
      let colors = meta.colors;
      if (!coverUrl || parts == null || colors == null) {
        const detail = await designService.getModelDetail(modelId).catch(() => null);
        if (detail) {
          const previews = detail.previews as string[] | undefined;
          coverUrl = coverUrl ?? (previews?.[0]?.startsWith('http') ? previews[0] : previews?.[0] ? `${configPublicBase()}${previews[0]}` : null);
          parts = parts ?? detail.partsJson?.totalParts ?? null;
          colors = colors ?? detail.partsJson?.totalKinds ?? null;
        }
      }
      const updated = await prisma.aiModelMeta.update({
        where: { modelId },
        data: {
          reviewStatus: 'approved',
          reviewNote: body.note ?? null,
          reviewedBy: 'admin',
          reviewedAt: new Date(),
          publishedAt: meta.publishedAt ?? new Date(),
          coverUrl,
          parts,
          colors
        }
      });
      await notify({
        userId: meta.userId,
        type: 'ai_review_approved',
        title: 'AI 模型审核通过',
        body: '你的 AI 模型已通过审核并公开到灵感广场',
        refType: 'aiModel',
        refId: modelId
      });
      return reply.send({ success: true, message: '已审核通过并公开', data: { modelId, reviewStatus: updated.reviewStatus } });
    } catch (error: any) {
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 审核驳回：可附原因，用户可修改后重新申请
  app.post('/reviews/:modelId/reject', {
    schema: {
      tags: ['Admin Data'],
      summary: '审核驳回（可附原因）',
      params: { type: 'object', required: ['modelId'], properties: { modelId: { type: 'string' } } },
      body: { type: 'object', properties: { reason: { type: 'string', maxLength: 500 } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { modelId } = request.params as { modelId: string };
      const body = (request.body ?? {}) as { reason?: string };
      const meta = await prisma.aiModelMeta.findUnique({ where: { modelId } });
      if (!meta) {
        return reply.code(404).send({ success: false, message: '模型不存在', error: 'AI_MODEL_NOT_FOUND' });
      }
      const updated = await prisma.aiModelMeta.update({
        where: { modelId },
        data: { reviewStatus: 'rejected', reviewNote: body.reason ?? null, reviewedBy: 'admin', reviewedAt: new Date(), publishedAt: null }
      });
      await notify({
        userId: meta.userId,
        type: 'ai_review_rejected',
        title: 'AI 模型审核未通过',
        body: body.reason ? `你的 AI 模型未通过审核：${body.reason}` : '你的 AI 模型未通过审核，可修改后重新申请',
        refType: 'aiModel',
        refId: modelId
      });
      return reply.send({ success: true, message: '已驳回', data: { modelId, reviewStatus: updated.reviewStatus, reason: updated.reviewNote } });
    } catch (error: any) {
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 下架：已公开的模型回到私密（仅 approved 可下架）
  app.post('/reviews/:modelId/unpublish', {
    schema: {
      tags: ['Admin Data'],
      summary: '下架模型（从灵感广场移回私密）',
      params: { type: 'object', required: ['modelId'], properties: { modelId: { type: 'string' } } },
      body: { type: 'object', properties: { reason: { type: 'string', maxLength: 500 } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { modelId } = request.params as { modelId: string };
      const body = (request.body ?? {}) as { reason?: string };
      const meta = await prisma.aiModelMeta.findUnique({ where: { modelId } });
      if (!meta) {
        return reply.code(404).send({ success: false, message: '模型不存在', error: 'AI_MODEL_NOT_FOUND' });
      }
      const updated = await prisma.aiModelMeta.update({
        where: { modelId },
        data: {
          reviewStatus: 'private',
          publishedAt: null,
          reviewNote: body.reason ?? '后台下架',
          reviewedBy: 'admin',
          reviewedAt: new Date()
        }
      });
      return reply.send({ success: true, message: '已下架', data: { modelId, reviewStatus: updated.reviewStatus } });
    } catch (error: any) {
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 官方精选设置（首页 AI 灵感库数据源）
  app.post('/featured', {
    schema: {
      tags: ['Admin Data'],
      summary: '设置/取消官方精选（AI 灵感库）',
      body: {
        type: 'object',
        required: ['modelId', 'featured'],
        properties: { modelId: { type: 'string' }, featured: { type: 'boolean' } }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const body = (request.body ?? {}) as { modelId?: string; featured?: boolean };
      if (!body.modelId || typeof body.featured !== 'boolean') {
        return reply.code(400).send({ success: false, message: 'modelId 与 featured 必填', error: 'BAD_REQUEST' });
      }
      const meta = await prisma.aiModelMeta.findUnique({ where: { modelId: body.modelId } });
      if (!meta) {
        return reply.code(404).send({ success: false, message: '模型不存在', error: 'AI_MODEL_NOT_FOUND' });
      }
      let coverUrl = meta.coverUrl;
      let parts = meta.parts;
      let colors = meta.colors;
      if (body.featured && (!coverUrl || parts == null || colors == null)) {
        const detail = await designService.getModelDetail(body.modelId).catch(() => null);
        if (detail) {
          const previews = detail.previews as string[] | undefined;
          coverUrl = coverUrl ?? (previews?.[0]?.startsWith('http') ? previews[0] : previews?.[0] ? `${configPublicBase()}${previews[0]}` : null);
          parts = parts ?? detail.partsJson?.totalParts ?? null;
          colors = colors ?? detail.partsJson?.totalKinds ?? null;
        }
      }
      const updated = await prisma.aiModelMeta.update({
        where: { modelId: body.modelId },
        data: { featured: body.featured, coverUrl, parts, colors }
      });
      return reply.send({ success: true, message: body.featured ? '已加入精选' : '已取消精选', data: { modelId: body.modelId, featured: updated.featured } });
    } catch (error: any) {
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });
}
