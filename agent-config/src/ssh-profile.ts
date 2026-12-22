/**
 * SSH profile 配置域（host-dual-mode 变更 D4）。
 *
 * 远端形态的连接配置：host/port/username/keyPath 为非秘密明文；
 * password / passphrase MUST 经 keyRef 引用 agent-secrets（第四族
 * `ssh.<profileId>.<password|passphrase>`），配置文件中不得出现明文口令。
 *
 * keyRef 三族既有命名：model.* / tool.* / connector.*，本域扩展第四族 ssh.*。
 */

/** SSH 认证方式 */
export type SshAuthKind = "key" | "password";

/** 单条 SSH 连接配置（明文部分；秘密走 keyRef） */
export interface SshProfile {
  /** profile 唯一 id（keyRef 族限定符，如 ssh.office.password） */
  id: string;
  /** 主机名或 IP */
  host: string;
  /** SSH 端口（缺省 22） */
  port?: number;
  /** 登录用户 */
  username: string;
  /** 认证方式：key（私钥文件）| password（口令） */
  authKind: SshAuthKind;
  /**
   * 私钥文件路径（authKind=key 时必填）。路径本身非秘密，明文保存；
   * 私钥口令（若有）走 keyRef ssh.<id>.passphrase。
   */
  keyPath?: string;
  /** 口令 keyRef（authKind=password 时必填，如 ssh.office.password） */
  passwordKeyRef?: string;
  /** 私钥口令 keyRef（authKind=key 且私钥加密时可选） */
  passphraseKeyRef?: string;
  /** 连接后自动建立的端口转发（预览等场景；可省，运行时也可经 PortForwardManager 动态开） */
  portForwards?: Array<{ localPort: number; remoteHost: string; remotePort: number }>;
  /** 展示名（UI 列表用，非秘密） */
  displayName?: string;
}

/** ssh-profiles 配置文件形状（YAML/JSON 通用） */
export interface SshProfilesConfig {
  profiles: SshProfile[];
}

/** 解析错误信息（含 profile id 与字段，便于 UI 定位） */
export interface SshProfileParseIssue {
  profileId: string;
  field: string;
  message: string;
}

export interface SshProfilesParseResult {
  profiles: SshProfile[];
  issues: SshProfileParseIssue[];
}

/**
 * 解析并校验 ssh profiles 配置。
 *
 * 校验规则（fail-fast 项进 issues，不 throw——UI 需要逐条展示）：
 * - id 必填且唯一；host/username 必填
 * - authKind=key → keyPath 必填
 * - authKind=password → passwordKeyRef 必填（明文 password 字段出现即报错，
 *   对齐 models-config「明文 apiKey 拒绝」红线）
 */
export function parseSshProfiles(config: SshProfilesConfig): SshProfilesParseResult {
  const profiles: SshProfile[] = [];
  const issues: SshProfileParseIssue[] = [];
  const seen = new Set<string>();

  for (const entry of config.profiles ?? []) {
    const id = entry.id ?? "";
    if (!id) {
      issues.push({ profileId: "", field: "id", message: "profile id is required" });
      continue;
    }
    if (seen.has(id)) {
      issues.push({ profileId: id, field: "id", message: "duplicate profile id" });
      continue;
    }
    seen.add(id);

    if (!entry.host) issues.push({ profileId: id, field: "host", message: "host is required" });
    if (!entry.username) issues.push({ profileId: id, field: "username", message: "username is required" });

    if (entry.authKind === "key") {
      if (!entry.keyPath) {
        issues.push({ profileId: id, field: "keyPath", message: "keyPath is required for key auth" });
      }
      if (entry.passwordKeyRef) {
        issues.push({ profileId: id, field: "passwordKeyRef", message: "passwordKeyRef is not allowed for key auth" });
      }
    } else if (entry.authKind === "password") {
      if (!entry.passwordKeyRef) {
        issues.push({ profileId: id, field: "passwordKeyRef", message: "passwordKeyRef is required for password auth (plaintext password is rejected)" });
      }
      if (entry.keyPath) {
        issues.push({ profileId: id, field: "keyPath", message: "keyPath is not allowed for password auth" });
      }
    } else {
      issues.push({ profileId: id, field: "authKind", message: `authKind must be "key" or "password", got ${String(entry.authKind)}` });
    }

    profiles.push({ ...entry, port: entry.port ?? 22 });
  }

  return { profiles, issues };
}
