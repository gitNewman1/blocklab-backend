import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { requireAuth } from '../../plugins/auth';

const prisma = new PrismaClient();

export async function notificationRoutes(app: FastifyInstance) {
  // 通知列表（身份从 token 取；cursor=上一页最后一条的 createdAt）
  app.get('', {
    preHandler: requireAuth,
    schema: {
      tags: ['Notifications'],
      summary: '站内通知列表（仅本人）',
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50 },
          cursor: { type: 'string', description: '分页游标：上一页最后一条的 createdAt' },
          unread: { type: 'boolean', description: 'true 时仅返回未读' }
        }
      }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const query = (request.query ?? {}) as { limit?: number; cursor?: string; unread?: boolean };
      const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 50);
      const cursor = query.cursor ? new Date(query.cursor) : null;
      const rows = await prisma.notification.findMany({
        where: {
          userId: request.user!.userId,
          ...(query.unread === true ? { readAt: null } : {}),
          ...(cursor && !Number.isNaN(cursor.valueOf()) ? { createdAt: { lt: cursor } } : {})
        },
        orderBy: { createdAt: 'desc' },
        take: limit + 1
      });
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      return reply.send({
        success: true,
        message: 'Notifications fetched',
        data: page.map((n) => ({
          id: n.id,
          type: n.type,
          title: n.title,
          body: n.body,
          refType: n.refType,
          refId: n.refId,
          read: n.readAt != null,
          createdAt: n.createdAt
        })),
        nextCursor: hasMore ? page[page.length - 1].createdAt.toISOString() : null
      });
    } catch (error: any) {
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 未读数（App 角标）
  app.get('/unread-count', {
    preHandler: requireAuth,
    schema: { tags: ['Notifications'], summary: '未读通知数量' }
  }, async (request, reply) => {
    try {
      const count = await prisma.notification.count({
        where: { userId: request.user!.userId, readAt: null }
      });
      return reply.send({ success: true, data: { count } });
    } catch (error: any) {
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 单条已读
  app.post('/:id/read', {
    preHandler: requireAuth,
    schema: {
      tags: ['Notifications'],
      summary: '标记单条通知已读',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }
    }
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { id } = request.params as { id: string };
      const updated = await prisma.notification.updateMany({
        where: { id, userId: request.user!.userId, readAt: null },
        data: { readAt: new Date() }
      });
      if (updated.count === 0) {
        return reply.code(404).send({ success: false, message: '通知不存在', error: 'NOTIFICATION_NOT_FOUND' });
      }
      return reply.send({ success: true, message: '已标记已读' });
    } catch (error: any) {
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });

  // 全部已读
  app.post('/read-all', {
    preHandler: requireAuth,
    schema: { tags: ['Notifications'], summary: '全部通知标记已读' }
  }, async (request, reply) => {
    try {
      const result = await prisma.notification.updateMany({
        where: { userId: request.user!.userId, readAt: null },
        data: { readAt: new Date() }
      });
      return reply.send({ success: true, message: '已全部标记已读', data: { updatedCount: result.count } });
    } catch (error: any) {
      return reply.code(500).send({ success: false, message: error.message, error: 'INTERNAL_ERROR' });
    }
  });
}
