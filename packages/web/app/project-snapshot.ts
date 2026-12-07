import { validProjectId } from "./api-context.js";

export interface RuntimeProject {
  id: string;
  name: string;
  status: "stopped" | "starting" | "running" | "stopping" | "error";
  generation: number;
  createdAt: number;
  error?: string;
}

export interface ProjectSnapshot {
  runtime: "docker";
  projects: RuntimeProject[];
  available: boolean;
  oneShotTasks?: boolean;
  error?: string;
}

export function validProject(value: unknown): value is RuntimeProject {
  if (!value || typeof value !== "object") return false;
  const item = value as RuntimeProject;
  return (
    validProjectId(item.id) &&
    typeof item.name === "string" &&
    item.name.length > 0 &&
    ["stopped", "starting", "running", "stopping", "error"].includes(item.status) &&
    Number.isSafeInteger(item.generation) &&
    item.generation >= 0 &&
    Number.isSafeInteger(item.createdAt) &&
    item.createdAt >= 0 &&
    (item.error === undefined || typeof item.error === "string")
  );
}

export function parseSnapshot(value: unknown): ProjectSnapshot {
  const snapshot = value as ProjectSnapshot | undefined;
  if (
    !snapshot ||
    snapshot.runtime !== "docker" ||
    typeof snapshot.available !== "boolean" ||
    !Array.isArray(snapshot.projects) ||
    !snapshot.projects.every(validProject) ||
    new Set(snapshot.projects.map((item) => item.id)).size !== snapshot.projects.length ||
    (snapshot.error !== undefined && typeof snapshot.error !== "string")
  )
    throw new Error("服务端返回了无效的项目列表，请重试。");
  return snapshot;
}
