import { DEFAULT_LANGUAGE, type Language } from "@/lib/language";

// The customer-facing email copy, in each language we write to customers
// in.
//
// Only the emails BillFixr sends to the CUSTOMER live here. Nothing
// addressed to a hospital does, and nothing ever should: a dispute letter,
// a follow-up and a counter-offer are English whoever the customer is, and
// they are written by the engine, not from this file. See
// src/lib/language.ts.
//
// The Spanish here is written to be read by someone worried about a
// medical bill: plain, short, and never cheerier than the English. It
// should be reviewed by a native speaker before launch -- it is
// translation by a careful non-specialist, which is good enough to ship
// behind a flag and not good enough to claim as localised.

export type EmailMessage = {
  subject: string;
  heading: string;
  body: string;
  cta: string;
};

export type MessageId =
  | "responseReceived"
  | "closedNoResponse"
  | "closedProviderDisputed"
  // Added 2026-12-23. The endings that are not about what the provider
  // did: a case the client asked us to drop, a duplicate, a bill they
  // settled themselves. One message, with the reason's own sentence
  // substituted in -- what differs between them is a sentence, not a
  // story, and seven near-identical templates in two languages would
  // drift apart the first time the shared half was edited.
  | "closedAdministratively"
  | "stillWaiting"
  | "welcome"
  | "accountDeleted"
  // Added 2026-11-19. These three were written as English literals inside
  // their route handlers, so a customer registered in Spanish got them in
  // English -- the profile column was read correctly everywhere it was
  // read, and these three never read it.
  | "letterSent"
  | "supportReply"
  | "supportInProgress"
  | "supportResolved"
  // Added 2026-12-18. The first non-transactional mail the product
  // sends: a nudge to someone who registered and never uploaded
  // anything. Carries an unsubscribe link, unlike everything above it.
  | "nudgeMonth1"
  | "nudgeMonth3";

