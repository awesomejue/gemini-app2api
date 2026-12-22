import * as piAi from '@earendil-works/pi-ai';
import { registerGeminiAppExtension } from './provider.js';
import { createPiFrameMonitor } from './frame-diagnostics.js';

export default function (pi) {
  const frames = createPiFrameMonitor();
  registerGeminiAppExtension(pi, {
    createFrameTracker: frames.track,
    createProvider: piAi.createProvider,
    createAssistantMessageEventStream: piAi.createAssistantMessageEventStream,
    getCurrentSystemPrompt: piAi.getCurrentSystemPrompt,
    getCurrentTools: piAi.getCurrentTools,
    toToolDeclaration: piAi.toToolDeclaration,
  });
  pi.registerCommand('gemini-frames', {
    description: 'Show recent Gemini response frame diagnostics and the local log path',
    handler: async (_args, ctx) => ctx.ui?.notify?.(frames.status(), 'info'),
  });
}
