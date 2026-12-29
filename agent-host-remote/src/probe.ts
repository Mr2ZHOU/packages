/**
 * 部署探测协议（host-dual-mode tasks 5.1，spec ssh-profile「部署探测协议」）。
 *
 * 探测三要素：
 * - node -v：≥ 22.13（node:sqlite 门槛）→ 免传便携运行时，只传 bundle
 * - uname -m：x86_64 → x64 / aarch64 → arm64（产物选择）
 * - ldd --version：glibc ≥ 2.28 门槛（node 22 官方构建要求；不达标明确报错，
 *   不静默降级——「无 node 老机器往往 glibc 也老」）
 */

/** 远端架构（对应便携运行时产物） */
export type RemoteArch = "x64" | "arm64";

/** node:sqlite 可用门槛版本 */
export const NODE_SQLITE_MIN = "22.13.0";
/** node 22 官方 linux 构建的 glibc 门槛 */
export const GLIBC_MIN = "2.28";

export interface ProbeResult {
  /** 远端 node 版本；无 node 为 null */
  nodeVersion: string | null;
  /** node 版本是否满足 node:sqlite 门槛 */
  nodeOk: boolean;
  arch: RemoteArch;
  /** glibc 版本；无法探测为 null */
  glibcVersion: string | null;
  /** glibc 是否满足门槛 */
  glibcOk: boolean;
}

export interface ProbeIssue {
  field: "node" | "glibc" | "arch";
  message: string;
}

export interface ProbeOptions {
  /**
   * Route B（V8 `.jsc` 字节码强保护）选项：设为 `true` 时固定 `needsRuntime = true`，
   * 强制使用随包分发的固定版本便携 Node 运行时（避免宿主机未知版本 Node V8 ABI 不匹配），
   * 同时仍保留 `arch === "x64"` 与 `glibc >= 2.28` 硬门槛。
   * 默认 `false`（向后兼容：宿主机 `node >= 22.13.0` 时免传运行时）。
   */
  forceBundledRuntime?: boolean;
}

export interface ProbeOutcome {
  result: ProbeResult;
  issues: ProbeIssue[];
  /** 是否需要上传便携运行时（node 缺失/过旧，或启用 forceBundledRuntime） */
  needsRuntime: boolean;
}

/** 版本比较（semver 三段，足够 node/glibc 判定） */
export function versionAtLeast(actual: string, min: string): boolean {
  const a = actual.split(".").map((n) => parseInt(n, 10) || 0);
  const m = min.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) > (m[i] ?? 0)) return true;
    if ((a[i] ?? 0) < (m[i] ?? 0)) return false;
  }
  return true;
}

/** 解析探测命令输出（注入式：宿主经 ssh exec 提供三段输出） */
export function parseProbeOutput(
  nodeOut: string,
  archOut: string,
  lddOut: string,
  options: ProbeOptions = {},
): ProbeOutcome {
  const nodeMatch = nodeOut.trim().match(/^v(\d+\.\d+\.\d+)/);
  const nodeVersion = nodeMatch ? nodeMatch[1]! : null;
  const nodeOk = nodeVersion !== null && versionAtLeast(nodeVersion, NODE_SQLITE_MIN);

  const archRaw = archOut.trim();
  const arch: RemoteArch = archRaw === "aarch64" || archRaw === "arm64" ? "arm64" : "x64";

  const glibcMatch = lddOut.match(/ldd \(.*?\) (\d+\.\d+)/);
  const glibcVersion = glibcMatch ? glibcMatch[1]! : null;
  const glibcOk = glibcVersion !== null && versionAtLeast(glibcVersion, GLIBC_MIN);

  const issues: ProbeIssue[] = [];
  if (!glibcOk) {
    issues.push({
      field: "glibc",
      message: `glibc ${glibcVersion ?? "unknown"} < ${GLIBC_MIN} required (node 22 official build); deployment aborted`,
    });
  }

  const forceBundledRuntime = options.forceBundledRuntime === true;

  return {
    result: { nodeVersion, nodeOk, arch, glibcVersion, glibcOk },
    issues,
    needsRuntime: forceBundledRuntime ? true : !nodeOk,
  };
}
