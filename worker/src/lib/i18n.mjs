// worker/src/lib/i18n.mjs — email string translations for digest emails.
// Kept minimal: only the strings that appear in outbound email HTML.
//
// es: machine-translated, pending native review (Anna's CBO network, wave 6).
// Extend SUPPORTED_LANGS in subscriptions.mjs and add a matching block here when
// a new language ships.

const EMAIL_STRINGS = {
  en: {
    digest_since:         "since {date}",
    digest_next_due:      "next due {date}",
    digest_next_meeting:  "next on {date}",

    // One date per item, in words.
    digest_days_left:     "{n} days left",
    digest_today:         "today",
    digest_tomorrow:      "tomorrow",
    digest_when_due:      "Due {date}",
    digest_when_closed:   "Closed {date}",
    digest_when_event:    "On {date}",
    digest_when_comments_close: "Comments close {date}",
    digest_when_apply:    "Apply {start} to {end}",
    digest_when_expected: "Expected by {date}",
    digest_when_statutory: "Statutory deadline {date}",
    digest_when_deadline_text: "Deadline: {text}",
    digest_when_no_deadline: "No computed deadline",
    digest_when_unconfirmed: "Deadline unconfirmed",
    digest_when_bid_opening: "Bid opening {date}",
    digest_when_expires:  "Expected to expire {date}",
    digest_deadline_rolling: "No fixed deadline (rolling)",
    digest_intent_when:   "The agency plans to award this without a bid, and you have until {date} to tell the agency you can do the work",
    digest_intent_no_date: "The agency plans to award this without a bid; contact the agency buyer named on the notice to tell them you can do the work.",

    // The one button on each item.
    digest_button_notice:   "Read the notice",
    digest_button_meeting:  "See the meeting",
    digest_button_exam:     "See the exam",
    digest_button_contract: "See the contract",
    digest_button_project:  "See the project on ZAP",
    digest_button_matter:   "See the matter",
    digest_button_mandate:  "See the agency's mandates",
    digest_source_city_record: "City Record",
    digest_source_noe:      "Official NOE",
    digest_source_law:      "Source law",
    digest_source_official: "Official source",
    digest_add_to_calendar: "Add to calendar",
    digest_join_online:     "Join online",

    email_why:            "You got this email because you subscribed on cityscroll.org.",
    email_change_or_pause: "Change or pause",
    digest_subscribed:    "You subscribed to this on cityscroll.org.",
    digest_unsubscribe:   "Unsubscribe",
    digest_unsubscribe_all: "Unsubscribe from all alerts",
    digest_manage:        "Manage alerts",
    // Prefs latency honesty (edits next digest) vs unsub (immediate).
    digest_prefs_cutover: "Changes apply to the next digest (about 9am Eastern).",
    digest_unsub_immediate: "takes effect immediately",
    rules_comment_open:   "Comments open through {date}",
    rules_comment_action: "Comment on NYC Rules",

    // Digest item time + action awareness (event-clock deadline state + next-action rail).
    digest_next_action_label:        "Next step:",
    digest_next_action_default:      "Follow the steps below",
    digest_deadline_closed:          "Closed",
    digest_deadline_closed_on:       "Closed (was {date})",
    digest_deadline_closes_today:    "Closes today",
    digest_deadline_closes_tomorrow: "Closes tomorrow",
    digest_deadline_closing_soon:    "Closing soon · due {date} ({n} days left)",
    digest_deadline_closing_soon_bare: "Closing soon",
    digest_deadline_open:            "Open through {date} ({n} days left)",
    digest_deadline_open_date:       "Open through {date}",
    digest_deadline_open_bare:       "Open",

    // One statement, so a quiet week is never mistaken for an outage.
    quiet_still_subscribed: "Nothing new for {label} since {date}. You are still subscribed.",
    quiet_still_subscribed_week: "Nothing new for {label} since {date}. You are still subscribed (weekly check-in).",
    quiet_last_check_in: "your last check-in",
    quiet_subscribed:    "You subscribed to this on cityscroll.org.",

    // {snippet}/{term} are pre-built HTML (a <mark>-wrapped hit) -- see matchEvidence() in
    // lib/digest.mjs for why an item needs this at all.
    digest_match_snippet: "Matched: \"{snippet}\"",
    digest_match_unknown: "Matched: \"{term}\"",
    digest_last_bought: "This agency last bought this in {year}; it went to {vendor} for {amount}.",
    quiet_still_open: "Still open from earlier weeks",

    // search_health: shown on a watch that hasn't matched anything new in a while (see
    // lib/search_health.mjs). {weeks} = how long it's been quiet.
    search_health_quiet: "This alert hasn't matched anything new in the last {weeks} weeks.",
    search_health_fix:   "Broaden this search →",

    // award_watch: one notice's award-arrival watch (see lib/search_health.mjs's neighbor,
    // alerts.mjs's processAwardSub()). {agency} = the notice's agency name.
    award_watch_subject:        "CityScroll: an award update for {agency}",
    award_watch_heading:        "Award update",
    award_watch_exact_label:    "Award registered",
    award_watch_fuzzy_label:    "Possible award match",
    award_watch_fuzzy_note:     "Matched by vendor and award date, not certain — named source only.",
    award_watch_vendor_unlisted:"vendor unlisted",
    award_watch_view_notice:    "View the notice on CityScroll →",

    // catch_up: next regular digest after a stall. The owed backlog since last
    // successful delivery folds in; name the coverage range so it is not "since yesterday."
    catch_up_subject: "CityScroll: catching up — {news} since your last digest on {date}{next} — {label}",
    catch_up_intro:   "Catching up: {n} items since your last digest on {date}.",
  },

  es: {
    digest_since:         "desde {date}",
    digest_next_due:      "próximo vencimiento {date}",
    digest_next_meeting:  "próxima reunión {date}",

    digest_days_left:     "quedan {n} días",
    digest_today:         "hoy",
    digest_tomorrow:      "mañana",
    digest_when_due:      "Vence {date}",
    digest_when_closed:   "Cerró {date}",
    digest_when_event:    "Fecha: {date}",
    digest_when_comments_close: "Los comentarios cierran {date}",
    digest_when_apply:    "Solicite del {start} al {end}",
    digest_when_expected: "Se espera antes del {date}",
    digest_when_statutory: "Plazo legal {date}",
    digest_when_deadline_text: "Plazo: {text}",
    digest_when_no_deadline: "Sin plazo calculado",
    digest_when_unconfirmed: "Fecha límite sin confirmar",
    digest_when_bid_opening: "Apertura de ofertas {date}",
    digest_when_expires:  "Vencimiento previsto {date}",
    digest_deadline_rolling: "Sin fecha límite fija (continua)",
    digest_intent_when:   "La agencia planea adjudicar esto sin licitación; tiene hasta {date} para avisar a la agencia que puede hacer el trabajo",
    digest_intent_no_date: "La agencia planea adjudicar esto sin licitación. Avise al comprador indicado en el aviso que puede hacer el trabajo.",

    digest_button_notice:   "Leer el aviso",
    digest_button_meeting:  "Ver la reunión",
    digest_button_exam:     "Ver el examen",
    digest_button_contract: "Ver el contrato",
    digest_button_project:  "Ver el proyecto en ZAP",
    digest_button_matter:   "Ver el asunto",
    digest_button_mandate:  "Ver los mandatos de la agencia",
    digest_source_city_record: "City Record",
    digest_source_noe:      "Aviso oficial (NOE)",
    digest_source_law:      "Ley de origen",
    digest_source_official: "Fuente oficial",
    digest_add_to_calendar: "Agregar al calendario",
    digest_join_online:     "Unirse en línea",

    email_why:            "Recibió este correo porque está suscrito en cityscroll.org.",
    email_change_or_pause: "Cambiar o pausar",
    digest_subscribed:    "Se suscribió a esto en cityscroll.org.",
    digest_unsubscribe:   "Darse de baja",
    digest_unsubscribe_all: "Darse de baja de todas las alertas",
    digest_manage:        "Administrar alertas",
    digest_prefs_cutover: "Los cambios se aplican al próximo resumen (alrededor de las 9am Eastern).",
    digest_unsub_immediate: "tiene efecto inmediato",
    rules_comment_open:   "Comentarios abiertos hasta {date}",
    rules_comment_action: "Comentar en NYC Rules",

    digest_next_action_label:        "Siguiente paso:",
    digest_next_action_default:      "Siga los pasos a continuación",
    digest_deadline_closed:          "Cerrado",
    digest_deadline_closed_on:       "Cerrado (era {date})",
    digest_deadline_closes_today:    "Cierra hoy",
    digest_deadline_closes_tomorrow: "Cierra mañana",
    digest_deadline_closing_soon:    "Cierra pronto · vence {date} (quedan {n} días)",
    digest_deadline_closing_soon_bare: "Cierra pronto",
    digest_deadline_open:            "Abierto hasta {date} (quedan {n} días)",
    digest_deadline_open_date:       "Abierto hasta {date}",
    digest_deadline_open_bare:       "Abierto",

    quiet_still_subscribed: "Nada nuevo para {label} desde {date}. Sigue suscrito.",
    quiet_still_subscribed_week: "Nada nuevo para {label} desde {date}. Sigue suscrito (revisión semanal).",
    quiet_last_check_in: "su última revisión",
    quiet_subscribed:    "Se suscribió a esto en cityscroll.org.",

    digest_match_snippet: "Coincidencia: \"{snippet}\"",
    digest_match_unknown: "Coincidencia: \"{term}\"",
    digest_last_bought: "Esta agencia compró esto por última vez en {year}; se lo adjudicó a {vendor} por {amount}.",
    quiet_still_open: "Sigue abierto de semanas anteriores",

    search_health_quiet: "Esta alerta no ha encontrado nada nuevo en las últimas {weeks} semanas.",
    search_health_fix:   "Ampliar esta búsqueda →",

    award_watch_subject:        "CityScroll: novedades del contrato adjudicado para {agency}",
    award_watch_heading:        "Novedades del contrato adjudicado",
    award_watch_exact_label:    "Contrato adjudicado registrado",
    award_watch_fuzzy_label:    "Posible contrato adjudicado",
    award_watch_fuzzy_note:     "Coincide por proveedor y fecha de adjudicación, no es certero — solo fuente citada.",
    award_watch_vendor_unlisted:"proveedor no indicado",
    award_watch_view_notice:    "Ver el aviso en CityScroll →",

    catch_up_subject: "CityScroll: puesta al día — {news} desde su último resumen del {date}{next} — {label}",
    catch_up_intro:   "Puesta al día: {n} avisos desde su último resumen del {date}.",
  },
};

/**
 * emailT(lang, key, vars?) — look up an email string, fall back to en.
 * @param {string} lang - BCP 47 language code (e.g. "es")
 * @param {string} key  - string key
 * @param {Object} [vars] - optional {placeholder: value} substitutions
 * @returns {string}
 */
export function emailT(lang, key, vars) {
  const dict = EMAIL_STRINGS[lang] || EMAIL_STRINGS.en;
  const str = dict[key] !== undefined ? dict[key] : (EMAIL_STRINGS.en[key] !== undefined ? EMAIL_STRINGS.en[key] : key);
  if (!vars) return str;
  // One pass over the template; a {name} without a supplied value stays as written.
  return str.replace(/\{(\w+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name] == null ? "" : vars[name]) : match
  ));
}

export { EMAIL_STRINGS };
