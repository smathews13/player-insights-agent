import { PiaAvatar } from './PiaMark';
import { useBrandNames } from './branding';

/** The one reader-facing caveat used wherever Player Insights Agent presents AI analysis. */
export const AI_ANALYSIS_CAVEAT = 'Player Insights Agent analysis. AI can make mistakes.';

/**
 * Quiet product mark and caveat, with no provenance or run-specific text mixed in.
 *
 * The mark is decorative because the adjacent sentence names Player Insights Agent. Keeping
 * the whole sentence in one text node makes its accessible text exactly the
 * shared copy, once.
 */
export function AIAnalysisCaveat({ className = '', showMark = true }: { className?: string; showMark?: boolean }) {
  const { appName, custom } = useBrandNames();
  return (
    <p className={className} data-ai-analysis-caveat="">
      {/* The product mark belongs to the product name; a deployment's own name stands alone. */}
      {showMark && !custom ? <PiaAvatar size={14} /> : null}
      <span>{`${appName} analysis. AI can make mistakes.`}</span>
    </p>
  );
}