const MESSAGES: Record<MessageId, Record<Language, EmailMessage>> = {
  // The first thing we ever send them.
  welcome: {
    en: {
      subject: "Welcome to BillFixr",
      heading: "Welcome to BillFixr",
      body: "Here's how it works, from the bill you upload to the money you keep.",
      cta: "Upload Your Bill",
    },
    es: {
      subject: "Bienvenido a BillFixr",
      heading: "Bienvenido a BillFixr",
      body: "Así funciona, desde la factura que sube hasta el dinero que se ahorra.",
      cta: "Suba su factura",
    },
  },

  // A month on, nothing uploaded. Written to be useful rather than
  // needy: it says what the service does and what it costs, because the
  // most likely reason someone stopped is that they were not sure either.
  nudgeMonth1: {
    en: {
      subject: "Your bill is probably still wrong",
      heading: "Still sitting on that bill?",
      body:
        "You signed up a month ago and haven't sent us a bill yet. No pressure — but most hospital bills contain at least one error, and you only pay us if we actually get yours reduced. It takes about two minutes to upload one.",
      cta: "Upload Your Bill",
    },
    es: {
      subject: "Su factura probablemente sigue teniendo errores",
      heading: "¿Todavía tiene esa factura?",
      body:
        "Se registró hace un mes y aún no nos ha enviado ninguna factura. Sin compromiso: la mayoría de las facturas de hospital tienen al menos un error, y usted solo nos paga si conseguimos reducir la suya. Subir una toma unos dos minutos.",
      cta: "Suba su factura",
    },
  },

  // Three months on. The last one, and it says so -- a nudge that never
  // admits it is the last is the one people mark as spam.
  nudgeMonth3: {
    en: {
      subject: "One last thing from BillFixr",
      heading: "We'll stop here",
      body:
        "It's been a few months since you signed up and we haven't heard from you, so this is the last email of this kind we'll send. Your account stays open, and if a bill turns up that doesn't look right, we'll be here. Nothing is charged unless we reduce it.",
      cta: "Upload Your Bill",
    },
    es: {
      subject: "Una última cosa de BillFixr",
      heading: "Lo dejamos aquí",
      body:
        "Han pasado unos meses desde que se registró y no hemos sabido de usted, así que este es el último correo de este tipo que le enviaremos. Su cuenta sigue abierta y, si le llega una factura que no parece correcta, aquí estaremos. No se cobra nada a menos que la reduzcamos.",
      cta: "Suba su factura",
    },
  },

  // Account closed at their request.
  accountDeleted: {
    en: {
      subject: "Your BillFixr account has been deleted",
      heading: "Your account has been deleted",
      body:
        "Your BillFixr account and the bills stored with it have been permanently removed. " +
        "Nothing of yours remains on our systems.",
      cta: "Visit BillFixr",
    },
    es: {
      subject: "Su cuenta de BillFixr ha sido eliminada",
      heading: "Su cuenta ha sido eliminada",
      body:
        "Su cuenta de BillFixr y las facturas guardadas en ella se eliminaron de forma permanente. " +
        "No queda nada suyo en nuestros sistemas.",
      cta: "Ir a BillFixr",
    },
  },

  // The provider wrote back.
  responseReceived: {
    en: {
      subject: "Your provider responded",
      heading: "Your provider responded",
      body: "Good news - your provider has responded to your case. Review the details and next steps from your dashboard.",
      cta: "View Your Case",
    },
    es: {
      subject: "Su proveedor respondió",
      heading: "Su proveedor respondió",
      body: "Buenas noticias: su proveedor respondió a su caso. Revise los detalles y los siguientes pasos en su panel.",
      cta: "Ver su caso",
    },
  },

  // The chases are done, the provider never replied, the case is closed.
  //
  // Deliberately counts nothing. It said "followed up three times" and the
  // schedule is now two, so the number was a fact about the code that had
  // to be remembered in two languages every time the cadence changed.
  //
  // It also now says what the record is FOR. Asked for on 2026-12-03: a
  // customer whose provider ignored them should be told the file is theirs
  // to use if they take it further. It still promises no outcome and
  // recommends no course of action -- naming what they hold is not advice
  // about what to do with it.
  closedProviderDisputed: {
    en: {
      subject: "Your case has been closed",
      heading: "Your provider disputes the findings",
      body:
        "We sent your dispute and pressed it, and your provider maintains the bill is correct. " +
        "We've closed the case. You owe us nothing - our fee is a share of what we save you, " +
        "and there was no reduction. Your full documented record is on your dashboard - the " +
        "dispute we sent, everything they said back, and the dates. It is yours to download and " +
        "keep, and to use if you decide to take this further with the provider, an insurer, a " +
        "regulator, or an adviser of your own.",
      cta: "View Your Case",
    },
    es: {
      subject: "Su caso se ha cerrado",
      heading: "Su proveedor no acepta los hallazgos",
      body:
        "Enviamos su disputa e insistimos, y su proveedor sostiene que la factura es correcta. " +
        "Hemos cerrado el caso. No nos debe nada: nuestra comisión es una parte de lo que le " +
        "ahorramos, y no hubo reducción. Su expediente completo está en su panel: la disputa que " +
        "enviamos, todo lo que respondieron y las fechas. Es suyo para descargar y conservar, y " +
        "para usarlo si decide llevar esto más lejos con el proveedor, una aseguradora, un " +
        "regulador o un asesor propio.",
      cta: "Ver su caso",
    },
  },
  closedAdministratively: {
    en: {
      subject: "Your case has been closed",
      heading: "Your case has been closed",
      // {reason} is one full sentence from caseCloseReasons.ts. The rest
      // is the same promise the other two closes make, and it has to keep
      // saying "you owe us nothing" -- that is about OUR fee, never about
      // the hospital bill, and it is the most consequential sentence in
      // the message.
      body:
        "{reason} You owe us nothing - our fee is a share of what we save you, and there was " +
        "no reduction. Your full documented record is on your dashboard. It is yours to " +
        "download and keep, and to use if you decide to take this further with the provider, " +
        "an insurer, a regulator, or an adviser of your own.",
      cta: "View Your Case",
    },
    es: {
      subject: "Su caso se ha cerrado",
      heading: "Su caso se ha cerrado",
      body:
        "{reason} No nos debe nada: nuestra comisión es una parte de lo que le ahorramos, y no " +
        "hubo reducción. Su expediente completo está en su panel. Es suyo para descargar y " +
        "conservar, y para usarlo si decide llevar esto más lejos con el proveedor, una " +
        "aseguradora, un regulador o un asesor propio.",
      cta: "Ver su caso",
    },
  },
  closedNoResponse: {
    en: {
      subject: "Your case has been closed",
      heading: "Your provider didn't respond",
      body:
        "We sent your dispute and followed it up, and your provider didn't reply. " +
        "We've closed the case. Your full documented record is on your dashboard - " +
        "the dispute we sent, every follow-up, and the dates they went out. " +
        "It is yours to download and keep, and to use if you decide to take this " +
        "further with the provider, an insurer, a regulator, or an adviser of your own.",
      cta: "View Your Case",
    },
    es: {
      subject: "Su caso se ha cerrado",
      heading: "Su proveedor no respondió",
      body:
        "Enviamos su disputa y le dimos seguimiento, y su proveedor no respondió. " +
        "Hemos cerrado el caso. Su expediente completo está en su panel: " +
        "la disputa que enviamos, cada seguimiento y las fechas en que se enviaron. " +
        "Puede descargarlo y conservarlo, y usarlo si decide llevar el asunto más lejos " +
        "con el proveedor, una aseguradora, un regulador o un asesor de su elección.",
      cta: "Ver su caso",
    },
  },

  // The scheduled "nothing has happened yet" note.
  stillWaiting: {
    en: {
      subject: "Update on your BillFixr case",
      heading: "Still waiting on your provider",
      body:
        "We're still waiting to hear back from your provider about {filename}. " +
        "No action is needed on your end - we'll keep following up and let you know as soon as there's a response.",
      cta: "View Your Case",
    },
    es: {
      subject: "Actualización sobre su caso de BillFixr",
      heading: "Seguimos esperando a su proveedor",
      body:
        "Seguimos esperando la respuesta de su proveedor sobre {filename}. " +
        "No necesita hacer nada: continuaremos dando seguimiento y le avisaremos en cuanto haya respuesta.",
      cta: "Ver su caso",
    },
  },

  // The case has left the building: the appeal letter is with the provider.
  letterSent: {
    en: {
      subject: "Your appeal letter has been sent",
      heading: "Your appeal letter is on its way",
      body: "We've sent your appeal letter to your provider on your behalf. We'll keep following up automatically and let you know as soon as there's a response.",
      cta: "View Your Case",
    },
    es: {
      subject: "Enviamos su carta de reclamación",
      heading: "Su carta de reclamación va en camino",
      body: "Enviamos su carta de reclamación a su proveedor en su nombre. Seguiremos insistiendo automáticamente y le avisaremos en cuanto haya respuesta.",
      cta: "Ver su caso",
    },
  },

  // An agent has written back. The agent's own words are sent as typed --
  // a human wrote them to this customer, and running them through a
  // dictionary would be worse than leaving them alone. What is translated
  // is everything around them.
  supportReply: {
    en: {
      subject: "Re: {subject}",
      heading: "A reply from BillFixr Support",
      body: "You can reply straight to this email and it will reach us.",
      cta: "View Support",
    },
    es: {
      subject: "Re: {subject}",
      heading: "Una respuesta de Soporte de BillFixr",
      body: "Puede responder directamente a este correo y nos llegará.",
      cta: "Ver Soporte",
    },
  },

  supportInProgress: {
    en: {
      subject: "We're looking into your support ticket",
      heading: "We're on it",
      body: 'An agent has picked up your ticket about "{subject}" and is looking into it now.',
      cta: "View Support",
    },
    es: {
      subject: "Estamos revisando su solicitud de soporte",
      heading: "Estamos en ello",
      body: "Un agente ha tomado su solicitud sobre «{subject}» y la está revisando ahora.",
      cta: "Ver Soporte",
    },
  },

  supportResolved: {
    en: {
      subject: "Your support ticket has been resolved",
      heading: "Your ticket has been resolved",
      body: 'Your ticket about "{subject}" has been marked resolved. If you still need help, just send another message from Support.',
      cta: "View Support",
    },
    es: {
      subject: "Su solicitud de soporte se ha resuelto",
      heading: "Su solicitud se ha resuelto",
      body: "Su solicitud sobre «{subject}» se marcó como resuelta. Si todavía necesita ayuda, envíenos otro mensaje desde Soporte.",
      cta: "Ver Soporte",
    },
  },
};

