import { getNegotiation } from "@/lib/automation-engine";
import { isBackendConfigured } from "@/lib/aiStack";
import { engineLetters, type EngineLetter } from "@/lib/negotiationDocuments";
import type { AutomationNegotiation } from "@/types/automation-engine";

/**
 * The negotiation behind a case, or null.
 *
 * Never throws. Every screen that calls this has to render when the
 * engine is down or unconfigured -- it runs on a free Render instance
 * that spins down -- and a customer looking at their own case does not
 * need the engine to be awake to read it.
 */
export async function loadNegotiation(negotiationId: string | null): Promise<AutomationNegotiation | null> {
  if (!negotiationId || !isBackendConfigured("automation-engine")) return null;
  try {
    return await getNegotiation(negotiationId);
  } catch (err) {
    console.error("Could not read negotiation", negotiationId, err);
    return null;
  }
}

/** The letters the engine has sent on a case, for the document list. */
export async function fetchEngineLetters(negotiationId: string | null): Promise<EngineLetter[]> {
  return engineLetters(await loadNegotiation(negotiationId));
}
