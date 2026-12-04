# BlockLab 客户端对接：AI 模块与识别记录

> 适用端：HarmonyOS App / 微信小程序
> 文档版本：2026-12-03，对应后端 test 分支 commit `2181ab3`
> 测试环境已全部可用；生产环境（/blocklab）待同步部署

## 1. 基础约定

- **Base URL**
  - 测试环境：`https://api.ai-youtoo.cn/blocklab-test`
  - 生产环境：`https://api.ai-youtoo.cn/blocklab`（AI/识别记录接口待部署）
- **鉴权**：请求头 `Authorization: Bearer <token>`；token 来自 `POST /api/auth/login`（华为 idToken / 微信 code / unionId）
- **统一响应**：`{"success": true, "message": "...", "data": ...}`；错误时 `success:false` + `error` 错误码
- **静态资源**：AI 模型 3D 文件仍走 `/static/parts/{modelId}/assembly_{modelId}.glb`，无 `ai` 前缀

## 2. AI 模块（/api/ai）

### 2.1 创建生成任务

- **接口**：`POST /api/ai/design/jobs`（**必须登录**）
- **Body**：
```json
{ "prompt": "一座红色的小灯塔", "size": "small", "style": "", "clientJobId": "job_xxx" }
```
  - `prompt` 必填（1-500 字）；`size` 可选 `small|medium|large`；`clientJobId` 弱网重发幂等键
- **响应**（202，幂等命中 200 + `cached:true`）：
```json
{ "success": true, "data": { "jobId": "j_xxx", "status": "queued", "modelId": null, "createdAt": "...", "cached": false } }
```
- **状态流转**：`queued → llm ⇄ compile → render → check → done|failed`（llm/compile 可能多轮往复；终态仅 `done`/`failed`）
- **已知行为**：相同提示词命中缓存时返回原任务（`cached:true`），不重新生成

### 2.2 查询任务状态

- **接口**：`GET /api/ai/design/jobs/{jobId}`（**必须登录，仅任务归属人**）
- **响应**：`data: { jobId, status, progress, stage, modelId, error }`
- `status=done` 时 `modelId` 非空；`failed` 时 `error` 含原因
- 服务无响应时返回 503 `DESIGN_SERVICE_UNAVAILABLE`（生成服务暂不可用）

### 2.3 我的 AI 模型列表

- **接口**：`GET /api/ai/models?userId={userId}`（**必须登录，仅能查本人**，传其他 userId 返回 403）
- **响应**：`data: [{ jobId, modelId, prompt, status, isDone, coverUrl, parts, colors, reviewStatus, createdAt }]`
- 包含进行中任务（`modelId=null`，`isDone=false`，客户端可据此进「生成中」续轮询页）
- 卡片封面：`coverUrl`（`preview_1.png`，可能为 null，客户端需容错）

### 2.4 AI 灵感库（官方精选）

- **接口**：`GET /api/ai/models?featured=true&limit=6`（**无需登录**）
- **响应**：`data: [{ modelId, prompt, coverUrl, parts, colors, reviewStatus, featured, isAi, ... }]`
- 内容由后台从精选池设置；空池时 `data: []`

### 2.5 AI 模型详情

- **接口**：`GET /api/ai/models/{modelId}`（无需登录；`private/pending/rejected` 状态仅本人可查，他人 404）
- **响应**：`data: { modelId, name, prompt, reviewStatus, isPublic, coverUrl, parts, colors, partMeshes, partsJson, stepsJson, previews, createdAt }`
- `reviewStatus` 状态机：`private`（默认/撤回）→ `pending`（申请公开）→ `approved`（广场可见）/ `rejected`（驳回，可重新申请）
- `isPublic` 兼容布尔字段（= `reviewStatus === 'approved'`）

### 2.6 灵感广场

- **接口**：`GET /api/ai/plaza?limit=20&cursor=`（**无需登录**）
- **响应**：`data: [{ modelId, prompt, coverUrl, parts, colors, reviewStatus: 'approved', isPublic: true, isAi: true, publishedAt }]`，`nextCursor` 非空表示还有下一页（传回 `cursor` 即可）
- 仅 `approved` 内容；卡片必须展示「AI 生成」标识

### 2.7 公开 / 撤回

- **提交公开**：`POST /api/ai/models/{modelId}/publish`（必须登录 + 本人）→ `reviewStatus` 变为 `pending`（已 approved 的保持不变），等待后台审核
- **撤回**：`POST /api/ai/models/{modelId}/unpublish` → 回到 `private`
- 响应：`data: { modelId, reviewStatus, isPublic }`

## 3. 识别记录

> 方案 A：`POST /api/recognition/match` 服务端自动落库，前端零改动、不会漏记。
> 登录用户的识别结果（成功/失败）自动保存；未登录行为与之前完全一致。

### 3.1 match 接口新增响应字段

`POST /api/recognition/match` 的 `data` 新增：

| 字段 | 说明 |
|---|---|
| `recordId` | 识别记录 ID（未登录为 null） |
| `annotatedImageUrl` | 标注图的永久 URL（服务端已转存，替代超大 `recognizedImageBase64`） |

`recognizedImageBase64` 保留返回（兼容旧客户端），新客户端请改用 `annotatedImageUrl`。

### 3.2 识别记录列表

- **接口**：`GET /api/recognition/records?limit=20&cursor=`（**必须登录**，仅本人）
- **响应**：`data: [{ recordId, coverUrl, createdAt, kindCount, totalPieces, topMatchName, topMatchScore, missingPartCount, status, errorCode }]`，`nextCursor` 分页
- `status`：`success` / `failed`（失败也保留，`errorCode` 为 `DOWNSTREAM_ERROR` / `INTERNAL_ERROR` 等）
- `coverUrl`：优先标注图，其次原图