/**
 * "Hi <name>," in the customer's language.
 *
 * Separate from the body copy because the name is interpolated and the
 * punctuation differs. It lived inside caseStatusSync.ts, which meant
 * every other sender either wrote its own English one or did without --
 * and the support emails wrote their own.
 */
export function greeting(name: string | null | undefined, language: Language): string {
  const who = (name ?? "").trim();
  if (language === "es") return who ? `Hola ${who},` : "Hola,";
  return who ? `Hi ${who},` : "Hi there,";
}

/**
 * The copy for one email in one language.
 *
 * Falls back to English for any language we have not written, rather than
 * returning an empty string or the message id: an email in the wrong
 * language is recoverable, an email with no words is not.
 */
export function emailCopy(id: MessageId, language: Language): EmailMessage {
  const byLanguage = MESSAGES[id];
  return byLanguage[language] ?? byLanguage[DEFAULT_LANGUAGE];
}

/**
 * Fills {placeholders} in a body.
 *
 * Values are substituted as given. Anything reaching an HTML email must
 * still be escaped by the caller -- this does not escape, because it does
 * not know whether its output is going into HTML or a plain-text part.
 */
export function fillCopy(text: string, values: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : whole,
  );
}

/** The two prose sections, the button and the sign-off of the welcome
 *  email. Separate from MESSAGES because they do not fit the four-field
 *  EmailMessage shape, and alongside WELCOME_STEPS because they are part
 *  of the same email. */
