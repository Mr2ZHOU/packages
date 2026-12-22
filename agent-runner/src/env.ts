/**
 * 组装传给 Claude Agent SDK `query({ options: { env } })` 的环境变量。
 *
 * 关键点：
 * - 走 ANTHROPIC_AUTH_TOKEN（Bearer），并把 ANTHROPIC_API_KEY 显式置空，
 *   否则 SDK 会回落到官方 API key 校验路径。
 * - 当 plan 是「被包成 Anthropic 协议的网关」（如火山 Ark / GLM-5.2）时，
 *   用 ANTHROPIC_DEFAULT_*_MODEL 把 sonnet/opus/haiku 别名映射到真实模型名。
 * - 不污染全局 process.env，仅作为 query 的 env 选项传入。
 * - 本函数为「纯函数」：不读 process.env、不读项目 config，所有配置由调用方传入。
 *   调用方（src/）负责把 `src/config.ts` 的值组装好喂进来。
 */
export interface SdkEnvOptions {
  baseUrl: string;
  authToken: string;
  modelSonnet?: string;
  modelOpus?: string;
  modelHaiku?: string;
}

export function buildSdkEnv(opts: SdkEnvOptions): Record<string, string> {
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: opts.baseUrl,
    ANTHROPIC_AUTH_TOKEN: opts.authToken,
    ANTHROPIC_API_KEY: "",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };

  if (opts.modelSonnet) env.ANTHROPIC_DEFAULT_SONNET_MODEL = opts.modelSonnet;
  if (opts.modelOpus) env.ANTHROPIC_DEFAULT_OPUS_MODEL = opts.modelOpus;
  if (opts.modelHaiku) env.ANTHROPIC_DEFAULT_HAIKU_MODEL = opts.modelHaiku;

  // [TMO] env_built
  console.log(JSON.stringify({
    _tmo: true, phase: "env_built",
    baseUrl: opts.baseUrl.slice(0, 50),
    baseUrlLen: opts.baseUrl.length,
    authTokenPresent: !!opts.authToken,
    authTokenLen: opts.authToken ? opts.authToken.length : 0,
    apiKeyEmpty: true,
    modelSonnet: opts.modelSonnet,
    modelOpus: opts.modelOpus,
    modelHaiku: opts.modelHaiku,
    ts: new Date().toISOString()
  }));
  return env;
}
