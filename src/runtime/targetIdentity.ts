import path from "node:path";

export function targetIdentity(root: string, projectName: string, serviceName: string, serviceId = projectName + "/" + serviceName) {
  const projectId = path.resolve(root);
  const targetId = encodeURIComponent(projectId) + "/" + encodeURIComponent(serviceName);
  return { targetId, projectId, projectName, serviceId, serviceName };
}