export const WELCOME_SECTIONS: Record<
  Language,
  { costsTitle: string; costsBody: string; privacyTitle: string; privacyBody: string; support: string; rights: string }
> = {
  en: {
    costsTitle: "What it costs",
    costsBody:
      "A small $5 commitment fee gets your bill into the queue for review right away - it goes toward your final BillFixr fee, so it's never extra. If we find and fix errors, a success fee applies only as a percentage of what you actually save. If no errors are found, that's all you ever pay - no success fee.",
    privacyTitle: "Your documents are private",
    privacyBody:
      "Your bill is only used to review and negotiate on your behalf - it's not shared or sold, and you can see everything we're doing from your dashboard at any time.",
    support: "Questions? Reach us anytime from the Support tab in your dashboard.",
    rights: "Copyright 2026 BillFixr Technologies. All Rights Reserved.",
  },
  es: {
    costsTitle: "Lo que cuesta",
    // The success fee is a percentage of the SAVING, never of the
    // corrected bill. See docs/FEES.md -- the Spanish has to say the same
    // thing, because this is the paragraph someone reads before paying.
    costsBody:
      "Una tarifa de compromiso de $5 pone su factura en la cola de revisión de inmediato, y se descuenta de su tarifa final de BillFixr, así que nunca es un cargo adicional. Si encontramos y corregimos errores, se aplica una comisión por éxito que es solo un porcentaje de lo que usted ahorra. Si no encontramos errores, eso es todo lo que paga: sin comisión por éxito.",
    privacyTitle: "Sus documentos son privados",
    privacyBody:
      "Su factura solo se usa para revisarla y negociar en su nombre; no se comparte ni se vende, y usted puede ver todo lo que hacemos desde su panel en cualquier momento.",
    support: "¿Tiene preguntas? Escríbanos cuando quiera desde la pestaña Soporte de su panel.",
    rights: "Copyright 2026 BillFixr Technologies. Todos los derechos reservados.",
  },
};

