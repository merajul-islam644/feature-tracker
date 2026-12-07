// Plan-mode + user-choice state for the embedded AI panel — localStorage,
// keyed per project (same scheme as sessions/memory/skills). A produced
// plan must survive a page reload: the approval card IS the user's pending
// decision, and losing it would force re-running the whole prompt. The
// same durability applies to a pending ask_user_choice card (the BACKEND
// GATE): the model's turn ended awaiting the user's answer, and a reload
// must not lose the question.

export type AiChoiceOption = { id: string; label: string; hint?: string };
export type AiPendingChoice = {
  question: string;
  multi?: boolean;
  options: AiChoiceOption[];
  /** The id the model recommends — renders as a badge on that row. */
  recommended?: string;
};

export type AiPlanState = {
  /** Plan mode toggle — tasks plan first, execute on approval. */
  planMode: boolean;
  /** The produced plan awaiting the user's Execute/Discard decision. */
  pendingPlan: string | null;
  /** A pending ask_user_choice card (e.g. the BACKEND GATE) awaiting the
   *  user's pick — the run is paused until they answer. */
  pendingChoice: AiPendingChoice | null;
};

const KEY_PREFIX = "wb-ai-plan.v1:";

function storageKey(projectId: string): string {
  return `${KEY_PREFIX}${projectId}`;
}

export function loadPlanState(projectId: string): AiPlanState {
  try {
    const raw = localStorage.getItem(storageKey(projectId));
    if (!raw) return { planMode: false, pendingPlan: null, pendingChoice: null };
    const parsed = JSON.parse(raw) as Partial<AiPlanState> | null;
    const choice =
      parsed?.pendingChoice &&
      typeof parsed.pendingChoice === "object" &&
      typeof (parsed.pendingChoice as AiPendingChoice).question === "string" &&
      Array.isArray((parsed.pendingChoice as AiPendingChoice).options) &&
      (parsed.pendingChoice as AiPendingChoice).options.length > 0
        ? (parsed.pendingChoice as AiPendingChoice)
        : null;
    return {
      planMode: parsed?.planMode === true,
      pendingPlan: typeof parsed?.pendingPlan === "string" ? parsed.pendingPlan : null,
      pendingChoice: choice,
    };
  } catch {
    return { planMode: false, pendingPlan: null, pendingChoice: null };
  }
}

export function savePlanState(projectId: string, state: AiPlanState): void {
  try {
    localStorage.setItem(storageKey(projectId), JSON.stringify(state));
  } catch {
    // quota / private mode — in-memory only for this session
  }
}
