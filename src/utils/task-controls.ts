import {
  type Agent,
  type AgentAttachment,
  AgentError,
  type InteractionAnswer,
} from "../core/types.js";

export interface TaskRuntime {
  controller: AbortController;
  steer?: (prompt: string, attachments?: AgentAttachment[]) => Promise<void>;
  respond?: (id: string, answer: InteractionAnswer) => Promise<boolean>;
}

export function createTaskControls(
  tasks: ReadonlyMap<number, TaskRuntime>,
  agentName: string,
): Pick<Agent, "respond" | "steer" | "interrupt"> {
  return {
    async respond(taskId, id, answer) {
      return tasks.get(taskId)?.respond?.(id, answer) ?? false;
    },
    steer(taskId, prompt, attachments) {
      const steer = tasks.get(taskId)?.steer;
      if (!steer) {
        return Promise.reject(
          new AgentError(`${agentName} has no active turn. Input not sent; resend to continue.`),
        );
      }
      return steer(prompt, attachments);
    },
    interrupt(taskId) {
      tasks.get(taskId)?.controller.abort();
    },
  };
}
