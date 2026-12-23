import { cleanup, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DISPLAY_LANGUAGE_COOKIE, type Language } from "@/lib/language";

// The four legal pages, in both languages.
//
// The type checker proves every key exists. It cannot prove a page reads
// the dictionary at all: a page that kept its English literals compiles
// and renders English forever. These assert the Spanish words really
// reach the screen, and -- because two of these pages build their jump
// nav from an array -- that the array is built per request rather than
// once at import.

let language: Language = "en";

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === DISPLAY_LANGUAGE_COOKIE ? { value: language } : undefined),
  }),
}));

vi.mock("next/navigation", () => ({
  // The navbar carries the language switcher, which refreshes the route.
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/",
}));

const TermsPage = (await import("./terms/page")).default;
const PrivacyPage = (await import("./privacy/page")).default;
const CompliancePage = (await import("./compliance/page")).default;
const PoliciesPage = (await import("./policies/page")).default;

async function renderIn(lang: Language, Page: () => Promise<React.JSX.Element>) {
  // Explicit, because a couple of these render the same page twice in one
  // test to prove the language actually changes between requests.
  // Automatic cleanup only runs between tests, so without this the first
  // render's English is still in the document for the second's assertions
  // -- which made the freeze this test exists to catch look like a pass.
  cleanup();
  language = lang;
  render(await Page());
}

beforeEach(() => {
  language = "en";
});

