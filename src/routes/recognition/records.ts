import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { requireAuth } from '../../plugins/auth';

const prisma = new PrismaClient();

/** 识别记录列表摘要条目 */
function toRecordSummary(record: {
  id: string;
  coverUrl: string | null;
  createdAt: Date;
  kindCount: number;
  totalPieces: number;
  topMatchName: string | null;
  topMatchScore: number | null;
  missingPartCount: number;
  status: string;
  errorCode: string | null;
}) {
  return {
    recordId: record.id,
    coverUrl: record.coverUrl,
    createdAt: record.createdAt,
    kindCount: record.kindCount,
    totalPieces: record.totalPieces,
    topMatchName: record.topMatchName,
    topMatchScore: record.topMatchScore,
    missingPartCount: record.missingPartCount,
    status: record.status,
    errorCode: record.errorCode
  };
}

export async function recognitionRecordRoutes(app: FastifyInstance) {
  // 识别记录列表（身份从 token 取，cursor=上一页最后一条的 createdAt）
  app.get('/records', {
    preHandler: requireAuth,
    schema: {
      tags: ['Recognition'],
      summary: '识别记录列表（仅本人）',
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50 },
          cursor: { type: 'string', description: '分页游标：上一页最后一条的 createdAt' }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const query = (request.query ?? {}) as { limit?: number; cursor?: string };
      const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 50);
      const cursor = query.cursor ? new Date(query.cursor) : null;
      const rows = await prisma.recognitionRecord.findMany({
        where: {
          userId: request.user!.userId,
          deletedAt: null,
          ...(cursor && !Number.isNaN(cursor.valueOf()) ? { createdAt: { lt: cursor } } : {})
        },
        orderBy: { createdAt: 'desc' },
        take: limit + 1
      });
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      return reply.send({
        success: true,
        message: 'Recognition records fetched',
        data: page.map(toRecordSummary),
        nextCursor: hasMore ? page[page.length - 1].createdAt.toISOString() : null
      });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'Recognition records list failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 识别记录详情（仅本人；失败记录返回状态与错误信息）
  app.get('/records/:recordId', {
    preHandler: requireAuth,
    schema: {
      tags: ['Recognition'],
      summary: '识别记录详情（仅本人）',
      params: { type: 'object', required: ['recordId'], properties: { recordId: { type: 'string' } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { recordId } = request.params as { recordId: string };
      const record = await prisma.recognitionRecord.findUnique({ where: { id: recordId } });
      if (!record || record.userId !== request.user!.userId || record.deletedAt) {
        return reply.code(404).send({ success: false, message: '记录不存在', error: 'RECORD_NOT_FOUND' });
      }
      return reply.send({
        success: true,
        message: 'Recognition record fetched',
        data: {
          recordId: record.id,
          imageUrl: record.imageUrl,
          annotatedImageUrl: record.annotatedImageUrl,
          coverUrl: record.coverUrl,
          kindCount: record.kindCount,
          totalPieces: record.totalPieces,
          topMatchName: record.topMatchName,
          topMatchScore: record.topMatchScore,
          missingPartCount: record.missingPartCount,
          status: record.status,
          errorCode: record.errorCode,
          errorMessage: record.errorMessage,
          processingMs: record.processingMs,
          createdAt: record.createdAt,
          result: record.resultJson
        }
      });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'Recognition record detail failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 删除单条（软删除）
  app.delete('/records/:recordId', {
    preHandler: requireAuth,
    schema: {
      tags: ['Recognition'],
      summary: '删除识别记录（软删除，仅本人）',
      params: { type: 'object', required: ['recordId'], properties: { recordId: { type: 'string' } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { recordId } = request.params as { recordId: string };
      const record = await prisma.recognitionRecord.findUnique({ where: { id: recordId } });
      if (!record || record.userId !== request.user!.userId || record.deletedAt) {
        return reply.code(404).send({ success: false, message: '记录不存在', error: 'RECORD_NOT_FOUND' });
      }
      await prisma.recognitionRecord.update({ where: { id: recordId }, data: { deletedAt: new Date() } });
      return reply.send({ success: true, message: '已删除', data: { recordId } });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'Recognition record delete failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 一键清空（软删除本人全部记录）
  app.delete('/records', {
    preHandler: requireAuth,
    schema: {
      tags: ['Recognition'],
      summary: '清空识别记录（软删除本人全部）'
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const result = await prisma.recognitionRecord.updateMany({
        where: { userId: request.user!.userId, deletedAt: null },
        data: { deletedAt: new Date() }
      });
      return reply.send({ success: true, message: '已清空', data: { deletedCount: result.count } });
    } catch (error: any) {
      request.log.error({ error: error.message, stack: error.stack }, 'Recognition records clear failed');
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });
}
