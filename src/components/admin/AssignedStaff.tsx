"use client";

import { useState } from "react";
import { createClient } from "@/lib/supabase/client";

/**
 * Which contractors can see this customer.
 *
 * Someone whose role reaches "assigned only" customers sees nobody until
 * they are ticked here. The database enforces who may change it.
 */
export default function AssignedStaff({
  customerId,
  staff,
  initialAssignedIds,
}: {
  customerId: string;
  staff: { id: string; name: string }[];
  initialAssignedIds: string[];
}) {
  const [assigned, setAssigned] = useState(() => new Set(initialAssignedIds));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");

  async function toggle(staffId: string) {
    const removing = assigned.has(staffId);
    setBusyId(staffId);
    setError("");
    const table = createClient().from("staff_assignments");
    const { error: saveError } = removing
      ? await table.delete().eq("staff_id", staffId).eq("customer_id", customerId)
      : await table.insert({ staff_id: staffId, customer_id: customerId });
    setBusyId(null);
    if (saveError) {
      setError("That could not be saved. Please try again.");
      return;
    }
    setAssigned((current) => {
      const next = new Set(current);
      if (removing) next.delete(staffId);
      else next.add(staffId);
      return next;
    });
  }

  return (
    <fieldset className="mt-8 max-w-md rounded-2xl bg-white p-5 shadow-sm">
      <legend className="sr-only">Assigned contractors</legend>
      <p className="text-sm font-semibold text-gray-900">Assigned contractors</p>
      <p className="mt-1 text-xs text-gray-500">Contractors only see the customers they are assigned to.</p>
      {error && (
        <p role="alert" className="mt-3 text-sm text-red-600">
          {error}
        </p>
      )}
      <div className="mt-3 space-y-2">
        {staff.map((s) => (
          <label key={s.id} className="flex items-center gap-3 text-sm text-gray-700">
            <input
              type="checkbox"
              checked={assigned.has(s.id)}
              disabled={busyId !== null}
              onChange={() => toggle(s.id)}
              className="h-4 w-4 accent-[#0f7545]"
            />
            {s.name}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
