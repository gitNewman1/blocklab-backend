import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { optionalAuth } from '../../plugins/auth';
import { LocalStorageService } from '../../services/local-storage.service';
import { RoboflowService } from '../../services/roboflow.service';
import { UploadedFile } from '../../types';

const prisma = new PrismaClient();
const storageService = new LocalStorageService();
const roboflowService = new RoboflowService();

type InputPart = {
  name?: string;
  designId?: string | null;
  quantity: number;
};

type DetectionBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
};

type RecognizedPart = InputPart & {
  avgConfidence: number;
  maxConfidence: number;
  imgUrl?: string | null;
  designId?: string | null;
  coordinates: DetectionBox[];
};

type ModelVector = {
  id: number;
  name: string;
  partCount: number;
  modelTypeId: number | null;
  modelTypeName: string | null;
  thumbnailUrl: string | null;
  manualUrl: string | null;
  ioFileUrl: string;
  model3dUrl: string | null;
  partsJson: unknown;
  parts: InputPart[];
};

type ScoredMatch = {
  id: number;
  name: string;
  partCount: number;
  modelTypeId: number | null;
  modelTypeName: string | null;
  thumbnailUrl: string | null;
  manualUrl: string | null;
  ioFileUrl: string;
  model3dUrl: string | null;
  matchType: 'exact' | 'fuzzy';
  similarity: number;
  matchedQty: number;
  missingPartCount: number;
  missingParts: MissingPart[];
};

type MissingPart = {
  designId: string | null;
  imgUrl: string | null;
  name: string | null;
  missingQuantity: number;
};

