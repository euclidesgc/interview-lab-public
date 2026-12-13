// Shared shell of the extraction workers: one request in, one reply out. Relays CSP violations (as the
// voice workers do) so a blocked eval or fetch inside pdf.js or mammoth shows up in the page's log.
// Never posts or logs the extracted text anywhere but the reply.

import type { DocumentLayout, ExtractReply, ExtractRequest, ExtractWarning } from './extractTypes.ts';
import { EXTRACT_PROTOCOL, ExtractError } from './extractTypes.ts';

interface WorkerScope {
  postMessage(msg: ExtractReply): void;
  addEventListener(type: 'message', cb: (e: MessageEvent<ExtractRequest>) => void): void;
  addEventListener(type: 'securitypolicyviolation', cb: (e: SecurityPolicyViolationEvent) => void): void;
}

export function serveExtraction(run: (req: ExtractRequest) => Promise<{ layout: DocumentLayout; warnings: ExtractWarning[] }>): void {
  const scope = self as unknown as WorkerScope;
  scope.addEventListener('securitypolicyviolation', (e) =>
    scope.postMessage({ protocol: EXTRACT_PROTOCOL, type: 'csp', directive: e.effectiveDirective, blocked: e.blockedURI }),
  );
  scope.addEventListener('message', async ({ data }) => {
    if (data?.protocol !== EXTRACT_PROTOCOL) return; // pdf.js's own messages
    try {
      const { layout, warnings } = await run(data);
      scope.postMessage({ protocol: EXTRACT_PROTOCOL, type: 'done', layout, warnings });
    } catch (err) {
      const code = err instanceof ExtractError ? err.code : 'worker-failed';
      scope.postMessage({ protocol: EXTRACT_PROTOCOL, type: 'error', code, message: err instanceof Error ? err.message : String(err) });
    }
  });
}
