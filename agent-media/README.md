# @zero/agent-media

## 职责

多模态媒体**公共契约 + 实现**。覆盖：图片理解、OCR、转写、TTS、图片/视频生成、媒体任务生命周期。已实现：MediaServiceRegistry（provider 注册表 + 路由门面）与 PaddleOcrProvider（本地 OCR，经 MCP stdio 接入 annotation-ocr）。云视觉 / ComfyUI / TTS 留 MediaProvider SPI 位。

## 核心接口

| 导出 | 说明 |
|------|------|
| `MediaKind` | 资产类型：image / audio / video / document |
| `MediaAsset` | 媒体资产（blob ref + provenance 来源与版权记录） |
| `MediaJobType` | 任务类型：image-understand / ocr / audio-transcribe / tts / image-generate / image-edit / video-generate |
| `MediaJob` / `MediaJobStatus` | 任务与状态机（queued / running / completed / failed / cancelled） |
| `MediaJob.result` | 理解/OCR 类任务的结构化产出（ocr → `OcrResult`），与 outputs（生成类 blob）正交 |
| `OcrResult` / `OcrTextLine` / `OcrAnnotation` | OCR 结构化产出 schema（形状对齐 annotation-ocr 实测输出） |
| `MediaProvider` | provider SPI（id / jobTypes / submit / get / cancel / capabilities） |
| `MediaService` | 统一入口：register / submit / get / cancel / capabilities |
| `./registry` 子路径 | `MediaServiceRegistry` + `PaddleOcrProvider` 实现 |
| `./tool-adapter` 子路径 | `mediaJobToTool(service, jobType, options)` — 媒体任务暴露为 LLM 可调 Tool（submit + 轮询 + result/outputs 提取；对齐 connectors connectorActionsToTools 先例） |

## 设计要点

- **三层分工**（对齐 ModelRegistry/EmbeddingProvider 先例）：MediaProvider SPI 回答「怎么执行」，MediaServiceRegistry 回答「路由与生命周期」，消费方回答「为什么用」。
- **result 与 outputs 正交**：OCR/理解类产出结构化文本进 `result`；生成类 blob 产物进 `outputs`（provenance 版权溯源不变）。
- **PaddleOcrProvider**：懒启动（首次 submit 才 spawn）+ 常驻（热调用实测 0.4s vs 冷启动 445.5s）+ 串行队列（libpaddle 非线程安全 + 线程亲和性，并发 = 劣化）+ capabilities 诚实降级（外部环境缺失返回 [] 不抛异常）。
- **OCR 参数约定**（`MediaJobInput.params`）：`path`（必填）/ `colors`（存在即触发标注检测，red/green/blue/yellow/orange/purple）/ `lang`（缺省 ch）/ `cropDir`（标注区域裁剪 PNG 落盘）。
- **组合管线约定**（方案 C 完整闭环，宿主装配）：`OcrResult.textLines` → `ImageUnderstanding.structured.ocrSegments`（agent-types）直填；OCR 文本 → 文本 LLM → summary/detail（`meta.model: "composed"`）——纯文本 Agent 读图成立。annotation-ocr 的 `note` 字段（无文字区域「需交给视觉模型」）即云视觉组合的既定接口。
- **OCR 输出为上游原样透传**（含全大写归一化行为），本包不做大小写还原。

## 部署前提（PaddleOcrProvider）

外部进程 [agent-annotation-ocr](https://ksogitlab.kso.net/inner-source/individual/agent-annotation-ocr)（非 npm 依赖）：

```
git clone https://ksogitlab.kso.net/inner-source/individual/agent-annotation-ocr.git
cd agent-annotation-ocr && uv sync        # Python ≥3.10 + uv；paddlepaddle 3.2.2 钉死
```

模型首跑自动下载（det+rec 约 7 分钟，之后缓存于项目内 `.paddlex/`）。构造示例：

```ts
import { MediaServiceRegistry, PaddleOcrProvider } from "@zero/agent-media/registry";

const media = new MediaServiceRegistry();
await media.register(new PaddleOcrProvider({
  command: "bash",
  args: ["/path/to/agent-annotation-ocr/run-mcp.sh"],
  cwd: "/path/to/agent-annotation-ocr",
}));
const job = await media.submit({ type: "ocr", params: { path: "/tmp/shot.png", colors: ["red"] } });
```

## 状态

[implemented] —— 本地 OCR provider 先行（agent-media-impl）；云视觉 provider 触发条件：网关出现 vision 能力模型 + 真实消费场景（另案）；ComfyUI/TTS 留 SPI 位。

## 依赖

- `@zero/agent-mcp`（McpStdioClient + externalMcpTool；policy 三卡点自动覆盖）
- 外部进程：annotation-ocr（Python venv + PaddleOCR，未部署时 capabilities 诚实降级）
