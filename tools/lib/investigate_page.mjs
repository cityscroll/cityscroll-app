// Compatibility module for the suggested questions page builder and tests.
// The canonical page now lives at /leads/questions/, with the full text of
// every question also at /leads/questions/all/; both are rendered by
// site/lead_questions_page.mjs from site/data/lead_questions.json,
// site/data/leads.json, and site/data/investigate_questions.json.

export {
  INVESTIGATE_PATH,
  INVESTIGATE_SCHEMA,
  LEAD_QUESTIONS_ALL_PATH,
  LEAD_QUESTIONS_ALL_URL,
  LEAD_QUESTIONS_PATH,
  LEAD_QUESTIONS_SCHEMA,
  LEAD_QUESTIONS_URL,
  buildInvestigateView,
  buildLeadQuestionsView,
  formatFigure,
  questionsForLead,
  renderLeadQuestionsPage,
} from "../../site/lead_questions_page.mjs";
