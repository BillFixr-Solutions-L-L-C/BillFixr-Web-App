import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseMock } from "@/test/supabaseMock";
import AssignedStaff from "./AssignedStaff";

const mock = createSupabaseMock();
vi.mock("@/lib/supabase/client", () => ({ createClient: () => mock.client }));

const show = (assigned: string[] = []) =>
  render(<AssignedStaff customerId="cust-1" staff={[{ id: "con-1", name: "Casey" }]} initialAssignedIds={assigned} />);

beforeEach(() => {
  mock.reset();
  vi.clearAllMocks();
});

describe("AssignedStaff", () => {
  it("assigns a contractor to the customer", async () => {
    show();
    await userEvent.click(screen.getByRole("checkbox", { name: "Casey" }));

    expect(mock.from).toHaveBeenCalledWith("staff_assignments");
    expect(mock.from.mock.results[0].value.insert).toHaveBeenCalledWith({ staff_id: "con-1", customer_id: "cust-1" });
    expect(screen.getByRole("checkbox", { name: "Casey" })).toBeChecked();
  });

  it("takes the customer away again", async () => {
    show(["con-1"]);
    await userEvent.click(screen.getByRole("checkbox", { name: "Casey" }));

    expect(mock.from.mock.results[0].value.delete).toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: "Casey" })).not.toBeChecked();
  });

  it("does not show a change that was refused", async () => {
    mock.queueResult("staff_assignments", { data: null, error: { message: "row-level security" } });
    show();
    await userEvent.click(screen.getByRole("checkbox", { name: "Casey" }));

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Casey" })).not.toBeChecked();
  });
});
