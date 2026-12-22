/** SDK 执行轨暂时关闭；保留实现以便后续评估恢复。 */
export function assertSdkEnabled(): void {
  throw new Error("Anthropic SDK 执行轨暂不可用，请选择 OpenAI 兼容协议的模型。");
}
