import { useState } from "react";
import { api } from "../api.ts";
import type { Ticket } from "../types.ts";
import { Markdown } from "./common.tsx";

/** The plan the team wrote, with "go" / "change the plan". Shown while a ticket waits for approval. */
export function ApprovalBox({ ticket, onDone }: { ticket: Ticket; onDone?: () => void }) {
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await fn();
      onDone?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="approval" data-testid="approval">
      <p className="small muted">The team has planned this ticket. Nothing has been changed yet. Say go to let Dev start, or say what should change in the plan.</p>
      <div className="brief">
        <Markdown text={ticket.brief || "_(no plan text)_"} />
      </div>
      <textarea
        rows={3}
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        aria-label="Notes on the plan"
        placeholder="Optional for go (e.g. keep it to the frontend). Required to change the plan."
      />
      {error && <p className="error-text small">{error}</p>}
      <div className="row">
        <button className="primary" disabled={busy} onClick={() => act(() => api.approve(ticket.id, notes))}>
          Go
        </button>
        <button disabled={busy || !notes.trim()} onClick={() => act(() => api.planChanges(ticket.id, notes))}>
          Change the plan
        </button>
      </div>
    </div>
  );
}
