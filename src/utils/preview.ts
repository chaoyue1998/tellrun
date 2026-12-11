import type { AgentMessage } from "../core/types.js";

export function createPreviewPublisher({
  isStopped,
  getMessages,
  onText,
  onError,
}: {
  isStopped: () => boolean;
  getMessages: () => AgentMessage[];
  onText: (messages: AgentMessage[]) => void;
  onError: () => void;
}) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextPreviewAt = 0;

  function publish() {
    if (isStopped() || timer) return;
    if (Date.now() < nextPreviewAt) {
      timer = setTimeout(() => {
        timer = undefined;
        try {
          publish();
        } catch {
          onError();
        }
      }, nextPreviewAt - Date.now());
      return;
    }
    const messages = getMessages();
    if (!nextPreviewAt && !messages.length) return;
    nextPreviewAt = Date.now() + 1_000;
    onText(messages);
  }

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }

  return { publish, cancel };
}
