import "@solidjs/web";

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-modal-actions": HTMLAttributes<HTMLElement>;
      "factory-inline-text": HTMLAttributes<HTMLElement>;
      "openclaw-factory-session-status": HTMLAttributes<HTMLElement>;
      "openclaw-factory-toast": HTMLAttributes<HTMLElement>;
    }
  }
}
