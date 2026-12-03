import { config } from '../config';

/**
 * design-service（一句话生成服务）HTTP 代理封装。
 * 接口形状见 design-service/docs/01-接口契约.md：
 *   POST /api/design/jobs        -> 202 {jobId, status, modelId, createdAt}（幂等命中 200 + cached:true）
 *   GET  /api/design/jobs/{id}   -> 200 {jobId, status, progress, stage, error?, modelId?, ...}
 *   GET  /api/models/{modelId}   -> 200 {id, name, partMeshes, partsJson, ...}（未发布 404 E_NOT_FOUND）
 */
export type DesignJobView = {
  jobId: string;
  status: string;
  progress?: number;
  stage?: string | null;
  error?: unknown;
  modelId: string | null;
  timeoutMs?: number;
  deadlineAt?: string;
};

export type DesignModelDetail = {
  id: string;
  name: string;
  partMeshes?: Array<Record<string, unknown>>;
  partsJson?: {
    totalParts?: number;
    totalKinds?: number;
    items?: Array<Record<string, unknown>>;
  };
  stepsJson?: unknown;
  previews?: string[];
  verification?: unknown;
  [key: string]: unknown;
};

export class DesignService {
  private baseUrl: string;

  constructor() {
    this.baseUrl = config.ai.designServiceUrl.replace(/\/+$/, '');
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
      signal: AbortSignal.timeout(config.ai.timeoutMs)
    });
  }

  async createJob(payload: {
    prompt: string;
    size?: string;
    style?: string;
    clientJobId?: string;
    userId?: string;
  }): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
    const res = await this.request('/api/design/jobs', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { httpStatus: res.status, body };
  }

  async getJob(jobId: string): Promise<DesignJobView | null> {
    const res = await this.request(`/api/design/jobs/${encodeURIComponent(jobId)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`design-service HTTP ${res.status}`);
    return (await res.json()) as DesignJobView;
  }

  async getModelDetail(modelId: string): Promise<DesignModelDetail | null> {
    const res = await this.request(`/api/models/${encodeURIComponent(modelId)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`design-service HTTP ${res.status}`);
    return (await res.json()) as DesignModelDetail;
  }
}
