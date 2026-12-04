import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import staticFiles from '@fastify/static';
import path from 'path';
import { modelsRoutes } from './routes/admin/models';
import { modelSyncRoutes } from './routes/admin/sync';
import { generateAssemblyRoutes } from './routes/admin/generate-assembly';
import { recommendedModelsRoutes } from './routes/admin/recommended-models';
import { dataManagementRoutes } from './routes/admin/data-management';
import { partsRoutes } from './routes/admin/parts';
import { adminModelTypeRoutes } from './routes/admin/model-types';
import { recognitionMatchRoutes } from './routes/recognition/match';
import { recognitionImageMatchRoutes } from './routes/recognition/image-match';
import { modelQueryRoutes } from './routes/models';
import { inferenceModelRoutes } from './routes/admin/inference-model';
import { uploadRoutes } from './routes/admin/upload';
import { authRoutes } from './routes/auth/login';
import { avatarUploadRoutes } from './routes/auth/avatar-upload';
import { feedbackRoutes } from './routes/feedback';
import { adminFeedbackRoutes } from './routes/admin/feedback';
import { adminWorkReviewRoutes } from './routes/admin/work-review';
import { adminUserRoutes } from './routes/admin/users';
import { adminAiReviewRoutes } from './routes/admin/ai-review';
import { aiRoutes } from './routes/ai';
import { recognitionRecordRoutes } from './routes/recognition/records';
import { notificationRoutes } from './routes/notifications';
import { adminFeaturedRoutes } from './routes/admin/featured';
import { userUploadRoutes } from './routes/upload/image';
import { statsRoutes, adminStatsRoutes } from './routes/stats';
import { workRoutes } from './routes/works';
import { userRoutes } from './routes/users';
import { modelTypeRoutes } from './routes/model-types';
import { registerSwagger } from './plugins/swagger';
import { config } from './config';

export async function buildApp() {
  const app = Fastify({
    logger: true
  });

  await app.register(cors);
  await app.register(staticFiles, {
    root: path.join(__dirname, '..', 'public'),
    prefix: '/'
  });
  await app.register(staticFiles, {
    root: path.join(__dirname, '..', 'guide'),
    prefix: '/guide/',
    index: ['index.html'],
    decorateReply: false
  });
  await app.register(multipart, {
    limits: {
      fileSize: config.storage.maxFileSizeMb * 1024 * 1024
    }
  });
  await registerSwagger(app);

  app.get('/health', async () => {
    return { status: 'ok' };
  });

  await app.register(modelsRoutes, { prefix: '/api/admin/models' });
  await app.register(modelSyncRoutes, { prefix: '/api/admin/models' });
  await app.register(generateAssemblyRoutes, { prefix: '/api/admin/models' });
  await app.register(recommendedModelsRoutes, { prefix: '/api/admin/recommended-models' });
  await app.register(dataManagementRoutes, { prefix: '/api/admin/data' });
  await app.register(partsRoutes, { prefix: '/api/admin/parts' });
  await app.register(adminModelTypeRoutes, { prefix: '/api/admin/model-types' });
  await app.register(inferenceModelRoutes, { prefix: '/api/admin' });
  await app.register(uploadRoutes, { prefix: '/api/admin' });
  await app.register(recognitionMatchRoutes, { prefix: '/api/recognition' });
  await app.register(recognitionImageMatchRoutes, { prefix: '/api/recognition' });
  await app.register(modelQueryRoutes, { prefix: '/api/models' });
  await app.register(modelTypeRoutes, { prefix: '/api/model-types' });
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(avatarUploadRoutes, { prefix: '/api/auth' });
  await app.register(feedbackRoutes, { prefix: '/api/feedback' });
  await app.register(adminFeedbackRoutes, { prefix: '/api/admin/feedback' });
  await app.register(userUploadRoutes, { prefix: '/api/upload' });
  await app.register(statsRoutes, { prefix: '/api/stats' });
  await app.register(adminStatsRoutes, { prefix: '/api/admin/stats' });
  await app.register(adminWorkReviewRoutes, { prefix: '/api/admin/work-review' });
  await app.register(adminUserRoutes, { prefix: '/api/admin/users' });
  await app.register(adminAiReviewRoutes, { prefix: '/api/admin/ai' });
  await app.register(aiRoutes, { prefix: '/api/ai' });
  await app.register(recognitionRecordRoutes, { prefix: '/api/recognition' });
  await app.register(notificationRoutes, { prefix: '/api/notifications' });
  await app.register(adminFeaturedRoutes, { prefix: '/api/admin/featured' });
  await app.register(workRoutes, { prefix: '/api/works' });
  await app.register(userRoutes, { prefix: '/api/users' });

  return app;
}