type Detection = {
  className: string;
  confidence: number;
  detectionId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

type ModelDetailResponse = {
  id: number;
  name: string;
  partCount: number;
  modelTypeId: number | null;
  modelTypeName: string | null;
  thumbnailUrl: string | null;
  manualUrl: string | null;
  ioFileUrl: string;
  model3dUrl: string | null;
  partsJson: unknown;
  stepsJson: unknown;
};

export async function recognitionImageMatchRoutes(app: FastifyInstance) {
  app.post('/match', { preHandler: optionalAuth }, async (request, reply) => {
    const startedAt = Date.now();
    const requestUserId = request.user?.userId ?? null;
    let requestImageUrl: string | null = null;
    try {
      const parsedInput = await parseImageInput(request);
      if (parsedInput.hasBothInputs) {
        return reply.code(400).send({
          success: false,
          message: 'image_url and image_file cannot be provided at the same time',
          error: 'INVALID_IMAGE_INPUT'
        });
      }
      if (!parsedInput.imageUrl) {
        return reply.code(400).send({
          success: false,
          message: 'image_url or image_file is required',
          error: 'MISSING_IMAGE_INPUT'
        });
      }

      const imageUrl = parsedInput.imageUrl.trim();
      requestImageUrl = imageUrl;
      const topK = clampPositiveInt(parsedInput.topK, 4, 20);
      const minConfidence = clampFloat(parsedInput.minConfidence, 0.6, 0, 1);
      const includeModelDetail = !!parsedInput.includeModelDetail;
      if (!/^https?:\/\//i.test(imageUrl)) {
        return reply.code(400).send({
          success: false,
          message: 'image_url must be a valid http/https url',
          error: 'INVALID_IMAGE_URL'
        });
      }

      const roboflowRaw = await roboflowService.detectByImageUrl(imageUrl);
      const detections = extractDetectionsFromRoboflowResult(roboflowRaw).filter(
        (item) => item.confidence >= minConfidence
      );
      if (detections.length === 0) {
        return reply.send({
          success: true,
          message: 'No parts detected by Roboflow',
          data: {
            imageUrl,
            minConfidence,
            includeModelDetail,
            recognizedParts: [],
            matches: []
          }
        });
      }

      const recognizedParts = aggregateDetectionsToInputParts(detections);
      const requestCounters = buildRequestCounters(recognizedParts);

      const models = await prisma.model.findMany({
        select: {
          id: true,
          name: true,
          partCount: true,
          modelTypeId: true,
          thumbnailUrl: true,
          manualUrl: true,
          ioFileUrl: true,
          model3dUrl: true,
          partsJson: true,
          modelType: {
            select: {
              id: true,
              name: true
            }
          }
        }
      });

      const modelVectors: ModelVector[] = models
        .map((model) => ({
          id: model.id,
          name: model.name,
          partCount: model.partCount,
          modelTypeId: model.modelType?.id ?? model.modelTypeId ?? null,
          modelTypeName: model.modelType?.name ?? null,
          thumbnailUrl: model.thumbnailUrl,
          manualUrl: model.manualUrl,
          ioFileUrl: model.ioFileUrl,
          model3dUrl: model.model3dUrl,
          partsJson: model.partsJson,
          parts: extractNameQuantityFromPartsJson(model.partsJson)
        }))
        .filter((m) => m.parts.length > 0);

      const matches: ScoredMatch[] = modelVectors
        .map((model) => {
          const matchedQty = calculateMatchedQty(requestCounters, model.parts);
          const modelTotalQty = sumPartsQuantity(model.parts);
          const similarity = calculateModelCoverageScore(matchedQty, modelTotalQty);
          const matchType: 'exact' | 'fuzzy' = similarity >= 1 ? 'exact' : 'fuzzy';
          const missingParts = calculateMissingParts(requestCounters, model.partsJson);
          const missingPartCount = missingParts.reduce((sum, item) => sum + item.missingQuantity, 0);
          return {
            id: model.id,
            name: model.name,
            partCount: model.partCount,
            modelTypeId: model.modelTypeId,
            modelTypeName: model.modelTypeName,
            thumbnailUrl: model.thumbnailUrl,
            manualUrl: model.manualUrl,
            ioFileUrl: model.ioFileUrl,
            model3dUrl: model.model3dUrl,
            matchType,
            similarity,
            matchedQty,
            missingPartCount,
            missingParts
          };
        })
        .sort(sortByRule)
        .slice(0, topK);

      const recognizedImageBase64 = extractOutputImageBase64(roboflowRaw);

      // imgUrl 只按 designId 匹配：从全部模型的 partsJson 建 designID -> 零件信息映射（不限于最佳匹配模型）
      type PartInfo = { imgUrl: string | null; designId: string | null; name: string | null };
      const partInfoByDesignId = new Map<string, PartInfo>();
      for (const model of models) {
        for (const item of extractPartsWithImgUrl(model.partsJson)) {
          const designId = normalizeDesignId(item.designId);
          if (!designId || partInfoByDesignId.has(designId)) {
            continue;
          }
          const trimmedName = typeof item.name === 'string' ? item.name.trim() : '';
          partInfoByDesignId.set(designId, {
            imgUrl: item.imgUrl ?? null,
            designId,
            name: trimmedName || null
          });
        }
      }

      const enrichedRecognizedParts: RecognizedPart[] = recognizedParts.map((p) => {
        const designIdKey = normalizeDesignId(p.designId);
        const info = designIdKey ? partInfoByDesignId.get(designIdKey) : undefined;
        // 通过 designId 命中时，用模型零件的 name 覆盖识别出的纯数字名称；模型 name 为空则保留原值
        const name = info && info.name ? info.name : p.name;
        return {
          ...p,
          name,
          imgUrl: info?.imgUrl ?? null,
          // 未命中零件库时保留识别项自身的 designId（取自检测类别名），避免误置 null
          designId: (info ? info.designId : p.designId) ?? null
        };
      });

      const responseData: {
        imageUrl: string;
        minConfidence: number;
        includeModelDetail: boolean;
        recognizedImageBase64: string | null;
        recordId?: string | null;
        annotatedImageUrl?: string | null;
        recognizedParts: RecognizedPart[];
        matches: ReturnType<typeof toResponseItem>[];
        modelDetail?: ModelDetailResponse;
      } = {
        imageUrl,
        minConfidence,
        includeModelDetail,
        recognizedImageBase64,
        recognizedParts: enrichedRecognizedParts,
        matches: matches.map(toResponseItem)
      };

      if (includeModelDetail && matches.length > 0) {
        const bestMatchId = matches[0].id;
        const bestModel = await prisma.model.findUnique({
          where: { id: bestMatchId },
          select: {
            id: true,
            name: true,
            partCount: true,
            modelTypeId: true,
            thumbnailUrl: true,
            manualUrl: true,
            ioFileUrl: true,
            model3dUrl: true,
            partsJson: true,
            stepsJson: true,
            modelType: {
              select: {
                id: true,
                name: true
              }
            }
          }
        });

        if (bestModel) {
          responseData.modelDetail = {
            id: bestModel.id,
            name: bestModel.name,
            partCount: bestModel.partCount,
            modelTypeId: bestModel.modelType?.id ?? bestModel.modelTypeId ?? null,
            modelTypeName: bestModel.modelType?.name ?? null,
            thumbnailUrl: bestModel.thumbnailUrl,
            manualUrl: bestModel.manualUrl,
            ioFileUrl: bestModel.ioFileUrl,
            model3dUrl: bestModel.model3dUrl,
            partsJson: bestModel.partsJson,
            stepsJson: bestModel.stepsJson
          };
        }
      }

      if (matches.length > 0) {
        await prisma.appStats.update({ where: { id: 1 }, data: { matchCount: { increment: 1 } } }).catch(() => {});
      }

      // 识别记录（方案 A）：登录用户的识别结果自动落库；标注图转存为永久 URL
      if (requestUserId) {
        try {
          let annotatedImageUrl: string | null = null;
          if (recognizedImageBase64) {
            annotatedImageUrl = await storageService.uploadFile(
              {
                filename: `recognition-${Date.now()}.jpg`,
                mimetype: 'image/jpeg',
                encoding: 'binary',
                data: Buffer.from(recognizedImageBase64, 'base64')
              },
              'recognition-images'
            );
          }
          const top = matches[0];
          const record = await prisma.recognitionRecord.create({
            data: {
              userId: requestUserId,
              imageUrl,
              annotatedImageUrl,
              coverUrl: annotatedImageUrl ?? imageUrl,
              kindCount: enrichedRecognizedParts.length,
              totalPieces: enrichedRecognizedParts.reduce((sum, p) => sum + (Number(p.quantity) || 0), 0),
              topMatchName: top?.name ?? null,
              topMatchScore: top ? Number((top.similarity * 100).toFixed(2)) : null,
              missingPartCount: top?.missingPartCount ?? 0,
              status: 'success',
              processingMs: Date.now() - startedAt,
              resultJson: {
                recognizedParts: enrichedRecognizedParts,
                matches: matches.map(toResponseItem),
                minConfidence,
                topK
              } as object
            }
          });
          responseData.recordId = record.id;
          responseData.annotatedImageUrl = annotatedImageUrl;
        } catch (e: any) {
          request.log.error({ error: e.message, stack: e.stack }, 'Save recognition record failed');
        }
      }

      return reply.send({
        success: true,
        message: 'Image recognition matching completed',
        data: responseData
      });
    } catch (error: any) {
      const message = String(error?.message || 'Image recognition match failed');
      if (
        message === 'image_file must be jpg/jpeg/png/webp' ||
        message === 'image_url and image_file cannot be provided at the same time'
      ) {
        return reply.code(400).send({
          success: false,
          message,
          error: 'INVALID_IMAGE_INPUT'
        });
      }
      request.log.error({ error: error.message, stack: error.stack }, 'Image recognition match failed');
      // 失败也保留记录（参数校验类 400 除外）
      if (requestUserId) {
        await prisma.recognitionRecord
          .create({
            data: {
              userId: requestUserId,
              imageUrl: requestImageUrl,
              status: 'failed',
              errorCode: /timeout|fetch failed|ECONNREFUSED/i.test(error.message || '') ? 'DOWNSTREAM_ERROR' : 'INTERNAL_ERROR',
              errorMessage: error.message,
              processingMs: Date.now() - startedAt
            }
          })
          .catch(() => {});
      }
      return reply.code(500).send({
        success: false,
        message,
        error: 'INTERNAL_ERROR'
      });
    }
  });
}

async function parseImageInput(
  request: any
): Promise<{
  imageUrl?: string;
  hasBothInputs?: boolean;
  minConfidence?: number;
  topK?: number;
  includeModelDetail?: boolean;
}> {
  const isMultipart = typeof request.isMultipart === 'function' && request.isMultipart();
  if (!isMultipart) {
    const body = (request.body || {}) as Record<string, unknown>;
    const imageUrl = typeof body.image_url === 'string' ? body.image_url : '';
    return {
      imageUrl,
      minConfidence: toMaybeNumber(body.min_confidence),
      topK: toMaybeInt(body.top_k),
      includeModelDetail: toBooleanFlag(body.include_model_detail)
    };
  }

  const parts = request.parts();
  let imageUrl = '';
  let imageFile: UploadedFile | null = null;
  let minConfidence: number | undefined;
  let topK: number | undefined;
  let includeModelDetail = false;

  for await (const part of parts) {
    if (part.type === 'file' && part.fieldname === 'image_file') {
      if (!isSupportedImageFile(part.filename, part.mimetype)) {
        throw new Error('image_file must be jpg/jpeg/png/webp');
      }
      imageFile = {
        filename: part.filename,
        mimetype: part.mimetype,
        encoding: part.encoding,
        data: await part.toBuffer()
      };
      continue;
    }

    if (part.type === 'field' && part.fieldname === 'image_url') {
      imageUrl = String(part.value || '');
    }
    if (part.type === 'field' && part.fieldname === 'min_confidence') {
      minConfidence = toMaybeNumber(part.value);
    }
    if (part.type === 'field' && part.fieldname === 'top_k') {
      topK = toMaybeInt(part.value);
    }
    if (part.type === 'field' && part.fieldname === 'include_model_detail') {
      includeModelDetail = toBooleanFlag(part.value);
    }
  }

  if (imageUrl && imageFile) {
    return { hasBothInputs: true };
  }

  if (imageFile) {
    const imageUrlFromUpload = await storageService.uploadFile(imageFile, 'recognition-images');
    return { imageUrl: imageUrlFromUpload, minConfidence, topK, includeModelDetail };
  }

  return { imageUrl, minConfidence, topK, includeModelDetail };
}

function extractDetectionsFromRoboflowResult(raw: unknown): Detection[] {
  const candidates = getKnownRoboflowPredictionArrays(raw);
  if (candidates.length === 0) {
    candidates.push(...collectPredictionArrays(raw));
  }
  const out: Detection[] = [];
  const seen = new Set<string>();

  for (const predictions of candidates) {
    for (const item of predictions) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const obj = item as Record<string, unknown>;
      const className = String(obj.class || obj.label || '').trim();
      const confidence = Number(obj.confidence ?? obj.score ?? 0);
      if (!className || !Number.isFinite(confidence) || confidence <= 0) {
        continue;
      }
      const detectionId = typeof obj.detection_id === 'string' ? obj.detection_id : undefined;
      const x = Number(obj.x);
      const y = Number(obj.y);
      const width = Number(obj.width);
      const height = Number(obj.height);
      const dedupeKey = detectionId || `${className}|${confidence}|${x}|${y}|${width}|${height}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      out.push({
        className,
        confidence,
        detectionId,
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
        width: Number.isFinite(width) ? width : 0,
        height: Number.isFinite(height) ? height : 0
      });
    }
  }

  return out;
}

function getKnownRoboflowPredictionArrays(raw: unknown): Array<Array<Record<string, unknown>>> {
  const out: Array<Array<Record<string, unknown>>> = [];

  if (!Array.isArray(raw)) {
    return out;
  }

  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const root = item as Record<string, unknown>;
    const predictionsRoot = root.predictions;
    if (!predictionsRoot || typeof predictionsRoot !== 'object') {
      continue;
    }
    const predictions = (predictionsRoot as Record<string, unknown>).predictions;
    if (!Array.isArray(predictions)) {
      continue;
    }
    out.push(predictions as Array<Record<string, unknown>>);
  }

  return out;
}

function collectPredictionArrays(raw: unknown): Array<Array<Record<string, unknown>>> {
  const arrays: Array<Array<Record<string, unknown>>> = [];
  const stack: unknown[] = [raw];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      continue;
    }

    if (Array.isArray(current)) {
      if (current.length > 0 && typeof current[0] === 'object' && current[0] !== null) {
        const first = current[0] as Record<string, unknown>;
        if ('class' in first || 'label' in first) {
          arrays.push(current as Array<Record<string, unknown>>);
        }
      }
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }

    if (typeof current === 'object') {
      for (const value of Object.values(current as Record<string, unknown>)) {
        stack.push(value);
      }
    }
  }

  return arrays;
}

function aggregateDetectionsToInputParts(detections: Detection[]): RecognizedPart[] {
  const map = new Map<
    string,
    {
      rawName: string;
      designId: string | null;
      quantity: number;
      confidenceSum: number;
      confidenceMax: number;
      coordinates: DetectionBox[];
    }
  >();

  for (const detection of detections) {
    const designId = extractNumericDesignId(detection.className);
    const normalized = designId ? buildDesignIdKey(designId) : buildNameKey(detection.className);
    if (!normalized) {
      continue;
    }

    const box: DetectionBox = {
      x: Number(detection.x.toFixed(2)),
      y: Number(detection.y.toFixed(2)),
      width: Number(detection.width.toFixed(2)),
      height: Number(detection.height.toFixed(2)),
      confidence: Number(detection.confidence.toFixed(4))
    };

    const existing = map.get(normalized);
    if (!existing) {
      map.set(normalized, {
        rawName: detection.className,
        designId,
        quantity: 1,
        confidenceSum: detection.confidence,
        confidenceMax: detection.confidence,
        coordinates: [box]
      });
      continue;
    }

    existing.quantity += 1;
    existing.confidenceSum += detection.confidence;
    existing.confidenceMax = Math.max(existing.confidenceMax, detection.confidence);
    existing.coordinates.push(box);
  }

  return Array.from(map.entries())
    .map(([, value]) => ({
      name: value.rawName,
      designId: value.designId,
      quantity: value.quantity,
      avgConfidence: Number((value.confidenceSum / value.quantity).toFixed(4)),
      maxConfidence: Number(value.confidenceMax.toFixed(4)),
      coordinates: value.coordinates
    }))
    .sort((a, b) => {
      if (b.quantity !== a.quantity) {
        return b.quantity - a.quantity;
      }
      return b.avgConfidence - a.avgConfidence;
    });
}

function extractNameQuantityFromPartsJson(partsJson: unknown): InputPart[] {
  if (!Array.isArray(partsJson)) {
    return [];
  }

  const out: InputPart[] = [];
  for (const item of partsJson) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const part = item as Record<string, unknown>;
    const name = String(part.name || '').trim();
    const designId = normalizeDesignId(part.designID);
    const quantity = Number(part.quantity || 0);
    const normalizedName = normalizePartKey(name);
    if ((!normalizedName && !designId) || !Number.isFinite(quantity) || quantity <= 0) {
      continue;
    }
    out.push({ name: normalizedName || name || undefined, designId, quantity });
  }
  return out;
}

function normalizePartKey(name: string): string {
  const lowered = name.toLowerCase();
  const withSpaces = lowered
    .replace(/[_-]+/g, ' ')
    .replace(/(\d+)\s*x\s*(\d+)\s*x\s*(\d+)/g, '$1x$2x$3')
    .replace(/(\d+)\s*x\s*(\d+)/g, '$1x$2')
    .replace(/[^a-z0-9x ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!withSpaces) {
    return '';
  }

  const tokens = withSpaces.split(' ').filter(Boolean);
  const typeToken = findTypeToken(tokens);
  const sizeToken = tokens.find((token) => /^\d+x\d+(x\d+)?$/.test(token));
  if (typeToken && sizeToken) {
    return `${typeToken}_${sizeToken}`;
  }

  return tokens.join('_');
}

function findTypeToken(tokens: string[]): string | undefined {
  const knownTypePriority = ['corner', 'plate', 'brick', 'tile', 'slope', 'technic'];
  for (const type of knownTypePriority) {
    if (tokens.includes(type)) {
      return type;
    }
  }
  return undefined;
}

function buildNameKey(name: string): string {
  const normalized = normalizePartKey(name);
  return normalized ? `name:${normalized}` : '';
}

function buildDesignIdKey(designId: string): string {
  const normalized = normalizeDesignId(designId);
  return normalized ? `design:${normalized}` : '';
}

function normalizeDesignId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function extractNumericDesignId(value: string): string | null {
  const normalized = normalizeDesignId(value);
  // 设计号格式：纯数字或数字+字母后缀（如 3003、3068b、85984），与 YOLO 类名一致
  return /^\d+[a-z]?$/i.test(normalized) ? normalized : null;
}

function buildRequestCounters(parts: InputPart[]): {
  byName: Map<string, number>;
  byDesignId: Map<string, number>;
} {
  const byName = new Map<string, number>();
  const byDesignId = new Map<string, number>();

  for (const part of parts) {
    if (!Number.isFinite(part.quantity) || part.quantity <= 0) {
      continue;
    }

    const designKey = part.designId ? buildDesignIdKey(part.designId) : '';
    if (designKey) {
      byDesignId.set(designKey, (byDesignId.get(designKey) || 0) + part.quantity);
      continue;
    }

    const nameKey = part.name ? buildNameKey(part.name) : '';
    if (!nameKey) {
      continue;
    }
    byName.set(nameKey, (byName.get(nameKey) || 0) + part.quantity);
  }

  return { byName, byDesignId };
}

function sumPartsQuantity(parts: InputPart[]): number {
  let sum = 0;
  for (const part of parts) {
    if (Number.isFinite(part.quantity) && part.quantity > 0) {
      sum += part.quantity;
    }
  }
  return sum;
}

function calculateMatchedQty(
  requestCounters: { byName: Map<string, number>; byDesignId: Map<string, number> },
  modelParts: InputPart[]
): number {
  let matchedQty = 0;
  for (const part of modelParts) {
    const requiredQty = Number(part.quantity) || 0;
    if (requiredQty <= 0) {
      continue;
    }

    const designQty = part.designId ? requestCounters.byDesignId.get(buildDesignIdKey(part.designId)) || 0 : 0;
    const nameQty = part.name ? requestCounters.byName.get(buildNameKey(part.name)) || 0 : 0;
    matchedQty += Math.min(designQty + nameQty, requiredQty);
  }
  return matchedQty;
}

function calculateModelCoverageScore(matchedQty: number, modelTotalQty: number): number {
  if (modelTotalQty <= 0) {
    return 0;
  }
  return matchedQty / modelTotalQty;
}

function calculateMissingParts(
  requestCounters: { byName: Map<string, number>; byDesignId: Map<string, number> },
  partsJson: unknown
): MissingPart[] {
  if (!Array.isArray(partsJson)) {
    return [];
  }

  const missingParts: MissingPart[] = [];
  for (const rawItem of partsJson) {
    if (!rawItem || typeof rawItem !== 'object') {
      continue;
    }

    const item = rawItem as Record<string, unknown>;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const designId = normalizeDesignId(item.designID);
    const requiredQty = Number(item.quantity || 0);
    if (requiredQty <= 0) {
      continue;
    }

    const designQty = designId ? requestCounters.byDesignId.get(buildDesignIdKey(designId)) || 0 : 0;
    const nameQty = name ? requestCounters.byName.get(buildNameKey(name)) || 0 : 0;
    const missingQuantity = Math.max(requiredQty - (designQty + nameQty), 0);
    if (missingQuantity <= 0) {
      continue;
    }

    missingParts.push({
      designId: designId || null,
      imgUrl: typeof item.imgUrl === 'string' ? item.imgUrl : null,
      name: name || null,
      missingQuantity
    });
  }

  return missingParts;
}

function sortByRule(a: ScoredMatch, b: ScoredMatch): number {
  if (b.similarity !== a.similarity) {
    return b.similarity - a.similarity;
  }
  if (b.partCount !== a.partCount) {
    return b.partCount - a.partCount;
  }
  if (b.matchedQty !== a.matchedQty) {
    return b.matchedQty - a.matchedQty;
  }
  return a.id - b.id;
}

function toResponseItem(item: ScoredMatch) {
  const score = Number((item.similarity * 100).toFixed(2));
  return {
    id: item.id,
    name: item.name,
    partCount: item.partCount,
    modelTypeId: item.modelTypeId,
    modelTypeName: item.modelTypeName,
    thumbnailUrl: item.thumbnailUrl,
    manualUrl: item.manualUrl,
    ioFileUrl: item.ioFileUrl,
    model3dUrl: item.model3dUrl,
    matchType: item.matchType,
    score,
    missingPartCount: item.missingPartCount,
    missingParts: item.missingParts
  };
}

function toMaybeNumber(value: unknown): number | undefined {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return undefined;
  }
  return num;
}

function toMaybeInt(value: unknown): number | undefined {
  const num = Number(value);
  if (!Number.isInteger(num)) {
    return undefined;
  }
  return num;
}

function clampPositiveInt(value: number | undefined, defaultValue: number, maxValue: number): number {
  if (!value || !Number.isFinite(value)) {
    return defaultValue;
  }
  return Math.max(1, Math.min(maxValue, Math.floor(value)));
}

function clampFloat(
  value: number | undefined,
  defaultValue: number,
  minValue: number,
  maxValue: number
): number {
  if (value === undefined || !Number.isFinite(value)) {
    return defaultValue;
  }
  return Math.max(minValue, Math.min(maxValue, value));
}

function isSupportedImageFile(filename: string, mimetype: string): boolean {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.png') || lower.endsWith('.webp')) {
    return true;
  }
  return mimetype.startsWith('image/');
}

function toBooleanFlag(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  const raw = String(value || '').trim().toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
}

function extractOutputImageBase64(raw: unknown): string | null {
  const stack: unknown[] = [raw];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') {
      continue;
    }
    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }
    const obj = current as Record<string, unknown>;
    const outputImage = obj.output_image as Record<string, unknown> | undefined;
    if (outputImage && typeof outputImage === 'object') {
      const val = outputImage.value;
      if (typeof val === 'string' && val.length > 0) {
        return val;
      }
    }
    for (const value of Object.values(obj)) {
      stack.push(value);
    }
  }
  return null;
}

function extractPartsWithImgUrl(
  partsJson: unknown
): Array<{ name?: string; imgUrl?: string | null; designId?: string | null }> {
  if (!Array.isArray(partsJson)) return [];
  return partsJson
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const p = item as Record<string, unknown>;
      return {
        name: typeof p.name === 'string' ? p.name : undefined,
        imgUrl: typeof p.imgUrl === 'string' ? p.imgUrl : null,
        designId: typeof p.designID === 'string' ? p.designID : null
      };
    });
}