### 3.3 识别记录详情

- **接口**：`GET /api/recognition/records/{recordId}`（必须登录，仅本人）
- **响应**：`data: { recordId, imageUrl, annotatedImageUrl, coverUrl, kindCount, totalPieces, topMatchName, topMatchScore, missingPartCount, status, errorCode, errorMessage, processingMs, createdAt, result }`
- `result` 为当时完整快照：`{ recognizedParts, matches, minConfidence, topK }`（结构同 match 响应）

### 3.4 删除与清空

- **删除单条**：`DELETE /api/recognition/records/{recordId}`（软删除，仅本人）
- **一键清空**：`DELETE /api/recognition/records`（软删除本人全部）
- 保留策略：服务端 90 天自动清理（待部署）

## 4. 推荐模型（修复）

- **接口**：`GET /api/models/recommended?limit=20`（无需登录）
- 之前测试环境返回 400（误落 `/:id` 参数校验）已修复；数据来自后台「推荐商品」，测试库当前为空

## 5. 后台管理接口（供 admin 页/运营使用）

| 用途 | 方法 | 路径 |
|---|---|---|
| 审核队列 | GET | `/api/admin/ai/reviews?status=pending&limit=50` |
| 审核通过 | POST | `/api/admin/ai/reviews/{modelId}/approve`（body `{note}`） |
| 审核驳回 | POST | `/api/admin/ai/reviews/{modelId}/reject`（body `{reason}`，留痕审核人/时间） |
| 精选设置 | POST | `/api/admin/ai/featured`（body `{modelId, featured}`） |

## 6. 站内通知中心（2026-12-04 新增）

拉取式通知，覆盖三个场景：**AI 生成完成/失败**、**作品审核通过/未通过**、**AI 模型审核通过/未通过**、**作品被点赞**（自己点赞/取消赞不通知）。

### 6.1 通知列表

- **接口**：`GET /api/notifications?limit=20&cursor=`（**必须登录**）
- **响应**：
```json
{
  "success": true,
  "data": [{
    "id": "uuid",
    "type": "ai_job_done",
    "title": "AI 模型已生成",
    "body": "「一座红色的小灯塔」已生成完成，去看看吧",
    "refType": "aiModel",
    "refId": "m_xxx",
    "read": false,
    "createdAt": "2026-12-04T06:18:07.003Z"
  }],
  "nextCursor": "..."
}
```
- `type` 取值：`ai_job_done` / `ai_job_failed` / `ai_review_approved` / `ai_review_rejected` / `work_review_approved` / `work_review_rejected` / `like_received`
- `refType`+`refId` 用于点击跳转（如 `aiModel` → 模型详情、`work` → 作品）
- `unread=true` 参数可只拉未读；`nextCursor` 非空表示还有下一页

### 6.2 未读数（App 角标）

- **接口**：`GET /api/notifications/unread-count`（必须登录）
- **响应**：`data: { count: 3 }`

### 6.3 标记已读

- **单条**：`POST /api/notifications/{id}/read`
- **全部**：`POST /api/notifications/read-all`

### 6.4 客户端建议

- 启动/进入「我的」时拉 `unread-count` 显示角标；通知中心下拉刷新拉列表
- AI 生成中的任务页继续轮询 job 状态（`2.2`）不变，通知是补充
- 离线推送（华为 Push Kit / 微信订阅消息）为二期，接口不变

## 6A. AI 模型点赞与我的点赞（2026-12-04 新增）

### 点赞 / 取消点赞 AI 模型

- **接口**：`POST /api/ai/models/{modelId}/like`（**必须登录**），切换式：已赞则取消、未赞则点赞
- **响应**：`data: { modelId, liked, likeCount }`
- 被赞时模型作者会收到站内通知（自赞/取消赞不发）
- 灵感广场、AI 灵感库、模型详情、我的 AI 模型列表均已返回 `likeCount`（点赞总数）与 `liked`（当前用户是否已赞，未登录恒为 false）

### 我的点赞列表（「我的」页面入口）

- **接口**：`GET /api/users/my-likes?limit=20&cursor=`（**必须登录**）
- **响应**：`data: [{ type, refId, title, coverUrl, isPublic, likedAt }]`，按点赞时间倒序；`nextCursor` 分页
- `type`: `work`（点赞过的作品，`refId` 为作品 id）| `aiModel`（点赞过的 AI 模型，`refId` 为 modelId）
- 注意：点赞的模型若作者后来撤回公开（private），条目仍在列表中但 `isPublic:false`，详情接口仅作者可查

### 个人获赞统计

- **接口**：`GET /api/users/{userId}/profile`（`2.x` 系列既有接口）
- **新增字段**：`receivedLikes` —— 获赞总数 = 本人作品被赞数 + 本人 AI 模型被赞数（原 `likeCount` 仍为作品被赞数，保留兼容）

## 7. 后台管理接口（供 admin 页/运营使用）

## 6. 环境配置与注意事项

- 后端新增可选环境变量 `DESIGN_SERVICE_URL`（生成服务地址，默认 `http://127.0.0.1:5179`；生产部署时指向 5178）
- 生成服务（design-service）离线时，任务创建/查询返回 503 `DESIGN_SERVICE_UNAVAILABLE`
- 新表：`ai_jobs`、`ai_model_meta`、`recognition_records`（测试库已迁移）
- 识别原图仍在 AGC `/forScan/`（公开可读）；标注图已转存本服务 `/static/recognition-images/`
