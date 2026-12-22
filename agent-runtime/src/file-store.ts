/**
 * FileTaskStore — JSON 文件后端（agent-runtime-impl design 决策 3）。
 *
 * 目录布局：
 *   <root>/<sessionId>/<taskId>/
 *     task.json                    # StoredTask
 *     checkpoints/<seq>.json       # { checkpoint, snapshot }
 *     artifacts/<artifactId>.json
 *
 * 原子写：先写 <file>.tmp 再 rename（同目录原子操作）——进程在任何时刻
 * 被杀都不会留下半写的 JSON。
 */

import { mkdir, readFile, rename, writeFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { TaskArtifact, TaskCheckpoint } from "./index.js";
import type { StoredTask, TaskStore } from "./store.js";
import type { TaskSnapshot } from "./snapshot.js";

/** 原子写 JSON：tmp + rename */
async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  const tmp = path + ".tmp." + process.pid;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await rename(tmp, path);
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as T;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export interface FileTaskStoreOptions {
  /** 存储根目录；默认 ~/.zero-runtime/tasks */
  rootDir?: string;
}

export class FileTaskStore implements TaskStore {
  readonly rootDir: string;

  constructor(options: FileTaskStoreOptions = {}) {
    this.rootDir = options.rootDir ?? join(homedir(), ".zero-runtime", "tasks");
  }

  private taskDir(taskId: string): string {
    // taskId 内嵌 sessionId（<sessionId>/<taskId>），但为避免路径拼接歧义，
    // 直接用 taskId 一级目录 + task.json 里冗余 sessionId 供 list 检索索引
    return join(this.rootDir, taskId);
  }

  private taskFile(taskId: string): string {
    return join(this.taskDir(taskId), "task.json");
  }

  private checkpointFile(taskId: string, sequence: number): string {
    return join(this.taskDir(taskId), "checkpoints", `${String(sequence).padStart(12, "0")}.json`);
  }

  private artifactFile(taskId: string, artifactId: string): string {
    return join(this.taskDir(taskId), "artifacts", `${artifactId}.json`);
  }

  async saveTask(task: StoredTask): Promise<void> {
    await writeJsonAtomic(this.taskFile(task.descriptor.taskId), task);
  }

  async loadTask(taskId: string): Promise<StoredTask | null> {
    return readJson<StoredTask>(this.taskFile(taskId));
  }

  async listTaskIds(sessionId: string): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(this.rootDir);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const ids: string[] = [];
    for (const id of entries) {
      const task = await readJson<StoredTask>(this.taskFile(id));
      if (task?.descriptor.sessionId === sessionId) ids.push(id);
    }
    return ids;
  }

  async saveCheckpoint(checkpoint: TaskCheckpoint, snapshot: TaskSnapshot): Promise<void> {
    const path = this.checkpointFile(checkpoint.taskId, checkpoint.sequence);
    await writeJsonAtomic(path, { checkpoint, snapshot });
  }

  async loadCheckpoint(taskId: string, sequence: number): Promise<{ checkpoint: TaskCheckpoint; snapshot: TaskSnapshot } | null> {
    return readJson(this.checkpointFile(taskId, sequence));
  }

  async listCheckpoints(taskId: string): Promise<TaskCheckpoint[]> {
    const dir = join(this.taskDir(taskId), "checkpoints");
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const checkpoints: TaskCheckpoint[] = [];
    for (const name of entries.sort()) {
      if (!name.endsWith(".json")) continue;
      const data = await readJson<{ checkpoint: TaskCheckpoint; snapshot: TaskSnapshot }>(join(dir, name));
      if (data?.checkpoint) checkpoints.push(data.checkpoint);
    }
    return checkpoints;
  }

  async latestCheckpoint(taskId: string): Promise<{ checkpoint: TaskCheckpoint; snapshot: TaskSnapshot } | null> {
    const all = await this.listCheckpoints(taskId);
    if (all.length === 0) return null;
    const latest = all[all.length - 1]!;
    return this.loadCheckpoint(taskId, latest.sequence);
  }

  async saveArtifact(artifact: TaskArtifact): Promise<void> {
    await writeJsonAtomic(this.artifactFile(artifact.taskId, artifact.artifactId), artifact);
  }

  async listArtifacts(taskId: string): Promise<TaskArtifact[]> {
    const dir = join(this.taskDir(taskId), "artifacts");
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const artifacts: TaskArtifact[] = [];
    for (const name of entries.sort()) {
      if (!name.endsWith(".json")) continue;
      const data = await readJson<TaskArtifact>(join(dir, name));
      if (data) artifacts.push(data);
    }
    return artifacts;
  }
}