describe("the terms of service", () => {
  it("renders in English", async () => {
    await renderIn("en", TermsPage);
    expect(screen.getByRole("heading", { name: "Terms of Service", level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/does not provide medical advice/i)).toBeInTheDocument();
  });

  it("renders in Spanish", async () => {
    await renderIn("es", TermsPage);
    expect(screen.getByRole("heading", { name: "Términos del Servicio", level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/no brinda asesoramiento médico/i)).toBeInTheDocument();
    expect(screen.queryByText(/does not provide medical advice/i)).not.toBeInTheDocument();
  });

  it("translates the date beside the heading, not just the label", async () => {
    await renderIn("es", TermsPage);
    expect(screen.getByText(/Última actualización: diciembre de 2026/)).toBeInTheDocument();
    expect(screen.queryByText(/December 2026/)).not.toBeInTheDocument();
  });

  it("says that an account alone does not appoint us", async () => {
    // docs/ENGINE-GAPS.md: every dispute letter signs off "Authorized
    // Representative on behalf of: <patient>", and until the per-bill
    // authorisation was built nothing in these pages appointed BillFixr
    // as anyone's representative. The page now has to say where that
    // authority comes from -- and say it before the reader signs up.
    await renderIn("en", TermsPage);
    expect(screen.getByText(/does not make BillFixr your representative/i)).toBeInTheDocument();
    expect(screen.getByText(/We do not open a dispute without it/i)).toBeInTheDocument();
  });

  it("states the limits of that authority, not only its scope", async () => {
    await renderIn("en", TermsPage);
    // "We are not a legal service" sat in section 2 while the letters we
    // send are addressed to a hospital's legal counsel. The limits have
    // to be beside the grant, where someone reading the grant sees them.
    expect(screen.getByText(/Make us your lawyer/i)).toBeInTheDocument();
    expect(screen.getByText(/psychotherapy notes/i)).toBeInTheDocument();
  });

  it("tells the reader how to withdraw it", async () => {
    // 45 C.F.R. 164.508 requires the authorisation itself to state the
    // right to revoke. The terms say the same thing in plain words, and
    // admit what revoking cannot undo.
    await renderIn("en", TermsPage);
    expect(screen.getByText(/withdraw the authorisation at any time/i)).toBeInTheDocument();
    expect(screen.getByText(/cannot be recalled/i)).toBeInTheDocument();
  });

  it("renumbers the sections the new one pushed down", async () => {
    // The section numbers are typed into the copy by hand, in two
    // languages, so an inserted section is the one change that silently
    // leaves two sections sharing a number.
    await renderIn("en", TermsPage);
    const numbers = screen
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent?.match(/^(\d+)\./)?.[1]);
    expect(numbers).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"]);
  });

  it("does not claim methods this product does not have", async () => {
    // Section 7 used to promise "every available method to help reduce
    // your bill", two sections below "We are not a legal service". The
    // engine writes letters -- by email, e-fax or certified mail -- and
    // escalates to a dispute department. It files nothing with a
    // regulator, contacts no insurer, and sues nobody.
    await renderIn("en", TermsPage);
    expect(screen.queryByText(/every available method/i)).not.toBeInTheDocument();
    expect(screen.getByText(/do not take legal action, file complaints with regulators/i)).toBeInTheDocument();
  });

  it("admits that our letters cannot stop collection by themselves", async () => {
    // letter_generator asserts suspension of collection, interest and
    // credit reporting under the FDCPA and 501(r)(6). Asserting it in a
    // letter is not the same as it happening, and the terms should not
    // let a reader believe the bill is frozen because we wrote in.
    await renderIn("en", TermsPage);
    expect(screen.getByText(/do not stop collection activity or credit reporting ourselves/i)).toBeInTheDocument();
    expect(screen.getByText(/whether they do is their decision/i)).toBeInTheDocument();
  });

  it("says a provider may never reply, and what happens then", async () => {
    // The close reasons added in #112 include a provider we could not
    // reach at all. The terms now say that outcome exists up front.
    await renderIn("en", TermsPage);
    expect(screen.getByText(/cannot compel a provider to reply/i)).toBeInTheDocument();
    expect(screen.getByText(/we tell you plainly and close the case/i)).toBeInTheDocument();
  });

  it("keeps the fee basis consistent with docs\/FEES.md", async () => {
    // The fee is a share of the saving. Section 7 is where a reader
    // learns there may be no saving, so it has to say it there too.
    await renderIn("en", TermsPage);
    expect(screen.getByText(/a share of what you save/i)).toBeInTheDocument();
  });

  it("says it in Spanish too", async () => {
    await renderIn("es", TermsPage);
    expect(screen.getByText(/no convierte a BillFixr en su representante/i)).toBeInTheDocument();
    expect(screen.queryByText(/does not make BillFixr your representative/i)).not.toBeInTheDocument();
    expect(screen.getByText(/No emprendemos acciones legales/)).toBeInTheDocument();
    expect(screen.queryByText(/todos los métodos disponibles/)).not.toBeInTheDocument();
  });
});

describe("the privacy policy", () => {
  it("renders in Spanish, including the sentence that wraps a link", async () => {
    await renderIn("es", PrivacyPage);
    expect(screen.getByRole("heading", { name: "Política de Privacidad", level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/Nunca vendemos sus datos/)).toBeInTheDocument();
    // The cookie sentence is split into three keys around an anchor; a
    // missed middle piece shows up as an English link in Spanish prose.
    expect(screen.getByRole("link", { name: "Política de cookies" })).toBeInTheDocument();
    expect(screen.queryByText(/We never sell your data/)).not.toBeInTheDocument();
  });
});

describe("the compliance page", () => {
  it("renders in Spanish", async () => {
    await renderIn("es", CompliancePage);
    expect(screen.getByText(/Su información médica se trata con el máximo nivel de cuidado/)).toBeInTheDocument();
  });

  it("translates the jump nav, which is built from an array", async () => {
    // The shape that froze three times before: an array of labels
    // evaluated once at module load would keep the first request's
    // language for every later request.
    await renderIn("en", CompliancePage);
    expect(screen.getByRole("link", { name: "Accessibility (ADA)" })).toBeInTheDocument();

    await renderIn("es", CompliancePage);
    expect(screen.getByRole("link", { name: "Accesibilidad (ADA)" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Accessibility (ADA)" })).not.toBeInTheDocument();
  });

  it("says representation comes from a signed authorisation, not from signing up", async () => {
    await renderIn("en", CompliancePage);
    expect(screen.getByText(/not your personal representative by default/i)).toBeInTheDocument();
    expect(screen.getByText(/45 C.F.R/)).toBeInTheDocument();
    expect(screen.getByText(/only the account it names/i)).toBeInTheDocument();
  });

  it("leaves the statute acronyms alone", async () => {
    // HIPAA and DMCA are the names of U.S. laws, not words to translate.
    await renderIn("es", CompliancePage);
    expect(screen.getByRole("link", { name: "HIPAA" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "DMCA" })).toBeInTheDocument();
  });
});

describe("the service policies", () => {
  it("renders in Spanish", async () => {
    await renderIn("es", PoliciesPage);
    expect(screen.getByRole("heading", { name: "Políticas del Servicio", level: 1 })).toBeInTheDocument();
    expect(screen.getByText(/Todos los cargos se realizan en dólares estadounidenses/)).toBeInTheDocument();
  });

  it("translates the jump nav, which is built from an array", async () => {
    await renderIn("es", PoliciesPage);
    expect(screen.getByRole("link", { name: "Política de reembolsos" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Refund Policy" })).not.toBeInTheDocument();
  });

  it("does not claim that uploading a bill is permission to contact the provider", async () => {
    // It used to: "You allow us to contact the provider or billing
    // department on your behalf" was listed as something uploading a
    // document confirms. Uploading is not an authorisation, and the
    // dispute now will not start without the real one.
    await renderIn("en", PoliciesPage);
    expect(screen.getByText(/does not by itself let us contact your provider/i)).toBeInTheDocument();
    expect(screen.queryByText(/You allow us to contact the provider/i)).not.toBeInTheDocument();
  });

  it("states the success fee is charged on the reduction, not the corrected bill", async () => {
    // docs/FEES.md: the fee is a share of the saving. This page says the
    // customer is charged nothing if the bill is not reduced, which has
    // to stay true in both languages.
    await renderIn("es", PoliciesPage);
    expect(screen.getByText(/Si su factura no se reduce, no se le cobrará/)).toBeInTheDocument();
  });
});