/** The four "how it works" steps in the welcome email. */
export const WELCOME_STEPS: Record<Language, { title: string; description: string }[]> = {
  en: [
    { title: "Upload Your Bill", description: "Upload your medical bill" },
    { title: "We Review & Detect Errors", description: "AI scans for overcharges and hidden fees" },
    { title: "We Negotiate For You", description: "Our experts negotiate with providers" },
    { title: "You Save Money", description: "Receive your reduced bill" },
  ],
  es: [
    { title: "Suba su factura", description: "Suba su factura médica" },
    { title: "Revisamos y detectamos errores", description: "La IA busca cobros excesivos y cargos ocultos" },
    { title: "Negociamos por usted", description: "Nuestro equipo negocia con los proveedores" },
    { title: "Usted ahorra", description: "Reciba su factura reducida" },
  ],
};

/** The two emails that go to someone who has no account yet.
 *
 *  A newsletter subscriber and a job applicant have no profile, so there
 *  is no communication_language to read. What there is instead is the
 *  language they were reading the site in when they typed their address,
 *  which the form sends with the request. It is a weaker signal than a
 *  registered preference -- it is whatever the switcher happened to be
 *  on -- but it is a great deal better than assuming English. */
export const PUBLIC_EMAILS: Record<
  Language,
  {
    newsletter: { subject: string; heading: string; body: string; footer: string };
    application: { subject: string; heading: string; body: string };
    /** The signup confirmation. Sent by this app rather than by GoTrue --
     *  see src/app/api/auth/register/route.ts for why. */
    confirm: { subject: string; heading: string; body: string; cta: string; footer: string };
  }
> = {
  en: {
    newsletter: {
      subject: "You're subscribed to BillFixr",
      heading: "You're on the list",
      body: "Thanks for subscribing. We'll send you occasional updates on medical billing, your rights as a patient, and what BillFixr is working on.",
      footer: "Didn't subscribe? You can safely ignore this email.",
    },
    confirm: {
      subject: "Confirm your BillFixr account",
      heading: "Welcome to BillFixr",
      body: "Thanks for signing up with {email}. Confirm your email to activate your account and start reviewing your medical bills.",
      cta: "Confirm Your Account",
      footer: "If you didn't create a BillFixr account, you can safely ignore this email.",
    },
    application: {
      subject: "We received your application",
      heading: "Application received",
      body: "Hi {name}, thanks for applying for {role}. Our team will review your application and reach out if it's a match.",
    },
  },
  es: {
    newsletter: {
      subject: "Se suscribió a BillFixr",
      heading: "Ya está en la lista",
      body: "Gracias por suscribirse. Le enviaremos novedades ocasionales sobre facturación médica, sus derechos como paciente y en qué está trabajando BillFixr.",
      footer: "¿No se suscribió? Puede ignorar este mensaje.",
    },
    confirm: {
      subject: "Confirme su cuenta de BillFixr",
      heading: "Bienvenido a BillFixr",
      body: "Gracias por registrarse con {email}. Confirme su correo para activar su cuenta y empezar a revisar sus facturas médicas.",
      cta: "Confirmar cuenta",
      footer: "Si no creó una cuenta en BillFixr, puede ignorar este mensaje.",
    },
    application: {
      subject: "Recibimos su solicitud",
      heading: "Solicitud recibida",
      body: "Hola {name}, gracias por postularse para {role}. Nuestro equipo revisará su solicitud y le escribirá si encaja.",
    },
  },
};
